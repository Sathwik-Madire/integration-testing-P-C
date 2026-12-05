"""Gap 2: under Studio's signatures the READY verdict needs a run of the evidence checks that STUDIO recorded and signed.

The agent can write any file under .camunda-migration/validation; it cannot sign. Design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md ("Gap 2").
The signature itself is checked in Node (.claude/skills/orkest-core/scripts/trusted_results.js, tested in trusted_results.test.js); here the row the gate adds, and one real pass through the Node verifier.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

import readiness
import trust_client
from c7c8.common import Project

# A throw-away Ed25519 public key (no secret exists for it): its presence in the Studio folder is what switches the gate into signed mode.
PUBLIC_KEY = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAITe3Yj9rnWZzphtcQMM4+ROeQUDINOYVJ5/EXNxG1Pw=\n-----END PUBLIC KEY-----\n"


def _project(tmp_path) -> Project:
    root = tmp_path / "demo"
    (root / "resources").mkdir(parents=True)
    (root / "app" / "src").mkdir(parents=True)
    (root / "resources" / "p.bpmn").write_text("<x/>", encoding="utf-8")
    return Project(root)


def _studio_home(monkeypatch, tmp_path) -> Path:
    home = tmp_path / "studio-signed"
    home.mkdir()
    (home / "approval-key.pub.pem").write_text(PUBLIC_KEY, encoding="utf-8")
    monkeypatch.setenv("ORKEST_STUDIO_HOME", str(home))
    return home


def test_without_studio_there_is_no_extra_row_and_the_gate_behaves_as_it_always_did(tmp_path):
    project = _project(tmp_path)
    assert readiness.studio_run_row(project) is None
    rows = readiness.evaluate(project)["rows"]
    assert "studio_run" not in [r["check"] for r in rows]


@pytest.mark.parametrize("answer, state", [(trust_client.Trust("ok"), "ok"), (trust_client.Trust("failed", "the result is not the one Studio produced"), "failed")])
def test_the_row_follows_what_the_verifier_says(tmp_path, monkeypatch, answer, state):
    seen = {}

    def fake(project, kind, label, outputs=None):
        seen.update(kind=kind, label=label, outputs=outputs)
        return answer

    monkeypatch.setattr(trust_client, "result_trust", fake)
    row = readiness.studio_run_row(_project(tmp_path))
    assert row and row["check"] == "studio_run" and row["state"] == state
    assert seen == {"kind": "migration", "label": "run-checks", "outputs": [".camunda-migration/validation"]}
    if state == "failed":
        assert "studio_agent.js run migration run-checks" in row["detail"]
        assert answer.detail in row["detail"]


def test_a_failed_studio_row_makes_the_verdict_not_ready_even_when_every_evidence_file_is_green(tmp_path, monkeypatch):
    monkeypatch.setattr(trust_client, "result_trust", lambda *a, **k: trust_client.Trust("failed", "Studio has not run 'run-checks' for this project"))
    monkeypatch.setattr(readiness.evidence, "gate", lambda project: {"rows": [{"check": "quality_gate", "state": "ok", "detail": "written by the agent"}], "status": "READY"})
    monkeypatch.setattr(readiness, "extra_rows", lambda project: [])
    report = readiness.evaluate(_project(tmp_path))
    assert report["status"] == "NOT READY"
    assert report["rows"][-1]["check"] == "studio_run" and report["rows"][-1]["state"] == "failed"


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js, which does the signature check")
def test_in_signed_mode_evidence_the_agent_wrote_is_not_believed(tmp_path, monkeypatch):
    """The real verifier: Studio's key is in place, the agent wrote perfect-looking evidence, Studio never ran the checks."""
    _studio_home(monkeypatch, tmp_path)
    project = _project(tmp_path)
    evidence = project.root / ".camunda-migration" / "validation"
    evidence.mkdir(parents=True)
    (evidence / "quality_gate.json").write_text('{"exitCode": 0}', encoding="utf-8")
    row = readiness.studio_run_row(project)
    # Whatever the reason (here: this throw-away project is not inside the repository, so the run cannot even be named), nothing the agent wrote opens the gate.
    assert row is not None and row["state"] == "failed" and row["detail"]
    report = readiness.evaluate(project)
    assert report["status"] == "NOT READY"


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js, which does the signature check")
def test_the_verifier_fails_closed_when_node_cannot_answer(tmp_path, monkeypatch):
    _studio_home(monkeypatch, tmp_path)
    monkeypatch.setattr(trust_client, "_node", lambda: None)
    row = readiness.studio_run_row(_project(tmp_path))
    assert row is not None and row["state"] == "failed"
    assert "Node.js was not found" in row["detail"]


def test_the_command_is_run_from_the_repository_root_so_the_hint_works():
    """The hint names .claude/skills/orkest-core/scripts/studio_agent.js, which must exist where the agent runs it."""
    assert (Path(readiness.__file__).resolve().parents[2] / "orkest-core" / "scripts" / "studio_agent.js").is_file()
