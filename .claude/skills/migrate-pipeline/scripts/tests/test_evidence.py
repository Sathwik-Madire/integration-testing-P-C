"""Evidence recorder and READY gate."""
from __future__ import annotations

import hashlib
import os
import re
import subprocess
import sys
import time

from c7c8.common import Project, write_json
from c7c8.evidence import REQUIRED_CHECKS, gate, record, redact

PY = sys.executable


def _project(tmp_path):
    root = tmp_path / "demo"
    (root / "resources").mkdir(parents=True)
    (root / "app" / "src").mkdir(parents=True)
    (root / "resources" / "p.bpmn").write_text("<x/>", encoding="utf-8")
    return Project(root)


def _all_green(project):
    for cid in REQUIRED_CHECKS:
        assert record(project, cid, [PY, "-c", "print('ok')"])["exitCode"] == 0


def test_record_writes_exit_code_and_hash(tmp_path):
    p = _project(tmp_path)
    ev = record(p, "bpmnlint", [PY, "-c", "import sys; print('hi'); sys.stderr.write('boom'); sys.exit(3)"])
    assert ev["exitCode"] == 3
    assert ev["stdoutSha256"] == hashlib.sha256(b"hi\n").hexdigest() or ev["stdoutSha256"] == hashlib.sha256(b"hi\r\n").hexdigest()
    assert "boom" in ev["stderrTail"]
    for k in ("argv", "startedAt", "finishedAt", "gitHead"):
        assert k in ev
    assert (p.root / ".camunda-migration" / "validation" / "bpmnlint.json").is_file()


def test_record_git_head_is_40_hex_in_a_repo(tmp_path):
    p = _project(tmp_path)

    def git(*a):
        subprocess.run(["git", *a], cwd=p.root, check=True, capture_output=True)

    git("init", "-q")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
    head = record(p, "bpmnlint", [PY, "-c", "pass"])["gitHead"]
    assert re.fullmatch(r"[0-9a-f]{40}", head or "")


def test_record_git_head_is_none_outside_a_repo(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    p = _project(tmp_path)
    assert record(p, "bpmnlint", [PY, "-c", "pass"])["gitHead"] is None


def test_gate_stale_after_deleting_a_source_file(tmp_path):
    p = _project(tmp_path)
    src = p.root / "app" / "src" / "Gone.java"
    src.write_text("class Gone {}", encoding="utf-8")
    old = time.time() - 100
    for f in (src, p.resources / "p.bpmn", src.parent, p.resources):
        os.utime(f, (old, old))
    _all_green(p)
    assert gate(p)["status"] == "READY"
    time.sleep(0.05)
    src.unlink()
    g = gate(p)
    assert g["status"] == "NOT READY"
    assert all(r["state"] == "stale" for r in g["rows"] if r["check"] in REQUIRED_CHECKS)


def test_gate_stale_after_pom_edit(tmp_path):
    p = _project(tmp_path)
    pom = p.root / "app" / "pom.xml"
    pom.write_text("<project/>", encoding="utf-8")
    _all_green(p)
    assert gate(p)["status"] == "READY"
    future = time.time() + 100
    os.utime(pom, (future, future))
    assert gate(p)["status"] == "NOT READY"


def test_redact_masks_bearer_and_password():
    out = redact("Authorization: Bearer abc.def password=hunter2 token=xyz secret: s3 curl -H 'Bearer tok123'")
    for leak in ("abc.def", "hunter2", "xyz", "s3", "tok123"):
        assert leak not in out
    assert "<redacted>" in out


def test_gate_not_ready_when_check_missing(tmp_path):
    p = _project(tmp_path)
    record(p, "parity", [PY, "-c", "pass"])
    g = gate(p)
    assert g["status"] == "NOT READY"
    missing = [r["check"] for r in g["rows"] if r["state"] == "missing"]
    assert "quality_gate" in missing and "parity" not in missing


def test_gate_stale_after_model_edit(tmp_path):
    p = _project(tmp_path)
    _all_green(p)
    assert gate(p)["status"] == "READY"
    future = time.time() + 100
    os.utime(p.resources / "p.bpmn", (future, future))
    g = gate(p)
    assert g["status"] == "NOT READY"
    assert all(r["state"] == "stale" for r in g["rows"] if r["check"] in REQUIRED_CHECKS)


def test_gate_not_ready_when_check_failed_or_open_item(tmp_path):
    p = _project(tmp_path)
    _all_green(p)
    record(p, "cpt", [PY, "-c", "raise SystemExit(1)"])
    assert [r["state"] for r in gate(p)["rows"] if r["check"] == "cpt"] == ["failed"]
    record(p, "cpt", [PY, "-c", "pass"])
    p.migration.mkdir()
    write_json(p.bindings, {"openItems": [{"id": "OI-1", "status": "open"}]})
    assert gate(p)["status"] == "NOT READY"


def test_gate_ready_when_all_green(tmp_path):
    p = _project(tmp_path)
    _all_green(p)
    g = gate(p)
    assert g["status"] == "READY", g
    assert {r["check"] for r in g["rows"]} >= set(REQUIRED_CHECKS)


import json  # noqa: E402

import pytest  # noqa: E402

from mfixtures import run_tool  # noqa: E402


@pytest.mark.parametrize("text,secret", [
    ('{"password": "hunter2"}', "hunter2"),
    ('password="two words here"', "words"),
    ("curl -H 'Author" "ization: Basic dXNlcjpwYXNz' http://x", "dXNlcjpwYXNz"),
    ("run --password s3cr3tpw --verbose", "s3cr3tpw"),
    ("Cookie: session=abc123; other=zzz", "abc123"),
    ("x-api-key: AKIA999", "AKIA999"),
    ("--api-key=KEY777", "KEY777"),
    ('{"client_secret":"zz top"}', "zz top"),
    ("git clone https://deploy:pw9Secret@git.example.com/r.git", "pw9Secret"),
])
def test_redact_forms(text, secret):
    out = redact(text)
    assert secret not in out
    assert "<redacted>" in out


def _write_ev(p, cid, data):
    d = p.root / ".camunda-migration" / "validation"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{cid}.json").write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")


def _state(g, cid):
    return [r["state"] for r in g["rows"] if r["check"] == cid][0]


def test_gate_corrupt_evidence(tmp_path):
    p = _project(tmp_path)
    _all_green(p)
    _write_ev(p, "cpt", "{not json")
    _write_ev(p, "runtime", [1, 2])
    g = gate(p)
    assert g["status"] == "NOT READY"
    assert _state(g, "cpt") == "corrupt" and _state(g, "runtime") == "corrupt"


def test_gate_corrupt_open_items(tmp_path):
    p = _project(tmp_path)
    _all_green(p)
    p.migration.mkdir()
    write_json(p.bindings, {"openItems": ["oops", 3]})
    g = gate(p)
    assert g["status"] == "NOT READY" and _state(g, "open_items") == "corrupt"


@pytest.mark.parametrize("mutate", [
    lambda e: e.update(checkId="other"),
    lambda e: e.update(argv=[]),
    lambda e: e.pop("stdoutSha256"),
])
def test_gate_invalid_evidence(tmp_path, mutate):
    p = _project(tmp_path)
    _all_green(p)
    path = p.root / ".camunda-migration" / "validation" / "parity.json"
    ev = json.loads(path.read_text(encoding="utf-8"))
    mutate(ev)
    _write_ev(p, "parity", ev)
    g = gate(p)
    assert g["status"] == "NOT READY" and _state(g, "parity") == "invalid"


def test_migration_check_no_evidence_flag(tmp_path):
    root = tmp_path / "demo"
    (root / "resources").mkdir(parents=True)
    (root / "migration").mkdir()
    write_json(root / "migration" / "demo-c7-inventory.json", {"meta": {"sources": []}, "nodes": [], "findings": []})
    write_json(root / "migration" / "demo-migration-bindings.json", {})
    ok = run_tool("migration_check.py", "--project", str(root), "--no-evidence")
    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert "EVIDENCE" not in ok.stdout
    bad = run_tool("migration_check.py", "--project", str(root))
    assert bad.returncode == 1
    assert "EVIDENCE" in bad.stdout and "quality_gate:missing" in bad.stdout
