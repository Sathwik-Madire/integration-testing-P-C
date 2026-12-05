"""Engine `complete --stage readiness` is refused unless the evidence gate is READY; readiness rows; run_checks order."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from mfixtures import REPO_ROOT, script  # first: puts the migration skills' scripts on sys.path

import readiness
import run_checks
from c7c8 import evidence
from c7c8.common import Project, write_json

ROOT = REPO_ROOT
ENGINE = ROOT / ".claude" / "skills" / "orkest-core" / "scripts" / "generation-state" / "engine.js"
PY = sys.executable

needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")


def engine(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["node", str(ENGINE), *args], capture_output=True, text=True, cwd=ROOT)


def make_project(tmp_path: Path, bindings: dict | None = None) -> Path:
    root = tmp_path / "demo"
    (root / "resources").mkdir(parents=True)
    (root / "app" / "src").mkdir(parents=True)
    (root / "migration").mkdir()
    (root / "resources" / "p.bpmn").write_text("<x/>", encoding="utf-8")
    b = {"meta": {}, "jobTypeBindings": [], "openItems": [], "readiness": {"docsCiReviewed": True}}
    b.update(bindings or {})
    write_json(root / "migration" / "demo-migration-bindings.json", b)
    return root


def record_all(root: Path, skip: tuple = ()) -> None:
    for cid in evidence.REQUIRED_CHECKS:
        if cid not in skip:
            evidence.record(Project(root), cid, [PY, "-c", "pass"])


def receipt(root: Path, stage: str) -> None:
    """What `migration_query.py stage-skills --receipt` records; the engine needs it to approve or complete a stage."""
    d = root / ".agents" / "skill-receipts"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{stage}.json").write_text(json.dumps({"stage": stage, "skills": []}), encoding="utf-8")


def advance_to_readiness(root: Path, tmp_path: Path) -> None:
    """Drive every earlier stage with the engine's own commands (no state-file edits)."""
    doc = tmp_path / "doc.md"
    doc.write_text("x", encoding="utf-8")
    p = str(root)
    assert engine("init", "--project", p, "--engine", "migration", "--name", "demo").returncode == 0
    # The first stage: the inventory is the project's graph, and the stage completes only when graph_gate.py passes on it.
    write_json(root / "migration" / "demo-c7-inventory.json", {"nodes": [{"id": "proc:P", "type": "process", "processId": "P"}], "edges": []})
    assert engine("start", "--project", p, "--stage", "inventory-graph").returncode == 0
    assert engine("complete", "--project", p, "--stage", "inventory-graph").returncode == 0
    for stage in ("assessment", "models", "code-plan"):
        if stage in ("assessment", "code-plan"):
            # The plans of a migration are registered only after their planning interview; this one had nothing to ask.
            done = subprocess.run([PY, str(ROOT / ".claude" / "skills" / "orkest-core" / "scripts" / "plan_interview.py"), "complete", "--project", p, "--stage", stage, "--reason", "the inventory settles every decision"], capture_output=True, text=True)
            assert done.returncode == 0, done.stdout
        assert engine("new-version", "--project", p, "--stage", stage, "--file", str(doc)).returncode == 0
        receipt(root, stage)
        assert engine("approve", "--project", p, "--stage", stage).returncode == 0
        if stage == "models":
            assert engine("skip", "--project", p, "--stage", "forms").returncode == 0
    for stage in ("code-migration", "test-migration", "readiness"):
        if stage == "readiness":
            break
        assert engine("start", "--project", p, "--stage", stage).returncode == 0
        receipt(root, stage)
        assert engine("complete", "--project", p, "--stage", stage).returncode == 0
    assert engine("start", "--project", p, "--stage", "readiness").returncode == 0


@needs_node
def test_complete_readiness_refused_with_missing_evidence(tmp_path):
    root = make_project(tmp_path)
    record_all(root, skip=("cpt", "runtime"))
    advance_to_readiness(root, tmp_path)
    done = engine("complete", "--project", str(root), "--stage", "readiness")
    assert done.returncode != 0
    out = done.stdout + done.stderr
    assert "cpt:missing" in out and "runtime:missing" in out
    status = engine("status", "--project", str(root)).stdout
    assert "readiness" in status and "in_progress" in status


@needs_node
def test_complete_readiness_refused_for_stub_job_type(tmp_path):
    root = make_project(tmp_path, {"jobTypeBindings": [{"jobType": "a", "status": "stub"}]})
    record_all(root)
    advance_to_readiness(root, tmp_path)
    done = engine("complete", "--project", str(root), "--stage", "readiness")
    assert done.returncode != 0
    assert "stubs:failed" in done.stdout + done.stderr


@needs_node
def test_complete_readiness_succeeds_when_green(tmp_path):
    root = make_project(tmp_path)
    record_all(root)
    advance_to_readiness(root, tmp_path)
    done = engine("complete", "--project", str(root), "--stage", "readiness")
    assert done.returncode == 0, done.stdout + done.stderr
    assert "readiness" in engine("status", "--project", str(root)).stdout


def test_readiness_rows(tmp_path):
    root = make_project(tmp_path)
    record_all(root)
    rep = readiness.evaluate(Project(root))
    assert rep["status"] == "READY"
    rows = {r["check"]: r["state"] for r in rep["rows"]}
    assert rows["stubs"] == "ok" and rows["docs_ci_reviewed"] == "ok"

    p = root / "migration" / "demo-migration-bindings.json"
    write_json(p, {"jobTypeBindings": [{"jobType": "a", "status": "stub"}], "readiness": {}})
    rep = readiness.evaluate(Project(root))
    rows = {r["check"]: r["state"] for r in rep["rows"]}
    assert rep["status"] == "NOT READY"
    assert rows["stubs"] == "failed" and rows["docs_ci_reviewed"] == "failed"


def test_readiness_cli_exit_codes(tmp_path):
    root = make_project(tmp_path)
    cli = [PY, str(script("readiness.py")), "--project", str(root)]
    bad = subprocess.run(cli, capture_output=True, text=True)
    assert bad.returncode == 1 and "quality_gate:missing" in bad.stdout
    record_all(root)
    ok = subprocess.run(cli, capture_output=True, text=True)
    assert ok.returncode == 0 and "READY" in ok.stdout


def test_run_checks_order_and_skip(tmp_path, monkeypatch):
    root = make_project(tmp_path)
    calls = []

    def fake_record(project, check_id, argv, cwd=None):
        calls.append((check_id, argv, cwd))
        return {"exitCode": 0}

    monkeypatch.setattr(evidence, "record", fake_record)
    # code_gate.py records its own sub-evidence and aggregate, so run_checks only invokes it
    monkeypatch.setattr(run_checks, "run_code_gate", lambda project: calls.append(("code_gate", [], None)) or 0)
    monkeypatch.setattr(run_checks, "find_mvn", lambda: "/x/mvn")
    monkeypatch.setattr(run_checks, "cluster_ready", lambda project: {"ok": True})
    monkeypatch.setattr(run_checks.shutil, "which", lambda n: "/x/npx")
    assert run_checks.main(["--project", str(root), "--skip", "cpt,runtime"]) == 0
    assert [c[0] for c in calls] == ["quality_gate", "bpmnlint", "parity", "code_gate", "dead_code"]
    assert "--no-evidence" in calls[2][1]
    assert "--lint" in calls[1][1]

    calls.clear()
    assert run_checks.main(["--project", str(root)]) == 0
    assert [c[0] for c in calls][-2:] == ["cpt", "runtime"]
    assert calls[-2][1][1:] == ["-q", "test"] and calls[-2][2] == Project(root).app
    assert "--deploy" in calls[-1][1] and "--baseline" not in calls[-1][1]

    calls.clear()
    (root / "migration" / "demo-c7-baseline.json").write_text(json.dumps({}), encoding="utf-8")
    run_checks.main(["--project", str(root), "--skip", "cpt"])
    assert "--baseline" in calls[-1][1]


def test_run_checks_without_npx_records_no_bpmnlint(tmp_path, monkeypatch, capsys):
    root = make_project(tmp_path)
    calls = []
    monkeypatch.setattr(evidence, "record", lambda p, cid, argv, cwd=None: calls.append(cid) or {"exitCode": 0})
    monkeypatch.setattr(run_checks, "run_code_gate", lambda project: 0)
    monkeypatch.setattr(run_checks.shutil, "which", lambda n: None)
    run_checks.main(["--project", str(root), "--skip", "cpt,runtime"])
    assert "bpmnlint" not in calls
    assert "npx" in capsys.readouterr().out


def test_run_checks_cluster_not_ready_records_neither_cpt_nor_runtime(tmp_path, monkeypatch, capsys):
    root = make_project(tmp_path)
    calls = []
    monkeypatch.setattr(evidence, "record", lambda p, cid, argv, cwd=None: calls.append(cid) or {"exitCode": 0})
    monkeypatch.setattr(run_checks, "run_code_gate", lambda project: 0)
    monkeypatch.setattr(run_checks, "find_mvn", lambda: "/x/mvn")
    monkeypatch.setattr(run_checks, "cluster_ready", lambda project: {"ok": False, "reason": "no cluster"})
    monkeypatch.setattr(run_checks.shutil, "which", lambda n: "/x/npx")
    run_checks.main(["--project", str(root)])
    assert "cpt" not in calls and "runtime" not in calls
    out = capsys.readouterr().out
    assert "cluster not ready: no cluster" in out and "docker" not in out.lower()
