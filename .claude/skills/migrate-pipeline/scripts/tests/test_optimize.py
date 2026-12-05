"""Stage 9 optimization (opt-in): analyzer rules, approval gate, CLI."""
from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from c7c8.common import Project
from c7c8 import optimize
from mfixtures import run_tool

FIX = Path(__file__).resolve().parent / "fixtures" / "optimize"


def _project(tmp_path: Path, case: str) -> Project:
    ws = tmp_path / "ws"
    shutil.copytree(FIX / case, ws)
    return Project(ws)


def _bytes(project: Project) -> dict:
    return {p.name: p.read_bytes() for p in project.resources.glob("*.bpmn")}


def test_script_task_job_worker_suggestion(tmp_path):
    out = optimize.analyze(_project(tmp_path, "script-task"))
    assert len(out) == 1
    s = out[0]
    assert (s.elementId, s.kind, s.equivalence) == ("Calc", "script-task-to-feel", "behavioural")
    assert s.id == "OPT-script-task-to-feel-Calc"
    assert s.docsUrl == "https://docs.camunda.io/docs/components/modeler/bpmn/script-tasks/"


def test_call_activity_suggestion(tmp_path):
    out = optimize.analyze(_project(tmp_path, "call-activity"))
    assert len(out) == 1
    s = out[0]
    assert (s.elementId, s.kind, s.equivalence) == ("Call", "call-activity-scoped-mappings", "behavioural")
    assert s.docsUrl == "https://docs.camunda.io/docs/components/modeler/bpmn/call-activities/"


def test_clean_model_yields_none(tmp_path):
    assert optimize.analyze(_project(tmp_path, "clean")) == []


def test_apply_unapproved_raises_and_touches_nothing(tmp_path):
    p = _project(tmp_path, "script-task")
    before = _bytes(p)
    with pytest.raises(PermissionError):
        optimize.apply(p, "OPT-script-task-to-feel-Calc", approved=False)
    assert _bytes(p) == before


def test_apply_approved_not_implemented(tmp_path):
    p = _project(tmp_path, "script-task")
    before = _bytes(p)
    with pytest.raises(NotImplementedError):
        optimize.apply(p, "OPT-script-task-to-feel-Calc", approved=True)
    assert _bytes(p) == before


def test_cli_apply_without_approve_fails(tmp_path):
    p = _project(tmp_path, "script-task")
    before = _bytes(p)
    r = run_tool("optimize.py", "--project", str(p.root), "--apply", "OPT-script-task-to-feel-Calc")
    assert r.returncode != 0
    assert _bytes(p) == before


def test_cli_list_does_not_modify(tmp_path):
    p = _project(tmp_path, "call-activity")
    before = _bytes(p)
    r = run_tool("optimize.py", "--project", str(p.root), "--list")
    assert r.returncode == 0, r.stderr
    assert "OPT-call-activity-scoped-mappings-Call" in r.stdout
    assert _bytes(p) == before


def test_cli_list_and_apply_are_mutually_exclusive(tmp_path):
    p = _project(tmp_path, "script-task")
    before = _bytes(p)
    r = run_tool("optimize.py", "--project", str(p.root), "--list", "--apply", "OPT-script-task-to-feel-Calc", "--approve")
    assert r.returncode == 2 and "mutually exclusive" in r.stderr
    assert _bytes(p) == before


def test_cli_default_is_list(tmp_path):
    p = _project(tmp_path, "call-activity")
    r = run_tool("optimize.py", "--project", str(p.root))
    assert r.returncode == 0 and "OPT-call-activity-scoped-mappings-Call" in r.stdout
