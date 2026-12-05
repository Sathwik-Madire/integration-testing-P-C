"""Decode the page tree stored in the S and L sections of a PR7d rule record.

A record keeps its text in the L section as length-prefixed UTF-16BE items
(``[length:4][marker:4][text]``). The S section is a *structure table* that says
how those texts form pages (objects) and properties:

* a header (``S[8:13]``, big-endian = number of pages, followed by one 4-byte offset per page);
* then the pages themselves, one after another. Each page starts with a flag
  letter and ``00 ff ff ff ff`` (``59 00 ff ff ff ff`` is the common form); ``page[6:10]`` is its entry count, the header is 22 bytes,
  and the entries follow. Every entry but the last is 16 bytes
  ``(key, value, type, hash)``; the last one is 12 bytes ``(key, value, type)``.
* ``key`` / ``type`` / ``value`` are offsets into L (add 12 for the L header).
  A repeated text is stored once, so a value can point at an earlier item; an
  empty value is ``0xffffffff``.
* The type text (``@Z:sTN:``, ``@Z:S*N...``, ``@Z:G*N...``, ``@Z:L...``) tells
  what the value is: ``s`` scalar text, ``S`` a single embedded page, ``G`` a
  group of keyed pages, ``L`` a list. For the container kinds the value is the
  index of the page that holds the children.

This reads the structure only; nothing in here knows about any particular
application, flow or export. When the layout does not validate, nothing is
returned and callers fall back to the older string heuristics.
"""
from __future__ import annotations

import struct

_PAGE_TAIL = b"\x00\xff\xff\xff\xff"
_HEADER = 22
_L_HEADER = 12
_EMPTY = 0xFFFFFFFF
_MAX_ITEM = 20000


def _item(literals: bytes, offset: int) -> str | None:
    """Text of the L item that starts at ``offset`` (L-header already applied)."""
    if offset < _L_HEADER or offset + 8 > len(literals):
        return None
    length = struct.unpack(">I", literals[offset:offset + 4])[0]
    if length % 2 or length > _MAX_ITEM or offset + 8 + length > len(literals):
        return None
    try:
        return literals[offset + 8:offset + 8 + length].decode("utf-16-be")
    except UnicodeDecodeError:
        return None


def _entry(literals: bytes, key: int, value: int, kind: int) -> tuple[str, dict] | None:
    name = _item(literals, key + _L_HEADER)
    type_text = _item(literals, kind + _L_HEADER)

    if not name or not type_text or not type_text.startswith("@Z:") or len(type_text) < 4:
        return None

    shape = type_text[3]
    record: dict = {"kind": shape, "type": type_text}

    if shape == "s":
        record["value"] = None if value == _EMPTY else _item(literals, value + _L_HEADER)
    else:
        record["ref"] = None if value == _EMPTY else value

    return name, record


def _is_page_start(structure: bytes, position: int) -> bool:
    return (
        position + 10 <= len(structure)
        and 0x41 <= structure[position] <= 0x5A
        and structure[position + 1:position + 6] == _PAGE_TAIL
    )


def decode_pages(sections: dict[str, bytes]) -> list[dict] | None:
    """Return the record's pages, or ``None`` when the structure table is not
    in the expected layout."""
    structure = sections.get("S")
    literals = sections.get("L")

    if not structure or not literals or len(structure) < 40:
        return None

    # The final page can be cut up to four bytes short; pad so it still parses.
    structure = structure + bytes(4)

    page_count = int.from_bytes(structure[8:13], "big")
    position = 13 + 4 * page_count

    pages: list[dict] = []

    while position + 10 <= len(structure):

        # A page starts with a flag letter (``Y`` or ``N`` in the exports seen) and
        # ``00 ff ff ff ff``.
        if not _is_page_start(structure, position):
            break

        count = struct.unpack(">I", structure[position + 6:position + 10])[0]

        if count > 5000:
            break

        # A page with no entries is only its 18-byte header.
        size = 18 if count == 0 else _HEADER + 16 * (count - 1) + 12

        if position + size > len(structure):
            # The section ends a few bytes short when its last page is an empty
            # container (no entries at all). Accept only that case.
            if count == 1 and len(pages) == page_count - 1:
                pages.append({"index": len(pages), "properties": {}})
            break

        properties: dict[str, dict] = {}
        cursor = position + _HEADER

        for entry_index in range(count if count else 0):

            if entry_index < count - 1:
                key, value, kind, _ = struct.unpack(">IIII", structure[cursor:cursor + 16])
                cursor += 16
            else:
                key, value, kind = struct.unpack(">III", structure[cursor:cursor + 12])

            decoded = _entry(literals, key, value, kind)

            if decoded:
                properties.setdefault(decoded[0], decoded[1])

        pages.append({"index": len(pages), "properties": properties})
        position += size

        # Pages normally follow one another directly. Occasionally a few extra bytes
        # (a trailing hash or one more entry) sit between them: resynchronise on the
        # next page start instead of giving up.
        if position < len(structure) - 10 and not _is_page_start(structure, position):
            for gap in range(1, 49):
                if _is_page_start(structure, position + gap):
                    position += gap
                    break

    # The header announces how many pages there are; a mismatch means the layout
    # was not understood, so do not offer a partial reading.
    if not pages or len(pages) != page_count:
        return None

    return pages


def reference_slots(sections: dict[str, bytes]) -> list[tuple[int, int]] | None:
    """Every place in the S section that holds an offset into L, as ``(position in S, L offset)``.

    A key and a type always point into L; a value does only when the entry is a scalar (``s``) text, because the value
    of a container entry is the index of another page. ``None`` when the structure table does not validate (the same
    rule as :func:`decode_pages`), so a caller that must move L text knows it cannot keep the table in step. An empty
    reference (``0xffffffff``) is not a slot. The L offsets are the stored ones (the 12-byte L header is not added).
    """
    structure = sections.get("S")
    literals = sections.get("L")
    pages = decode_pages(sections)
    if pages is None or not structure or not literals:
        return None
    padded = structure + bytes(4)
    page_count = int.from_bytes(padded[8:13], "big")
    position = 13 + 4 * page_count
    slots: list[tuple[int, int]] = []
    seen = 0
    while seen < page_count and position + 10 <= len(padded) and _is_page_start(padded, position):
        count = struct.unpack(">I", padded[position + 6:position + 10])[0]
        size = 18 if count == 0 else _HEADER + 16 * (count - 1) + 12
        cursor = position + _HEADER
        for entry_index in range(count):
            width = 16 if entry_index < count - 1 else 12
            if cursor + 12 > len(structure):
                break
            key, value, kind = struct.unpack(">III", padded[cursor:cursor + 12])
            type_text = _item(literals, kind + _L_HEADER) or ""
            fields = [(cursor, key), (cursor + 8, kind)]
            if type_text[3:4] == "s":
                fields.append((cursor + 4, value))
            slots.extend((at, ref) for at, ref in fields if ref != _EMPTY)
            cursor += width
        seen += 1
        position += size
        if position < len(padded) - 10 and not _is_page_start(padded, position):
            for gap in range(1, 49):
                if _is_page_start(padded, position + gap):
                    position += gap
                    break
    return slots


def _text(page: dict, name: str) -> str | None:
    entry = page["properties"].get(name)
    value = entry.get("value") if entry else None
    value = value.strip() if isinstance(value, str) else None
    return value or None


def flow_page_model(pages: list[dict] | None) -> dict:
    """Shapes and connectors of a flow, read from the decoded pages."""
    model: dict = {"shapes": [], "connectors": []}

    for page in pages or []:

        object_class = _text(page, "pxObjClass") or ""

        if object_class.startswith("Data-MO-Connector"):

            source = _text(page, "pyFrom")
            target = _text(page, "pyTo")

            if source and target:
                model["connectors"].append(
                    {
                        "id": _text(page, "pyMOId") or _text(page, "pxSubscript"),
                        "from": source,
                        "to": target,
                        "label": _text(page, "pyMOName"),
                        "condition_type": _text(page, "pyConditionType"),
                        "expression": _text(page, "pyExpression"),
                        "likelihood": _text(page, "pyLikelihood"),
                        "connector_type": _text(page, "pyConnectorType"),
                        "object_class": object_class,
                    }
                )

        elif object_class.startswith("Data-MO-") and (
            _text(page, "pyMOId") or _text(page, "pxSubscript")
        ):

            if "pyCoordX" not in page["properties"]:
                continue

            model["shapes"].append(
                {
                    "id": _text(page, "pyMOId") or _text(page, "pxSubscript"),
                    "object_class": object_class,
                    "label": _text(page, "pyMOName"),
                    "shape_label": _text(page, "pyShapeDisplayName"),
                    "definition": _text(page, "pyFromMODefName"),
                    "implementation": _text(page, "pyImplementation"),
                    "x": _text(page, "pyCoordX"),
                    "y": _text(page, "pyCoordY"),
                    "properties": {
                        name: entry["value"]
                        for name, entry in page["properties"].items()
                        if entry.get("kind") == "s" and entry.get("value")
                    },
                }
            )

    return model
