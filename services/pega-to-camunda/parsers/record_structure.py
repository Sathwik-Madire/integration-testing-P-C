"""Structure-preserving decoder for one Pega record (PR7d block).

The flat string extraction in ``record_extractor`` keeps each value once, so the
row layout of list properties is lost. The binary stream does keep it:

* a string is stored as ``<len:4> ff ff ff ff <utf-16-be text>``;
* a list property stores its distinct values once, then a reference array
  ``<-(4+4n):int32> <n:4> <ref:4>*n``, one reference per list item, pointing at
  the stored value (``0xffffffff`` = empty). Repeated values are therefore
  stored once but still appear in every row they belong to.

Reference values are record-relative with one constant shift per record. The
shift is never assumed: every array must be consistent with the values stored
right before it, the shifts that satisfy *all* arrays are intersected, and
exactly one may remain. Zero or several means "cannot be resolved" and nothing
is returned for the affected lists. Values are returned as stored.

Nothing here knows about a specific project, rule or table. It reads the format
and Pega's standard rule-schema field names.
"""

from __future__ import annotations

import re
import struct
from dataclasses import dataclass, field

NULL_REF = 0xFFFFFFFF
_FIELD_RE = re.compile(r"^p[xyz][A-Za-z0-9]+$")

# Row-aligned lists a decision table is known to carry. Any other list that
# has one entry per row means the layout is not understood.
# pyRowNum owns later OR-condition lists, whose field name is written only once.
_KNOWN_ROW_LISTS = {"pyCondition", "pyResults", "pyOrCondition", "pyRowNum", "pyPropertyValues"}


@dataclass
class Item:
    kind: str  # "s" string, "a" reference array
    pos: int
    text: str = ""
    refs: list[int] = field(default_factory=list)


def decode_items(blob: bytes) -> list[Item]:
    """Split a record into stored strings and reference arrays, in stream order."""
    items: list[Item] = []
    n = len(blob)
    p = 0
    while p + 8 <= n:
        if blob[p + 4:p + 8] == b"\xff\xff\xff\xff":
            length = struct.unpack(">I", blob[p:p + 4])[0]
            if 0 < length <= n - p - 8 and length % 2 == 0:
                try:
                    text = blob[p + 8:p + 8 + length].decode("utf-16-be")
                except UnicodeDecodeError:
                    text = None
                if text is not None and all(ch >= " " or ch in "\t\n\r" for ch in text):
                    items.append(Item("s", p, text))
                    p += 8 + length
                    continue
        marker = struct.unpack(">i", blob[p:p + 4])[0]
        if marker < -4 and (-marker - 4) % 4 == 0:
            count = (-marker - 4) // 4
            if p + 8 + 4 * count <= n and struct.unpack(">I", blob[p + 4:p + 8])[0] == count:
                refs = list(struct.unpack(f">{count}I", blob[p + 8:p + 8 + 4 * count]))
                items.append(Item("a", p, refs=refs))
                p += 8 + 4 * count
                continue
        p += 1
    return items


@dataclass
class ListValue:
    """A list property: one entry per item, each a stored string or None (empty)."""
    field: str
    values: list[str | None]
    pos: int


@dataclass
class DecodedRecord:
    items: list[Item]
    shift: int | None
    by_pos: dict[int, str]
    array_field: dict[int, str]  # array position -> field name it belongs to

    def resolve(self, array: Item) -> list[str | None] | None:
        if self.shift is None:
            return None
        out: list[str | None] = []
        for ref in array.refs:
            if ref == NULL_REF:
                out.append(None)
                continue
            text = self.by_pos.get(ref + self.shift)
            if text is None:
                return None
            out.append(text)
        return out

    def lists(self) -> list[ListValue]:
        result: list[ListValue] = []
        for it in self.items:
            if it.kind != "a":
                continue
            resolved = self.resolve(it)
            if resolved is not None:
                result.append(ListValue(self.array_field.get(it.pos, ""), resolved, it.pos))
        return result


def _runs(items: list[Item]) -> list[tuple[Item, str, list[int]]]:
    """For each array: (array, owning field, positions of the strings stored since the last field name or array)."""
    out: list[tuple[Item, str, list[int]]] = []
    current_field = ""
    run: list[int] = []
    for it in items:
        if it.kind == "s":
            if _FIELD_RE.match(it.text):
                current_field, run = it.text, []
            else:
                run.append(it.pos)
        else:
            out.append((it, current_field, run))
            run = []
    return out


def _unique_shift(runs: list[tuple[Item, str, list[int]]]) -> int | None:
    """The one shift consistent with every array, or None if there is none or it is not unique."""
    candidates: set[int] | None = None
    for array, _field, run in runs:
        real = [r for r in array.refs if r != NULL_REF]
        if not real:
            continue
        positions = set(run)
        mine = {pos - real[0] for pos in run if all((r + pos - real[0]) in positions for r in real)}
        candidates = mine if candidates is None else candidates & mine
        if not candidates:
            return None
    if candidates is None or len(candidates) != 1:
        return None
    return next(iter(candidates))


def decode_record(blob: bytes) -> DecodedRecord:
    items = decode_items(blob)
    runs = _runs(items)
    return DecodedRecord(
        items,
        _unique_shift(runs),
        {i.pos: i.text for i in items if i.kind == "s"},
        {array.pos: owner for array, owner, _ in runs},
    )


# ---------------------------------------------------------------------------
# Decision table
# ---------------------------------------------------------------------------


def _clean(value: str | None) -> str | None:
    """Whitespace around a stored value is serializer padding; the value itself is kept as stored."""
    return None if value is None else value.strip()


def _scalar_after(items: list[Item], name: str) -> str | None:
    """First stored string right after a field name that is not itself a field."""
    for index, it in enumerate(items):
        if it.kind == "s" and it.text == name and index + 1 < len(items):
            nxt = items[index + 1]
            if nxt.kind == "s" and not _FIELD_RE.match(nxt.text) and not nxt.text.startswith(("@Z:", "(@Z:")):
                return nxt.text
    return None


def _or_conditions(record: DecodedRecord) -> list[dict]:
    """Extra alternative values for a row: ``[{"row": n, "values": [...]}, ...]``.

    Each element is a ``pyOrCondition`` list followed by its row number: the
    first unreferenced, non-field string after the array. Rows are counted from 0
    (checked against real exports: the row an alternative names has an empty main cell).
    """
    referenced: set[int] = set()
    if record.shift is not None:
        for it in record.items:
            if it.kind == "a":
                referenced.update(r + record.shift for r in it.refs if r != NULL_REF)
    # The region starts at the first pyOrCondition and ends at the next condition/result/column field.
    # Later elements are written without repeating the field name, so their arrays are owned by
    # the preceding field (pyRowNum); inside the region both owners are alternative lists.
    start = next((it.pos for it in record.items if it.kind == "s" and it.text == "pyOrCondition"), None)
    if start is None:
        return []
    stop = next((it.pos for it in record.items if it.kind == "s" and it.pos > start
                 and it.text in {"pyCondition", "pyResults", "pyProperty", "pyColumns"}), None)
    found: list[dict] = []
    for index, it in enumerate(record.items):
        if it.kind != "a" or it.pos < start or (stop is not None and it.pos > stop):
            continue
        if record.array_field.get(it.pos) not in {"pyOrCondition", "pyRowNum"}:
            continue
        values = record.resolve(it)
        if values is None:
            return [{"row": None, "values": [], "unresolved": True}]
        row_text = None
        for nxt in record.items[index + 1:]:
            if nxt.kind == "a":
                break
            if nxt.pos not in referenced and not _FIELD_RE.match(nxt.text):
                row_text = nxt.text
                break
        row = int(row_text) if row_text is not None and row_text.strip().isdigit() else None
        real = [v for v in values if v is not None]
        if real:
            found.append({"row": row, "values": real})
    return found


def decode_decision_table(blob: bytes) -> dict:
    """Rows, columns, hit policy and default of a decision table record.

    ``alignment`` is ``"exact"`` only when every list lines up and no list the
    decoder does not understand is row-aligned; otherwise it is
    ``"not_provable"`` with a reason, and no rows are returned.
    """
    record = decode_record(blob)
    out: dict = {"alignment": "not_provable", "reason": "", "columns": [], "result_columns": [],
                 "rows": [], "row_count": 0, "hit_policy": None,
                 "default_action": _scalar_after(record.items, "pyDefaultAction"),
                 "default_result": _clean(_scalar_after(record.items, "pyDefaultResult"))}
    evaluate_all = (_scalar_after(record.items, "pyEvaluateAllRows") or "").lower()
    if evaluate_all in {"yes", "true"}:
        out["hit_policy"] = "evaluate_all_rows"
    elif evaluate_all in {"no", "false"}:
        out["hit_policy"] = "first_match"

    if record.shift is None:
        out["reason"] = "list references could not be resolved to one consistent layout in this record"
        return out

    lists = record.lists()
    conditions = [x for x in lists if x.field == "pyCondition"]
    results = [x for x in lists if x.field == "pyResults"]

    columns = []
    for index, it in enumerate(record.items):
        if it.kind == "s" and it.text == "pyProperty" and index + 1 < len(record.items) and record.items[index + 1].kind == "s":
            label = None
            for j in range(index + 2, min(index + 6, len(record.items) - 1)):
                if record.items[j].kind == "s" and record.items[j].text == "pyPropertyLabel" and record.items[j + 1].kind == "s":
                    label = record.items[j + 1].text
            columns.append({"expression": record.items[index + 1].text, "label": label})
    out["columns"] = columns

    if not conditions or not results:
        out["reason"] = "no condition or result list found"
        return out
    sizes = {len(x.values) for x in conditions} | {len(x.values) for x in results}
    if len(sizes) != 1:
        out["reason"] = f"condition and result lists have different row counts {sorted(sizes)}"
        return out
    if len(conditions) != max(len(columns), 1) or len(results) != 1:
        out["reason"] = (
            f"{len(conditions)} condition list(s) and {len(results)} result list(s) for "
            f"{len(columns)} column(s): layout not verified"
        )
        return out

    row_count = sizes.pop()
    if row_count >= 2:
        for other in lists:
            if other.field not in _KNOWN_ROW_LISTS and len(other.values) == row_count and any(v is not None for v in other.values):
                out["reason"] = f"list '{other.field}' has one entry per row but is not understood"
                return out

    alternates = _or_conditions(record)
    if alternates and len(conditions) > 1:
        out["reason"] = "alternative conditions cannot be tied to one of several input columns"
        return out
    if any(a.get("unresolved") or a["row"] is None or not 0 <= a["row"] < row_count for a in alternates):
        out["reason"] = "alternative conditions could not be tied to a row"
        return out

    rows = []
    for number in range(row_count):
        cells = [[_clean(cond.values[number])] if cond.values[number] is not None else [] for cond in conditions]
        for alt in alternates:
            if alt["row"] == number:
                cells[0].extend(_clean(v) for v in alt["values"])
        rows.append({"row": number + 1, "conditions": cells, "result": _clean(results[0].values[number])})
    out.update(alignment="exact", reason="", rows=rows, row_count=row_count,
               result_columns=[{"expression": None}])
    return out
