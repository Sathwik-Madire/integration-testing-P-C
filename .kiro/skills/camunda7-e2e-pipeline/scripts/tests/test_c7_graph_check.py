"""camunda7/graph_check.py: passes on the three real backends (graph and bindings derived from their BPMN), and fails with a
named message on each broken link: bean, topic, form, decision, history time to live, stub, binding, scenario, results, toolchain."""
import json
import re
import shutil
import subprocess
import sys

import pytest

from c7fixtures import C7, REAL, build_artifacts, copy_backend, load, real_present, rewrite, save, write_surefire, cp

import graph_common as gc  # noqa: E402  (c7fixtures puts .claude/skills/orkest-core/scripts on the path)

TOOL = C7 / "graph_check.py"
LEAVE, LOAN, ASSET = REAL
BPMN = "backend/src/main/resources/processes"

pytestmark = pytest.mark.skipif(not real_present(), reason="the real projects under projects/ are not in this checkout")


def run(project, phase="all"):
    graph, bindings = (project / "requirements" / f"{project.name}-{x}.json" for x in ("req-graph", "design-bindings"))
    return subprocess.run([sys.executable, str(TOOL), "--req-graph", str(graph), "--bindings", str(bindings), "--project", str(project), "--phase", phase],
                          capture_output=True, text=True)


def errors(res):
    return [ln.strip() for ln in res.stdout.splitlines() if ln.strip().startswith("ERROR")]


def bindings_of(project):
    return project / "requirements" / f"{project.name}-design-bindings.json"


@pytest.fixture
def leave(tmp_path):
    project = copy_backend(LEAVE, tmp_path)
    build_artifacts(project)
    return project


@pytest.fixture
def asset(tmp_path):
    project = copy_backend(ASSET, tmp_path)
    build_artifacts(project)
    return project


@pytest.mark.parametrize("name", REAL)
def test_real_backend_passes_every_check(name, tmp_path):
    project = copy_backend(name, tmp_path)
    build_artifacts(project)
    res = run(project)
    assert res.returncode == 0, res.stdout + res.stderr
    assert "ERRORS   : 0" in res.stdout
    report = project / f"{name}-graph-check-report.jsonl"
    rows = [json.loads(line) for line in report.read_text(encoding="utf-8").splitlines()]
    assert [r["check"] for r in rows] == [1, 2, 3, "3b", "3c", 4, 5, 6, 7, 8, 9, 10] and {r["status"] for r in rows} == {"PASS"}


def test_phases_write_the_report_names_studio_reads(leave):
    assert run(leave, "code").returncode == 0
    assert (leave / f"{LEAVE}-graph-check-report.jsonl").is_file()
    assert run(leave, "tests").returncode == 0
    tests = [json.loads(line) for line in (leave / f"{LEAVE}-graph-check-tests-report.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [(r["check"], r["name"], r["status"]) for r in tests] == [(8, "TEST EXECUTION", "PASS")]
    assert run(leave, "code").returncode == 0  # a new code report removes the tests report it made stale
    assert not (leave / f"{LEAVE}-graph-check-tests-report.jsonl").exists()


def test_wrong_schema_is_refused(leave):
    data = load(bindings_of(leave))
    data["workerBindings"][0]["decision"] = "job-worker"
    save(bindings_of(leave), data)
    res = run(leave)
    assert res.returncode == 1 and "does not match the Camunda 7 schema" in res.stderr


# ------------------------------------------------------------------ the BPMN against the backend source
JAVA = "backend/src/main/java/com/acme/leave/delegate"

BROKEN_LEAVE = {
    "delegate bean not found in the BPMN": (f"{BPMN}/leave-request.bpmn", "${validateLeaveDetails}", "${noSuchBean}", "no bean named 'noSuchBean'"),
    "delegate bean not found in the source": (f"{JAVA}/LeaveDelegates.java", "JavaDelegate validateLeaveDetails(", "JavaDelegate validateDetails(", "no bean named 'validateLeaveDetails'"),
    "listener bean not found": (f"{BPMN}/leave-request.bpmn", "${leaveTaskListener}", "${ghostListener}", "no bean named 'ghostListener'"),
    "form not found": (f"{BPMN}/leave-request.bpmn", 'camunda:formRef="submitLeaveForm"', 'camunda:formRef="noSuchForm"', "formRef 'noSuchForm' matches no .form file"),
    "user task without assignment": (f"{BPMN}/leave-request.bpmn", ' camunda:assignee="${employeeId}"', "", "has no assignee, candidateGroups or candidateUsers"),
    "stub left": (f"{BPMN}/leave-request.bpmn",
                  'camunda:delegateExpression="${sendLeaveNotification}">\n      <bpmn:extensionElements>',
                  'camunda:delegateExpression="${sendLeaveNotification}">\n      <bpmn:extensionElements><camunda:properties><camunda:property name="stub" value="true" /></camunda:properties>',
                  "is still a stub"),
}


@pytest.mark.parametrize("case", sorted(BROKEN_LEAVE))
def test_broken_leave_backend_fails_with_the_message(case, leave):
    path, old, new, message = BROKEN_LEAVE[case]
    rewrite(leave / path, old, new)
    res = run(leave, "code")
    assert res.returncode == 1, res.stdout
    assert any(message in e for e in errors(res)), "\n".join(errors(res))


def test_external_task_topic_without_a_handler_fails(asset):
    rewrite(asset / "backend/src/main/java/com/acme/procurement/worker/WorkerRunner.java", 'handlers.put("finance.budget.check"', 'handlers.put("finance.budget.other"')
    res = run(asset, "code")
    assert res.returncode == 1
    assert any("no external-task handler for topic 'finance.budget.check'" in e for e in errors(res))


def test_decision_ref_without_a_dmn_decision_fails(asset):
    rewrite(asset / f"{BPMN}/itAssetProcurement.bpmn", 'camunda:decisionRef="D01_BudgetEligibility"', 'camunda:decisionRef="D99_Nothing"')
    res = run(asset, "code")
    assert res.returncode == 1 and any("decision 'D99_Nothing', which no DMN file" in e for e in errors(res))


def test_decision_binding_to_the_wrong_dmn_file_fails(asset):
    data = load(bindings_of(asset))
    data["decisionBindings"][0]["dmnFile"] = "D02_ApprovalRouting.dmn"
    save(bindings_of(asset), data)
    assert any("is not declared in D02_ApprovalRouting.dmn" in e for e in errors(run(asset, "code")))


def test_dmn_decision_without_history_time_to_live_fails(asset):
    dmn = asset / "backend/src/main/resources/dmn/D01_BudgetEligibility.dmn"
    assert "historyTimeToLive" in dmn.read_text(encoding="utf-8")
    import re
    dmn.write_text(re.sub(r'\s+camunda:historyTimeToLive="[^"]*"', "", dmn.read_text(encoding="utf-8")), encoding="utf-8")
    config = asset / "backend/src/main/resources/application.yaml"
    config.write_text(re.sub(r"(?i).*history-?time-?to-?live.*\n", "", config.read_text(encoding="utf-8")), encoding="utf-8")
    assert any("DMN decision 'D01_BudgetEligibility'" in e for e in errors(run(asset, "code")))


# ------------------------------------------------------------------ the bindings
def test_connector_bindings_are_refused(leave):
    data = load(bindings_of(leave))
    data["connectorBindings"] = [{"connectorNodeId": "C1", "decision": "ootb", "decisionReason": "x", "templateId": "t", "templateVersion": 1,
                                  "modelerTemplateVersion": 1, "confirmedAt": "2026-01-01", "bpmnElementId": "NotifySubmitted"}]
    save(bindings_of(leave), data)
    assert any("Camunda 8 element templates" in e for e in errors(run(leave, "code")))


def test_unbound_step_fails(leave):
    data = load(bindings_of(leave))
    dropped = data["stepBindings"].pop(0)
    save(bindings_of(leave), data)
    assert any(f"Step {dropped['stepNodeId']} has no stepBindings entry" in e for e in errors(run(leave, "code")))


def test_binding_to_a_missing_element_fails(leave):
    data = load(bindings_of(leave))
    data["stepBindings"][0]["bpmnElementIds"] = ["Ghost"]
    save(bindings_of(leave), data)
    assert any("BPMN element 'Ghost' does not exist" in e for e in errors(run(leave, "code")))


def test_worker_type_that_differs_from_the_bpmn_fails(leave):
    data = load(bindings_of(leave))
    data["workerBindings"][0]["workerType"] = "otherBean"
    save(bindings_of(leave), data)
    assert any("workerType 'otherBean' differs" in e for e in errors(run(leave, "code")))


def test_service_task_without_a_worker_binding_fails(leave):
    data = load(bindings_of(leave))
    dropped = data["workerBindings"].pop(0)
    save(bindings_of(leave), data)
    assert any(f"'{dropped['bpmnElementId']}' in" in e and "has no workerBindings entry" in e for e in errors(run(leave, "code")))


def test_element_traced_to_no_binding_fails(leave):
    data = load(bindings_of(leave))
    dropped = data["stepBindings"].pop(0)
    data["workerBindings"] = [w for w in data["workerBindings"] if w["bpmnElementId"] not in dropped["bpmnElementIds"]]
    save(bindings_of(leave), data)
    assert any("traces to no step, worker or decision binding" in e for e in errors(run(leave, "code")))


# ------------------------------------------------------------------ tests
def test_sequence_flow_no_scenario_covers_fails(leave):
    data = load(bindings_of(leave))
    flow = data["testScenarios"][0]["coveredSequenceFlowIds"].pop()
    save(bindings_of(leave), data)
    assert any(f"'{flow}'" in e and "not covered by any test scenario" in e for e in errors(run(leave, "code")))


def test_scenario_naming_a_missing_test_method_fails(leave):
    data = load(bindings_of(leave))
    data["testScenarios"][0]["testMethod"] = "noSuchTest"
    save(bindings_of(leave), data)
    assert any("has no test method 'noSuchTest'" in e for e in errors(run(leave, "code")))


def test_no_surefire_reports_fails_the_tests_phase(leave):
    shutil.rmtree(leave / "backend" / "target")
    res = run(leave, "tests")
    assert res.returncode == 1 and any("No surefire reports" in e for e in errors(res))


@pytest.mark.parametrize("status,message", [("failed", "did not pass"), ("skipped", "was skipped")])
def test_failed_or_skipped_scenario_fails_the_tests_phase(status, message, leave):
    data = load(bindings_of(leave))
    s = data["testScenarios"][0]
    write_surefire(cp.Backend(leave), s["testClass"], s["testMethod"], status)
    res = run(leave, "tests")
    assert res.returncode == 1 and any(message in e for e in errors(res))


def test_scenario_without_a_surefire_entry_fails_the_tests_phase(leave):
    data = load(bindings_of(leave))
    data["testScenarios"][0]["testMethod"] = "otherMethodNotRun"
    save(bindings_of(leave), data)
    assert any("has no entry in the surefire reports" in e for e in errors(run(leave, "tests")))


# ------------------------------------------------------------------ the toolchain never passes silently
def test_a_toolchain_that_cannot_run_is_an_error(leave, tmp_path, monkeypatch):
    sys.path.insert(0, str(C7))
    import graph_check
    monkeypatch.setattr(cp, "TOOL_DIR", tmp_path / "no-node-modules")
    report = gc.Report("x")
    graph_check.check_9(cp.Backend(leave), report)
    assert report.error_count == 1
    assert "npm install" in report.current["issues"][0]["message"]


def test_a_lint_error_in_a_model_fails_the_check(leave):
    rewrite(leave / f"{BPMN}/leave-request.bpmn", 'sourceRef="SubmitLeave" targetRef="NotifySubmitted"', 'sourceRef="SubmitLeave" targetRef="NoSuchTarget"')
    res = run(leave, "code")
    assert res.returncode == 1 and any("camunda-tool" in e for e in errors(res))
