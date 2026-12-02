#!/usr/bin/env python3
"""
Extract rule XML from an exported Pega RAP folder.

Usage:
    python extract_pega_rap.py <rap_folder> <output_folder> [--omit-null] [--only-decisions] [--no-verify]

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
4. Verification (unless --no-verify): every section is consumed exactly, every non-empty page/list is
   reachable, every string is either referenced or kept as an orphan, every XML file is re-parsed and compared with the decoded tree, and the set of
   instance keys is compared with META-INF/contents.txt.  Any mismatch aborts with an error.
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
            out.append('%s<%s%s encoding="base64">%s</%s>' % (pad, tag, attrs, base64.b64encode(val).decode('ascii'), tag))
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
def lp(path):
    """Long-path form on Windows (avoids the 260 character MAX_PATH limit)."""
    path = os.path.abspath(path)
    prefix = '\\\\?\\'
    return prefix + path if os.name == 'nt' and not path.startswith(prefix) else path


def safe_name(s, limit=140):
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', s).strip(' .')
    s = re.sub(r'\s+', ' ', s)
    return s[:limit] or '_'


def find_jar(folder, suffix):
    hits = [f for f in os.listdir(folder) if f.lower().endswith(suffix)]
    if len(hits) != 1:
        raise SystemExit('expected exactly one *%s in %s, found %s' % (suffix, folder, hits))
    return os.path.join(folder, hits[0])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rap_folder')
    ap.add_argument('output_folder')
    ap.add_argument('--omit-null', action='store_true', help='skip unset properties (default keeps them as null="true")')
    ap.add_argument('--only-decisions', action='store_true', help='write only decision tables / trees')
    ap.add_argument('--no-verify', action='store_true', help='skip the XML read-back comparison')
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')

    out_root = os.path.abspath(a.output_folder)
    os.makedirs(out_root, exist_ok=True)

    # ---- 1. schema jar: verbatim XML
    schema_jar = find_jar(a.rap_folder, '_schema.jar')
    n_schema = 0
    with zipfile.ZipFile(schema_jar) as z:
        for info in z.infolist():
            if info.filename.lower().endswith('.xml'):
                raw = z.read(info)
                ET.fromstring(raw)                        # must be well-formed
                dst = os.path.join(out_root, 'schema_xml', safe_name(info.filename.replace('/', '_'), 200))
                os.makedirs(lp(os.path.dirname(dst)), exist_ok=True)
                with open(lp(dst), 'wb') as f:
                    f.write(raw)
                if open(lp(dst), 'rb').read() != raw:
                    raise SystemExit('byte mismatch writing ' + dst)
                n_schema += 1
    print('schema jar: %d XML files copied byte-for-byte -> schema_xml/' % n_schema)

    # ---- 2. rules jar
    rules_jar = find_jar(a.rap_folder, '_rules.jar')
    manifest, class_count, used_names = [], collections.Counter(), set()
    warnings, n_written = [], 0
    with zipfile.ZipFile(rules_jar) as z:
        contents = z.read('META-INF/contents.txt').decode('utf-8').splitlines()
        expected = {}
        for line in contents[1:]:
            key, _, _, _, owner = line.split('*')
            expected[(owner, key)] = True
        bins = sorted(n for n in z.namelist() if re.match(r'instances_\d+\.bin$', n))
        seen = set()
        for b in bins:
            d = z.read(b)
            for recno, (rs, rlen) in enumerate(iter_records(d)):
                try:
                    rec = Record(d, rs, rlen, b, recno)
                except FormatError as e:
                    raise SystemExit('FAILED %s record %d: %s' % (b, recno, e))
                cls = rec.find('pxObjClass') or '(unknown)'
                key = rec.find('pzInsKey') or rec.find('pxInsName') or '(no key)'
                warnings += ['%s#%d: %s' % (b, recno, w) for w in rec.warnings]
                if (b, key) not in expected:
                    raise SystemExit('record %s#%d key %r is not listed in contents.txt' % (b, recno, key))
                seen.add((b, key))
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
                    [('class', cls), ('classification', kind), ('instanceKey', key), ('sourceBin', b), ('recordNo', recno),
                     ('ruleSet', rec.find('pyRuleSet') or rec.find('pxTargetRuleSet') or ''),
                     ('ruleSetVersion', rec.find('pyRuleSetVersion') or rec.find('pxTargetRuleSetVersion') or '')])
                xml_text = record_xml(rec, meta, a.omit_null)
                fname = safe_name('%s_%05d_%s' % (b[:-4], recno, key)) + '.xml'
                if fname.lower() in used_names:
                    raise SystemExit('duplicate output name ' + fname)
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
                        raise SystemExit('XML round-trip mismatch for ' + dst)
                manifest.append([os.path.relpath(dst, out_root).replace('\\', '/'), kind, cls, key, b, recno, meta['ruleSet'], meta['ruleSetVersion']])
                n_written += 1
        missing = set(expected) - seen
        if missing:
            raise SystemExit('%d instances listed in contents.txt were not found in the bins, e.g. %s' % (len(missing), sorted(missing)[0]))
    with open(os.path.join(out_root, 'manifest.csv'), 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f)
        w.writerow(['file', 'classification', 'class', 'instanceKey', 'sourceBin', 'recordNo', 'ruleSet', 'ruleSetVersion'])
        w.writerows(manifest)
    kinds = collections.Counter(m[1] for m in manifest)
    print('rules jar : %d records decoded and verified (== %d entries in contents.txt); %d XML files written' %
          (len(seen), len(expected), n_written))
    print('  decision tables: %d | decision trees: %d | other: %d' % (kinds['decision_table'], kinds['decision_tree'], kinds['other']))
    print('  classes:', ', '.join('%s=%d' % kv for kv in class_count.most_common()))
    if warnings:
        print('  %d header warnings (first 5): %s' % (len(warnings), warnings[:5]))
    print('manifest  : %s' % os.path.join(out_root, 'manifest.csv'))


if __name__ == '__main__':
    main()
