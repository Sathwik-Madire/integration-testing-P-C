"""Synthetic Pega export builders for the tests: small, hand-made, no client data.

A Pega rules archive (.par/.jar) holds a ``contents.txt`` index and binary storage files. Each storage file holds
PR7d records: 4 bytes big-endian size, the magic ``PR7d``, section headers (4-byte offset + one marker letter),
then sections whose strings are UTF-16BE. Everything here is built from literals in the test code.
"""
from __future__ import annotations

import io
import struct
import zipfile
from pathlib import Path


def utf16(text: str) -> bytes:
    return text.encode("utf-16-be")


def pr7d_record(strings: list[str], marker: str = "P") -> bytes:
    """One PR7d record with a single section holding ``strings`` separated by a NUL byte."""
    body = b"".join(b"\x00\x00" + utf16(s) for s in strings) + b"\x00\x00"
    header_end = 8 + 5
    section_offset = header_end
    size = section_offset + len(body)
    return struct.pack(">I", size) + b"PR7d" + struct.pack(">I", section_offset) + marker.encode("ascii") + body


def contents_txt(rows: list[tuple[str, str, str, str]]) -> str:
    """rows: (instance_key, ruleset, availability, storage_file); the real file is ``*`` separated."""
    lines = ["Instance Key * Ruleset * Availability * Last Updated * Storage File"]
    for key, ruleset, availability, storage in rows:
        lines.append(f"{key} * {ruleset} * {availability} * 20240101T000000.000 GMT * {storage}")
    return "\n".join(lines) + "\n"


# A flow record whose topology is explicit (FromTasks blocks), the strongest evidence the parser reads.
def flow_strings(flow_name: str, class_name: str) -> list[str]:
    return [
        "pxObjClass", "Rule-Obj-Flow",
        "pxInsName", f"{class_name}!{flow_name}",
        "pyRuleName", flow_name,
        "pyLabel", "Order handling",
        "Embed-Rule-Obj-Flow-FromTasks",
        "pyFromTaskName", "ALWAYS", "pyToTasks", "Assignment1", "pyID", "Transition1",
        "Embed-Rule-Obj-Flow-FromTasks",
        "pyFromTaskName", "Assignment1", "pyToTasks", "Decision1", "pyID", "Transition2",
        "Embed-Rule-Obj-Flow-FromTasks",
        "pyFromTaskName", "Decision1", "pyToTasks", "ENDNORMAL", "pyID", "Transition3",
    ]


def rule_archive(rows: list[tuple[str, str, str, "list[str] | bytes"]], *, extra: dict[str, bytes] | None = None, structural: bool = True) -> bytes:
    """A rules archive. rows: (rule_type, class_name, rule_name, strings) -> one storage file per row.

    By default each record is wrapped in a real PR7d record (see ``structural_wrap``) so the structural decoder can pair it with its
    instance by key, as in a real export. ``structural=False`` stores the bare legacy bytes."""
    index_rows = []
    files: dict[str, bytes] = {}
    for n, (rule_type, class_name, rule_name, strings) in enumerate(rows, start=1):
        storage = f"instances{n}.bin"
        key = f"{rule_type} {class_name} {rule_name}"
        index_rows.append((key, "Shop:01-01-01", "Yes", storage))
        legacy = strings if isinstance(strings, bytes) else pr7d_record(strings)
        files[f"rules/{storage}"] = structural_wrap(legacy, key, rule_type) if structural else legacy
    files["rules/contents.txt"] = contents_txt(index_rows).encode("utf-8")
    files.update(extra or {})
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buffer.getvalue()


APPLICATION_XML = (
    '<?xml version="1.0"?>\n<application name="Shop" description="Synthetic shop">'
    '<sarfile name="schema.sar" order="1"/><parfile name="rules.par" order="2"/></application>\n'
)
MANIFEST_MF = "Manifest-Version: 1.0\nInstance-Count: 1\nPega-Version: 25.1.0\n"


def export_folder(root: Path) -> Path:
    """A small, complete, synthetic export folder (one flow) under ``root``."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "Application.xml").write_text(APPLICATION_XML, encoding="utf-8")
    (root / "MANIFEST.MF").write_text(MANIFEST_MF, encoding="utf-8")
    (root / "rules.par.jar").write_bytes(
        rule_archive([("RULE-OBJ-FLOW", "SHOP-WORK", "ORDERFLOW", flow_strings("ORDERFLOW", "SHOP-WORK"))])
    )
    return root


def zip_folder(folder: Path, target: Path) -> Path:
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:
        for path in sorted(folder.rglob("*")):
            if path.is_file():
                z.write(path, path.relative_to(folder).as_posix())
    return target


# ---------------------------------------------------------------------------------------------- decision tables
class TableBuilder:
    """Builds the body of a decision-table record in the stored layout record_structure decodes.

    A string is ``<len:4> ff ff ff ff <utf-16-be>``; a list is ``<-(4+4n):int32> <n:4> <ref:4>*n`` whose refs point at stored
    values (record-relative minus a constant shift the decoder discovers).
    """

    BASE = 13  # PR7d header (8) + one section header (5)
    SHIFT = 7

    def __init__(self) -> None:
        self.buf = bytearray()
        self.pos_of: dict[str, int] = {}

    def string(self, text: str) -> "TableBuilder":
        raw = text.encode("utf-16-be")
        self.pos_of.setdefault(text, self.BASE + len(self.buf))
        self.buf += struct.pack(">I", len(raw)) + b"\xff\xff\xff\xff" + raw
        return self

    def array(self, values: list[str | None]) -> "TableBuilder":
        refs = [0xFFFFFFFF if v is None else self.pos_of[v] - self.SHIFT for v in values]
        self.buf += struct.pack(">i", -(4 + 4 * len(refs))) + struct.pack(">I", len(refs)) + struct.pack(f">{len(refs)}I", *refs)
        return self

    def record(self, extra_strings: list[str] | None = None) -> bytes:
        body = bytes(self.buf)
        size = self.BASE + len(body)
        return struct.pack(">I", size) + b"PR7d" + struct.pack(">I", 13) + b"P" + body


def decision_table_blob(rows: list[tuple[str | None, str]], *, key: str = "", column: str = ".Total", default: str | None = "Unknown", evaluate_all: str | None = "No") -> bytes:
    """A one-column decision table: rows are (condition cell, result). ``key`` is the record's own instance key."""
    t = TableBuilder()
    if key:
        t.string("pzInsKey").string(key)
    if evaluate_all is not None:
        t.string("pyEvaluateAllRows").string(evaluate_all)
    t.string("pyProperty").string(column).string("pyPropertyLabel").string("Total")
    conditions = [c for c, _ in rows]
    results = [r for _, r in rows]
    t.string("pyCondition")
    for c in dict.fromkeys(v for v in conditions if v is not None):
        t.string(c)
    t.array(conditions)
    t.string("pyResults")
    for r in dict.fromkeys(results):
        t.string(r)
    t.array(results)
    if default is not None:
        t.string("pyDefaultResult").string(default)
    return t.record()


PRICING_KEY = "RULE-DECLARE-DECISIONTABLE SHOP-WORK PRICING"


def export_with_decision_table(root: Path, rows=((">100", '"High"'), ("<=100", '"Low"'))) -> Path:
    """The small export plus one decision table named PRICING."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "Application.xml").write_text(APPLICATION_XML, encoding="utf-8")
    (root / "rules.par.jar").write_bytes(rule_archive([
        ("RULE-OBJ-FLOW", "SHOP-WORK", "ORDERFLOW", flow_strings("ORDERFLOW", "SHOP-WORK")),
        ("RULE-DECLARE-DECISIONTABLE", "SHOP-WORK", "PRICING", decision_table_blob(list(rows), key=PRICING_KEY, default='"Unknown"')),
    ]))
    return root


# ------------------------------------------------------------------------------------------ real-framed PR7d records
# The framing below was read from real Pega exports (structure only; nothing is copied from them), and it is the framing
# the flow page reader (``parsers/flow_pages.py``) works on, which the NUL-separated ``pr7d_record`` above is not:
#
#   record   = size:4  "PR7d"  5 x (section offset:4, marker:1)  sections...      (P lies inside the header table)
#   L        = [x:4][len(L):4][count:4]  then items  [byte length:4][ff ff ff ff][UTF-16BE text]
#   S        = [H offset + 8:4][len(S):4][page count:5][4-byte offset per page][pages]
#   page     = 'Y' 00 ff ff ff ff [entry count:4] [12 bytes]   (22-byte header), entries (key, value, type, hash) of 16 bytes,
#              the last of 12; key/type/value are L offsets without the 12-byte L header; a repeated text is stored once
F_MARK = b"\xff\xff\xff\xff"
L_HEAD = 12


def framed_item(text: str) -> bytes:
    raw = text.encode("utf-16-be")
    return struct.pack(">I", len(raw)) + F_MARK + raw


def framed_l_section(items: "list[str | bytes]") -> tuple[bytes, dict[str, int]]:
    """An L section. A ``str`` is one framed item; ``bytes`` is an opaque blob copied through (like the real records'
    list and XML payloads). Returns the section and the L offset (header excluded) of the first item with each text."""
    body = bytearray()
    where: dict[str, int] = {}
    count = 0
    for item in items:
        if isinstance(item, str):
            where.setdefault(item, len(body) + L_HEAD - L_HEAD)
            body += framed_item(item)
            count += 1
        else:
            body += item
    section = struct.pack(">III", len(body), L_HEAD + len(body), count) + bytes(body)
    return section, where


PageEntry = tuple  # (key, type text such as "@Z:sTN:", value text | page index | None)


def page_table(pages: "list[list[PageEntry]]", offsets: dict[str, int]) -> bytes:
    """An S section whose pages reference L items by their offsets (``offsets`` comes from ``framed_l_section``)."""
    body = bytearray()
    starts: list[int] = []
    base = 13 + 4 * len(pages)
    for entries in pages:
        starts.append(base + len(body))
        body += b"Y\x00" + F_MARK + struct.pack(">I", len(entries))
        body += (F_MARK + struct.pack(">I", 0) + F_MARK) if entries else (F_MARK + struct.pack(">I", 0))
        for number, (key, type_text, value) in enumerate(entries):
            if isinstance(value, int):
                value_ref = value
            elif value is None:
                value_ref = 0xFFFFFFFF
            else:
                value_ref = offsets[value]
            body += struct.pack(">III", offsets[key], value_ref, offsets[type_text])
            if number < len(entries) - 1:
                body += struct.pack(">I", 0xA5A50000 + number)
    head = struct.pack(">II", 0, 0) + len(pages).to_bytes(5, "big") + b"".join(struct.pack(">I", s) for s in starts)
    section = bytearray(head + bytes(body))
    section[4:8] = struct.pack(">I", len(section))
    return bytes(section)


def framed_record(
    l_items: "list[str | bytes]",
    pages: "list[list[PageEntry]] | None" = None,
    *,
    m: bytes = b"MT\x00\x00\x00\x08\x00\x00\x00\x00",
    h: bytes = b"\x00\x00\x00\x76\x00\x00\x00\x08" + bytes(16),
) -> bytes:
    """One real-framed PR7d record (P, S, L, M, H). Any text a page uses that the flow does not already hold is appended
    to the front of the L pool, so a repeated text is stored once, as in the real records."""
    texts = list(l_items)
    stored = {t for t in texts if isinstance(t, str)}
    extra: list[str] = []
    for entries in pages or []:
        for key, type_text, value in entries:
            for text in (key, type_text, value if isinstance(value, str) else None):
                if text is not None and text not in stored:
                    stored.add(text)
                    extra.append(text)
    texts = extra + texts  # page-only texts come first, so no unclosed trailing block can swallow them
    l_section, where = framed_l_section(texts)
    s_section = bytearray(page_table(pages, where) if pages else struct.pack(">II", 0, 40) + bytes(32))
    header_end = 8 + 5 * 5
    s_off = header_end
    l_off = s_off + len(s_section)
    m_off = l_off + len(l_section)
    h_off = m_off + len(m)
    size = h_off + len(h)
    s_section[0:4] = struct.pack(">I", h_off + 8)
    s_section[4:8] = struct.pack(">I", len(s_section))
    head = struct.pack(">I", size) + b"PR7d"
    for off, mark in ((5, "P"), (s_off, "S"), (l_off, "L"), (m_off, "M"), (h_off, "H")):
        head += struct.pack(">I", off) + mark.encode("ascii")
    return head + bytes(s_section) + l_section + m + h


def framed_flow_items(flow_name: str, class_name: str, *, nodes=(("Assignment1", "Review order"),), edges=None) -> list[str]:
    """The flow's L texts: identity, label, concrete node blocks and explicit FromTasks transitions."""
    items = [
        "pxObjClass", "Rule-Obj-Flow",
        "pxInsName", f"{class_name}!{flow_name}",
        "pzInsKey", f"RULE-OBJ-FLOW {class_name} {flow_name}",
        "pyRuleName", flow_name,
        "pyLabel", "Order handling",
    ]
    for node_id, caption in nodes:
        items += ["Data-MO-Activity-Assignment", "pyMOId", node_id, "pyMOName", caption, "pyShapeDisplayName", caption, "pyCoordX", "10", "pyCoordY", "20"]
    chain = ["ALWAYS"] + [node_id for node_id, _ in nodes] + ["ENDNORMAL"]
    for n, (a, b) in enumerate(edges if edges is not None else list(zip(chain, chain[1:])), start=1):
        items += ["Embed-Rule-Obj-Flow-FromTasks", "pyFromTaskName", a, "pyToTasks", b, "pyID", f"Transition{n}"]
    return items


def framed_archive(records: "list[tuple[str, str, str, bytes]]", *, shared_storage: bool = False, ruleset: str = "Shop:01-01-01") -> bytes:
    """A rules archive of real-framed records. rows: (rule_type, class_name, rule_name, record bytes). With
    ``shared_storage`` all records sit in one ``instances_00000.bin`` (as the real exports do), else one file each."""
    index_rows = []
    files: dict[str, bytes] = {}
    for n, (rule_type, class_name, rule_name, record) in enumerate(records):
        storage = "instances_00000.bin" if shared_storage else f"instances_{n:05d}.bin"
        index_rows.append((f"{rule_type} {class_name} {rule_name}", ruleset, "Yes", storage))
        files[storage] = files.get(storage, b"") + record
    files["META-INF/contents.txt"] = contents_txt(index_rows).encode("utf-8")
    files["META-INF/MANIFEST.MF"] = b"Manifest-Version: 1.0\nInstance-Count: %d\n" % len(records)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buffer.getvalue()


# ----------------------------------------------------------------------------------------- real PR7d encoder (structural)
# An independent encoder of the documented PR7d layout (parsers/pr7d.py docstring), used to test the structural decoder and to give
# the catalog tests records the decoder accepts. Property spec: (name, mode, value)
#   mode 's' value str | None | "EMPTY" | ("blob", bytes)        mode 'l' value list[str|None] | ("slack", items, slack)
#   mode 'g' value props (a page)                                   mode 'L' value list of props (a page list)
NULL_W, EMPTY_W = 0xFFFFFFFF, 0xFFFFFFFE


def _w(n: int) -> bytes:
    return struct.pack(">I", n)


class _Enc:
    def __init__(self, extra_strings=()):
        self.s = bytearray()
        self.count = 0
        self.pages: list = []
        self.lists: list[list[int]] = []
        for text in extra_strings:
            self.string(text)

    def string(self, text: str) -> int:
        addr, raw = len(self.s), text.encode("utf-16-be")
        self.s += _w(len(raw)) + _w(NULL_W) + raw
        self.count += 1
        return addr

    def words(self, refs, declared: int) -> int:
        addr = len(self.s)
        self.s += _w((1 << 32) - (4 + 4 * len(refs))) + _w(declared) + b"".join(_w(r) for r in refs)
        self.count += 1
        return addr

    def blob(self, payload: bytes) -> int:
        addr = len(self.s)
        self.s += _w((1 << 32) - len(payload)) + payload
        self.count += 1
        return addr

    def ref(self, v) -> int:
        return NULL_W if v is None else self.string(v)

    def page(self, props, reference: str | None = None) -> int:
        idx = len(self.pages)
        self.pages.append(None)
        entries = []
        for name, mode, value in props:
            n_addr = self.string(name)
            t_addr = self.string(f"@Z:{'s' if mode == 'b' else mode}TN:")
            if value is None:
                v = NULL_W
            elif value == "EMPTY":
                v = EMPTY_W
            elif mode == "s" and isinstance(value, tuple):
                v = self.blob(value[1])
            elif mode not in ("g", "L", "l"):          # 's' and any mode the decoder has not seen: a string value
                v = self.string(value)
            elif mode == "l" and isinstance(value, tuple) and value[0] == "blob":
                v = self.blob(value[1])
            elif mode == "l" and isinstance(value, tuple):
                items, slack = value[1], value[2]
                refs = [self.ref(x) for x in items] + [x if isinstance(x, int) else self.ref(x) for x in slack]
                v = self.words(refs, len(items))
            elif mode == "l":
                v = self.words([self.ref(x) for x in value], len(value))
            elif mode == "g":
                v = self.page(value)
            else:  # 'L'
                self.lists.append([])
                v = len(self.lists) - 1
                self.lists[v] = [self.page(p) for p in value]
            entries.append((NULL_W, n_addr, v, t_addr))
        self.pages[idx] = (entries, NULL_W if reference is None else self.string(reference))
        return idx

    def record(self, props, *, tail: bytes = b"\x00" * 12, flag: int = 0) -> bytes:
        self.page(props)
        pages = []
        for entries, ref in self.pages:
            body = b"Y\x00" + _w(NULL_W) + _w(len(entries)) + _w(ref) + _w(NULL_W)
            body += b"".join(b"".join(_w(x) for x in e) for e in entries)
            pages.append(body)
        offs, pos = [], 0
        for body in pages:
            offs.append(pos)
            pos += len(body)
        P = bytes([flag]) + _w(len(pages)) + b"".join(_w(o) for o in offs) + b"".join(pages)
        P = _w(len(P) + 4) + P
        S = _w(8 + len(self.s)) + _w(self.count) + bytes(self.s)
        lbase = 8 + 4 * len(self.lists)
        lbodies = [_w(len(x)) + b"".join(_w(i) for i in x) for x in self.lists]
        loffs, pos = [], 0
        for body in lbodies:
            loffs.append(pos)
            pos += len(body)
        L = _w(lbase + pos) + _w(len(self.lists)) + b"".join(_w(o) for o in loffs) + b"".join(lbodies)
        M, H = _w(8) + _w(0), _w(8) + _w(0)
        table_end = 8 + 5 * 5
        starts = {}
        cursor = table_end
        for tag, sec in (("P", P), ("S", S), ("L", L), ("M", M), ("H", H)):
            starts[tag] = cursor
            cursor += len(sec)
        header = b"PR7d" + _w(5) + b"".join(bytes([ord(t)]) + _w(starts[t]) for t in "PSLMH")
        body = header + P + S + L + M + H + tail
        return _w(len(body)) + body


def pr7d_bin(records: list[bytes], trailer: bytes = b"\xac\xed\x00\x05") -> bytes:
    """An instances_NNNNN.bin: u32 0 | u32 end | { u32 len | record }* | trailer."""
    body = b"".join(records)
    return _w(0) + _w(8 + len(body)) + body + trailer


def structural_record(key: str, cls: str, extra_props=(), extra_strings=(), **kw) -> bytes:
    props = [("pxObjClass", "s", cls), ("pzInsKey", "s", key), *extra_props]
    return _Enc(extra_strings).record(props, **kw)


def java_empty_hashmap() -> bytes:
    """The 82 bytes Pega stores for ValidationMap: the JDK serialization of an empty java.util.HashMap (64 buckets, threshold 48).
    Byte-identical to the value found in real 8.24 exports."""
    return bytes.fromhex(
        "aced0005737200116a6176612e7574696c2e486173684d61700507dac1c31660d103000246000a6c6f6164466163746f72"
        "4900097468726573686f6c6478703f400000000000307708000000400000000078"
    )


def structural_wrap(legacy: bytes, key: str, rule_type: str) -> bytes:
    """A real instances file whose one record carries the legacy test record as an opaque binary value.

    The family decoders (flow, SLA, decision table) read the legacy bytes; the structural decoder pairs the record with its
    instance through ``pzInsKey``."""
    enc = _Enc()
    enc.blob(legacy)
    cls = "-".join(part.capitalize() for part in rule_type.split("-"))
    return pr7d_bin([enc.record([("pxObjClass", "s", cls), ("pzInsKey", "s", key)])])
