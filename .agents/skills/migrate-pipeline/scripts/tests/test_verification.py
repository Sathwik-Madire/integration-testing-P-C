"""verification.py: static review and per-BPMN dynamic cases, each tied to the tests that exist."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from mfixtures import run_tool
import verification as v


def _converted(workspace: Path) -> Path:
    done = run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin")
    assert done.returncode == 0, done.stdout + done.stderr
    return workspace


def _run(ws: Path, *args: str):
    return run_tool("verification.py", "--project", str(ws), *args)


def _result(ws: Path) -> dict:
    done = _run(ws, "run", "--json")
    assert done.returncode == 0, done.stdout + done.stderr
    return json.loads(done.stdout)


def _bindings(ws: Path) -> tuple[Path, dict]:
    path = ws / "migration" / f"{ws.name}-migration-bindings.json"
    return path, json.loads(path.read_text(encoding="utf-8"))


def _loan(r: dict) -> dict:
    return next(p for p in r["dynamic"]["processes"] if p["processId"] == "loan-origination")


# ---------------------------------------------------------------- the cases of one BPMN, from its own structure
def test_cases_come_from_the_process_itself(workspace):
    ws = _converted(workspace)
    cases = _loan(_result(ws))["cases"]
    kinds = {c["kind"] for c in cases}
    assert {"path", "boundary", "message", "worker-contract", "idempotency", "decision", "decision-rule"} <= kinds
    boundary = [c["title"] for c in cases if c["kind"] == "boundary"]
    assert any("Error boundary" in t for t in boundary) and any("Timer boundary" in t for t in boundary)
    assert sum(c["kind"] == "decision-rule" for c in cases) == 6   # the six rules of the loan risk table
    assert {c["jobType"] for c in cases if c["kind"] == "worker-contract"} >= {"creditScoreDelegate", "fraud-check"}


def test_a_path_names_the_gateway_and_the_branch(workspace):
    titles = [c["title"] for c in _loan(_result(_converted(workspace)))["cases"] if c["kind"] == "path"]
    assert any("Manual review needed?: yes" in t for t in titles)
    assert any(t.startswith("Path inside Risk assessment") for t in titles)


def test_a_different_bpmn_gets_different_cases(tmp_path):
    simple = tmp_path / "simple.bpmn"
    simple.write_text(
        '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0">'
        '<bpmn:process id="p" isExecutable="true"><bpmn:startEvent id="s"/><bpmn:serviceTask id="t" name="Do it"><bpmn:extensionElements><zeebe:taskDefinition type="doIt"/></bpmn:extensionElements></bpmn:serviceTask>'
        '<bpmn:endEvent id="e" name="Done"/><bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="t"/><bpmn:sequenceFlow id="f2" sourceRef="t" targetRef="e"/></bpmn:process></bpmn:definitions>',
        encoding="utf-8")
    cases = v.bpmn_cases(simple)[0]["cases"]
    assert [c["kind"] for c in cases] == ["path", "worker-contract", "idempotency"]
    assert cases[0]["title"] == "Path to Done" and cases[0]["flows"] == ["f1", "f2"]


def test_a_loop_does_not_run_forever(tmp_path):
    loop = tmp_path / "loop.bpmn"
    loop.write_text(
        '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process id="p"><bpmn:startEvent id="s"/>'
        '<bpmn:exclusiveGateway id="g" name="Again?"/><bpmn:endEvent id="e"/><bpmn:sequenceFlow id="a" sourceRef="s" targetRef="g"/>'
        '<bpmn:sequenceFlow id="b" name="again" sourceRef="g" targetRef="g"/><bpmn:sequenceFlow id="c" name="stop" sourceRef="g" targetRef="e"/></bpmn:process></bpmn:definitions>',
        encoding="utf-8")
    paths = [c for c in v.bpmn_cases(loop)[0]["cases"] if c["kind"] == "path"]
    assert len(paths) == 1 and "Again?: stop" in paths[0]["title"]


# ---------------------------------------------------------------- what exists, and what is missing
def test_with_no_tests_every_path_is_a_gap_and_the_gate_fails(workspace):
    ws = _converted(workspace)
    loan = _loan(_result(ws))
    assert loan["summary"]["gaps"] >= 5 and loan["summary"]["passed"] == 0
    assert loan["coverage"]["flowsCovered"] == 0
    gate = _run(ws, "gate")
    assert gate.returncode == 1 and "no scenario for Path" in gate.stdout


def test_a_scenario_that_names_its_end_event_covers_the_path_but_says_how_exactly(workspace):
    ws = _converted(workspace)
    path, b = _bindings(ws)
    approved = next(c for c in _loan(_result(ws))["cases"] if c["kind"] == "path" and "to Loan approved" in c["title"])["elements"][-1]
    b["testScenarios"] = [{"scenarioId": "auto-approved", "processId": "loan-origination", "variables": {}, "steps": [], "expectedEndEventIds": [approved]}]
    path.write_text(json.dumps(b), encoding="utf-8")
    cases = [c for c in _loan(_result(ws))["cases"] if c["kind"] == "path" and c["elements"][-1] == approved]
    assert cases and all(c["status"] == "covered-not-run" and c["precision"] == "end-event" and c["coveredBy"] == ["auto-approved"] for c in cases)


def test_recorded_elements_cover_a_path_exactly_and_a_failed_run_shows_as_failed(workspace):
    ws = _converted(workspace)
    path, b = _bindings(ws)
    first = next(c for c in _loan(_result(ws))["cases"] if c["kind"] == "path")
    b["testScenarios"] = [{"scenarioId": "high-risk", "processId": "loan-origination", "variables": {}, "steps": [], "coveredElementIds": first["elements"], "coveredSequenceFlowIds": first["flows"]}]
    path.write_text(json.dumps(b), encoding="utf-8")
    evidence = ws / "migration" / f"{ws.name}-runtime-evidence.json"
    evidence.write_text(json.dumps({"results": [{"scenarioId": "high-risk", "processId": "loan-origination", "status": "failed", "log": ["boom"]}]}), encoding="utf-8")
    case = next(c for c in _loan(_result(ws))["cases"] if c["id"] == first["id"])
    assert case["status"] == "failed" and case["precision"] == "exact"
    assert _run(ws, "gate").returncode == 1
    evidence.write_text(json.dumps({"results": [{"scenarioId": "high-risk", "processId": "loan-origination", "status": "passed", "log": []}]}), encoding="utf-8")
    assert next(c for c in _loan(_result(ws))["cases"] if c["id"] == first["id"])["status"] == "passed"


def test_process_test_results_are_read_from_the_surefire_files(workspace):
    ws = _converted(workspace)
    path, b = _bindings(ws)
    first = next(c for c in _loan(_result(ws))["cases"] if c["kind"] == "path")
    b["testScenarios"] = [{"scenarioId": "low-score", "processId": "loan-origination", "variables": {}, "steps": [], "coveredElementIds": first["elements"]}]
    path.write_text(json.dumps(b), encoding="utf-8")
    reports = ws / "app" / "target" / "surefire-reports"
    reports.mkdir(parents=True)
    (reports / "TEST-x.xml").write_text('<testsuite><testcase name="scenarioLowScore"/><testcase name="other"><failure/></testcase></testsuite>', encoding="utf-8")
    assert next(c for c in _loan(_result(ws))["cases"] if c["id"] == first["id"])["status"] == "passed"
    (reports / "TEST-x.xml").write_text('<testsuite><testcase name="scenarioLowScore"><failure message="x"/></testcase></testsuite>', encoding="utf-8")
    assert next(c for c in _loan(_result(ws))["cases"] if c["id"] == first["id"])["status"] == "failed"


def test_a_worker_test_in_the_app_turns_a_proposal_into_a_covered_case(workspace):
    ws = _converted(workspace)
    tests = ws / "app" / "src" / "test" / "java"
    tests.mkdir(parents=True)
    (tests / "CreditScoreWorkerTest.java").write_text('class CreditScoreWorkerTest { @Test void creditScoreDelegate_outputs() {} @Test void runsTwiceIdempotent() {} }', encoding="utf-8")
    cases = _loan(_result(ws))["cases"]
    by = {(c["kind"], c.get("jobType")): c["status"] for c in cases if c.get("jobType")}
    assert by[("worker-contract", "creditScoreDelegate")] == "covered-not-run"
    assert by[("worker-contract", "fraud-check")] == "proposed"
    created = _result(ws)["testsCreated"]
    assert created == [{"file": "app/src/test/java/CreditScoreWorkerTest.java", "tests": 2, "kind": "unit test"}]


# ---------------------------------------------------------------- static review
def _static(ws: Path) -> dict:
    return {c["id"]: c for c in _result(ws)["static"]["checks"]}


def test_static_checks_wait_for_code_and_never_fail_on_nothing(workspace):
    s = _static(_converted(workspace))
    assert s["S1"]["status"] == "pass" and s["S15"]["status"] == "pass"
    assert s["S5"]["status"] == "not-run" and s["S6"]["status"] == "not-run" and s["S11"]["status"] == "not-run"


def test_an_old_expression_kept_in_a_task_header_is_a_note_not_a_failure(workspace):
    ws = _converted(workspace)
    model = next((ws / "resources").glob("*.bpmn"))
    text = model.read_text(encoding="utf-8")
    assert "${" not in text.replace('value="${creditScoreDelegate}"', "")   # the converted sample keeps the trace only in a header
    s = _static(ws)["S1"]
    assert s["status"] in ("pass", "warn")
    if 'value="${creditScoreDelegate}"' in text:
        assert s["status"] == "warn" and "trace" in s["detail"]
    # An expression anywhere executable still fails.
    model.write_text(text.replace('sourceRef="', 'foo="${x}" sourceRef="', 1), encoding="utf-8")
    assert _static(ws)["S1"]["status"] == "fail"


def test_static_checks_find_camunda_7_leftovers_and_a_missing_worker(workspace):
    ws = _converted(workspace)
    java = ws / "app" / "src" / "main" / "java" / "x"
    java.mkdir(parents=True)
    (java / "Old.java").write_text('import org.camunda.bpm.engine.delegate.JavaDelegate;\nclass Old { @JobWorker(type = "creditScoreDelegate") void a() { try { x(); } catch (Exception e) { } } } // TODO later\n', encoding="utf-8")
    model = next((ws / "resources").glob("*.bpmn"))
    model.write_text(model.read_text(encoding="utf-8").replace("<bpmn:process", '<bpmn:process camunda:historyTimeToLive="1"', 1), encoding="utf-8")
    s = _static(ws)
    assert s["S6"]["status"] == "fail" and "Old.java" in s["S6"]["detail"]
    assert s["S5"]["status"] == "fail" and "fraud-check" in s["S5"]["detail"]
    assert s["S7"]["status"] == "warn"
    assert s["S11"]["status"] == "warn" and "not rethrown" in s["S11"]["detail"]
    assert s["S1"]["status"] == "fail"


def test_a_literal_credential_fails_the_secrets_check_without_printing_it(workspace):
    ws = _converted(workspace)
    res = ws / "app" / "src" / "main" / "resources"
    res.mkdir(parents=True)
    (res / "application.yaml").write_text("camunda:\n  client:\n    auth:\n      client-secret: Sup3r-Secret-Value\n", encoding="utf-8")
    done = _run(ws, "run", "--json")
    assert "Sup3r-Secret-Value" not in done.stdout
    assert {c["id"]: c for c in json.loads(done.stdout)["static"]["checks"]}["S15"]["status"] == "fail"


# ---------------------------------------------------------------- the report a developer reads
def test_every_run_can_leave_a_numbered_report(workspace):
    ws = _converted(workspace)
    assert _run(ws, "run", "--report").returncode == 0
    assert _run(ws, "run", "--report").returncode == 0
    docs = sorted(p.name for p in (ws / "docs").glob("*-verification-report-v*.md"))
    assert docs == [f"{ws.name}-verification-report-v1.md", f"{ws.name}-verification-report-v2.md"]
    text = (ws / "docs" / docs[-1]).read_text(encoding="utf-8")
    assert "## Static testing" in text and "## Dynamic testing" in text and "Loan Origination" in text and "GAP: no scenario" in text


@pytest.mark.parametrize("path", ["MIGRATION_REPORT.md"])
def test_the_gate_with_nothing_to_check_passes(workspace, path):
    # Before any model is converted there is nothing to fail.
    assert _run(workspace, "gate").returncode == 0
