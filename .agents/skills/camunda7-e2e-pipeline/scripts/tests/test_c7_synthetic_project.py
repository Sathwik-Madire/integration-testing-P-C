"""graph_check.py and bpmn_quality_gate.py on a SYNTHETIC Camunda 7 backend written to tmp_path (no client data, no
projects/ folder). The sibling test_c7_graph_check.py and test_c7_quality_gate.py run the same logic on copies of the
real backends and skip when those are not in the checkout; this file keeps the traceability logic covered either way.

Every check except 9 (the camunda-tool toolchain, which needs node_modules and a fully drawn diagram) is asserted from
the report rows or messages, so the result does not depend on the machine's toolchain."""
import json
import subprocess
import sys

import pytest

from c7fixtures import C7, C7_BPMN, build_artifacts, load, rewrite, save

SLUG = "synthetic-order-approval"
PROCESSES = "backend/src/main/resources/processes"
BPMN = """<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="Defs" targetNamespace="http://example.org/synthetic">
  <bpmn:process id="orderApproval" name="Order approval" isExecutable="true" camunda:historyTimeToLive="P30D">
    <bpmn:startEvent id="Start" name="Order received"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="Check" name="Check order" camunda:delegateExpression="${checkOrder}"><bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:userTask id="Approve" name="Approve order" camunda:assignee="${approver}" camunda:formRef="approveForm" camunda:formRefBinding="latest"><bpmn:incoming>F2</bpmn:incoming><bpmn:outgoing>F3</bpmn:outgoing></bpmn:userTask>
    <bpmn:endEvent id="End" name="Order approved"><bpmn:incoming>F3</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="F1" sourceRef="Start" targetRef="Check" />
    <bpmn:sequenceFlow id="F2" sourceRef="Check" targetRef="Approve" />
    <bpmn:sequenceFlow id="F3" sourceRef="Approve" targetRef="End" />
  </bpmn:process>
</bpmn:definitions>
"""
DELEGATE = """package com.example.orders;

import org.camunda.bpm.engine.delegate.DelegateExecution;
import org.camunda.bpm.engine.delegate.JavaDelegate;
import org.springframework.stereotype.Component;

@Component("checkOrder")
public class CheckOrderDelegate implements JavaDelegate {
    @Override
    public void execute(DelegateExecution execution) {
        execution.setVariable("checked", true);
    }
}
"""
TEST = """package com.example.orders;

import org.junit.jupiter.api.Test;

class OrderApprovalTest {
    @Test
    void approvesAnOrder() {
    }
}
"""


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "projects" / SLUG
    files = {
        f"{PROCESSES}/orderApproval.bpmn": BPMN,
        "backend/src/main/resources/forms/approveForm.form": json.dumps({"id": "approveForm", "type": "default", "components": []}),
        "backend/src/main/resources/application.yaml": "camunda:\n  bpm:\n    generic-properties:\n      properties:\n        history-time-to-live: P30D\n",
        "backend/src/main/java/com/example/orders/CheckOrderDelegate.java": DELEGATE,
        "backend/src/test/java/com/example/orders/OrderApprovalTest.java": TEST,
        "backend/pom.xml": "<project><artifactId>orders</artifactId></project>",
    }
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    build_artifacts(root)
    return root


def run(project, phase="all"):
    graph, bindings = (project / "requirements" / f"{project.name}-{x}.json" for x in ("req-graph", "design-bindings"))
    return subprocess.run([sys.executable, str(C7 / "graph_check.py"), "--req-graph", str(graph), "--bindings", str(bindings),
                           "--project", str(project), "--phase", phase], capture_output=True, text=True)


def messages(project, phase="code"):
    res = run(project, phase)
    return [ln.strip() for ln in res.stdout.splitlines() if ln.strip().startswith("ERROR")]


def bindings_of(project):
    return project / "requirements" / f"{project.name}-design-bindings.json"


def test_synthetic_backend_passes_every_check_except_the_toolchain(project):
    run(project)
    report = project / f"{SLUG}-graph-check-report.jsonl"
    table = {str(r["check"]): r["status"] for r in map(json.loads, report.read_text(encoding="utf-8").splitlines())}
    table.pop("9", None)
    assert table == {k: "PASS" for k in ("1", "2", "3", "3b", "3c", "4", "5", "6", "7", "8", "10", "10b")}


def test_the_tests_phase_reads_the_surefire_report(project):
    run(project, "tests")
    tests = [json.loads(line) for line in (project / f"{SLUG}-graph-check-tests-report.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [(r["check"], r["status"]) for r in tests] == [(8, "PASS")]
    folder = project / "backend" / "target" / "surefire-reports"
    next(folder.iterdir()).write_text(
        '<testsuite><testcase classname="com.example.orders.OrderApprovalTest" name="approvesAnOrder"><failure message="x"/></testcase></testsuite>', encoding="utf-8")
    assert any("did not pass" in m for m in messages(project, "tests"))


STUB = '<bpmn:extensionElements><camunda:properties><camunda:property name="stub" value="true" /></camunda:properties></bpmn:extensionElements>'


@pytest.mark.parametrize("case,old,new,message", [
    ("bean missing in the BPMN", "${checkOrder}", "${noSuchBean}", "no bean named 'noSuchBean'"),
    ("form missing", 'camunda:formRef="approveForm"', 'camunda:formRef="ghost"', "formRef 'ghost' matches no .form file"),
    ("user task unassigned", ' camunda:assignee="${approver}"', "", "has no assignee"),
    ("stub left", 'camunda:delegateExpression="${checkOrder}">', 'camunda:delegateExpression="${checkOrder}">' + STUB, "is still a stub"),
])
def test_each_broken_link_is_named(project, case, old, new, message):
    rewrite(project / PROCESSES / "orderApproval.bpmn", old, new)
    assert any(message in m for m in messages(project)), messages(project)


def test_missing_history_time_to_live_is_named(project):
    rewrite(project / "backend/src/main/resources/application.yaml", "history-time-to-live: P30D", "other: x")
    rewrite(project / PROCESSES / "orderApproval.bpmn", ' camunda:historyTimeToLive="P30D"', "")
    assert any("no camunda:historyTimeToLive" in m for m in messages(project))


def test_binding_problems_are_named(project):
    data = load(bindings_of(project))
    data["workerBindings"][0]["workerType"] = "otherBean"
    save(bindings_of(project), data)
    assert any("workerType 'otherBean' differs" in m for m in messages(project))
    data["workerBindings"].pop(0)
    save(bindings_of(project), data)
    assert any("has no workerBindings entry" in m for m in messages(project))
    data = load(bindings_of(project))
    data["stepBindings"][0]["bpmnElementIds"] = ["Ghost"]
    save(bindings_of(project), data)
    assert any("BPMN element 'Ghost' does not exist" in m for m in messages(project))


def test_an_uncovered_flow_or_missing_test_method_is_named(project):
    data = load(bindings_of(project))
    flow = data["testScenarios"][0]["coveredSequenceFlowIds"].pop()
    save(bindings_of(project), data)
    assert any(f"'{flow}'" in m and "not covered by any test scenario" in m for m in messages(project))
    data["testScenarios"][0]["coveredSequenceFlowIds"].append(flow)
    data["testScenarios"][0]["testMethod"] = "noSuchTest"
    save(bindings_of(project), data)
    assert any("has no test method 'noSuchTest'" in m for m in messages(project))


def test_camunda8_connector_bindings_are_refused(project):
    data = load(bindings_of(project))
    data["connectorBindings"] = [{"connectorNodeId": "C1", "decision": "ootb", "decisionReason": "x", "templateId": "t", "templateVersion": 1,
                                  "modelerTemplateVersion": 1, "confirmedAt": "2026-01-01", "bpmnElementId": "Check"}]
    save(bindings_of(project), data)
    assert any("Camunda 8 element templates" in m for m in messages(project))


def run_gate(project):
    return subprocess.run([sys.executable, str(C7_BPMN / "bpmn_quality_gate.py"), "--project", str(project)], capture_output=True, text=True)


def test_quality_gate_names_model_problems_on_the_synthetic_backend(project):
    assert "ERROR FILE_NAME" not in run_gate(project).stdout
    folder = project / PROCESSES
    (folder / "orderApproval.bpmn").rename(folder / "order-approval.bpmn")
    assert "ERROR FILE_NAME" in run_gate(project).stdout
    (folder / "order-approval.bpmn").rename(folder / "orderApproval.bpmn")
    rewrite(folder / "orderApproval.bpmn", "<bpmn:definitions", '<bpmn:definitions xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"')
    res = run_gate(project)
    assert res.returncode == 1 and "ERROR CAMUNDA8_MODEL" in res.stdout
