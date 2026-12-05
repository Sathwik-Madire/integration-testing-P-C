"""A deterministic catalog of the decoded rule XML (`<output>/xml`), written to `<output>/catalog`.

The XML of a Pega export is large (thousands of files, most of them old change history) and full of system fields, so an agent cannot read it all.
This turns it into files the agent can read and search with plain Read, Glob and Grep:

    catalog/README.md           start here: what the export holds, kind by kind, and how to use the rest
    catalog/rules-index.tsv     one line per rule (kind, name, applies-to class, ruleset, digest file, raw XML file); search it with Grep
    catalog/classes/<kind>.md   every kind of rule: how many, their names, and which data fields they fill, with example values
    catalog/rules/<kind>/*.md   one digest per rule: its identity, every filled non-system field as stored, and what it refers to
    catalog/catalog.json        the same totals for programs

Nothing is interpreted: a digest shows what the XML says, as stored, without Pega's system fields. The raw XML stays available and every digest names it.
Kinds that hold people or security settings are counted and never described (configuration/pega-rule-types.json `count_only_types`).
The same input always gives the same files (no times, sorted everywhere). Standard library only.

    python xml_catalog.py <output folder>      for example projects/<slug>/pega-to-camunda/output
"""

from __future__ import annotations

import csv
import hashlib
import json
import os
import re
import shutil
import sys
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from pathlib import Path

CATALOG = "catalog"
SCHEMA = 1
MAX_VALUE = 200  # characters of a value kept in a digest
MAX_DIGEST_FIELDS = 150  # fields listed in one digest; the rest is counted
MAX_CLASS_FIELDS = 120  # fields listed in one kind profile
MAX_NAMES = 60  # rule names listed in one kind profile
EXAMPLES = 3
WITHHELD = {"name": "(withheld)", "applies": "", "saved": ""}

# Pega's own bookkeeping: present on every record, never part of what the application does. The raw XML keeps all of it.
_NOISE = re.compile(r"^(px|pz|pyJpeg|pyTemporaryObject|pyReloadForm|pyDraftMode|pyOverlayView|pyXMLSignature|pyTemplateDataField|pyStartingModel|pyInterface|pyParametersParam|pyExpressionGadget)")
_KEY = re.compile(r"^(?P<type>[A-Z][A-Z0-9-]*) (?P<applies>\S+) (?P<name>.+?)(?: #(?P<saved>\S+ \S+))?$")
_MENTIONS = (
    ("Data pages", re.compile(r"\bD_\w+\b")),
    ("Parameters", re.compile(r"\bParam\.[A-Za-z_]\w*")),
    ("Properties", re.compile(r"(?<![\w.])\.[A-Za-z_]\w*")),
    ("Record kinds (classes)", re.compile(r"\b[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+){2,}\b")),
)


def _fs(path: Path | str) -> str:
    """The path as the operating system must open it. Rule file names hold the whole instance key and can pass Windows' 260 character limit."""
    absolute = os.path.abspath(path)
    return "\\\\?\\" + absolute if os.name == "nt" and not absolute.startswith("\\\\?\\") else absolute


def _write(path: Path, text: str) -> None:
    os.makedirs(_fs(path.parent), exist_ok=True)
    with open(_fs(path), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def _slug(text: str, limit: int = 40) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:limit] or "x"


def _short(value: str, limit: int) -> str:
    return value if len(value) <= limit else value[: limit - 1] + "…"


def _settings() -> dict:
    """Titles and settings from configuration/pega-rule-types.json (the one place that names them); an unreadable file means raw names."""
    try:
        from export_checks import load_rule_types

        return load_rule_types()
    except Exception:  # the catalog still works with raw names
        return {}


def _identity(key: str) -> dict:
    found = _KEY.match(key)
    if found:
        return {"applies": found["applies"], "name": found["name"], "saved": found["saved"] or ""}
    kind, _, rest = key.partition(" ")  # a record with no class or time in its key: "<TYPE> <NAME>"
    return {"applies": "", "name": rest or kind, "saved": ""}


def _leaves(element: ET.Element, path: tuple[str, ...] = (), shown: tuple[str, ...] = ()):
    """Every leaf as (path for counting, path for reading with the position of repeated items, value or None, 1 when it was left out)."""
    tags = Counter(child.tag for child in element)
    seen: Counter = Counter()
    for child in element:
        seen[child.tag] += 1
        place = f"{child.tag}[{seen[child.tag]}]" if tags[child.tag] > 1 else child.tag
        if _NOISE.match(child.tag):
            yield None, None, None, 1
        elif len(child):
            yield from _leaves(child, path + (child.tag,), shown + (place,))
        elif child.get("null") == "true" or not (child.text or "").strip():
            yield None, None, None, 1
        else:
            yield "/".join(path + (child.tag,)), "/".join(shown + (place,)), " ".join((child.text or "").split()), 0


def _scan(output: Path, row: dict) -> tuple[list, int]:
    """The filled fields of one record in document order, and how many system or empty fields were left out."""
    element = ET.parse(_fs(output / "xml" / row["file"])).getroot()
    fields, dropped = [], 0
    for counting, reading, value, noise in _leaves(element):
        dropped += noise
        if counting is not None:
            fields.append((counting, reading, value))
    return fields, dropped


def _extract_mentions(fields: list) -> dict[str, list[str]]:
    mentioned = " ".join(value for _, _, value in fields)
    out: dict[str, list[str]] = {}
    for heading, pattern in _MENTIONS:
        found = sorted(set(pattern.findall(mentioned)))
        if found:
            out[heading] = found[:40]
    return out


def _rule_summary_record(kind: str, info: dict, ruleset: str, row: dict, fields: list, digest: str, withheld: bool) -> dict:
    if withheld:
        return {"kind": kind, "withheld": True, "digest": f"{CATALOG}/rules/{digest}"}
    record = {
        "kind": kind,
        "name": info["name"],
        "appliesTo": info["applies"],
        "ruleset": ruleset,
        "rawXml": f"xml/{row['file']}",
        "digest": f"{CATALOG}/rules/{digest}",
        "fields": {reading: _short(value, MAX_VALUE) for _, reading, value in fields[:MAX_DIGEST_FIELDS]},
    }
    if len(fields) > MAX_DIGEST_FIELDS:
        record["moreFields"] = len(fields) - MAX_DIGEST_FIELDS
    mentions = _extract_mentions(fields)
    if mentions:
        record["mentions"] = mentions
    return record


def _digest(kind: str, title: str | None, info: dict, row: dict, fields: list, dropped: int) -> str:
    lines = [
        f"# {info['name']}: {title or kind}",
        "",
        f"- Kind: {kind}",
        f"- Applies to: {info['applies'] or 'not stated'}",
        f"- Ruleset: {row['ruleSet']} {row['ruleSetVersion']}".rstrip(),
        f"- Saved: {info['saved'] or 'not stated'}",
        f"- Raw XML: xml/{row['file']}",
        f"- Decode status: {row['status']}",
        f"- Instance key: {row['instanceKey']}",
        "",
        f"## Data ({len(fields)} filled fields; {dropped} system or empty fields left out)",
        "",
    ]
    lines += [f"- {reading} = {_short(value, MAX_VALUE)}" for _, reading, value in fields[:MAX_DIGEST_FIELDS]]
    if len(fields) > MAX_DIGEST_FIELDS:
        lines.append(f"- … {len(fields) - MAX_DIGEST_FIELDS} more fields; open the raw XML for them")
    mentioned = " ".join(value for _, _, value in fields)
    for heading, pattern in _MENTIONS:
        found = sorted(set(pattern.findall(mentioned)))
        if found:
            more = f" … and {len(found) - 40} more" if len(found) > 40 else ""
            lines += ["", f"## {heading} mentioned", "", ", ".join(found[:40]) + more]
    return "\n".join(lines) + "\n"


def _withheld_digest(kind: str, title: str | None) -> str:
    return f"# {title or kind}: one record\n\n- Kind: {kind}\n\nDetails withheld: this kind of record holds people or security settings, so it is counted and never listed. Its name and file are not written here.\n"


def _kind_profile(kind: str, title: str | None, profile: dict) -> str:
    names = sorted(set(profile["names"]), key=str.casefold)
    more = f" … and {len(names) - MAX_NAMES} more" if len(names) > MAX_NAMES else ""
    lines = [f"# {title or kind} ({kind})", "", f"- Records: {profile['count']}", f"- Rulesets: {', '.join(sorted(profile['rulesets'])) or 'not stated'}"]
    if profile["withheld"]:
        return "\n".join(lines + ["", "Field details withheld: this kind of record holds people or security settings, so it is counted and never listed.", ""])
    lines += [f"- Names: {', '.join(names[:MAX_NAMES])}{more}", "", "## Fields the records fill (system fields left out)", "", "| Field | Filled in | Distinct values | Examples |", "|---|---:|---:|---|"]
    ranked = sorted(profile["filled"], key=lambda field: (-profile["filled"][field], field))
    for field in ranked[:MAX_CLASS_FIELDS]:
        counts = profile["values"][field]
        shown = sorted(counts, key=lambda value, counts=counts: (-counts[value], value))[:EXAMPLES]
        examples = "; ".join(_short(value, 60).replace("|", "/") for value in shown)
        lines.append(f"| {field} | {profile['filled'][field]} of {profile['count']} | {len(counts)} | {examples} |")
    if len(ranked) > MAX_CLASS_FIELDS:
        lines.append(f"\n… {len(ranked) - MAX_CLASS_FIELDS} more fields; search the digests for them.")
    return "\n".join(lines) + "\n"


def _readme(totals: dict) -> str:
    lines = [
        "# XML catalog of the Pega export",
        "",
        f"{totals['records']} records were decoded to XML (`xml/`): {totals['history']} are old change history (not rules) and {totals['rules']} are real records.",
        "This catalog describes the real records. It shows what the XML says, as stored, without Pega's system fields. Nothing here is interpreted:",
        "what a rule means for the new application is for the plan to decide, with the graph, the screens and the documents.",
        "",
        "## How to use it",
        "",
        "1. Read or search `catalog/all-rules-data.jsonl` (one JSON object per rule with its raw XML path, non-system fields, and references) to inspect XML data without opening thousands of files.",
        "2. Find the kind of record in the table below and read its profile: the names, and which data fields its records fill, with example values.",
        "3. Search `catalog/rules-index.tsv` (Grep) for a name, a class or a ruleset; each line gives the digest file and the raw XML file.",
        "4. Read the digest `catalog/rules/<kind>/<name>-<id>.md` or open the raw XML named in it only when `all-rules-data.jsonl` is truncated (`moreFields` > 0). A file name can be long; if a file will not open, say so in the plan and treat what depended on it as an assumption.",
        "",
        "## Kinds of record",
        "",
        "| Kind | Records | Profile |",
        "|---|---:|---|",
    ]
    for entry in sorted(totals["classes"], key=lambda e: (-e["count"], e["class"])):
        shown = entry["title"] if entry["title"] == entry["class"] else f"{entry['title']} ({entry['class']})"
        lines.append(f"| {shown}{' (counted, not listed)' if entry['withheld'] else ''} | {entry['count']} | {entry['profile']} |")
    if totals["historyByClass"]:
        lines += ["", "## Change history (counted, not described)", ""] + [f"- {kind}: {count}" for kind, count in totals["historyByClass"].items()]
    lines += ["", "## Records that could not be read", ""]
    lines += [f"- {item}" for item in totals["unreadable"][:100]] or ["None. Every record was read."]
    return "\n".join(lines) + "\n"


def _new_profile() -> dict:
    return {"count": 0, "withheld": False, "names": [], "rulesets": set(), "values": defaultdict(Counter), "filled": Counter()}


def _add_to_profile(profile: dict, info: dict, row: dict, fields: list, withheld: bool) -> None:
    profile["count"] += 1
    profile["withheld"] = profile["withheld"] or withheld
    profile["rulesets"].add(f"{row['ruleSet']} {row['ruleSetVersion']}".strip())
    if withheld:
        return
    profile["names"].append(info["name"])
    for counting, _, value in fields:
        profile["values"][counting][value] += 1
    for counting in {counting for counting, _, _ in fields}:
        profile["filled"][counting] += 1


def build_catalog(output: Path | str) -> dict:
    """Writes `<output>/catalog` from `<output>/xml` and returns its totals. Raises OSError when there is no manifest."""
    output = Path(output)
    with open(_fs(output / "xml" / "manifest.csv"), encoding="utf-8", newline="") as handle:
        rows = sorted(csv.DictReader(handle), key=lambda r: r["file"])
    settings = _settings()
    titles = {kind.upper(): title for kind, title in (settings.get("titles") or {}).items()}
    withheld_types = {kind.upper() for kind in settings.get("count_only_types") or []}
    history_prefixes = tuple(prefix.upper() for prefix in settings.get("history_prefixes") or ["HISTORY-"])

    root = output / CATALOG
    if root.exists():
        shutil.rmtree(_fs(root))
    profiles: dict[str, dict] = defaultdict(_new_profile)
    history: Counter = Counter()
    unreadable: list[str] = []
    index: list[tuple] = []
    summaries: list[tuple[tuple, dict]] = []

    for row in rows:
        kind = row["class"]
        if kind.upper().startswith(history_prefixes):
            history[kind] += 1
            continue
        try:
            fields, dropped = _scan(output, row)
        except (OSError, ET.ParseError) as error:
            unreadable.append(f"{row['file']} (cannot be read: {error.__class__.__name__})")
            continue
        if row["status"] != "decoded":
            unreadable.append(f"{row['file']} ({row['status']}: {row.get('reasons', '')})")
        withheld = kind.upper() in withheld_types or row["instanceKey"].split(" ")[0].upper() in withheld_types
        info = WITHHELD if withheld else _identity(row["instanceKey"])
        _add_to_profile(profiles[kind], info, row, fields, withheld)
        title = titles.get(kind.upper())
        digest = f"{_slug(kind, 32)}/{_slug(info['name'])}-{hashlib.sha1(row['file'].encode()).hexdigest()[:8]}.md"
        _write(root / "rules" / digest, _withheld_digest(kind, title) if withheld else _digest(kind, title, info, row, fields, dropped))
        ruleset = f"{row['ruleSet']} {row['ruleSetVersion']}".strip()
        entry = (kind, info["name"], info["applies"], ruleset, 0 if withheld else len(fields), f"{CATALOG}/rules/{digest}", "" if withheld else f"xml/{row['file']}")
        index.append(entry)
        summaries.append((entry, _rule_summary_record(kind, info, ruleset, row, fields, digest, withheld)))

    for kind, profile in profiles.items():
        _write(root / "classes" / f"{_slug(kind, 60)}.md", _kind_profile(kind, titles.get(kind.upper()), profile))
    _write(root / "rules-index.tsv", "kind\tname\tapplies_to\truleset\tfields\tdigest\traw_xml\n" + "".join("\t".join(str(part) for part in entry) + "\n" for entry in sorted(index)))
    _write(root / "all-rules-data.jsonl", "".join(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n" for _, rec in sorted(summaries, key=lambda item: item[0])))

    totals = {
        "schema": SCHEMA,
        "records": len(rows),
        "history": sum(history.values()),
        "rules": len(index),
        "unreadable": unreadable,
        "classes": [{"class": k, "title": titles.get(k.upper()) or k, "count": v["count"], "profile": f"{CATALOG}/classes/{_slug(k, 60)}.md", "withheld": v["withheld"]} for k, v in sorted(profiles.items())],
        "historyByClass": dict(sorted(history.items())),
    }
    _write(root / "catalog.json", json.dumps(totals, indent=2, ensure_ascii=False) + "\n")
    _write(root / "README.md", _readme(totals))
    return totals


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print("usage: python xml_catalog.py <output folder>", file=sys.stderr)
        return 2
    try:
        totals = build_catalog(argv[0])
    except OSError as error:
        print(f"Cannot build the catalog: {error}", file=sys.stderr)
        return 1
    print(f"Catalog written: {totals['rules']} rules in {len(totals['classes'])} kinds ({totals['history']} history records counted only; {len(totals['unreadable'])} unreadable).")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
