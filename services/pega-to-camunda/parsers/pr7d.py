"""Structural decoder for Pega PR7d instance files (``instances_NNNNN.bin`` inside ``*_rules.jar``).

This is the library form of ``pega_zip_parser.py``. Instead of scraping UTF-16 text, it follows the real binary layout
(all integers big-endian):

  file   : u32 0 | u32 end_of_records | { u32 record_len | record }* | java-serialized trailer
  record : "PR7d" | u32 nsections | nsections * (char tag, u32 offset) | sections P, S, L, M, H
           (offsets are relative to the start of "PR7d"; every section starts with its own u32 length)
  S      : u32 len | u32 count | entries.  entry = u32 n | u32 hash | n bytes UTF-16BE      (string)
                                           or      u32 -(4+4k) | u32 k | k * u32              (value array / opaque blob)
           entries are addressed by (position - 8) relative to the start of S.
  P      : u32 len | u8 flag | u32 N | N * u32 page_offset | pages
           page = ('Y'|'N') 0x00 | header(16: hash, count, reference, x) | count * entry(16: hash, name, value, type)
  L      : u32 len | u32 nlists | nlists * u32 offset | lists.  list = u32 n | n * u32 page_index
  type   : "@Z:" + mode + ...   s scalar, l value list, g value group (page), L page list, G page group, S page

Version tolerance
-----------------
The framing above is what Pega 8.8 through Infinity '26 exports are expected to share, but only some of those lines have been
checked against a real export. So nothing outside the rule *content* is allowed to abort a decode:

* Anything that can differ between releases without losing content (an extra or missing section, a non-empty M section, section
  sizes that are not contiguous, an unknown page flag, an unknown type descriptor, a page reached twice, unreachable pages) is
  **kept and reported** as a warning with a short code.
* Anything that makes the content itself unreadable (bad magic, a string table that is not consumed exactly, an overrunning page)
  fails **that record only**; the rest of the file still decodes and the failure is listed.
* A file whose framing is unusable reports ``framing_error`` so the caller can fall back to another decoder.

``BinDecode.fingerprint()`` summarises which layout variants a file used. Compare fingerprints across exports to see what a new
Pega release changed, instead of discovering it as silently missing data.
"""
from __future__ import annotations

import re
import struct
from collections import Counter
from dataclasses import dataclass, field

from parsers import java_serial

NULL = 0xFFFFFFFF          # property value not set
EMPTY_WORD = 0xFFFFFFFE    # property present but empty
MAGIC = b"PR7d"
MAX_DEPTH = 200
MAX_SLACK = 16

# type-descriptor mode -> node kind
_MODE_KIND = {"s": "s", "?": "s", "u": "s", "J": "s", "l": "l", "L": "L", "g": "P", "G": "P", "S": "P"}
_TYPE_RE = re.compile(r"^@Z:(.)")


class _Empty:
    def __repr__(self) -> str:
        return "EMPTY"


EMPTY = _Empty()


class Blob(bytes):
    """Opaque binary value (java-serialized object and the like)."""


class JavaBlob(Blob):
    """A binary value that is a Java-serialized object and was decoded; ``decoded`` is its content, the bytes stay available."""
    decoded: object = None


class ValueList(list):
    """A value list. ``slack`` holds words stored after the declared item count (allocated but unused capacity):
    a string, ``None`` (unset) or the raw word when it is not the address of a string."""

    def __init__(self, items=(), slack=()):
        super().__init__(items)
        self.slack = list(slack)

    def __eq__(self, other):
        return list.__eq__(self, other) and getattr(other, "slack", []) == self.slack

    __hash__ = None


def classify_blob(raw: bytes) -> Blob:
    """``JavaBlob`` when the bytes are a Java serialization stream this reader fully understands, else a plain ``Blob``."""
    raw = bytes(raw)
    if raw[:4] == java_serial.MAGIC:
        try:
            value = java_serial.decode(raw)
        except (java_serial.JavaSerialError, RecursionError):
            return Blob(raw)
        blob = JavaBlob(raw)
        blob.decoded = value
        return blob
    return Blob(raw)


class Pr7dError(Exception):
    """One record's content cannot be read."""


class FramingError(Pr7dError):
    """The file's record framing cannot be read."""


def u32(data: bytes, offset: int) -> int:
    if offset < 0 or offset + 4 > len(data):
        raise Pr7dError(f"read past end at {offset}")
    return struct.unpack_from(">I", data, offset)[0]


def iter_records(data: bytes):
    """Yield ``(record_start, record_len)`` for each record. Raises FramingError when the file framing is unusable.

    ``record_start`` points at the ``PR7d`` magic; the record's length word is the 4 bytes before it.
    """
    try:
        if len(data) < 8 or u32(data, 0) != 0:
            raise FramingError("unexpected file header")
        end = u32(data, 4)
        if end > len(data) or end < 8:
            raise FramingError("end-of-records offset is outside the file")
        pos = 8
        while pos < end:
            size = u32(data, pos)
            if size <= 0 or pos + 4 + size > end:
                raise FramingError(f"record at {pos} overruns the records area")
            yield pos + 4, size
            pos += 4 + size
    except FramingError:
        raise
    except Pr7dError as exc:
        raise FramingError(str(exc)) from exc


class Record:
    """One decoded record: a tree of nodes plus the bookkeeping used for reporting.

    A node is ``(kind, name, type_descriptor, value)`` with kind ``s`` scalar, ``l`` value list, ``L`` page list, ``P`` page
    and ``R`` page reference; value is ``None`` (unset), ``EMPTY``, ``Blob``, ``str``, ``list`` or a nested node list.
    """

    def __init__(self, data: bytes, start: int, size: int, bin_name: str = "", recno: int = 0):
        self.bin_name, self.recno = bin_name, recno
        self.offset, self.size = start - 4, size          # offset of the record's length word
        self.warnings: list[str] = []
        self.section_tags = ""
        self.m_raw = b""
        end = start + size
        if data[start:start + 4] != MAGIC:
            raise Pr7dError(f"bad record magic {data[start:start + 4]!r}")
        count = u32(data, start + 4)
        if not 0 < count <= 32:
            raise Pr7dError(f"implausible section count {count}")
        secs: dict[str, int] = {}
        pos = start + 8
        for _ in range(count):
            if pos + 5 > end:
                raise Pr7dError("section table overruns the record")
            tag = chr(data[pos])
            secs[tag] = start + u32(data, pos + 1)
            pos += 5
        self.section_tags = "".join(sorted(secs))
        for needed in "PSL":
            if needed not in secs:
                raise Pr7dError(f"record has no {needed} section")
        for tag, addr in secs.items():
            if not start < addr < end:
                raise Pr7dError(f"section {tag} starts outside the record")
        known = set("PSLMH")
        if set(secs) != known:
            self._warn("section-set", f"sections are {self.section_tags!r}, expected 'HLMPS'")
        sizes = {tag: u32(data, addr) for tag, addr in secs.items()}
        ordered = sorted(secs, key=secs.get)
        if secs[ordered[0]] != pos:
            self._warn("section-start", "first section does not follow the section table")
        for a, b in zip(ordered, ordered[1:]):
            if secs[a] + sizes[a] != secs[b]:
                self._warn("section-gap", f"section {a} is not contiguous with {b}")
        last = ordered[-1]
        if secs[last] + sizes[last] > end:
            self._warn("section-overrun", f"section {last} overruns the record")
        # Bytes after the last section are lookup/index tables, not rule content.
        self.tail_len = max(0, end - (secs[last] + sizes[last]))
        self._read_strings(data, secs["S"])
        self._read_lists(data, secs["L"])
        if "M" in secs:
            self._read_m(data, secs["M"], sizes["M"])
        self._read_pages(data, secs["P"])
        self._build()

    # -- warnings
    def _warn(self, code: str, text: str) -> None:
        self.warnings.append(f"{code}: {text}")

    # -- S : strings
    def _read_strings(self, d: bytes, S: int) -> None:
        total, cnt = u32(d, S), u32(d, S + 4)
        p, ents = S + 8, {}
        for _ in range(cnt):
            n = u32(d, p)
            if n >= 0x80000000:                      # negative length: |n| payload bytes follow (no hash word)
                size = 0x100000000 - n
                payload = d[p + 4:p + 4 + size]
                if len(payload) != size or size < 4:
                    raise Pr7dError(f"bad binary entry at S+{p - S}")
                k = u32(d, p + 4)
                words = (size - 4) // 4
                if size == 4 + 4 * k:                # array of S addresses
                    ents[p - S - 8] = ("A", [u32(d, p + 8 + 4 * i) for i in range(k)], [])
                elif size % 4 == 0 and k < words <= k + MAX_SLACK:
                    # The count word is authoritative; the words after it are allocated-but-unused capacity. Kept, not guessed at.
                    refs = [u32(d, p + 8 + 4 * i) for i in range(words)]
                    ents[p - S - 8] = ("A", refs[:k], refs[k:])
                else:                                # opaque binary value
                    ents[p - S - 8] = ("B", bytes(payload))
                p += 4 + size
            else:
                if n % 2:
                    raise Pr7dError(f"odd string byte length at S+{p - S}")
                raw = d[p + 8:p + 8 + n]
                if len(raw) != n:
                    raise Pr7dError("string overruns record")
                ents[p - S - 8] = raw.decode("utf-16-be", "surrogatepass")
                p += 8 + n
        if p != S + total:
            raise Pr7dError(f"S section not consumed exactly ({p - S} != {total})")
        self.S = ents
        self.s_used: set[int] = set()

    def sget(self, addr: int, what: str):
        if addr not in self.S:
            raise Pr7dError(f"{what} refers to unknown S address 0x{addr:x}")
        self.s_used.add(addr)
        return self.S[addr]

    def sstr(self, addr: int, what: str) -> str:
        v = self.sget(addr, what)
        if isinstance(v, tuple):
            raise Pr7dError(f"{what} refers to an array where a string is expected")
        return v

    # -- L : page lists
    def _read_lists(self, d: bytes, L: int) -> None:
        total, nl = u32(d, L), u32(d, L + 4)
        # Every counted entry is 4 bytes inside the section: a count that cannot fit is refused before anything is allocated.
        if 8 + 4 * nl > total:
            raise Pr7dError("L section list table overruns its size")
        offs = [u32(d, L + 8 + 4 * i) for i in range(nl)]
        base, lists, end = L + 8 + 4 * nl, [], L + 8 + 4 * nl
        decoded: dict[int, list] = {}  # many offsets may name one list: decode it once, so work stays linear in the section size
        for off in offs:
            if off in decoded:
                lists.append(decoded[off])
                continue
            q = base + off
            k = u32(d, q)
            if q + 4 + 4 * k > L + total:
                raise Pr7dError("L section list overruns its size")
            decoded[off] = [u32(d, q + 4 + 4 * i) for i in range(k)]
            lists.append(decoded[off])
            end = max(end, q + 4 + 4 * k)
        if end != L + total:
            raise Pr7dError(f"L section not consumed exactly ({end - L} != {total})")
        self.lists = lists

    def _read_m(self, d: bytes, M: int, size: int) -> None:
        if u32(d, M) != 8 or u32(d, M + 4) != 0:
            # Not rule content we understand, but never discard it silently.
            self.m_raw = bytes(d[M:M + max(size, 8)])
            self._warn("m-section", f"M section is not empty ({len(self.m_raw)} bytes kept raw)")

    # -- P : pages
    def _read_pages(self, d: bytes, P: int) -> None:
        total = u32(d, P)
        self.p_flag = d[P + 4]
        n = u32(d, P + 5)
        offs = [u32(d, P + 9 + 4 * i) for i in range(n)]
        y0 = P + 9 + 4 * n
        if not n or offs[0] != 0 or any(offs[i] >= offs[i + 1] for i in range(n - 1)):
            raise Pr7dError("bad page offset table")
        pages, refs, self.pad_bytes = [], [], 0
        for i, off in enumerate(offs):
            pos = y0 + off
            nxt = y0 + (offs[i + 1] if i + 1 < n else P + total - y0)
            if d[pos] not in (0x59, 0x4E):
                raise Pr7dError(f"page {i} has no page marker ({d[pos:pos + 2]!r})")
            h = [u32(d, pos + 2 + 4 * j) for j in range(4)]
            need = 2 + 16 * (h[1] + 1)
            if pos + need > nxt:
                raise Pr7dError(f"page {i} entries overrun the page")
            if h[0] != NULL:
                self._warn("page-header", f"page {i} header word 0 = {hex(h[0])}")
            refs.append(h[2])
            ents = []
            for e in range(h[1]):
                q = pos + 2 + 16 * (e + 1)
                ents.append(tuple(u32(d, q + 4 * j) for j in range(4)))
            self.pad_bytes += nxt - (pos + need)
            pages.append(ents)
        self.pages = pages
        self.page_refs = refs

    # -- tree
    def _build(self) -> None:
        self.p_used: set[int] = set()
        self.l_used: set[int] = set()
        self._stack: set[int] = set()
        self.root = self._page(0, "root", 0)
        for i, pg in enumerate(self.pages):
            if i not in self.p_used and pg:
                self._warn("unreachable-page", f"page {i} holds {len(pg)} properties but nothing refers to it")
        for i, ls in enumerate(self.lists):
            if i not in self.l_used and ls:
                self._warn("unreachable-list", f"list {i} is non-empty but nothing refers to it")
        # Strings in the table that no property uses (left-overs of transient properties). Kept, not dropped.
        unused = sorted(set(self.S) - self.s_used)
        self.orphans = [self.S[a] for a in unused if isinstance(self.S[a], str)]
        # Unreferenced binary values are content too (the standalone script counted them and wrote nothing). Unreferenced value
        # arrays only point at strings that are kept above, so they are not content of their own.
        self.orphan_binary = [classify_blob(self.S[a][1]) for a in unused if isinstance(self.S[a], tuple) and self.S[a][0] == "B"]
        self.orphan_blobs = len(self.orphan_binary)

    def _page(self, idx: int, what: str, depth: int):
        if depth > MAX_DEPTH:
            raise Pr7dError("nesting too deep")
        if not 0 <= idx < len(self.pages):
            raise Pr7dError(f"{what} refers to missing page {idx}")
        if idx in self._stack:
            raise Pr7dError(f"page {idx} contains itself")
        if idx in self.p_used:
            self._warn("shared-page", f"page {idx} is referenced more than once")
        self.p_used.add(idx)
        self._stack.add(idx)
        try:
            props = [self._prop(e, depth) for e in self.pages[idx]]
        finally:
            self._stack.discard(idx)
        ref = self.page_refs[idx]
        if ref != NULL:
            props.insert(0, ("R", "pegaPageRef", "", self.sstr(ref, "page reference")))
        return props

    def _prop(self, e, depth: int):
        _, a_name, a_val, a_typ = e
        if a_name == NULL or a_typ == NULL:
            raise Pr7dError("property without name/type")
        name = self.sstr(a_name, "name")
        typ = self.sstr(a_typ, "type of " + name)
        m = _TYPE_RE.match(typ)
        if not m:
            raise Pr7dError(f"unknown type descriptor {typ!r} for {name}")
        mode = m.group(1)
        kind = _MODE_KIND.get(mode)
        if kind is None:
            # A mode this decoder has not seen (a newer release?). Read it as a scalar when the value is a string,
            # otherwise keep the raw bytes; either way the property is kept and reported.
            self._warn("type-mode", f"unknown type mode {mode!r} for {name}")
            kind = "s"
        if a_val == NULL:
            return (kind, name, typ, None)
        if a_val == EMPTY_WORD:
            return (kind, name, typ, EMPTY)
        if kind == "s":
            v = self.sget(a_val, name)
            if isinstance(v, tuple):
                if v[0] == "B":
                    return ("s", name, typ, classify_blob(v[1]))
                self._warn("scalar-array", f"{name}: a value array where a scalar was expected, read as a list")
                return ("l", name, typ, self._value_list(v, name))
            return ("s", name, typ, v)
        if kind == "l":
            v = self.sget(a_val, name)
            if isinstance(v, tuple) and v[0] == "B":
                return ("l", name, typ, classify_blob(v[1]))
            if isinstance(v, tuple):
                return ("l", name, typ, self._value_list(v, name))
            self._warn("list-scalar", f"{name}: a string where a value array was expected, read as a one-item list")
            return ("l", name, typ, ValueList([v]))
        if kind == "L":
            if a_val >= len(self.lists):
                raise Pr7dError(f"{name}: missing list {a_val}")
            if a_val in self.l_used:
                self._warn("shared-list", f"list {a_val} is referenced more than once")
            self.l_used.add(a_val)
            return ("L", name, typ, [self._page(i, name, depth + 1) for i in self.lists[a_val]])
        return ("P", name, typ, self._page(a_val, name, depth + 1))

    def _value_list(self, entry, name: str) -> ValueList:
        items = [None if x == NULL else self.sstr(x, name + "[]") for x in entry[1]]
        slack: list = []
        for word in entry[2] if len(entry) > 2 else []:
            if word == NULL:
                slack.append(None)
            elif isinstance(self.S.get(word), str):
                slack.append(self.sget(word, name + "[slack]"))
            else:
                slack.append(word)
        return ValueList(items, slack)

    # -- helpers
    def find(self, name: str):
        for n in self.root:
            if n[1] == name and n[0] == "s" and isinstance(n[3], str):
                return n[3]
        return None

    @property
    def cls(self) -> str:
        return self.find("pxObjClass") or ""

    @property
    def key(self) -> str:
        return self.find("pzInsKey") or self.find("pxInsName") or ""


@dataclass
class BinDecode:
    """Result of decoding one ``instances_NNNNN.bin`` file."""
    name: str
    records: list[Record] = field(default_factory=list)
    failures: list[dict] = field(default_factory=list)
    framing_error: str | None = None

    @property
    def ok(self) -> bool:
        return self.framing_error is None and bool(self.records)

    def fingerprint(self) -> dict:
        """Which layout variants this file used. Stable, content-free, comparable across Pega releases."""
        sets, flags, modes = Counter(), Counter(), Counter()
        warn_codes: Counter = Counter()
        tails, m_raw = [], 0
        binary: Counter = Counter()
        for r in self.records:
            sets[r.section_tags] += 1
            flags[r.p_flag] += 1
            tails.append(r.tail_len)
            m_raw += bool(r.m_raw)
            for w in r.warnings:
                warn_codes[w.split(":", 1)[0]] += 1
            for _kind, _name, typ, _val in _iter_nodes(r.root):
                m = _TYPE_RE.match(typ or "")
                if m:
                    modes[m.group(1)] += 1
                if isinstance(_val, Blob):
                    binary["java_decoded" if isinstance(_val, JavaBlob) else "raw"] += 1
                elif isinstance(_val, ValueList) and _val.slack:
                    binary["lists_with_slack"] += 1
            for blob in r.orphan_binary:
                binary["java_decoded_orphan" if isinstance(blob, JavaBlob) else "raw_orphan"] += 1
        return {
            "records": len(self.records),
            "failed_records": len(self.failures),
            "framing_error": self.framing_error,
            "section_sets": dict(sets),
            "page_flags": {str(k): v for k, v in flags.items()},
            "type_modes": dict(modes),
            "tail_bytes_max": max(tails, default=0),
            "m_section_nonempty": m_raw,
            "binary_values": dict(binary),
            "warning_codes": dict(warn_codes),
        }


def decode_bin(data: bytes, name: str = "") -> BinDecode:
    """Decode every record of one instances file. Never raises: problems are reported in the result."""
    result = BinDecode(name=name)
    try:
        for recno, (start, size) in enumerate(iter_records(data)):
            try:
                result.records.append(Record(data, start, size, name, recno))
            except Pr7dError as exc:
                result.failures.append({"bin": name, "record": recno, "offset": start - 4, "error": str(exc)})
            except (struct.error, IndexError, UnicodeDecodeError, RecursionError) as exc:
                result.failures.append({"bin": name, "record": recno, "offset": start - 4, "error": f"{type(exc).__name__}: {exc}"})
    except FramingError as exc:
        result.framing_error = str(exc)
    return result


def _iter_nodes(nodes):
    for node in nodes:
        yield node
        kind, val = node[0], node[3]
        if kind == "P" and isinstance(val, list):
            yield from _iter_nodes(val)
        elif kind == "L" and isinstance(val, list):
            for page in val:
                yield from _iter_nodes(page)


# --------------------------------------------------------------------------- decode status
def assess(record: Record) -> tuple[str, list[str]]:
    """``("decoded" | "partial", reasons)`` for one structurally decoded record.

    decoded: the whole record was read with the layout this decoder knows and every value was interpreted
             (Java-serialized values are decoded to structured data; their bytes are kept as well).
    partial: the content is kept, but part of it is a layout variant this decoder has not verified or a binary value it does not interpret.
    """
    reasons = [f"layout variant: {code}" for code in sorted({w.split(":", 1)[0] for w in record.warnings})]
    raw = sum(1 for node in _iter_nodes(record.root) if isinstance(node[3], Blob) and not isinstance(node[3], JavaBlob))
    raw += sum(1 for blob in record.orphan_binary if not isinstance(blob, JavaBlob))
    if raw:
        reasons.append(f"{raw} binary value(s) kept raw, not interpreted")
    return ("partial" if reasons else "decoded"), reasons


# --------------------------------------------------------------------------- views of a decoded record
def flatten(record: Record) -> tuple[dict[str, list[str]], list[str]]:
    """Every scalar and list property by bare name (values de-duplicated, record-level values first) and the embedded classes.

    Same shape the heuristic reader produced, so downstream code that expects ``properties`` keeps working.
    """
    props: dict[str, list[str]] = {}
    embeds: set[str] = set()

    def add(name: str, value: str) -> None:
        if value.strip():
            bucket = props.setdefault(name, [])
            if value not in bucket:
                bucket.append(value)

    def walk(nodes, depth: int) -> None:
        for kind, name, _typ, val in nodes:
            if kind == "s" and isinstance(val, str):
                add(name, val)
                if depth and name == "pxObjClass":
                    embeds.add(val)
            elif kind == "l" and isinstance(val, list):
                for item in val:
                    if isinstance(item, str):
                        add(name, item)
        for kind, _name, _typ, val in nodes:
            if kind == "P" and isinstance(val, list):
                walk(val, depth + 1)
            elif kind == "L" and isinstance(val, list):
                for page in val:
                    walk(page, depth + 1)

    walk(record.root, 0)
    return props, sorted(embeds)


def to_tree(nodes) -> dict:
    """JSON-friendly nested view of a record. Unset properties are omitted; blobs are reported by size."""
    out: dict = {}
    for kind, name, _typ, val in nodes:
        if kind == "R":
            out["@ref"] = val
            continue
        if val is None:
            continue
        if val is EMPTY:
            rendered: object = ""
        elif isinstance(val, JavaBlob):
            rendered = {"@java": val.decoded}
        elif isinstance(val, Blob):
            rendered = {"@blob_bytes": len(val)}
        elif kind == "s":
            rendered = val
        elif kind == "l":
            rendered = list(val)
        elif kind == "P":
            rendered = to_tree(val)
        else:
            rendered = [to_tree(page) for page in val]
        key, n = name, 2
        while key in out:
            key, n = f"{name}#{n}", n + 1
        out[key] = rendered
    return out
