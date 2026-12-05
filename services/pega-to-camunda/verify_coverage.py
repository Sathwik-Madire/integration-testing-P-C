"""Check that every record in a Pega export was parsed and decoded.

The expected records are read straight from each archive's ``contents.txt``
and compared with what the parser produced (``record_catalog`` in
``parsed_results.json``). Anything missing, not decoded, or reported as an
error by the parser is listed in ``<output>/coverage_report.json``.
"""

from __future__ import annotations

import json
import re
import zipfile
from collections import Counter
from pathlib import Path

from parsers.jar_parser import parse_contents_instances

REPORT_NAME = "coverage_report.json"


def expected_instances(source_dir: Path) -> tuple[list[dict], list[dict]]:
    """Return (instances listed in contents.txt, archives that could not be read)."""
    expected: list[dict] = []
    unreadable: list[dict] = []
    for jar_path in sorted(source_dir.rglob("*.jar")):
        try:
            with zipfile.ZipFile(jar_path) as jar:
                names = {Path(n).name for n in jar.namelist()}
                for info in jar.infolist():
                    if not info.filename.endswith("contents.txt"):
                        continue
                    text = jar.read(info).decode("utf-8", "replace")
                    for item in parse_contents_instances(text):
                        item["archive"] = jar_path.name
                        item["has_binary"] = Path(str(item["storage_file"])).name in names
                        expected.append(item)
        except (zipfile.BadZipFile, OSError) as exc:
            unreadable.append({"archive": jar_path.name, "error": str(exc)})
    return expected, unreadable


def build_report(source_dir: Path, output_root: Path) -> dict:
    parsed = json.loads((output_root / "parsed" / "parsed_results.json").read_text(encoding="utf-8"))
    analysis = json.loads((output_root / "analysis" / "analysis_results.json").read_text(encoding="utf-8"))
    parsed = [p for p in parsed if isinstance(p, dict)]

    expected, unreadable = expected_instances(source_dir)
    catalog = [r for p in parsed for r in (p.get("record_catalog") or [])]
    catalog_keys = Counter(r.get("instance_key") for r in catalog)
    decoded_keys = Counter(r.get("instance_key") for r in catalog if r.get("decoded"))

    missing, undecoded = [], []
    for item in expected:
        key = item["instance_key"]
        row = {"archive": item["archive"], "instance_key": key, "storage_file": item["storage_file"]}
        if catalog_keys[key] > 0:
            catalog_keys[key] -= 1
            if decoded_keys[key] > 0:
                decoded_keys[key] -= 1
            else:
                undecoded.append({**row, "reason": "record not found inside its binary file"})
        else:
            reason = "binary file missing from archive" if not item["has_binary"] else "not in parser output"
            missing.append({**row, "reason": reason})

    parse_errors = [
        {"source": p.get("file_name") or p.get("name"), "error": e}
        for p in parsed
        for e in ([p["error"]] if p.get("error") else []) + (p.get("errors") or [])
    ] + [
        {"source": r.get("instance_key"), "error": r["error"]}
        for p in parsed for r in (p.get("instance_records") or []) if r.get("error")
    ] + unreadable

    inventory = analysis.get("inventory", {})
    declared = inventory.get("archive_instance_count")
    schema_declared = sum(p.get("schema_object_count") or 0 for p in parsed)
    schema_found = sum(len(p.get("schema_objects") or []) for p in parsed)

    report = {
        "expected_records": len(expected),
        "manifest_declared_records": declared,
        "catalogued_records": len(catalog),
        "decoded_records": sum(1 for r in catalog if r.get("decoded")),
        "schema_objects_declared": schema_declared,
        "schema_objects_found": schema_found,
        "missing": missing,
        "undecoded": undecoded,
        "parse_errors": parse_errors,
    }
    report["ok"] = bool(expected) and not (
        missing or undecoded or parse_errors
        or (declared is not None and declared != len(expected))
        or schema_declared != schema_found
    )
    return report


def verify(source_dir: Path, output_root: Path) -> dict:
    """Write coverage_report.json and print a one-line summary."""
    report = build_report(source_dir, output_root)
    (output_root / REPORT_NAME).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    status = "OK" if report["ok"] else "INCOMPLETE"
    print(
        f"Coverage {status}: {report['decoded_records']}/{report['expected_records']} records decoded, "
        f"{len(report['missing'])} missing, {len(report['undecoded'])} undecoded, "
        f"{len(report['parse_errors'])} parse errors, manifest declares {report['manifest_declared_records']} "
        f"(details: {output_root / REPORT_NAME})"
    )
    return report
