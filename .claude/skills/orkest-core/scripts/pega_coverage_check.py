"""
pega_coverage_check.py  --  runs .claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py for a graph_check (Stage 8) and hands back its findings.

A project is a Pega migration when BRD/<slug>/pega-graph.json is a Pega application graph (.claude/skills/orkest-core/scripts/pega_graph.py). For any other project
`applies()` is False and a graph_check does nothing new. The coverage tool is the one place the rules live (every Pega workflow, step and
condition has one matrix row; every carried-over row is in the BPMN and proven by an executed test); this module only runs it and reads the
report it writes, so graph_check and the stand-alone command cannot disagree.

    applies(project)                      -> the Pega graph path, or None
    run(project, target, phase, graph)    -> (errors, warnings), each a list of plain strings
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import graph_common as gc
import pega_graph as pg
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

COVERAGE_TOOL = _SKILLS / "pega-camunda7-e2e-pipeline" / "scripts" / "pega_coverage.py"
TARGETS = ("camunda7", "camunda8")


def graph_path(project) -> Path:
    return gc.BRD_DIR / Path(project).resolve().name / "pega-graph.json"


def applies(project) -> Path | None:
    path = graph_path(project)
    return path if pg.is_pega_graph(path) else None


def run(project, target: str, phase: str, pega_graph: Path) -> tuple[list[str], list[str]]:
    """Runs the coverage tool for `phase` (code, tests or all) and returns (errors, warnings). A tool that stops before it writes a report is an error."""
    if target not in TARGETS:
        raise ValueError(f"unknown target {target!r}")
    root = Path(project).resolve()
    report = root / f"{root.name}-pega-coverage-report.json"
    report.unlink(missing_ok=True)
    res = subprocess.run([sys.executable, str(COVERAGE_TOOL), "--project", str(root), "--target", target, "--phase", phase, "--pega-graph", str(pega_graph)],
                         capture_output=True, text=True)
    if report.is_file():
        try:
            data = json.loads(report.read_text(encoding="utf-8"))
            return [str(e) for e in data.get("errors", [])], [str(w) for w in data.get("warnings", [])]
        except ValueError:
            pass
    detail = (res.stderr or res.stdout).strip().splitlines()
    return [f"The Pega coverage check did not finish: {detail[-1] if detail else 'no output'}"], []
