"""Extract everything from a Pega export in one run.

    python extract_application.py <export.zip> --output <folder>

Scan, parse, rule XML, analysis and case design, graph, and the migrated projects for every target.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path

from pipeline_runner import run_pipeline
from projects import ProjectEntry


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract a Pega application export and generate the migrated projects")
    parser.add_argument("archive", help="Path to the exported Pega application ZIP")
    parser.add_argument("--output", default="output/extraction", help="Output directory")
    args = parser.parse_args()

    archive = Path(args.archive).expanduser().resolve()
    output = Path(args.output).expanduser().resolve()
    if not archive.is_file():
        parser.error(f"Input archive does not exist: {archive}")

    entry = ProjectEntry(name=archive.name, stem=archive.stem, path=archive, is_zip=True, mtime=archive.stat().st_mtime)
    os.environ["PEGA_NO_DOTENV"] = "1"  # a command-line extraction does not change the project's .env
    asyncio.run(run_pipeline(entry, output, force=True, progress=lambda stage, message: print(f"[{stage}] {message}")))
    counts = json.loads((output / "xml" / "decode_report.json").read_text(encoding="utf-8"))["summary"]

    print("\nExtraction completed.")
    for label, path in (
        ("Case design", "analysis/case_design.md"), ("Case design JSON", "analysis/case_design.json"),
        ("Graph", "graph/graph_results.json"),
        ("Migrated projects", "projects"), ("UI preview", "projects/ui-preview.html"), ("Rule XML files", "xml"),
        ("Decode report", "xml/decode_report.md"), ("Coverage report", "coverage_report.json"),
    ):
        print(f"{label + ':':<21}{output / path}")
    print(
        f"Decoded {counts['decoded']} | partial {counts['partial']} | not decoded {counts['not_decoded']} "
        f"(of {counts['instances_listed']} instances); {counts['xml_files_written']} XML files written"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
