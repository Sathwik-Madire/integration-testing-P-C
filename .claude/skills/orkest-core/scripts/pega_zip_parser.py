#!/usr/bin/env python3
"""pega_zip_parser.py - the one shared reader of a Pega RAP export (.zip, *_rules.jar or extracted folder).

Two commands, both kept whole from the two programs this file replaces (extract_pega_rap.py and parser_integration.py):

  python .claude/skills/orkest-core/scripts/pega_zip_parser.py extract RAP_FOLDER OUTPUT_FOLDER [options]
      decodes every binary instance record into rule XML (decision tables, decision trees and every other rule class),
      repairs stale value-list counts, keeps Java-serialized values as base64, writes extraction_audit.json, quarantines
      a record that fails a check in failed/ and continues (--strict stops at the first problem), and verifies the
      result against META-INF/contents.txt.

  python .claude/skills/orkest-core/scripts/pega_zip_parser.py parse INPUT --out-dir DIR [options]
      decodes the integration SETTINGS of the export (services, connectors, job schedulers, queue processors, security,
      e-mail, SLAs ...) with the decoder above and writes the summaries the generators and the plan read.

Other scripts import the functions directly (import pega_zip_parser); `python -I` works, nothing outside the standard library is used.
Run either command with -h for its options.
"""
import argparse
import base64
import collections
import csv
import json
import os
import re
import struct
import sys
import xml.etree.ElementTree as ET
import zipfile

NULL = 0xFFFFFFFF          # property value not set
EMPTY_WORD = 0xFFFFFFFE    # property present but empty


class _Empty:
    def __repr__(self):
        return 'EMPTY'


EMPTY = _Empty()


class Blob(bytes):
    """Opaque binary value (java-serialized object etc.)."""
VALID_NAME = re.compile(r'^[A-Za-z_][A-Za-z0-9_.\-]*$')
INVALID_XML = re.compile('[^\u0009\u000A\u000D -퟿-�\U00010000-\U0010FFFF]')

DECISION_TABLE = 'Rule-Declare-DecisionTable'
DECISION_TREE = 'Rule-Declare-DecisionTree'


class FormatError(Exception):
    pass


# --------------------------------------------------------------------------- binary decoding
def u32(d, o):
    if o < 0 or o + 4 > len(d):
        raise FormatError('read past end at %d' % o)
    return struct.unpack_from('>I', d, o)[0]


def iter_records(d):
    """Yield (record_start, record_len) for every record of an instances_*.bin file."""
    if u32(d, 0) != 0:
        raise FormatError('unexpected file header')
    end = u32(d, 4)
    p = 8
    while p < end:
        n = u32(d, p)
        yield p + 4, n
        p += 4 + n
    if p != end:
        raise FormatError('records do not end exactly at the trailer offset (%d != %d)' % (p, end))


class Record:
    """A decoded record: tree of nodes + bookkeeping used for the checks."""

    def __init__(self, d, rs, rlen, binname, recno):
        self.binname, self.recno = binname, recno
        self.warnings = []
        self.repairs = []
        self.stale_counts = {}  # property -> (stored count, entries kept) for a list whose count word was stale: the integration parser still reports it
        end = rs + rlen
        if d[rs:rs + 4] != b'PR7d':
            raise FormatError('bad record magic %r' % d[rs:rs + 4])
        n = u32(d, rs + 4)
        secs, o = {}, rs + 8
        for _ in range(n):
            secs[chr(d[o])] = rs + u32(d, o + 1)
            o += 5
        if sorted(secs) != ['H', 'L', 'M', 'P', 'S']:
            raise FormatError('unexpected sections %s' % sorted(secs))
        order = sorted(secs.values())
        # sections must be contiguous: header | P | S | L | M | H | trailer
        if order[0] != o:
            raise FormatError('P section does not follow the section table')
        sizes = {t: u32(d, a) for t, a in secs.items()}
        for t in 'PSLM':
            nxt = {'P': 'S', 'S': 'L', 'L': 'M', 'M': 'H'}[t]
            if secs[t] + sizes[t] != secs[nxt]:
                raise FormatError('section %s is not contiguous with %s' % (t, nxt))
        if secs['H'] + sizes['H'] > end:
            raise FormatError('H section overruns the record')
        # Bytes after H are lookup/index tables (page & list indexes). They carry no rule content:
        # all content lives in S/P/L, and the checks below prove every S/P/L item is consumed.
        self.tail_len = end - (secs['H'] + sizes['H'])
        self._read_strings(d, secs['S'])
        self._read_lists(d, secs['L'], secs['M'])
        self._read_pages(d, secs['P'])
        self._build()

    # ---- S : strings
    def _read_strings(self, d, S):
        total, cnt = u32(d, S), u32(d, S + 4)
        p, ents = S + 8, {}
        for _ in range(cnt):
            n = u32(d, p)
            if n >= 0x80000000:                      # negative length: |n| payload bytes follow (no hash word)
                size = 0x100000000 - n
                payload = d[p + 4:p + 4 + size]
                if len(payload) != size or size < 4:
                    raise FormatError('bad binary entry at S+%d' % (p - S))
                k = u32(d, p + 4)
                if size == 4 + 4 * k:                # array of S addresses
                    ents[p - S - 8] = ('A', [u32(d, p + 8 + 4 * i) for i in range(k)])
                else:                                # opaque binary value (e.g. java-serialized object)
                    ents[p - S - 8] = ('B', bytes(payload))
                p += 4 + size
            else:
                if n % 2:
                    raise FormatError('odd string byte length at S+%d' % (p - S))
                raw = d[p + 8:p + 8 + n]
                if len(raw) != n:
                    raise FormatError('string overruns record')
                ents[p - S - 8] = raw.decode('utf-16-be', 'surrogatepass')
                p += 8 + n
        if p != S + total:
            raise FormatError('S section not consumed exactly (%d != %d)' % (p - S, total))
        self.S = ents
        self.s_used = set()

    def sget(self, addr, what):
        if addr not in self.S:
            raise FormatError('%s refers to unknown S address 0x%x' % (what, addr))
        self.s_used.add(addr)
        return self.S[addr]

    def sstr(self, addr, what):
        v = self.sget(addr, what)
        if isinstance(v, tuple):
            raise FormatError('%s refers to an array where a string is expected' % what)
        return v

    # ---- L : page lists
    def _read_lists(self, d, L, M):
        total, nl = u32(d, L), u32(d, L + 4)
        offs = [u32(d, L + 8 + 4 * i) for i in range(nl)]
        base, lists, end = L + 8 + 4 * nl, [], L + 8 + 4 * nl
        for off in offs:
            q = base + off
            k = u32(d, q)
            lists.append([u32(d, q + 4 + 4 * i) for i in range(k)])
            end = max(end, q + 4 + 4 * k)
        if end != L + total:
            raise FormatError('L section not consumed exactly (%d != %d)' % (end - L, total))
        if sum(4 + 4 * len(x) for x in lists) != total - 8 - 4 * nl:
            raise FormatError('L section lists overlap or leave gaps')
        self.lists = lists
        if u32(d, M) != 8 or u32(d, M + 4) != 0:
            raise FormatError('M section is not empty (unsupported)')

    # ---- P : pages
    def _read_pages(self, d, P):
        total = u32(d, P)
        self.p_flag = d[P + 4]                      # flag byte (0, or 16 in a few records) - not rule content
        n = u32(d, P + 5)
        offs = [u32(d, P + 9 + 4 * i) for i in range(n)]
        y0 = P + 9 + 4 * n
        if not n or offs[0] != 0 or any(offs[i] >= offs[i + 1] for i in range(n - 1)):
            raise FormatError('bad page offset table')
        pages, refs, self.pad_bytes = [], [], 0
        for i, off in enumerate(offs):
            pos = y0 + off
            nxt = y0 + (offs[i + 1] if i + 1 < n else P + total - y0)
            if d[pos] not in (0x59, 0x4E):
                raise FormatError('page %d has no page marker (%r)' % (i, d[pos:pos + 2]))
            h = [u32(d, pos + 2 + 4 * j) for j in range(4)]
            need = 2 + 16 * (h[1] + 1)
            if pos + need > nxt:
                raise FormatError('page %d entries overrun the page' % i)
            if h[0] != NULL:
                self.warnings.append('page %d header word 0 = %s' % (i, hex(h[0])))
            refs.append(h[2])
            ents = []
            for e in range(h[1]):
                q = pos + 2 + 16 * (e + 1)
                ents.append(tuple(u32(d, q + 4 * j) for j in range(4)))
            # Some pages are followed by unused bytes inside their slot (stale buffer contents).
            # They hold no entries: any string only referenced from there would fail the
            # "every string is referenced" check below.
            self.pad_bytes += nxt - (pos + need)
            pages.append(ents)
        if not pages:
            raise FormatError('no pages')
        self.pages = pages
        self.page_refs = refs

    # ---- tree
    def _build(self):
        self.p_used, self.l_used = set(), set()
        self.root = self._page(0, 'root', 0)
        # Unreachable pages/lists are tolerated only when empty (placeholders); anything with content must be used.
        for i, pg in enumerate(self.pages):
            if i not in self.p_used and pg:
                raise FormatError('page %d holds %d properties but is unreachable' % (i, len(pg)))
        for i, ls in enumerate(self.lists):
            if i not in self.l_used and ls:
                raise FormatError('list %d is non-empty but unreachable' % i)
        self.empty_unused = (len(self.pages) - len(self.p_used)) + (len(self.lists) - len(self.l_used))
        # Strings that sit in the string table but are referenced by no property (left-overs of transient
        # properties such as pzRSP/pzRBL).  They are kept, not dropped, so nothing in S is lost.
        self.orphans = [self.S[a] for a in sorted(set(self.S) - self.s_used) if isinstance(self.S[a], str)]
        self.orphan_blobs = sum(1 for a in set(self.S) - self.s_used if not isinstance(self.S[a], str))

    def _page(self, idx, what, depth):
        if depth > 200:
            raise FormatError('nesting too deep')
        if not (0 <= idx < len(self.pages)):
            raise FormatError('%s refers to missing page %d' % (what, idx))
        if idx in self.p_used:
            raise FormatError('page %d is referenced more than once' % idx)
        self.p_used.add(idx)
        props = [self._prop(e, depth) for e in self.pages[idx]]
        ref = self.page_refs[idx]
        if ref != NULL:                              # page header word 2 = the page's reference path
            props.insert(0, ('R', 'pegaPageRef', '', self.sstr(ref, 'page reference')))
        return props

    def _prop(self, e, depth):
        _, a_name, a_val, a_typ = e
        if a_name == NULL or a_typ == NULL:
            raise FormatError('property without name/type')
        name = self.sstr(a_name, 'name')
        typ = self.sstr(a_typ, 'type of ' + name)
        m = re.match(r'^@Z:([slgLGSJu?])', typ)
        if not m:
            raise FormatError('unknown type descriptor %r for %s' % (typ, name))
        mode = m.group(1)
        kind = {'s': 's', '?': 's', 'u': 's', 'J': 's', 'l': 'l', 'L': 'L', 'g': 'P', 'G': 'P', 'S': 'P'}[mode]
        if a_val == NULL:
            return (kind, name, typ, None)
        if a_val == EMPTY_WORD:
            return (kind, name, typ, EMPTY)
        if kind == 's':
            v = self.sget(a_val, name)
            if isinstance(v, tuple):
                if v[0] != 'B':
                    raise FormatError('%s: expected a string or binary value' % name)
                return ('s', name, typ, Blob(v[1]))
            return ('s', name, typ, v)
        if kind == 'l':
            v = self.sget(a_val, name)
            if isinstance(v, tuple) and v[0] == 'B':
                fixed = self._value_list_with_stale_count(v[1], name)
                if fixed is not None:
                    return ('l', name, typ, fixed)
                return ('l', name, typ, Blob(v[1]))
            if not (isinstance(v, tuple) and v[0] == 'A'):
                raise FormatError('%s: expected a value array' % name)
            items = [None if x == NULL else self.sstr(x, name + '[]') for x in v[1]]
            return ('l', name, typ, items)
        if kind == 'L':
            if a_val >= len(self.lists):
                raise FormatError('%s: missing list %d' % (name, a_val))
            if a_val in self.l_used:
                raise FormatError('list %d referenced twice' % a_val)
            self.l_used.add(a_val)
            return ('L', name, typ, [self._page(i, name, depth + 1) for i in self.lists[a_val]])
        return ('P', name, typ, self._page(a_val, name, depth + 1))

    def _value_list_with_stale_count(self, payload, name):
        """
        A value list (@Z:l) is normally  u32 k | k * u32 S-address.  Some lists (seen: access-group
        pyUserRoles after an App Studio edit) carry MORE addresses than the count word says, e.g.
        k=2 followed by 3 addresses.  When the payload is a whole number of words and EVERY address
        after the count word resolves to a string in S, the list is decoded with all of them
        (nothing guessed: each item is a real string of this record).  Otherwise it stays a Blob.
        """
        if len(payload) < 8 or len(payload) % 4:
            return None
        k = struct.unpack_from('>I', payload, 0)[0]
        words = [struct.unpack_from('>I', payload, 4 * i)[0] for i in range(1, len(payload) // 4)]
        resolves = lambda w: w == NULL or isinstance(self.S.get(w), str)
        if not words or k > len(words) or not all(resolves(w) for w in words[:k]):
            return None
        extra = words[k:]
        if extra and all(resolves(w) for w in extra):
            # stale count (seen: pyUserRoles): more string addresses than the count says -> keep them all
            use, note = words, 'header count %d, %d string addresses present - decoded all %d' % (k, len(words), len(words))
            self.stale_counts[name] = (k, len(words))
        else:
            # trailing words that are not string addresses (seen: Rule-Application pyRuleSetList) -> the count is right
            use, note = words[:k], 'decoded the %d items given by the header count; %d trailing word(s) are not string addresses' % (k, len(extra))
        items = [None if w == NULL else self.sstr(w, name + '[]') for w in use]
        self.repairs.append('%s: value list %s' % (name, note))
        return items

    # ---- helpers
    def find(self, name):
        for n in self.root:
            if n[1] == name and n[0] == 's':
                return n[3]
        return None


# --------------------------------------------------------------------------- XML writing
def esc_text(s):
    return (s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('\r', '&#13;'))


def esc_attr(s):
    return (esc_text(s).replace('"', '&quot;').replace('\n', '&#10;').replace('\t', '&#9;'))


def tag_for(name):
    if VALID_NAME.match(name) and not name.lower().startswith('xml'):
        return name, ''
    return 'prop', ' name="%s"' % esc_attr(name)


def text_node(tag, attrs, s):
    """Element for a string value; falls back to hex if it holds characters XML cannot carry."""
    if INVALID_XML.search(s):
        hexs = s.encode('utf-16-be', 'surrogatepass').hex()
        return '<%s%s encoding="utf16be-hex">%s</%s>' % (tag, attrs, hexs, tag)
    return '<%s%s>%s</%s>' % (tag, attrs, esc_text(s), tag)


def java_summary(b):
    """
    Describe a Java-serialized value (stream magic ACED 0005) without executing anything:
    the class name, and for java.util.HashMap/Hashtable the entry count from the block data.
    The bytes themselves are still written as base64, so nothing is lost.
    """
    if len(b) < 8 or b[:4] != b'\xac\xed\x00\x05':
        return {}
    out = {}
    if b[4:5] == b's' and b[5:6] == b'r':
        n = struct.unpack_from('>H', b, 6)[0]
        out['javaClass'] = b[8:8 + n].decode('utf-8', 'replace')
        if out['javaClass'] in ('java.util.HashMap', 'java.util.Hashtable', 'java.util.LinkedHashMap'):
            i = b.find(b'\x77\x08', 8 + n)            # TC_BLOCKDATA, 8 bytes: capacity, size
            if i > 0 and i + 10 <= len(b):
                out['javaEntries'] = struct.unpack_from('>I', b, i + 6)[0]
    return out


def write_nodes(out, nodes, ind, omit_null):
    pad = '  ' * ind
    for kind, name, typ, val in nodes:
        if kind == 'R':
            out.append(pad + text_node('pegaPageRef', '', val))
            continue
        tag, nattr = tag_for(name)
        attrs = '%s pegaType="%s"' % (nattr, esc_attr(typ))
        if val is None:
            if not omit_null:
                out.append('%s<%s%s null="true"/>' % (pad, tag, attrs))
            continue
        if val is EMPTY:
            out.append('%s<%s%s empty="true"/>' % (pad, tag, attrs))
            continue
        if isinstance(val, Blob):
            js = java_summary(val)
            extra = ''.join(' %s="%s"' % (k, esc_attr(str(v))) for k, v in js.items())
            out.append('%s<%s%s encoding="base64"%s>%s</%s>' % (pad, tag, attrs, extra, base64.b64encode(val).decode('ascii'), tag))
            continue
        if kind == 's':
            out.append(pad + text_node(tag, attrs, val))
        elif kind == 'l':
            out.append('%s<%s%s>' % (pad, tag, attrs))
            for it in val:
                out.append('%s  <item null="true"/>' % pad if it is None else pad + '  ' + text_node('item', '', it))
            out.append('%s</%s>' % (pad, tag))
        elif kind == 'P':
            out.append('%s<%s%s>' % (pad, tag, attrs))
            write_nodes(out, val, ind + 1, omit_null)
            out.append('%s</%s>' % (pad, tag))
        else:  # 'L'
            out.append('%s<%s%s>' % (pad, tag, attrs))
            for i, pg in enumerate(val, 1):
                out.append('%s  <page index="%d">' % (pad, i))
                write_nodes(out, pg, ind + 2, omit_null)
                out.append('%s  </page>' % pad)
            out.append('%s</%s>' % (pad, tag))


def record_xml(rec, meta, omit_null):
    out = ['<?xml version="1.0" encoding="UTF-8"?>']
    attrs = ' '.join('%s="%s"' % (k, esc_attr(str(v))) for k, v in meta.items())
    out.append('<pegaRule %s>' % attrs)
    write_nodes(out, rec.root, 1, omit_null)
    if rec.orphans:
        out.append('  <orphanStrings note="in the record string table but not referenced by any property">')
        for t in rec.orphans:
            out.append('    ' + text_node('s', '', t))
        out.append('  </orphanStrings>')
    out.append('</pegaRule>')
    return '\n'.join(out) + '\n'


# --------------------------------------------------------------------------- XML read-back (verification)
def read_nodes(el):
    nodes = []
    for c in el:
        if c.tag == 'pegaPageRef':
            nodes.append(('R', 'pegaPageRef', '', c.text or ''))
            continue
        name = c.get('name') if c.tag == 'prop' else c.tag
        typ = c.get('pegaType')
        mode = re.match(r'^@Z:([slgLGSJu?])', typ).group(1)
        kind = {'s': 's', '?': 's', 'u': 's', 'J': 's', 'l': 'l', 'L': 'L', 'g': 'P', 'G': 'P', 'S': 'P'}[mode]

        def txt(e):
            if e.get('null') == 'true':
                return None
            t = e.text or ''
            if e.get('encoding') == 'utf16be-hex':
                return bytes.fromhex(t).decode('utf-16-be', 'surrogatepass')
            return t
        if c.get('null') == 'true':
            nodes.append((kind, name, typ, None))
        elif c.get('empty') == 'true':
            nodes.append((kind, name, typ, EMPTY))
        elif c.get('encoding') == 'base64':
            nodes.append((kind, name, typ, Blob(base64.b64decode(c.text or ''))))
        elif kind == 's':
            nodes.append(('s', name, typ, txt(c)))
        elif kind == 'l':
            nodes.append(('l', name, typ, [txt(i) for i in c]))
        elif kind == 'L':
            nodes.append(('L', name, typ, [read_nodes(p) for p in c]))
        else:
            nodes.append(('P', name, typ, read_nodes(c)))
    return nodes


def strip_null(nodes):
    out = []
    for k, n, t, v in nodes:
        if v is None:
            continue
        if k == 'P':
            v = strip_null(v)
        elif k == 'L':
            v = [strip_null(p) for p in v]
        out.append((k, n, t, v))
    return out


# --------------------------------------------------------------------------- driver
def _count_blobs(nodes, cls, counter):
    for kind, name, typ, val in nodes:
        if isinstance(val, Blob):
            js = java_summary(val)
            counter[(cls, name, js.get('javaClass'), js.get('javaEntries'))] += 1
        elif kind == 'P' and isinstance(val, list):
            _count_blobs(val, cls, counter)
        elif kind == 'L' and isinstance(val, list):
            for pg in val:
                _count_blobs(pg, cls, counter)


def lp(path):
    """Long-path form on Windows (avoids the 260 character MAX_PATH limit)."""
    path = os.path.abspath(path)
    prefix = '\\\\?\\'
    return prefix + path if os.name == 'nt' and not path.startswith(prefix) else path


def safe_name(s, limit=140):
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', s).strip(' .')
    s = re.sub(r'\s+', ' ', s)
    return s[:limit] or '_'


RULES_BIN = re.compile(r'(^|/)instances_\d+\.bin$')


def find_archives(folder, max_depth=3):
    """
    Locate the jars of a Pega export by CONTENT, not by file name, anywhere under `folder` (a few levels deep):
      rules jar  = any .jar/.zip containing instances_NNNNN.bin  (one or more; large exports can be split)
      schema jar = any .jar containing *.xml and no bins          (optional)
    Returns (rules_jars, schema_jars, notes).
    """
    rules, schema, notes = [], [], []
    root_depth = os.path.abspath(folder).rstrip(os.sep).count(os.sep)
    for dp, dn, fn in os.walk(folder):
        if dp.count(os.sep) - root_depth >= max_depth:
            dn[:] = []
        for f in sorted(fn):
            if not f.lower().endswith(('.jar', '.zip')):
                continue
            path = os.path.join(dp, f)
            try:
                with zipfile.ZipFile(path) as z:
                    names = z.namelist()
            except (zipfile.BadZipFile, OSError) as e:
                notes.append('not a readable archive, skipped: %s (%s)' % (f, e))
                continue
            if any(RULES_BIN.search(n) for n in names):
                rules.append(path)
            elif any(n.lower().endswith('.xml') for n in names) and (f.lower().endswith('_schema.jar') or f.lower().endswith('.jar')):
                schema.append(path)
            elif any(n.lower().endswith(('.jar', '.zip')) for n in names):
                notes.append('archive %s contains nested archives - unzip it first (run_ui_migration.py does this)' % f)
            elif not any(n.startswith('META-INF') for n in names) and f.lower().endswith('.jar'):
                notes.append('jar %s has no rule instances and no XML - ignored' % f)
    return rules, schema, notes


def parse_contents(z):
    """META-INF/contents.txt -> {(bin, key)}; None when the jar has no contents.txt. Tolerant of extra '*' fields."""
    try:
        raw = z.read('META-INF/contents.txt').decode('utf-8', 'replace').splitlines()
    except KeyError:
        return None
    expected = set()
    for line in raw:
        parts = line.split('*')
        if len(parts) >= 2 and re.match(r'^instances_\d+\.bin$', parts[-1].strip()):
            expected.add((parts[-1].strip(), parts[0]))
    return expected


def salvage_strings(d, rs, rlen, limit=400):
    """Best effort for a record that failed to decode: the readable strings of its S section (or of the raw bytes)."""
    out = []
    try:
        n = u32(d, rs + 4)
        secs = {chr(d[rs + 8 + 5 * i]): rs + u32(d, rs + 9 + 5 * i) for i in range(n)}
        S = secs['S']
        total, cnt = u32(d, S), u32(d, S + 4)
        p = S + 8
        for _ in range(min(cnt, 100000)):
            k = u32(d, p)
            if k >= 0x80000000:
                p += 4 + (0x100000000 - k)
                continue
            out.append(d[p + 8:p + 8 + k].decode('utf-16-be', 'replace'))
            p += 8 + k
            if p >= S + total or len(out) >= limit:
                break
    except Exception:
        pass
    if not out:
        out = re.findall(r'[ -~]{6,}', d[rs:rs + rlen].decode('latin-1'))[:limit]
    return out


def extract_main(argv=None):
    ap = argparse.ArgumentParser(description=_EXTRACT_DOC, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rap_folder', help='folder holding the export (jars are found by content, also in sub-folders)')
    ap.add_argument('output_folder')
    ap.add_argument('--omit-null', action='store_true', help='skip unset properties (default keeps them as null="true")')
    ap.add_argument('--only-decisions', action='store_true', help='write only decision tables / trees')
    ap.add_argument('--no-verify', action='store_true', help='skip the XML read-back comparison')
    ap.add_argument('--strict', action='store_true', help='stop at the first problem (old behaviour). Default: a record that '
                    'fails a check is quarantined in failed/ and the run continues; everything is listed in extraction_audit.json')
    a = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    out_root = os.path.abspath(a.output_folder)
    os.makedirs(out_root, exist_ok=True)
    problems = collections.OrderedDict((k, []) for k in (
        'archive_notes', 'bins_failed', 'records_quarantined', 'records_not_in_contents_txt', 'contents_txt_not_found_in_bins',
        'roundtrip_mismatches', 'schema_xml_not_well_formed', 'xml_instance_files_copied_unconverted'))

    def problem(kind, msg, **extra):
        problems[kind].append(dict(message=msg, **extra))
        if a.strict:
            raise SystemExit('FAILED (--strict) %s: %s' % (kind, msg))

    rules_jars, schema_jars, notes = find_archives(a.rap_folder)
    for n_ in notes:
        problems['archive_notes'].append(dict(message=n_))
    if not rules_jars:
        raise SystemExit('FAILED: no rules jar (an archive containing instances_NNNNN.bin) found under %s. '
                         'Is this a Pega application export (RAP)? Notes: %s' % (a.rap_folder, notes))

    # ---- 1. schema jars: verbatim XML
    n_schema = 0
    if not schema_jars:
        problems['archive_notes'].append(dict(message='no schema jar found - table definitions (schema_xml/) not available'))
    for sj in schema_jars:
        prefix = '' if len(schema_jars) == 1 else safe_name(os.path.splitext(os.path.basename(sj))[0], 60) + '__'
        with zipfile.ZipFile(sj) as z:
            for info in z.infolist():
                if info.filename.lower().endswith('.xml'):
                    raw = z.read(info)
                    try:
                        ET.fromstring(raw)
                    except ET.ParseError as e:
                        problem('schema_xml_not_well_formed', '%s: %s (copied anyway)' % (info.filename, e))
                    dst = os.path.join(out_root, 'schema_xml', prefix + safe_name(info.filename.replace('/', '_'), 200))
                    os.makedirs(lp(os.path.dirname(dst)), exist_ok=True)
                    with open(lp(dst), 'wb') as f:
                        f.write(raw)
                    if open(lp(dst), 'rb').read() != raw:
                        raise SystemExit('byte mismatch writing ' + dst)
                    n_schema += 1
    print('schema jar: %d XML files copied byte-for-byte -> schema_xml/' % n_schema)

    # ---- 2. rules jars
    manifest, class_count, used_names = [], collections.Counter(), set()
    warnings, n_written, n_records, n_expected = [], 0, 0, 0
    audit_repairs, audit_orphans, audit_blobs = [], collections.Counter(), collections.Counter()
    audit_padding = audit_tail = 0
    have_contents = True
    all_expected, all_seen = set(), set()
    for rj in rules_jars:
        jtag = '' if len(rules_jars) == 1 else safe_name(os.path.splitext(os.path.basename(rj))[0], 50) + '/'
        with zipfile.ZipFile(rj) as z:
            expected = parse_contents(z)
            if expected is None:
                have_contents = False
                problems['archive_notes'].append(dict(message='%s has no META-INF/contents.txt - record list cannot be cross-checked' % os.path.basename(rj)))
            for n_ in z.namelist():
                if n_.lower().endswith('.xml') and not n_.startswith('META-INF'):
                    dst = os.path.join(out_root, 'raw_xml', safe_name(jtag + n_.replace('/', '_'), 200))
                    os.makedirs(lp(os.path.dirname(dst)), exist_ok=True)
                    with open(lp(dst), 'wb') as f:
                        f.write(z.read(n_))
                    problem('xml_instance_files_copied_unconverted', '%s%s copied to raw_xml/ (not a PR7d record)' % (jtag, n_))
            bins = sorted(n_ for n_ in z.namelist() if RULES_BIN.search(n_))
            seen = set()
            for b in bins:
                bname = b.split('/')[-1]
                d = z.read(b)
                try:
                    recs = list(iter_records(d))
                except FormatError as e:
                    problem('bins_failed', '%s%s: %s - whole file skipped' % (jtag, bname, e), bin=jtag + bname)
                    continue
                for recno, (rs, rlen) in enumerate(recs):
                    n_records += 1
                    try:
                        rec = Record(d, rs, rlen, bname, recno)
                    except (FormatError, RecursionError, UnicodeDecodeError, struct.error) as e:
                        strings = salvage_strings(d, rs, rlen)
                        guess_cls = next((x for x in strings if re.match(r'^(Rule|Data|Embed|History|Link|Index|System)-[A-Za-z]', x)), None)
                        guess_key = next((x for x in strings if re.match(r'^[A-Z][A-Z0-9-]+ \S', x)), None)
                        qf = os.path.join(out_root, 'failed', safe_name('%s%s_%05d' % (jtag.replace('/', '_'), bname[:-4], recno)) + '.json')
                        os.makedirs(lp(os.path.dirname(qf)), exist_ok=True)
                        with open(lp(qf), 'w', encoding='utf-8') as f:
                            json.dump(dict(error=str(e), sourceBin=jtag + bname, recordNo=recno, bytes=rlen, guessed_class=guess_cls,
                                           guessed_key=guess_key, strings=strings), f, indent=1, ensure_ascii=False)
                        if guess_key:
                            seen.add((bname, guess_key))
                        problem('records_quarantined', '%s%s#%d: %s' % (jtag, bname, recno, e), file=os.path.relpath(qf, out_root),
                                guessed_class=guess_cls, guessed_key=guess_key)
                        continue
                    cls = rec.find('pxObjClass') or '(unknown)'
                    key = rec.find('pzInsKey') or rec.find('pxInsName') or '(no key)'
                    warnings += ['%s%s#%d: %s' % (jtag, bname, recno, w) for w in rec.warnings]
                    audit_repairs += ['%s: %s' % (key, x) for x in rec.repairs]
                    audit_orphans[cls] += len(rec.orphans)
                    audit_padding += rec.pad_bytes
                    audit_tail += rec.tail_len
                    _count_blobs(rec.root, cls, audit_blobs)
                    if expected is not None and (bname, key) not in expected:
                        problem('records_not_in_contents_txt', '%s%s#%d key %r' % (jtag, bname, recno, key))
                    seen.add((bname, key))
                    low = cls.lower()
                    if low == DECISION_TABLE.lower():
                        kind, sub = 'decision_table', 'decision_tables'
                    elif low == DECISION_TREE.lower():
                        kind, sub = 'decision_tree', 'decision_trees'
                    else:
                        kind, sub = 'other', os.path.join('other', safe_name(cls, 80))
                    class_count[cls] += 1
                    if a.only_decisions and kind == 'other':
                        continue
                    meta = collections.OrderedDict(
                        [('class', cls), ('classification', kind), ('instanceKey', key), ('sourceBin', jtag + bname), ('recordNo', recno),
                         ('ruleSet', rec.find('pyRuleSet') or rec.find('pxTargetRuleSet') or ''),
                         ('ruleSetVersion', rec.find('pyRuleSetVersion') or rec.find('pxTargetRuleSetVersion') or '')])
                    xml_text = record_xml(rec, meta, a.omit_null)
                    base = safe_name('%s%s_%05d_%s' % (jtag.replace('/', '_'), bname[:-4], recno, key))
                    fname, k_ = base + '.xml', 2
                    while fname.lower() in used_names:            # names are cut at 140 chars: keep them unique
                        fname, k_ = '%s_%d.xml' % (base[:134], k_), k_ + 1
                    used_names.add(fname.lower())
                    dst = os.path.join(out_root, sub, fname)
                    os.makedirs(lp(os.path.dirname(dst)), exist_ok=True)
                    with open(lp(dst), 'w', encoding='utf-8', newline='') as f:
                        f.write(xml_text)
                    if not a.no_verify:
                        tree = ET.parse(lp(dst)).getroot()
                        orph = tree.find('orphanStrings')
                        back_orph = []
                        if orph is not None:
                            tree.remove(orph)
                            back_orph = [(i.text or '') if i.get('encoding') != 'utf16be-hex' else
                                         bytes.fromhex(i.text or '').decode('utf-16-be', 'surrogatepass') for i in orph]
                        back = read_nodes(tree)
                        want = strip_null(rec.root) if a.omit_null else rec.root
                        if back != want or back_orph != rec.orphans:
                            problem('roundtrip_mismatches', 'XML read-back differs for %s (file kept)' % os.path.relpath(dst, out_root))
                    manifest.append([os.path.relpath(dst, out_root).replace('\\', '/'), kind, cls, key, jtag + bname, recno,
                                     meta['ruleSet'], meta['ruleSetVersion']])
                    n_written += 1
            if expected is not None:
                all_expected |= expected
            all_seen |= seen
    # cross-check once over ALL rules jars (a split export may repeat the full contents.txt in every part)
    if have_contents:
        missing = sorted(all_expected - all_seen)
        for bname, key in missing[:200]:
            problem('contents_txt_not_found_in_bins', '%s key %r' % (bname, key))
        if len(missing) > 200:
            problem('contents_txt_not_found_in_bins', '... and %d more' % (len(missing) - 200))
    n_expected = len(all_expected)
    with open(os.path.join(out_root, 'manifest.csv'), 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f)
        w.writerow(['file', 'classification', 'class', 'instanceKey', 'sourceBin', 'recordNo', 'ruleSet', 'ruleSetVersion'])
        w.writerows(manifest)
    kinds = collections.Counter(m[1] for m in manifest)
    n_ok = len(manifest) if not a.only_decisions else n_records - len(problems['records_quarantined'])
    print('rules jar : %d records decoded and verified (%s); %d XML files written%s' % (
        n_ok, ('== %d entries in contents.txt' % n_expected) if have_contents and n_ok == n_expected
        else ('of %d records, contents.txt lists %d' % (n_records, n_expected)), n_written,
        ' from %d rules jars' % len(rules_jars) if len(rules_jars) > 1 else ''))
    print('  decision tables: %d | decision trees: %d | other: %d' % (kinds['decision_table'], kinds['decision_tree'], kinds['other']))
    print('  classes:', ', '.join('%s=%d' % kv for kv in class_count.most_common()))
    if warnings:
        print('  %d header warnings (first 5): %s' % (len(warnings), warnings[:5]))
    print('manifest  : %s' % os.path.join(out_root, 'manifest.csv'))
    # ---- 3. accuracy audit: everything that is NOT plain, fully-decoded property data is counted here
    audit = collections.OrderedDict([
        ('records_total', n_records), ('records_decoded', n_ok), ('records_in_contents_txt', n_expected if have_contents else None),
        ('rules_jars', [os.path.basename(x) for x in rules_jars]), ('schema_jars', [os.path.basename(x) for x in schema_jars]),
        ('problems', {k: v for k, v in problems.items()}),
        ('value_lists_repaired', audit_repairs),
        ('opaque_values_kept_as_base64', [dict(rule_class=c, property=p, java_class=j, java_entries=e, count=n)
                                          for (c, p, j, e), n in sorted(audit_blobs.items(), key=str)]),
        ('orphan_strings_by_class', dict(audit_orphans.most_common())),
        ('orphan_strings_note', 'strings stored in a record but referenced by no property: save-history leftovers '
                                '(old timestamps/keys, operator names, hash numbers). Kept in <orphanStrings>, not rule content.'),
        ('page_padding_bytes_skipped', audit_padding),
        ('index_table_bytes_skipped', audit_tail),
        ('skipped_note', 'padding = unused bytes inside page slots; index tables = lookup tables after the H section. '
                         'Neither holds property data: every string/page/list is proven used or reported above.')])
    with open(os.path.join(out_root, 'extraction_audit.json'), 'w', encoding='utf-8') as f:
        json.dump(audit, f, indent=2)
    meaningful = [x for x in audit['opaque_values_kept_as_base64'] if not (x['java_entries'] == 0)]
    print('audit     : %d value lists repaired | %d opaque values (%d non-empty) | %d orphan strings -> extraction_audit.json'
          % (len(audit_repairs), sum(x['count'] for x in audit['opaque_values_kept_as_base64']),
             sum(x['count'] for x in meaningful), sum(audit_orphans.values())))
    bad = {k: len(v) for k, v in problems.items() if v and k != 'archive_notes'}
    if bad:
        print('WARNING   : not everything decoded cleanly - %s (details: extraction_audit.json -> problems, failed/)' % bad)
    for n_ in problems['archive_notes']:
        print('note      : %s' % n_['message'])

_EXTRACT_DOC = """
Extract rule XML from an exported Pega RAP folder.

Usage:
    python pega_zip_parser.py extract <rap_folder> <output_folder> [--omit-null] [--only-decisions] [--no-verify]

What it does
------------
1. <name>_schema.jar : every *.xml entry is copied BYTE-FOR-BYTE (these are real XML files).
2. <name>_rules.jar  : instances_NNNNN.bin hold Pega's binary object format (no XML inside).
   Every record (one rule / data instance) is decoded and written as one XML file.
   The binary layout (all integers big-endian) is:

     file   : u32 0 | u32 end_of_records | { u32 record_len | record }* | java-serialized trailer
     record : "PR7d" | u32 nsections | nsections * (char tag, u32 offset) | sections P,S,L,M,H
              (every offset is relative to the start of "PR7d"; every section starts with u32 length)
     S      : u32 len | u32 count | entries.  entry = u32 n | u32 hash | n bytes UTF-16BE   (string)
                                              or      u32 -(4+4k) | u32 k | k * u32           (value array)
              entries are addressed by (position - 8) relative to the start of S.
     P      : u32 len | u8 flag | u32 N | N * u32 page_offset | pages (offsets relative to first page)
              page  = ('Y'|'N') 0x00 | header(16: hash,count,class,x) | count * entry(16: hash,name,value,type)
                      (a few pages are followed by unused padding bytes inside their slot)
              name/value/type are S addresses (0xFFFFFFFF = unset).
     L      : u32 len | u32 nlists | nlists * u32 offset | lists.  list = u32 n | n * u32 page_index
     type   : "@Z:" + mode + ... ; mode s=scalar l=value list g=value group (page) L=page list G=page group S=page
              value for s -> S string, l -> S array, L -> list index in L, g/G/S -> page index in P.

3. Each record is classified by its pxObjClass:
     Rule-Declare-DecisionTable -> decision_tables/
     Rule-Declare-DecisionTree  -> decision_trees/
     everything else            -> other/<pxObjClass>/
   Bytes after the H section (hash/index lookup tables) are not rule content and are not emitted.
   Value lists stored in a non-standard length are decoded when the items named by the count word all
   resolve to strings of the record: extra trailing addresses that also resolve are kept (stale count, seen
   in an access group's pyUserRoles); trailing words that do not resolve are ignored (seen in a
   Rule-Application pyRuleSetList). Anything else stays a base64 blob. Every repair is logged.
   Java-serialized values (ACED0005) stay base64 and get javaClass / javaEntries attributes.
   <output>/extraction_audit.json lists every repair, every opaque value, orphan-string counts and skipped bytes.
   (Changes vs. the original extractor: these three points only; decoding of everything else is identical.)
4. Robustness: jars are found by content (any name, sub-folders, several rules jars); a record that fails a check
   is quarantined in failed/<bin>_<recno>.json (error + salvaged strings) and the run continues; every problem is
   listed in extraction_audit.json -> problems. --strict restores stop-at-first-problem.
5. Verification (unless --no-verify): every section is consumed exactly, every non-empty page/list is
   reachable, every string is either referenced or kept as an orphan, every XML file is re-parsed and compared with the decoded tree, and the set of
   instance keys is compared with META-INF/contents.txt.  Any mismatch is reported (see 4); --strict aborts instead.
"""

_PARSE_DOC = """parser_integration.py - decode integration settings from a Pega RAP export.

Reads a Pega product-rule archive (RAP .zip, a *_rules.jar, or an extracted folder), decodes every
binary instance record with the strictly-verified decoder of this file (same
folder) and writes the SETTINGS of:
  job schedulers, queue processors, SLAs | connectors (REST, SOAP, SQL, JMS, MQ, GenAI), email
  accounts, correspondence, notifications | services (REST, SOAP, email, ...), service packages,
  listeners | access groups, access roles, work groups, workbaskets, operator IDs, OAuth2 clients |
  invocation sites: data pages that call a connector (REST method, request/response data transforms) and
  activities whose steps send e-mail or call a connector (only those are kept).

Usage:
  parser_integration.py INPUT --out-dir DIR [--rulesets all|A,B] [--mask-emails]
                        [--strict] [--debug-class RULE-CLASS]

Outputs in DIR:
  integration-extract.json   items per category: curated "summary" + the full nested rule tree
  details.json               {"CLASS NAME": summary} for plan_camunda_migration.py --details
  specs/schedulers.json, connectors.json, services.json, access.json   inputs for the generators
  parse-report.json          decode counts, failures, contents.txt cross-check, warnings (read first)

Safety: values of properties named like password/secret/token/key are replaced by "***REDACTED***"
in every output (NOTE: the extract command's XML export does NOT redact). History rows are skipped.

Format and findings: references/rap-binary-format.md.
Exit codes: 0 ok | 2 bad arguments or input not found | 3 no rule jar / instance files found |
            4 --strict and some records failed to decode | 5 decoded records disagree with contents.txt
Standard library only. Python 3.9+.
"""


# ===== integration parser (formerly parser_integration.py) =====
import argparse
import hashlib
import io
import json
import os
import re
import struct
import sys
import zipfile
from collections import defaultdict

# The RAP decoder (everything above) and this integration parser are one file now: `epr` is this module itself.
epr = sys.modules[__name__]

SECRET_RE = re.compile(r"pass(word|wd|phrase)|secret|token|apikey|api_key|credential|privatekey|private_key|pwd", re.I)
BENIGN_RE = re.compile(r"lifetime|expir|option|type|endpoint|url|uri|profile|name|scope|grant|use|enabled|count|size|interval", re.I)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
REDACTED = "***REDACTED***"
KEEP_PX = {"pxObjClass", "pxSubscript"}
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")


def is_secret(name):
    return bool(SECRET_RE.search(name)) and not BENIGN_RE.search(name)


def _mask(v):
    if isinstance(v, str):
        return EMAIL_RE.sub(lambda m: m.group(0)[0] + "***@" + m.group(0).split("@", 1)[1], v)
    if isinstance(v, list):
        return [_mask(x) for x in v]
    if isinstance(v, dict):
        return {k: _mask(x) for k, x in v.items()}
    return v


def eprint(*a):
    print(*a, file=sys.stderr)


# --------------------------------------------------------------------------------------
# 1. Tree -> JSON (lossless for content; secrets redacted; empties dropped)
# --------------------------------------------------------------------------------------
def decode_blob(b, S):
    """Opaque binary values. The one known shape is a string array whose stored count disagrees with its
    entry count (seen for a 3-role access group stored with count 2): keep the entries but flag them."""
    n = len(b) // 4
    words = struct.unpack(">%dI" % n, b[:n * 4]) if n else ()
    if len(b) % 4 == 0 and len(words) >= 2 and all(isinstance(S.get(w), str) for w in words[1:]):
        return {"_array_count_mismatch": True, "stored_count": words[0], "entries": [S[w] for w in words[1:]]}
    return {"_binary_bytes": len(b), "_sha256_prefix": hashlib.sha256(b).hexdigest()[:16]}


def nodes_to_json(nodes, S, mask, stale=None):
    out = {}
    for kind, name, typ, val in nodes:
        if kind == "R":
            out["pegaPageRef"] = val
            continue
        if name.startswith(("px", "pz")) and name not in KEEP_PX:
            continue
        if val is None or val is epr.EMPTY:
            continue
        if isinstance(val, epr.Blob):
            v = decode_blob(val, S)
        elif kind == "s":
            v = val
        elif kind == "l":
            v = [x for x in val if x is not None]
            if stale and name in stale:  # the decoder repaired a stale count: flag it as the old blob path did, so the roles note still appears
                v = {"_array_count_mismatch": True, "stored_count": stale[name][0], "entries": v}
        elif kind == "L":
            v = [nodes_to_json(pg, S, mask, stale) for pg in val]
            v = [x for x in v if x]
        else:
            v = nodes_to_json(val, S, mask, stale)
        if v in ("", [], {}):
            continue
        if kind == "s" and is_secret(name):
            v = REDACTED
        elif mask:
            v = _mask(v)
        if name in out:  # duplicate property name in one page: keep the first, never overwrite
            continue
        out[name] = v
    return out


def meaningful(v):
    if isinstance(v, dict):
        return any(meaningful(x) for k, x in v.items() if k not in KEEP_PX)
    if isinstance(v, list):
        return any(meaningful(x) for x in v)
    return v not in (None, "", False)


def as_list(v):
    """(items, note) for a list property that may be a plain list or a count-mismatch blob."""
    if isinstance(v, dict) and v.get("_array_count_mismatch"):
        return v["entries"], ("stored array count (%s) differs from the number of entries (%d): confirm the list in Dev Studio"
                              % (v["stored_count"], len(v["entries"])))
    return (v if isinstance(v, list) else []), None


# --------------------------------------------------------------------------------------
# 2. Archive access
# --------------------------------------------------------------------------------------
def iter_rules_jars(path):
    """Yield (jar_name, ZipFile) for every rules jar (or the input itself if it is one)."""
    if os.path.isdir(path):
        for root, _, files in os.walk(path):
            for f in sorted(files):
                if f.lower().endswith("_rules.jar"):
                    yield f, zipfile.ZipFile(os.path.join(root, f))
        return
    outer = zipfile.ZipFile(path)
    names = outer.namelist()
    if "META-INF/contents.txt" in names:
        yield os.path.basename(path), outer
    for n in names:
        if n.lower().endswith("_rules.jar"):
            yield n, zipfile.ZipFile(io.BytesIO(outer.read(n)))


def read_contents(zf):
    """{(bin, key): ruleset} from META-INF/contents.txt."""
    out = {}
    if "META-INF/contents.txt" not in zf.namelist():
        return out
    for line in zf.read("META-INF/contents.txt").decode("utf-8").splitlines()[1:]:
        parts = line.split("*")
        if len(parts) >= 5:
            out[(parts[4], parts[0])] = parts[1].split(":")[0]
    return out


# --------------------------------------------------------------------------------------
# 3. Categories and curated summaries
# --------------------------------------------------------------------------------------
CATEGORY = [  # (class prefix, category) - longest prefix wins
    ("RULE-ASYNC-JOBSCHEDULER", "job_schedulers"), ("RULE-ASYNC-QUEUEPROCESSOR", "queue_processors"),
    ("RULE-AGENT-QUEUE", "agents"), ("DATA-AGENT-QUEUE", "agents"), ("RULE-OBJ-SERVICELEVEL", "slas"),
    ("RULE-CONNECT-", "connectors"), ("DATA-EMAILACCOUNT", "email_accounts"), ("RULE-NOTIFICATION", "notifications"),
    ("RULE-OBJ-CORR", "correspondence"), ("RULE-CORR-FRAGMENT", "correspondence_fragments"),
    ("DATA-ADMIN-SECURITY-AUTHENTICATIONPROFILE", "auth_profiles"), ("DATA-ADMIN-KAFKA", "kafka_configs"),
    ("RULE-SERVICE-", "services"), ("DATA-ADMIN-SERVICEPACKAGE", "service_packages"),
    ("DATA-ADMIN-CONNECT-", "listeners"),
    ("DATA-ADMIN-OPERATOR-ACCESSGROUP", "access_groups"), ("RULE-ACCESS-ROLE-NAME", "access_roles"),
    ("RULE-ACCESS-", "access_rules"), ("RULE-OBJ-PRIVILEGE", "privileges"), ("DATA-ADMIN-WORKGROUP", "work_groups"),
    ("DATA-ADMIN-WORKBASKET", "workbaskets"), ("DATA-ADMIN-OPERATOR-ID", "operators"),
    ("DATA-APPLICATION-OAUTH2CLIENTREGISTRATION", "oauth_clients"), ("DATA-ADMIN-SECURITY-OAUTH2", "oauth_clients"),
    # Invocation sites: kept only when they reference an integration (see INVOCATION_ONLY).
    ("RULE-DECLARE-PAGES", "data_pages"), ("RULE-OBJ-ACTIVITY", "integration_activities"),
]
# Categories whose records are kept only when summarize() finds an integration in them; the rest are
# ordinary data pages / activities and would only add noise.
INVOCATION_ONLY = {"data_pages", "integration_activities"}
# Out-of-the-box Pega activities that send e-mail, and activity methods that call a connector rule.
EMAIL_ACTIVITIES = {"SENDSIMPLEEMAIL", "CORRNEW", "CORRQUICKSTREAM", "PXSENDEMAIL", "SENDEMAILNOTIFICATION",
                    "PXSENDNOTIFICATION", "PXSENDEMAILNOTIFICATION"}
CONNECT_METHOD_RE = re.compile(r"^Connect-(REST|SOAP|HTTP|JMS|MQ|File|Java|EJB|dotNet|CMIS|SAP|SAPJCo|JCA|Cassandra|HBase)\b",
                               re.I)
# Queue-For-Processing puts an item on a queue processor (Pega help: the method names the processor and, for a delayed
# processor, the date and time from which the item may be processed).
QUEUE_METHOD_RE = re.compile(r"^Queue-For-Processing\b", re.I)
# Connect-SQL rules have no Connect- method: the RDB- method named after the rule's tab runs them (Pega help: RDB-Open
# uses the Open tab, RDB-List the Browse tab, RDB-Save / RDB-Delete the Save / Delete tabs). RequestType is the
# rule's last key part (verified in the RDB-Open help).
RDB_METHOD_RE = re.compile(r"^RDB-(Open|List|Browse|Save|Delete)\b", re.I)


def category_of(cls):
    best = None
    for pre, cat in CATEGORY:
        if cls.upper().startswith(pre) and (best is None or len(pre) > len(best[0])):
            best = (pre, cat)
    return best[1] if best else None


def _methods_with_activity(P):
    return {m: P[k] for m in METHODS for k in ("py%sServiceActivity" % m,) if P.get(k)}


MAPPING_KEYS = ("pyMapFrom", "pyMapFromKey", "pyMapToKey")


def _pages(v):
    return [pg for pg in (v if isinstance(v, list) else [v]) if isinstance(pg, dict)]


def _methods_configured(P):
    """REST connector methods with a real request/response mapping (inferred). Unused methods keep default
    template pages that carry no mapping key, so a mapping key is what distinguishes a configured method."""
    found = []
    for m in METHODS:
        for suffix in ("RequestParameters", "RequestHeaders", "RequestData", "RequestDataList", "RequestQueryString",
                       "ResponseDataList", "ResponseHeaders"):
            if any(k in pg for pg in _pages(P.get("py" + m + suffix)) for k in MAPPING_KEYS):
                found.append(m)
                break
    return found


def _request_details(P, method):
    """Constant headers and parameter names configured for one REST connector method."""
    headers = {pg["pyParameterName"]: pg.get("pyMapFromKey", "") for pg in _pages(P.get("py%sRequestHeaders" % method))
               if pg.get("pyParameterName") and pg.get("pyMapFrom") == "Constant"}
    params = [pg["pyParameterName"] for suffix in ("RequestParameters", "RequestQueryString")
              for pg in _pages(P.get("py%s%s" % (method, suffix))) if pg.get("pyParameterName")]
    return headers, params


def _method_details(P, method):
    """Every mapping row of one REST connector method, as {name, from, key} / {name, to, key}. Rows without a
    mapping key are unused template pages and are skipped."""
    def rows(suffix, src="pyMapFrom", key="pyMapFromKey", label="from"):
        return [{"name": pg.get("pyParameterName"), label: pg.get(src), "key": pg.get(key)}
                for pg in _pages(P.get("py%s%s" % (method, suffix))) if pg.get(key)]
    d = {"headers": rows("RequestHeaders"),
         "query": rows("RequestParameters") + rows("RequestQueryString"),
         "body": rows("RequestDataList") + rows("RequestData"),
         "response": rows("ResponseDataList", "pyMapTo", "pyMapToKey", "to"),
         "response_headers": rows("ResponseHeaders", "pyMapTo", "pyMapToKey", "to")}
    return {k: v for k, v in d.items() if v}


def _embedded_url(P):
    """Endpoint of a REST connector that uses Pega's embedded URL (pyEmbeddedURL): a base URL (literal, or the name
    of an application setting) plus resource-path segments (constant, or mapped -> {name} placeholder).
    Returns {} when the rule does not use it."""
    e = P.get("pyEmbeddedURL") if isinstance(P.get("pyEmbeddedURL"), dict) else {}
    segs = _pages(e.get("pyResourcePathParameters"))
    if str(P.get("pyHasEmbedUrl")).lower() != "true" and not segs:
        return {}
    parts = []
    for pg in segs:
        if str(pg.get("pyMapFrom", "")).upper() == "CONSTANT" and pg.get("pyMapFromKey") not in (None, ""):
            parts.append(str(pg["pyMapFromKey"]).strip("/") + ("/" if str(pg["pyMapFromKey"]).endswith("/") else ""))
        elif pg.get("pyParameterName"):
            parts.append("{%s}" % pg["pyParameterName"])
    path = "/" + "/".join(p.rstrip("/") if i < len(parts) - 1 else p for i, p in enumerate(parts)) if parts else ""
    out = {"url_path": path or None, "base_url_selection": e.get("pyBaseURLSelectionType")}
    if str(e.get("pyBaseURLSelectionType", "")).upper() == "SETTING":
        out["base_url_setting"] = e.get("pyBaseURLSetting")
    else:
        base = e.get("pyBaseURL") or e.get("pyURL") or e.get("pyEndpointURL")
        if base:
            out["url"] = str(base).rstrip("/") + path
    return {k: v for k, v in out.items() if v not in (None, "")}


def _genai(P):
    """GenAI Connect settings. Pega 8.24 nests them under pyGenAIConfig / pyGenAIDef."""
    cfg = P.get("pyGenAIConfig") or {}
    mc = cfg.get("pyModelConfiguration") or P.get("pyModelConfiguration") or {}
    d = P.get("pyGenAIDef") or {}
    fields = [str(f.get("pyFieldName", "")).lstrip(".") for f in _pages(P.get("pyResponseFields")) if f.get("pyFieldName")]
    params = {i["pyName"]: i.get("pyValue") for i in _pages(mc.get("pyModelParameters")) if i.get("pyName")}
    return {"model_id": mc.get("pyModelId") or P.get("pyModelId"), "provider": mc.get("pyProvider") or P.get("pyProvider"),
            "model_name": mc.get("pyModelName"), "model_description": mc.get("pyDescription"),
            "model_parameters": params, "system_prompt": d.get("pySystemPrompt"),
            "customize_system_prompt": P.get("pyCustomizeSystemPrompt"), "user_prompt": d.get("pyUserPrompt"),
            "use_case": d.get("pyUseCase"), "response_fields": fields,
            "response_entity": P.get("pyExpectedResponseEntity"), "pii_masking": cfg.get("pyEnablePII")}


def _data_page_sources(P):
    """Integration sources of a data page (connector, or a load activity); [] when it only uses
    report definitions, data transforms or lookups."""
    out = []
    for src in _pages(P.get("pyDataSourceList")):
        kind = src.get("pyDeclarePagesDataSource")
        lap = src.get("pyLoadActivityParameters") or {}
        if kind == "Connector":
            out.append({"source": "Connector", "connector_type": src.get("pyConnectorList") or lap.get("pyConnectorList"),
                        "connector_class": src.get("pyConnectorClassName") or lap.get("pyConnectorClassName"),
                        "connector_name": src.get("pyConnectorName") or lap.get("pyConnectorName"),
                        "method": src.get("pyRESTMethod") or lap.get("pyRESTMethod"),
                        "request_data_transform": src.get("pyReqDataTransform") or lap.get("pyReqDataTransform"),
                        "response_data_transform": src.get("pyResDataTransform") or lap.get("pyResDataTransform"),
                        "simulated": src.get("pyIsSimulated"), "when": src.get("pySourceWhen")})
    return [{k: v for k, v in s.items() if v not in (None, "")} for s in out]


def _email_signals(P):
    """Why an activity sends e-mail itself (structural, not by name): it opens a Data-EmailAccount, creates a
    Data-Corr-Email page or streams an Email correspondence. [] when none."""
    sig = []
    for n, st in enumerate(_pages(P.get("pySteps")), 1):
        m = str(st.get("pyStepsActivityName") or "").strip()
        cp = st.get("pyStepsCallParams") if isinstance(st.get("pyStepsCallParams"), dict) else {}
        if m == "Obj-Open" and str(cp.get("OpenClass", "")).upper() == "DATA-EMAILACCOUNT":
            sig.append("step %d opens Data-EmailAccount" % n)
        elif m == "Page-New" and str(cp.get("NewClass", "")).upper().startswith("DATA-CORR-EMAIL"):
            sig.append("step %d creates %s" % (n, cp["NewClass"]))
        elif m == "Property-Set-Stream" and str(cp.get("StreamType", "")).upper() == "EMAIL":
            sig.append("step %d streams Email correspondence %s" % (n, cp.get("StreamName")))
    return sig


def _param_assignments(st):
    """Param.X = value pairs set by a Property-Set step."""
    out = {}
    for pg in _pages(st.get("pyParamArray")):
        name, value = str(pg.get("PropertiesName") or ""), pg.get("PropertiesValue")
        if name.startswith("Param.") and isinstance(value, str):
            out[name[6:]] = value
    return out


def _integration_calls(P, senders=EMAIL_ACTIVITIES):
    """Activity steps that send e-mail (call an out-of-the-box e-mail activity or an activity in `senders`) or call a
    connector rule. Parameters: explicit call parameters, plus the Param.X values set by earlier Property-Set steps
    when the step passes the current parameter page (pyPassCurrentParameterPage), as Pega does."""
    calls, pending = [], {}
    for n, st in enumerate(_pages(P.get("pySteps")), 1):
        m = str(st.get("pyStepsActivityName") or "").strip()
        if m == "Property-Set":
            pending.update(_param_assignments(st))
            continue
        target = m[5:].strip() if m.lower().startswith("call ") else m
        cp = st.get("pyStepsCallParams") if isinstance(st.get("pyStepsCallParams"), dict) else {}
        explicit = {k: v for k, v in cp.items() if isinstance(v, str) and not k.startswith(("px", "py", "pz"))}
        inherited = dict(pending) if str(st.get("pyPassCurrentParameterPage")).lower() == "true" else {}
        params = {**inherited, **explicit}
        if target.upper() in senders:
            call = {"step": n, "kind": "email", "activity": target, "params": params}
            if target.upper() not in EMAIL_ACTIVITIES:
                call["activity_source"] = "application activity that sends e-mail (see its email_sender signals)"
            if inherited:
                call["params_from_property_set"] = sorted(k for k in inherited if k not in explicit)
            calls.append(call)
        elif CONNECT_METHOD_RE.match(target):
            calls.append({"step": n, "kind": "connector", "method": target, "params": params,
                          "connector_name": cp.get("ServiceName") or cp.get("pyServiceName") or st.get("pyStepsStepPage")})
        elif QUEUE_METHOD_RE.match(target):
            # Queue-For-Processing: the queue processor is named by one of the parameters; which one is not documented in any
            # archive, so every parameter is kept and the mapper finds the one that names a queue processor of the archive
            calls.append({"step": n, "kind": "queue", "method": target, "params": params})
        elif RDB_METHOD_RE.match(target):
            calls.append({"step": n, "kind": "connector", "method": target, "params": params,
                          "connector_class": "RULE-CONNECT-SQL", "connector_name": cp.get("RequestType")})
    return calls


def summarize(cat, cls, P):
    g = P.get
    s = {}
    if cat == "job_schedulers":
        sp = g("pyRecurrencePattern") or {}
        st = str(sp.get("pyStartTime", ""))
        s = {"activity": g("pyActivityName"), "class": g("pyBaseClass"), "mode": g("pyMode"),
             "recurring_frequency": g("pyRecurringFrequency"), "node_association": g("pyApplicableTo"),
             "node_types": g("pyNodeTypesText"), "enabled": g("pyIsEnabled"),
             "start_time": "%s:%s" % (st[0:2], st[2:4]) if re.fullmatch(r"\d{6}", st) else None,
             "time_zone": sp.get("pyUseTimeZone"), "schedule_pattern": sp}
    elif cat == "queue_processors":
        # the concurrency check box is stored under a name this archive family does not document: take the property
        # whose name says so (None when the box was never ticked, Pega then stores nothing)
        conc = next((k for k in sorted(P) if re.search(r"concurr|optimi[sz]", k, re.I) and not k.endswith("Label")), None)
        s = {"activity": g("pyActivityName"), "class": g("pyBaseClass"), "processing_mode": g("pyProcessingMode"),
             "max_attempts": g("pyMaxAttempts"), "initial_interval": g("pyInitialInterval"),
             "interval_factor": g("pyIntervalFactor"), "max_threads": g("pyMaxThreads"), "node_types": g("pyNodeTypesText"),
             "enabled": g("pyIsEnabled"), "node_type_list": sorted((g("pyNodeTypes") or {}).keys()) if isinstance(g("pyNodeTypes"), dict) else [],
             "long_running_threshold_ms": g("pyLongRunningThreshold"),
             "interrupt_threshold_ms": g("pyLongRunningInterruptThreshold"),
             "max_ready_messages": g("pyMaxReadyToProcessStateMessages"),
             "delayed_property": g("pyIsDelayedProperty"), "optimize_concurrency": g(conc) if conc else None,
             "optimize_concurrency_property": conc, "purpose": g("pyPurpose")}
    elif cat == "slas":
        def dur(prefix):
            parts = []
            for unit, ab in (("Days", "d"), ("Hours", "h"), ("Minutes", "m"), ("Seconds", "s")):
                v = str(P.get("py%sDefault%s" % (prefix, unit), "0"))
                if v not in ("0", ""):
                    parts.append(v + ab)
            return " ".join(parts) or None

        def nz(k):
            return P.get(k) if P.get(k) not in (None, "0") else None
        s = {"goal": dur("Goal"), "deadline": dur("Deadline"), "passed_deadline": dur("Late"),
             "urgency_goal": nz("pyUrgencySLAGoal"), "urgency_deadline": nz("pyUrgencySLADeadline"),
             "urgency_on_assignment": nz("pyUrgencySLA"), "calculate_from": g("pyCalculateTimesFrom"),
             "max_late_events": g("pyMaxLateEvents"),
             "note": None if (dur("Goal") or dur("Deadline") or dur("Late")) else "no goal/deadline/late duration configured in this rule"}
    elif cat == "connectors":
        s = {"type": cls.split("-", 2)[-1], "class": g("pyClassName"),
             "url": g("pyResourcePath") or g("pyEndpointURL") or g("pyWSDLURL") or _embedded_url(P).get("url"),
             "base_url_setting": None if g("pyResourcePath") else _embedded_url(P).get("base_url_setting"),
             "url_path": None if g("pyResourcePath") else _embedded_url(P).get("url_path"),
             "auth_profile": g("pyAuthenticationProfile"), "auth_selection": g("pyAuthProfileSelectionType"),
             "use_authentication": g("pyUseAuthentication"), "timeout_ms": g("pyResponseTimeout"),
             "execution_mode": g("pyExecutionMode"), "ssl": g("pySSLProtocolVersion"), "model_id": g("pyModelId"),
             "provider": g("pyProvider"), "handler_flow": g("pyHandlerFlow")}
        mc = _methods_configured(P)
        if mc:
            s["methods_configured"] = mc
            s["methods_note"] = "inferred: methods whose request/response pages carry a mapping (unused methods keep empty templates)"
            hdrs, prm = _request_details(P, mc[0])
            if hdrs:
                s["request_headers"] = hdrs
            if prm:
                s["request_parameters"] = prm
        mp = g("pyModelConfiguration") or {}
        params = {}
        for item in (mp.get("pyModelParameters") or []):
            if isinstance(item, dict) and item.get("pyName"):
                params[item["pyName"]] = item.get("pyValue")
        if params:
            s["model_parameters"] = params
        if mc:
            s["method_details"] = {m: _method_details(P, m) for m in mc}
        s.update({"service_name": g("pyServiceName"), "follow_redirects": g("pyFollowRedirects"),
                  "use_proxy": g("pyUseProxy"), "status_value_property": g("pyStatusValProperty"),
                  "status_message_property": g("pyStatusMsgProperty")})
        if g("pyGenAIConfig") or g("pyGenAIDef"):
            ga = {k: v for k, v in _genai(P).items() if v not in (None, "", [], {})}
            for k in ("model_id", "provider", "model_parameters"):  # keep the original key names filled
                if ga.get(k) and not s.get(k):
                    s[k] = ga[k]
            s["genai"] = ga
    elif cat == "data_pages":
        srcs = _data_page_sources(P)
        if srcs:
            s = {"sources": srcs, "structure": next((x.get("pyStructure") for x in _pages(g("pyDataSourceList"))), None),
                 "scope": g("pyDataPageScope") or g("pyScope"), "mode": g("pyType"), "refresh": g("pyRefreshStrategy")}
    elif cat == "integration_activities":
        calls, sig = _integration_calls(P), _email_signals(P)
        if calls or sig:
            s = {"class": g("pyClassName"), "calls": calls}
            if sig:
                s["email_sender"] = sig
    elif cat == "notifications":
        ch = g("pyChannelsList") or {}
        s = {"subject": g("pyNotificationSubject"), "message": g("pyMessage"), "message_type": g("pyMessageType"),
             "show_in_user_preference": g("pyShowInUserPreference"),
             "channels": {k: {x: v.get(x) for x in ("pyEnableChannel", "pyCorrespondence", "pySubject", "pyPushMessage")
                              if v.get(x)} for k, v in ch.items() if isinstance(v, dict)}}
        for k, v in ch.items():  # pyDefaultUserPreference.pyFrequency, e.g. INSTANT
            pref = v.get("pyDefaultUserPreference") if isinstance(v, dict) else None
            if isinstance(pref, dict) and pref.get("pyFrequency") and k in s["channels"]:
                s["channels"][k]["default_frequency"] = pref["pyFrequency"]
    elif cat == "services":
        acts = _methods_with_activity(P)
        declared = [k for k in (g("pyRESTMethods") or {}) if k in METHODS]
        s = {"type": cls.split("-", 2)[-1], "package": g("pyCusPackage"), "class": g("pyCusClass"),
             "uri": g("pyResourcePath"), "primary_page_class": g("pyPrimaryPageClass"),
             "execution_mode": g("pyExecutionMode"), "service_method": g("pyMethod"),
             "activity": g("pyActivityName") or g("pyActivity") or (next(iter(acts.values())) if acts else None)}
        if acts:
            s["methods"] = sorted(acts)
            s["service_activities"] = acts
            s["methods_note"] = "inferred from methods that have a service activity"
        if declared:
            s["methods_declared"] = declared
            s["methods_declared_note"] = "every REST method page present in the rule, enabled or not"
    elif cat == "service_packages":
        s = {"type": g("pyServiceType"), "authentication": g("pyAuthenticationType"),
             "requires_authentication": g("pyRequiresAuthentication"), "access_group": g("pyAccessGroup"),
             "processing_mode": g("pyProcessingMode"),
             "pool": {k: P[k] for k in ("pyPoolMaxActive", "pyPoolMaxIdle", "pyPoolMaxWait") if k in P}}
    elif cat == "listeners":
        s = {"type": g("pyListenerType"), "folder": g("pyFolderName"), "account_name": g("pyAccountName"),
             "account_type": g("pyAccountType"), "service_package": g("pyServicePackage"),
             "service_class": g("pyServiceClass"), "service_method": g("pyMethod"), "threads": g("pyConcurrentThreads"),
             "max_messages": g("pyMaxMessage"), "max_processing_time": g("pyMaxProcessingTime"),
             "startup": g("pyStartupOption"), "blocked": g("pyBlocked")}
    elif cat in ("correspondence", "correspondence_fragments"):
        html = str(g("pySourceStream") or "")
        text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html)).strip()
        refs = sorted(set(re.findall(r"name=[\"'](\.[A-Za-z0-9_.]+)[\"']", html)))
        s = {"type": g("pyCorrType"), "stream_name": g("pyStreamName"), "body_preview": text[:600],
             "body_chars": len(text), "referenced_properties": refs}
    elif cat == "email_accounts":
        s = {"provider": g("pyEmailProvider") or g("pyProvider"), "address": g("pyEmailAddress"),
             "send": {"protocol": g("pySenderProtocol"), "host": g("pyHost"), "port": g("pySMTPPort") or g("pyPort"),
                      "user": g("pySMTPUserName"), "transport": g("pyTransportMode")},
             "receive": {"protocol": g("pyReceiverProtocol"), "host": g("pyReceiverHost"), "port": g("pyReceiverPort"),
                         "user": g("pyReceiverUserID"), "ssl": g("pyReceiverUseSSL")},
             "account_type": g("pyAccountType"), "account_name": g("pyAccountName")}
    elif cat == "access_groups":
        roles, note = as_list(g("pyUserRoles"))
        portals = [p.get("pyPortalLayout") or p.get("pyPortal") or p.get("pyCategory") for p in (g("pyUserPortals") or [])
                   if isinstance(p, dict)]
        s = {"roles": roles, "roles_note": note, "managed_role": g("pyUserRoleManagedFromAppStudio"),
             "application": g("pyDefaultAppName"), "app_version": g("pyDefaultAppVersion"), "portal": g("pyPortal"),
             "portal_layout": g("pyPortalLayout"), "portals": [x for x in portals if x],
             "work_pools": as_list(g("pyUserWorkPools"))[0], "ruleset": g("pyDevelopRuleSet"),
             "rule_security_mode": g("pyRuleSecurityMode"), "access_group": g("pyAccessGroup"), "category": g("pyCategory")}
    elif cat == "access_roles":
        s = {"role": g("pyAccessRole"), "description": g("pyDescription"),
             "dependent_roles": g("pyDependentRoles")}
    elif cat == "work_groups":
        s = {"manager": g("pyManager"), "workbasket": g("pyWorkBasket"), "default_workbasket": g("pyDefaultWorkBasket"),
             "name": g("pyWorkGroupName")}
    elif cat == "workbaskets":
        s = {"work_group": g("pyWorkGroup"), "label": g("pyLabel")}
    elif cat == "operators":
        s = {"name": g("pyUserName"), "access_group": g("pyAccessGroup"), "work_group": g("pyWorkGroup"),
             "additional_access_groups": as_list(g("pyAccessGroupsAdditional"))[0], "email": g("pyEmailAddress"),
             "active": g("pyOperatorActive")}
    elif cat == "oauth_clients":
        s = {"client_type": g("pyOAuth2ClientType"), "client_id": g("pyClientID"), "application": g("pyApplication"),
             "redirect_uris": g("pyRedirectURI") or g("pyValue"), "token_lifetime": g("pyTokenLifetime"),
             "profile": g("pyProfileName")}
    return {k: v for k, v in s.items() if v not in (None, "", [], {})}


# --------------------------------------------------------------------------------------
# 4. Generator specs (inputs for the four domain skills)
# --------------------------------------------------------------------------------------
def scheduler_spec(name, s):
    """Map a decoded job-scheduler summary to schedule_to_camunda.py arguments (never guessed)."""
    mode = (s.get("mode") or s.get("recurring_frequency") or "").lower()
    pat = s.get("schedule_pattern", {})
    spec = {"name": name, "activity": s.get("activity"), "args": {}, "unresolved": []}
    a = spec["args"]
    a["time_zone"] = s.get("time_zone")
    assoc = (s.get("node_association") or "").lower()
    a["run_on"] = "all-nodes" if "all" in assoc else "one-node"
    t = s.get("start_time")
    if str(s.get("enabled", "")).lower() == "false":
        spec["unresolved"].append("The Pega job scheduler is disabled (enabled=false): confirm it should be migrated.")
    if "multiple" in mode:
        spec["unresolved"].append("Multiple-times-a-day run times are not mapped: read them from schedule_pattern or the rule form.")
        a["kind"] = "multi-daily"
    elif "daily" in mode:
        n = str(pat.get("pyDailyInterval", "1"))
        if n in ("1", ""):
            a["kind"] = "daily"
        else:
            a["kind"], a["every"] = "interval", "%sd" % n
        if t:
            a["time"] = t
    elif "week" in mode:
        a["kind"] = "weekly"
        days = [d.upper()[:3] for d in ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
                if str(pat.get("py" + d, "")).lower() == "true"]
        if days:
            a["days"] = ",".join(days)
        else:
            spec["unresolved"].append("Selected weekdays not found in schedule_pattern: read them from the rule form.")
        if t:
            a["time"] = t
    elif "month" in mode:
        a["kind"] = "monthly"
        spec["unresolved"].append("Day of month not mapped: inspect schedule_pattern (pyMonthly*) and the rule form.")
        if t:
            a["time"] = t
    elif "year" in mode:
        a["kind"] = "yearly"
        spec["unresolved"].append("Month/day not mapped: inspect schedule_pattern (pyYearly*) and the rule form.")
        if t:
            a["time"] = t
    else:
        spec["unresolved"].append("Unrecognised recurrence mode '%s'." % mode)
    spec["args"] = {k: v for k, v in a.items() if v}
    return spec


def build_specs(cats):
    sched = [scheduler_spec(i["name"], i["summary"]) for i in cats.get("job_schedulers", [])]
    # REST method as declared by the data page that calls the connector (authoritative, unlike the inference)
    dp_method = {}
    for i in cats.get("data_pages", []):
        for src in i["summary"].get("sources", []):
            if src.get("method") and src.get("connector_name"):
                key = ((src.get("connector_class") or "").upper(), src["connector_name"].upper())
                dp_method.setdefault(key, set()).add(src["method"].upper())
    conns = []
    for i in cats.get("connectors", []):
        s = i["summary"]
        typ = (s.get("type") or "other").lower()
        typ = {"generativeai": "genai"}.get(typ, typ)
        auth = "none"
        if s.get("auth_profile") or str(s.get("use_authentication")).lower() == "true":
            auth = "oauth2" if "oauth" in (s.get("auth_profile") or "").lower() else "bearer"
        mc = s.get("methods_configured") or []
        declared = sorted(dp_method.get(((s.get("class") or "").upper(), i["name"].split(" ")[-1].upper()), ()))
        if declared:
            mc = declared + [m for m in mc if m not in declared]
        spec = {"type": typ, "name": i["name"].split(" ")[-1], "url": s.get("url") or "TODO-url", "auth": auth,
                "method": mc[0] if mc else "GET"}
        if s.get("timeout_ms"):
            try:
                spec["timeout_seconds"] = max(1, int(s["timeout_ms"]) // 1000)
            except ValueError:
                pass
        if s.get("request_headers"):
            spec["headers"] = s["request_headers"]
        notes = []
        if s.get("request_parameters"):
            notes.append("query/request parameters mapped in Pega: %s" % ", ".join(s["request_parameters"]))
        if len(mc) > 1:
            notes.append("several methods carry configuration: %s; one task per method is needed" % ",".join(mc))
        if declared:
            notes.append("HTTP method %s taken from the data page that calls this connector" % ",".join(declared))
        elif not mc:
            notes.append("HTTP method not found in the rule: defaulted to GET, confirm on the rule form")
        notes.append("authentication type is not in the exported rule (profile %r is a separate data instance): confirm it"
                     % s.get("auth_profile"))
        spec["_source"] = {"pega_key": i["key"], "auth_profile": s.get("auth_profile"), "notes": notes}
        conns.append(spec)
    for i in cats.get("email_accounts", []):
        conns.append({"type": "email", "name": i["name"], "_source": {"pega_key": i["key"], "settings": i["summary"]}})
    svcs = []
    for i in cats.get("services", []):
        s = i["summary"]
        typ = (s.get("type") or "other").lower()
        notes = ["package authentication type: confirm on the service package"]
        methods = s.get("methods") or []
        if not methods:
            methods = ["POST"]
            notes.append("HTTP methods not found in the rule: defaulted to POST, confirm on the rule form")
        svcs.append({"type": typ, "name": i["name"].split(" ")[-1], "uri": "/" + (s.get("uri") or "").lstrip("/"),
                     "package": s.get("package"), "auth": "none", "methods": methods, "activity": s.get("activity"),
                     "_source": {"pega_key": i["key"], "notes": notes}})
    access = {"accessGroups": [], "roles": []}
    for i in cats.get("access_groups", []):
        s = i["summary"]
        grp = {"name": i["name"], "roles": s.get("roles", []), "workGroups": []}
        if s.get("roles_note"):
            grp["rolesNote"] = s["roles_note"]
        if s.get("managed_role"):
            grp["managedRole"] = s["managed_role"]
        access["accessGroups"].append(grp)
    for i in cats.get("access_roles", []):
        access["roles"].append({"name": i["name"]})
    return {"schedulers.json": sched, "connectors.json": conns, "services.json": svcs, "access.json": access}


# --------------------------------------------------------------------------------------
# 5. Driver
# --------------------------------------------------------------------------------------
def sv(rec, name):
    v = rec.find(name)
    return v if isinstance(v, str) else ""


def run(path, scope, mask, debug_class=None, own=None):
    cats = defaultdict(list)
    deferred = []  # activities, resolved after every record is read
    report = {"decoder": "pega_zip_parser.Record (strict structural verification)", "files": {}, "failures": [],
              "warnings": [], "contents_check": {}}
    selected = decoded = 0
    found = False
    for jar_name, zf in iter_rules_jars(path):
        bins = sorted(n for n in zf.namelist() if re.fullmatch(r"instances_\d+\.bin", n))
        if not bins:
            continue
        found = True
        expected = read_contents(zf)
        seen = set()
        for b in bins:
            d = zf.read(b)
            info = report["files"].setdefault(b, {"records": 0, "decoded": 0, "failed": 0})
            try:
                recs = list(epr.iter_records(d))
            except epr.FormatError as e:
                report["failures"].append({"file": b, "error": "file framing: %s" % e})
                info["failed"] += 1
                continue
            info["records"] = len(recs)
            for recno, (rs, rlen) in enumerate(recs):
                try:
                    rec = epr.Record(d, rs, rlen, b, recno)
                except epr.FormatError as e:
                    info["failed"] += 1
                    report["failures"].append({"file": b, "record": recno, "error": str(e)})
                    continue
                info["decoded"] += 1
                decoded += 1
                cls = sv(rec, "pxObjClass")
                key = sv(rec, "pzInsKey") or sv(rec, "pxInsName")
                seen.add((b, key))
                if cls.lower().startswith("history-"):
                    continue
                cat = category_of(cls)
                if debug_class:
                    if cls.upper() != debug_class.upper():
                        continue
                elif cat is None:
                    continue
                rs_name = expected.get((b, key), "") or sv(rec, "pyRuleSet") or sv(rec, "pyRuleSetName")
                if scope is not None and rs_name not in scope:
                    continue
                if own and cat == "workbaskets" and rs_name not in own:
                    continue  # framework workbaskets are noise unless asked for with --rulesets
                P = nodes_to_json(rec.root, rec.S, mask, rec.stale_counts)
                summ = summarize(cat, cls, P) if cat else {}
                if cat == "integration_activities" and not debug_class:
                    # decided after all records are read: a call to an e-mail-sending activity defined elsewhere in
                    # the archive is only recognisable once every activity has been seen
                    deferred.append((key, cls, rs_name, P))
                    continue
                if cat in INVOCATION_ONLY and not summ and not debug_class:
                    continue  # a data page that calls no integration
                selected += 1
                name = key.split(" ", 1)[1] if " " in key else key
                name = re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", name)
                if mask:
                    key, name = _mask(key), _mask(name)
                    summ = _mask(summ)
                cats[cat or "other"].append({"key": key, "class": cls.upper(), "name": name, "ruleset": rs_name,
                                             "summary": summ, "properties": P})
        missing = sorted(set(expected) - seen)
        extra = sorted(seen - set(expected))
        report["contents_check"][jar_name] = {"expected": len(expected), "decoded_keys": len(seen),
                                              "missing": len(missing), "extra": len(extra),
                                              "missing_examples": [list(x) for x in missing[:3]]}
    if not found:
        return None, report
    # Activities: e-mail senders defined in this archive (by behaviour) extend the out-of-the-box list.
    senders = set(EMAIL_ACTIVITIES) | {re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", k).split(" ")[-1].upper()
                                      for k, _, _, P in deferred if _email_signals(P)}
    for key, cls, rs_name, P in deferred:
        calls, sig = _integration_calls(P, senders), _email_signals(P)
        if not calls and not sig:
            continue
        summ = {"class": P.get("pyClassName"), "calls": calls}
        if sig:
            summ["email_sender"] = sig
        selected += 1
        name = re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", key.split(" ", 1)[1] if " " in key else key)
        if mask:
            key, name, summ = _mask(key), _mask(name), _mask(summ)
        cats["integration_activities"].append({"key": key, "class": cls.upper(), "name": name, "ruleset": rs_name,
                                               "summary": summ, "properties": P})
    report["totals"] = {"records_decoded": decoded, "selected_records": selected,
                        "failed": sum(f["failed"] for f in report["files"].values()),
                        "per_category": {k: len(v) for k, v in sorted(cats.items())}}
    return cats, report


def _default_scope(path):
    """(scope, own_rulesets) from the application record's pyRuleSetList; (None, None) = all."""
    try:
        for _, zf in iter_rules_jars(path):
            for m in zf.namelist():
                if m.startswith("META-INF/applications/") and m.endswith(".json"):
                    a = json.loads(zf.read(m).decode("utf-8", "replace"))
                    scope = {x.split(":")[0] for x in a.get("pyRuleSetList", []) if x}
                    own = {a.get("pyRuleSet"), (a.get("pyRuleSet") or "") + "Int"}
                    if scope:
                        return scope, own
    except (zipfile.BadZipFile, ValueError, KeyError):
        pass
    return None, None


def parse_main(argv=None):
    ap = argparse.ArgumentParser(description=_PARSE_DOC.split("\n\n")[0], epilog=_PARSE_DOC.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", help="RAP .zip, *_rules.jar, or extracted folder")
    ap.add_argument("--out-dir", required=True, help="output directory (created if missing)")
    ap.add_argument("--rulesets", default=None,
                    help="'all' or comma list. Default: every ruleset of the archive's application record "
                         "(framework workbaskets excluded); falls back to all")
    ap.add_argument("--mask-emails", action="store_true", help="mask e-mail addresses in outputs (a***@host)")
    ap.add_argument("--strict", action="store_true", help="exit 4 if any record fails to decode")
    ap.add_argument("--debug-class", help="decode every record of this Pega class (e.g. Rule-Connect-REST)")
    args = ap.parse_args(argv)
    if not os.path.exists(args.input):
        eprint("error: input not found: %s" % args.input)
        return 2

    scope, own = None, None
    if args.rulesets and args.rulesets != "all":
        scope = {s.strip() for s in args.rulesets.split(",") if s.strip()}
    elif not args.rulesets:
        scope, own = _default_scope(args.input)
    try:
        cats, report = run(args.input, scope, args.mask_emails, args.debug_class, own)
    except zipfile.BadZipFile:
        eprint("error: not a valid zip/jar. Pass the RAP .zip, a *_rules.jar, or an extracted folder.")
        return 2
    if cats is None:
        eprint("error: no rules jar with instances_*.bin found. Is this a Pega RAP export?")
        return 3

    os.makedirs(os.path.join(args.out_dir, "specs"), exist_ok=True)
    out = {"schema": "pega-integration-extract/2", "scope_rulesets": sorted(scope) if scope else "all",
           "categories": {k: v for k, v in sorted(cats.items())}}
    with open(os.path.join(args.out_dir, "integration-extract.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    details = {}
    for items in cats.values():
        for it in items:
            if it["summary"]:
                details["%s %s" % (it["class"], it["name"])] = it["summary"]
    with open(os.path.join(args.out_dir, "details.json"), "w", encoding="utf-8") as f:
        json.dump(details, f, indent=2, ensure_ascii=False)
    for fn, content in build_specs(cats).items():
        with open(os.path.join(args.out_dir, "specs", fn), "w", encoding="utf-8") as f:
            json.dump(content, f, indent=2, ensure_ascii=False)
    with open(os.path.join(args.out_dir, "parse-report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    t = report["totals"]
    eprint("decoded %d records (%d failed); selected %d: %s" % (
        t["records_decoded"], t["failed"], t["selected_records"],
        ", ".join("%s=%d" % kv for kv in t["per_category"].items())))
    bad = {j: c for j, c in report["contents_check"].items() if c["missing"] or c["extra"]}
    if bad and not t["failed"]:  # with decode failures the missing keys are a consequence, not a second problem
        eprint("error: decoded records disagree with contents.txt (see parse-report.json): %s" % json.dumps(bad)[:300])
        return 5
    if t["failed"]:
        eprint("warning: %d record(s) failed to decode (their keys are therefore missing from the contents.txt check); "
               "see parse-report.json" % t["failed"])
    for w in report["warnings"]:
        eprint("warning: " + w)
    return 4 if (args.strict and t["failed"]) else 0


COMMANDS = {"extract": extract_main, "parse": parse_main}


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] in ("-h", "--help") or argv[0] not in COMMANDS:
        print(__doc__)
        return 0 if argv and argv[0] in ("-h", "--help") else 2
    return COMMANDS[argv[0]](argv[1:])


if __name__ == "__main__":
    sys.exit(main())
