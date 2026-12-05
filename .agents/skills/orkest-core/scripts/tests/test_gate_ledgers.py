"""Every gate says which checks ran and which were skipped (with the reason), and fails instead of passing when it could not check."""
import json
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.dont_write_bytecode = True
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import graph_common as gc  # noqa: E402
import security_gate as sg  # noqa: E402
from engine_tools import engine_dirs, tool as engine_tool  # noqa: E402


def run_tool(*args):
    return subprocess.run([sys.executable, *map(str, args)], capture_output=True, text=True, encoding="utf-8", errors="replace")


def test_graph_report_writes_what_ran_and_what_was_skipped_beside_the_rows(tmp_path):
    report = gc.Report("demo")
    report.begin("1", "STALENESS")
    report.ok("fresh")
    report.begin("2", "COVERAGE")
    report.ledger.skip("2", "COVERAGE", "no models yet")
    report.ledger.note_phase(gc.PHASE_CODE, "8")
    report.write(tmp_path, (gc.PHASE_CODE,))
    rows = [json.loads(line) for line in (tmp_path / "demo-graph-check-report.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [r["check"] for r in rows] == ["1", "2"], "the rows keep their contract"
    ledger = json.loads((tmp_path / "demo-graph-check-report.checks.json").read_text(encoding="utf-8"))
    assert [c["check"] for c in ledger["checksRan"]] == ["1"]
    skipped = {c["check"]: c["reason"] for c in ledger["checksSkipped"]}
    assert skipped["2"] == "no models yet" and "--phase tests" in skipped["8"]


def test_a_rewritten_code_report_removes_the_stale_tests_ledger(tmp_path):
    r = gc.Report("demo")
    r.begin("8", "TEST EXECUTION", gc.PHASE_TESTS)
    r.ok("ran")
    r.write(tmp_path, (gc.PHASE_TESTS,))
    assert (tmp_path / "demo-graph-check-tests-report.checks.json").is_file()
    r2 = gc.Report("demo")
    r2.begin("1", "X")
    r2.ok("ok")
    r2.write(tmp_path, (gc.PHASE_CODE,))
    assert not (tmp_path / "demo-graph-check-tests-report.checks.json").exists()


def test_schema_validation_fails_when_it_cannot_run(tmp_path, monkeypatch):
    schema = tmp_path / "s.json"
    schema.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(gc, "SCHEMA_VALIDATION", False)
    assert "jsonschema package is missing" in " ".join(gc.validate_schema({}, schema))
    monkeypatch.setattr(gc, "SCHEMA_VALIDATION", True)
    assert "is missing" in " ".join(gc.validate_schema({}, tmp_path / "nope.json"))


def test_security_verdict_lists_scanners_that_ran_and_were_skipped(tmp_path):
    sec = tmp_path / "security"
    sec.mkdir()
    (sec / "tools.json").write_text(json.dumps({"ran": ["scan_java"], "skipped": [{"tool": "semgrep", "reason": "not installed"}], "failed": []}), encoding="utf-8")
    (sec / "findings.json").write_text(json.dumps({"findings": []}), encoding="utf-8")
    (sec / "triage.json").write_text(json.dumps({"summary": "Reviewed."}), encoding="utf-8")
    result = sg.decide(sec, True)
    assert result["passed"] is True
    assert "scanner: scan_java" in result["checksRan"]
    assert result["checksSkipped"] == [{"check": "scanner: semgrep", "reason": "not installed", "optional": True}]


def test_security_verdict_cannot_pass_when_the_scanner_recorded_nothing_about_what_it_ran(tmp_path):
    sec = tmp_path / "security"
    sec.mkdir()
    (sec / "findings.json").write_text(json.dumps({"findings": []}), encoding="utf-8")
    (sec / "triage.json").write_text(json.dumps({"summary": "Reviewed."}), encoding="utf-8")
    result = sg.decide(sec, True)
    assert result["passed"] is False
    assert any("tools.json is missing" in r for r in result["reasons"])


@pytest.mark.parametrize("tool", ["camunda/bpmn_quality_gate.py", "camunda7/bpmn_quality_gate.py", "kogito/kogito_quality_gate.py", "temporal/temporal_quality_gate.py"])
def test_quality_gates_fail_on_an_empty_project_and_still_list_their_checks(tool, tmp_path):
    arg = "--project"
    res = run_tool(engine_tool(*tool.split("/")), arg, tmp_path / "nothing-here")
    assert res.returncode != 0, res.stdout + res.stderr
    out = res.stdout
    assert "SKIPPED" in out, out
