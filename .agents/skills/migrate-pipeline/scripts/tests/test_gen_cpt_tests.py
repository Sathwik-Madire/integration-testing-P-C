import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

import pytest
from mfixtures import MIGRATE, TOOLS, run_tool

sys.path.insert(0, str(TOOLS))
from c7c8.common import Project  # noqa: E402
from c7c8 import evidence  # noqa: E402

FIXTURE = MIGRATE / "tests" / "fixtures" / "loan-scenarios.json"
CPT_ONLY = MIGRATE / "tests" / "fixtures" / "loan-scenarios-cpt-only.json"
PKG_DIR = "loanoriginationcamunda7"
# An optional ported copy of the loan sample and a Maven to run it with; the slow test is skipped when either is missing.
#   ORKEST_LOAN_PORT_DIR  folder of the ported loan-origination-camunda-7 project
#   ORKEST_MVN            Maven executable (else `mvn` from the PATH)
_PORT_DIR = os.environ.get("ORKEST_LOAN_PORT_DIR")
OM2 = Path(_PORT_DIR) if _PORT_DIR else Path(tempfile.gettempdir()) / "orkest-loan-port-not-set"
MVN = os.environ.get("ORKEST_MVN") or shutil.which("mvn") or "mvn"

BASELINE = {
    "blocked-domain": {"endEvents": ["End_LoanDeclined"],
                       "variables": {"creditScore": 786, "creditCheckedAt": "2026-10-22T17:10:04.918+0530",
                                     "applicantName": "Ken Thompson", "lastNotification": "DECLINED"}},
    "auto-approved": {"endEvents": ["End_RiskAssessed", "End_LoanApproved"],
                      "variables": {"creditScore": 772, "fraudSuspected": False,
                                    "riskResult": {"riskLevel": "LOW", "maxInterestRate": 4.2}}},
}


def _build(ws, scenario_files=(FIXTURE,), baseline=BASELINE):
    assert run_tool("convert_models.py", "--project", str(ws), "--converter", "builtin", "--force").returncode == 0
    assert run_tool("generate_app.py", "--project", str(ws)).returncode == 0
    args = ["--project", str(ws)]
    for f in scenario_files:
        args += ["--scenarios", str(f)]
    if baseline is not None:
        bl = ws / "baseline.json"
        bl.write_text(json.dumps(baseline), encoding="utf-8")
        args += ["--baseline", str(bl)]
    done = run_tool("gen_cpt_tests.py", *args)
    assert done.returncode == 0, done.stdout + done.stderr
    return done


def _source(ws):
    return (ws / "app" / "src" / "test" / "java" / PKG_DIR / "LoanOriginationScenarioTest.java").read_text(encoding="utf-8")


def test_one_test_per_scenario_with_exact_values(workspace):
    _build(workspace)
    src = _source(workspace)
    ids = [s["scenarioId"] for s in json.loads(FIXTURE.read_text(encoding="utf-8"))]
    assert len(re.findall(r"@Test\b", src)) == len(ids)
    for sid in ids:
        assert f'"{sid}"' in src
    assert '"creditScore", 786' in src and '"creditScore", 772' in src
    assert '"applicantName", "Ken Thompson"' in src
    assert '"fraudSuspected", false' in src
    assert 'vars("riskLevel", "LOW", "maxInterestRate", 4.2)' in src
    assert 'hasCompletedElements("End_RiskAssessed", "End_LoanApproved")' in src


def test_ignored_value_is_presence_only(workspace):
    _build(workspace)
    src = _source(workspace)
    assert "2026-10-22T17:10:04" not in src
    assert 'hasVariableNames("creditCheckedAt")' in src
    assert '"creditCheckedAt", "' not in src


def test_real_workers_are_not_mocked(workspace):
    _build(workspace)
    src = _source(workspace)
    assert "mockJobWorker" not in src
    assert "@CamundaSpringProcessTest" in src


def test_steps_use_cpt_api(workspace):
    _build(workspace, (FIXTURE, CPT_ONLY))
    src = _source(workspace)
    assert 'context.completeUserTask(byElementId("Task_ReviewLoan")' in src
    assert 'publish(' in src and '"DocumentsReceived"' in src
    assert "context.increaseTime(Duration.parse(\"PT73H\"))" in src
    assert 'hasCompletedElements("End_ReviewExpired")' in src


def test_expected_fields_win_over_baseline(workspace, tmp_path):
    scen = tmp_path / "s.json"
    scen.write_text(json.dumps([{"scenarioId": "x", "processId": "loan-origination", "variables": {"a": 1},
                                 "steps": [], "expectedEndEventIds": ["End_LoanDeclined"],
                                 "expectedVariables": {"creditScore": 5}}]), encoding="utf-8")
    _build(workspace, (scen,), baseline={"x": {"endEvents": ["Other"], "variables": {"creditScore": 9}}})
    src = _source(workspace)
    assert '"creditScore", 5' in src and "Other" not in src and '"creditScore", 9' not in src


def test_claim_step_and_wait_step(workspace, tmp_path):
    scen = tmp_path / "s.json"
    scen.write_text(json.dumps([{"scenarioId": "c", "processId": "loan-origination", "variables": {},
                                 "steps": [{"action": "claim-user-task", "elementId": "Task_ReviewLoan", "assignee": "demo"},
                                           {"action": "wait", "seconds": 1}],
                                 "expectedEndEventIds": ["End_LoanDeclined"]}]), encoding="utf-8")
    _build(workspace, (scen,), baseline=None)
    src = _source(workspace)
    assert 'claim(client, pi, "Task_ReviewLoan", "demo")' in src
    assert "Thread.sleep(1000L)" in src


def test_uncovered_end_events_printed_and_uncovered_process_gets_open_item(workspace, tmp_path):
    scen = tmp_path / "s.json"
    scen.write_text(json.dumps([{"scenarioId": "only", "processId": "other-process", "variables": {},
                                 "steps": [], "expectedEndEventIds": ["End_X"]}]), encoding="utf-8")
    done = _build(workspace, (scen,), baseline=None)
    assert "'loan-origination' has no scenario" in done.stdout
    bindings = json.loads(next((workspace / "migration").glob("*-bindings.json")).read_text(encoding="utf-8"))
    assert any(o["id"] == "OI-cpt-loan-origination" and o["status"] == "open" for o in bindings["openItems"])


def test_uncovered_end_events_listed(workspace, tmp_path):
    scen = tmp_path / "s.json"
    scen.write_text(json.dumps([{"scenarioId": "d", "processId": "loan-origination", "variables": {},
                                 "steps": [], "expectedEndEventIds": ["End_LoanDeclined"]}]), encoding="utf-8")
    done = _build(workspace, (scen,), baseline=None)
    assert "End_LoanApproved" in done.stdout and "End_ReviewExpired" in done.stdout
    assert "End_LoanDeclined']" not in done.stdout


def test_waived_end_event_not_listed(workspace, tmp_path):
    bindings_path = next((workspace / "migration").glob("*-bindings.json"))
    b = json.loads(bindings_path.read_text(encoding="utf-8"))
    b["scenarioWaivers"] = [{"elementId": "End_ReviewExpired", "reason": "timer path needs time travel"}]
    bindings_path.write_text(json.dumps(b), encoding="utf-8")
    done = _build(workspace)
    assert "End_ReviewExpired" not in done.stdout


def test_cpt_only_fixture_covers_review_expired():
    scen = json.loads(CPT_ONLY.read_text(encoding="utf-8"))
    assert [s["scenarioId"] for s in scen] == ["review-expired"]
    assert scen[0]["expectedEndEventIds"] == ["End_ReviewExpired"]
    assert scen[0]["steps"][0] == {"action": "wait-time", "duration": "PT73H", "elementId": "Task_ReviewLoan"}


@pytest.mark.slow
def test_generated_cpt_suite_runs_green_on_loan_workspace(workspace):
    ported = OM2 / "app" / "src" / "main" / "java"
    if not ported.is_dir():
        pytest.skip("ported loan workers not available (set ORKEST_LOAN_PORT_DIR to run this test)")
    base = OM2 / "migration" / "loan-origination-camunda-7-c7-baseline.json"
    baseline = json.loads(base.read_text(encoding="utf-8")) if base.is_file() else BASELINE
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    fixes = [["insert-gateways"], ["set-correlation", "--message", "DocumentsReceived", "--key", "businessKey"],
             ["map-error-variables", "--error", "LOAN_REJECTED", "--vars", "creditScore,creditCheckedAt,reviewSla"]]
    for fx in fixes:
        done = run_tool("fix_models.py", "--project", str(workspace), *fx)
        assert done.returncode == 0, done.stdout + done.stderr
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    app_java = workspace / "app" / "src" / "main" / "java"
    shutil.rmtree(app_java)
    shutil.copytree(ported, app_java)
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    bl = workspace / "baseline.json"
    bl.write_text(json.dumps(baseline), encoding="utf-8")
    done = run_tool("gen_cpt_tests.py", "--project", str(workspace), "--scenarios", str(FIXTURE),
                    "--scenarios", str(CPT_ONLY), "--baseline", str(bl))
    assert done.returncode == 0, done.stdout + done.stderr
    ev = evidence.record(Project(workspace), "cpt", [MVN, "-q", "test", "-f", str(workspace / "app" / "pom.xml")])
    assert ev["exitCode"] == 0, ev["stderrTail"]


def test_scenario_id_cannot_break_out_of_the_comment(workspace):
    """Security audit PEGA-10: a scenario id with a line break or a unicode escape stays inside its // comment."""
    import gen_cpt_tests as g

    bs = chr(92)
    hostile = 'a"' + chr(10) + 'Runtime.getRuntime().exec("calc");' + chr(10) + '// ' + bs + 'u000a b'
    code = g.test_method({"scenarioId": hostile, "processId": "p", "variables": {}, "steps": []}, {})
    comment_lines = [ln for ln in code.splitlines() if "Runtime.getRuntime" in ln]
    assert comment_lines and all(ln.lstrip().startswith("//") for ln in comment_lines), code
    assert bs + "u000a" not in code.lower()
