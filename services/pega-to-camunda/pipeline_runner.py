"""Run the whole Pega -> graph pipeline for one project.

Run by the web server when the user tells the agent to start: scan -> parse ->
XML -> analyze (with the case design) -> graph -> migrated projects -> conversions (integrations, DMN, UI) -> verify.
One run produces everything.
Progress is reported through ``progress(stage, message)``.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Callable

from analyzers import analyze_project
from conversions import SUMMARY, run_conversions
from envfile import set_env_value
from graph import build_graphs
from migration.generate import generate_projects
from parsers import parse_project
from parsers.rule_xml_export import export_rule_xml
from pipeline_cache import is_reusable, write_state
from project_identity import ensure_project_identity
from projects import ProjectEntry, prepare_source
from scanner import scan_project
from verify_coverage import verify
from xml_catalog import CATALOG, build_catalog

Progress = Callable[[str, str], None]


async def _write_catalog(output_root: Path, rebuilt: bool, progress: Progress) -> None:
    """The catalog the planning agent reads in place of the raw XML. Built when the run was rebuilt or the catalog is missing, so a run made before it existed is completed, not rebuilt."""
    missing = not (output_root / CATALOG / "README.md").is_file()
    if not (rebuilt or missing) or not (output_root / "xml" / "manifest.csv").is_file():
        return
    progress("catalog", "Describing the rule XML (what each record holds)...")
    try:
        totals = await asyncio.to_thread(build_catalog, output_root)
    except (OSError, ValueError) as error:
        # The pipeline's other results stand without it; the plan request then falls back to the graph and the report alone.
        progress("catalog", f"The XML catalog could not be written: {error}")
        return
    progress("catalog", f"XML catalog written: {totals['rules']} rules in {len(totals['classes'])} kinds ({totals['history']} history records counted only, {len(totals['unreadable'])} unreadable).")


async def run_pipeline(
    entry: ProjectEntry,
    output_root: Path,
    *,
    force: bool = False,
    progress: Progress,
) -> dict:
    """Build (or reuse) every artifact for ``entry`` under ``output_root``."""
    # Remember the chosen export so everything else reads it from .env.
    # Studio runs this headless and must not write a .env into the repository.
    if not os.environ.get("PEGA_NO_DOTENV"):
        set_env_value("PROJECT_NAME", entry.stem)

    progress("prepare", f"Project: {entry.name}  Output: {output_root}")

    scan_output_path = output_root / "scan" / "scan_results.json"
    parsed_output_path = output_root / "parsed" / "parsed_results.json"
    analysis_output_path = output_root / "analysis" / "analysis_results.json"
    graph_output_directory = output_root / "graph"

    # `source_ref` (the folder or zip) identifies the project and drives cache
    # checks; `source_dir` is what the scanner reads. Chat/session state is
    # keyed by this identity so Project A never reopens Project B's chat.
    source_ref = entry.path
    ensure_project_identity(output_root, source_ref)

    rebuilt = False
    if not force and is_reusable(source_ref, output_root):
        progress("prepare", "Pega export is unchanged. Reusing existing artifacts (use force to rebuild).")
        source_dir = output_root / "source" if entry.is_zip else source_ref
    else:
        rebuilt = True
        source_dir = prepare_source(entry, output_root)
        progress("scan", "Starting scanner...")
        await asyncio.to_thread(scan_project, source_dir, scan_output_path)
        progress("parse", "Starting parsers...")
        await parse_project(scan_output_path, parsed_output_path)
        xml_report = await asyncio.to_thread(export_rule_xml, source_dir, output_root / "xml")
        counts = xml_report["summary"]
        progress("xml", f"Rule XML written. Decoded {counts['decoded']}, partial {counts['partial']}, not decoded {counts['not_decoded']} of {counts['instances_listed']} instances (xml/decode_report.md).")
        progress("analyze", "Starting analyzers...")
        await analyze_project(parsed_output_path, analysis_output_path)
        progress("graph", "Starting graph construction...")
        await build_graphs(analysis_output_path, graph_output_directory)
        progress("migrate", "Generating the migrated projects...")
        result = await asyncio.to_thread(generate_projects, analysis_output_path, output_root / "projects")
        progress("migrate", f"{result['cases']} case type(s) generated for {', '.join(result['targets'])} (projects/<target>/MIGRATION.md).")
        write_state(source_ref, output_root)

    # The conversion packages read the xml/ written above. A run that was built before they existed is completed here, not rebuilt.
    if rebuilt or not (output_root / "conversions" / SUMMARY).is_file():
        if (output_root / "xml" / "manifest.csv").is_file():
            progress("convert", "Converting integrations, decisions, screens, mails, reports and portals...")
            await asyncio.to_thread(run_conversions, output_root, None, progress)

    await _write_catalog(output_root, rebuilt, progress)

    progress("verify", "Verifying coverage...")
    verify(source_dir, output_root)

    progress("done", "Pipeline execution completed.")
    return {
        "rebuilt": rebuilt,
        "source_dir": str(source_dir),
        "graph_results": str(graph_output_directory / "graph_results.json"),
        "projects": str(output_root / "projects"),
    }
