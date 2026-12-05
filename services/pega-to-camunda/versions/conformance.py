"""Check a real Pega export against a version line and record the result as evidence.

    python -m versions.conformance --export <export.zip> --line <line> --approver "<name>"

The real pipeline runs on the export in a temporary folder. The run is recorded only when the version the export itself states is the line that was
claimed. The record holds the export's SHA-256 and size, the date, who approved it, counts and the result: never any content of the export.
A line becomes ``verified`` (see ``registry.evidence_level``) only through a recorded run whose result is ``passed``.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import sys
import tempfile
from datetime import date
from pathlib import Path

from versions import registry


class ConformanceError(Exception):
    """The export cannot be recorded as evidence for the claimed line."""


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def _run_pipeline(export: Path, output: Path) -> None:
    from pipeline_runner import run_pipeline
    from projects import ProjectEntry

    entry = ProjectEntry(export.stem.split("_")[0], export.stem, export, True, 0)
    asyncio.run(run_pipeline(entry, output, force=True, progress=lambda _stage, _message: None))


def record_run(export: Path, line: str, approver: str, *, evidence_dir: Path = registry.EVIDENCE_DIR, work_dir: Path | None = None) -> dict:
    """Run the pipeline on ``export`` and append the result to the line's evidence. Returns the run that was recorded."""
    profiles = registry.load_profiles()
    if line not in profiles:
        raise ConformanceError(f"'{line}' is not one of the listed lines ({', '.join(profiles)})")
    if not approver.strip():
        raise ConformanceError("the name of the person who approves this run is required")
    export = Path(export)
    if not export.is_file() or export.suffix.lower() != ".zip":
        raise ConformanceError("the export must be the .zip file that Pega saved")

    previous = os.environ.get("PEGA_NO_DOTENV")
    os.environ["PEGA_NO_DOTENV"] = "1"
    try:
        with tempfile.TemporaryDirectory(dir=work_dir) as tmp:
            output = Path(tmp) / "output"
            _run_pipeline(export, output)
            graph = _read(output / "graph" / "graph_results.json")
            coverage = _read(output / "coverage_report.json")
    finally:
        if previous is None:
            os.environ.pop("PEGA_NO_DOTENV", None)
        else:
            os.environ["PEGA_NO_DOTENV"] = previous

    version = graph.get("pega_version") if isinstance(graph.get("pega_version"), dict) else {}
    detected = version.get("line")
    if not detected:
        raise ConformanceError("the export does not state a version Orkest lists, so it proves nothing about any line")
    if detected != line:
        raise ConformanceError(f"the export states Pega {version.get('version')}, which is the {detected} line, not {line}: nothing was recorded")

    read, total = int(coverage.get("decoded_records") or 0), int(coverage.get("expected_records") or 0)
    parse_errors = len([e for e in coverage.get("parse_errors") or [] if isinstance(e, dict)])
    rule_types = len({str(r.get("instance_class")) for r in graph.get("instance_inventory") or [] if isinstance(r, dict) and r.get("instance_class")})
    run = {"date": date.today().isoformat(), "approver": approver.strip(), "sha256": _sha256(export), "sizeBytes": export.stat().st_size, "statedVersion": version.get("version"),
           "readRecords": read, "totalRecords": total, "ruleTypes": rule_types, "parseErrors": parse_errors,
           "result": "passed" if read > 0 and parse_errors == 0 else "failed"}

    path = evidence_dir / f"{registry._stem(line)}.json"
    runs = [r for r in _read(path).get("runs") or [] if isinstance(r, dict)]
    runs = [r for r in runs if r.get("sha256") != run["sha256"]] + [run]  # the same export is one run: the latest result replaces the earlier one
    evidence_dir.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"runs": runs}, indent=2) + "\n", encoding="utf-8", newline="\n")
    temporary.replace(path)
    return run


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m versions.conformance", description=__doc__.split("\n\n")[0])
    parser.add_argument("--export", required=True, type=Path, help="the .zip file Pega saved")
    parser.add_argument("--line", required=True, help="the line the export is claimed to be, for example 24")
    parser.add_argument("--approver", required=True, help="the name of the person who approves recording this run")
    args = parser.parse_args(argv)
    try:
        run = record_run(args.export, args.line, args.approver)
    except ConformanceError as exc:
        print(f"Not recorded: {exc}", file=sys.stderr)
        return 2
    print(f"Recorded for Pega {args.line}: {run['result']} ({run['readRecords']} of {run['totalRecords']} records read, {run['parseErrors']} reading errors).")
    return 0 if run["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
