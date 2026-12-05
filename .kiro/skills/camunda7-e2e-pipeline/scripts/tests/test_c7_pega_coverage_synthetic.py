"""camunda7/pega_coverage.py on a SYNTHETIC Pega graph, matrix and Camunda 7 backend written to tmp_path (no client data, no
projects/ folder). The sibling test_c7_pega_coverage.py asserts the same rules on a copy of a real backend and skips when the
real projects are not in the checkout; this file keeps the same behaviour covered either way.

Note: graph_check.py does not call pega_coverage.py; the Pega coverage check is the tool run as its own command, so these tests
call it the way the real tests do (a subprocess on --project)."""
import copy
import hashlib
import json
import shutil
import subprocess
import sys

import pytest

from c7fixtures import C7, C7_PEGA, build_artifacts, load, save

SLUG = "synthetic-order-approval"
TOOL = C7_PEGA / "pega_coverage.py"
PROCESS = "orderApproval"
PROCESSES = "backend/src/main/resources/processes"

GRAPH = {
    "graph_type": "pega_application_graph", "graph_version": "1",
    "workflows": [
        {"id": "wf1", "flow_name": "OrderFlow", "display_name": "Order flow",
         "nodes": [{"id": "__START__", "type": "start", "display_name": "Start"},
                   {"id": "Assignment1", "type": "assignment", "display_name": "Approve order"},
                   {"id": "Utility1", "type": "utility", "display_name": "Check order"}],
         "edges": [{"id": "T1", "from": "__START__", "to": "Assignment1", "condition": None},
                   {"id": "T2", "from": "Assignment1", "to": "Utility1", "condition": {"type": "Action", "when": "Approve"}}]},
        {"id": "wf2", "flow_name": "SystemFlow", "display_name": "System flow", "nodes": [], "edges": []},
    ],
}
# pegaId -> (kind, status, bpmn element id); the element names the pegaId in its bpmn:documentation
ROWS = {
    "wf1": ("workflow", "mapped", PROCESS),
    "wf1/__START__": ("step", "mapped", "Start"),
    "wf1/Assignment1": ("step", "mapped", "Approve"),
    "wf1/Utility1": ("step", "deviation", "Check"),
    "wf1/T2": ("edge", "mapped", "F2"),
    "wf2": ("workflow", "unsupported", None),
}
DOC = {e: pid for pid, (_, _, e) in ROWS.items() if e}


def doc(element_id):
    return f"<bpmn:documentation>{DOC[element_id]}</bpmn:documentation>" if element_id in DOC else ""


BPMN = f"""<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="Defs" targetNamespace="http://example.org/synthetic">
  <bpmn:process id="{PROCESS}" name="Order approval" isExecutable="true" camunda:historyTimeToLive="P30D">{doc(PROCESS)}
    <bpmn:startEvent id="Start" name="Order received">{doc("Start")}<bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="Approve" name="Approve order" camunda:assignee="${{approver}}">{doc("Approve")}<bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing></bpmn:userTask>
    <bpmn:serviceTask id="Check" name="Check order" camunda:delegateExpression="${{checkOrder}}">{doc("Check")}<bpmn:incoming>F2</bpmn:incoming><bpmn:outgoing>F3</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:endEvent id="End" name="Order approved"><bpmn:incoming>F3</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="F1" sourceRef="Start" targetRef="Approve" />
    <bpmn:sequenceFlow id="F2" sourceRef="Approve" targetRef="Check">{doc("F2")}</bpmn:sequenceFlow>
    <bpmn:sequenceFlow id="F3" sourceRef="Check" targetRef="End" />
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
TEST_CLASS = "com.example.orders.OrderApprovalTest"


def mapping_for(graph_path):
    rows = []
    for pid, (kind, status, element) in ROWS.items():
        row = {"pegaId": pid, "kind": kind, "pegaLabel": pid, "evidence": "graph", "c7Construct": "x", "status": status}
        if element:
            row.update(bpmnElementId=element, testId="T1")
        if status != "mapped":
            row["reason"] = "stated difference" if status == "deviation" else "no behaviour in the graph"
        rows.append(row)
    return {"meta": {"schemaVersion": "1.0", "slug": SLUG, "pegaGraphSha256": hashlib.sha256(graph_path.read_bytes()).hexdigest()}, "rows": rows}


def mapping_path(project):
    return project / "requirements" / f"{SLUG}-pega-mapping.json"


def bindings_path(project):
    return project / "requirements" / f"{SLUG}-design-bindings.json"


def edit_mapping(project, fn):
    data = load(mapping_path(project))
    fn(data)
    save(mapping_path(project), data)


def edit_bindings(project, fn):
    data = load(bindings_path(project))
    fn(data["testScenarios"][0])
    save(bindings_path(project), data)


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "projects" / SLUG
    files = {
        f"{PROCESSES}/{PROCESS}.bpmn": BPMN,
        "backend/src/main/java/com/example/orders/CheckOrderDelegate.java": DELEGATE,
        "backend/src/test/java/com/example/orders/OrderApprovalTest.java": TEST,
        "backend/pom.xml": "<project><artifactId>orders</artifactId></project>",
    }
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    build_artifacts(root)
    edit_bindings(root, lambda s: s.update(purpose="The order check is a stated deviation from Pega", pegaIds=list(ROWS)))
    graph = root / "pega-graph.json"
    graph.write_text(json.dumps(GRAPH), encoding="utf-8")
    save(mapping_path(root), mapping_for(graph))
    return root


def run(project, *args):
    return subprocess.run([sys.executable, str(TOOL), "--project", str(project), "--pega-graph", str(project / "pega-graph.json"), *args],
                          capture_output=True, text=True)


def report(project):
    return load(project / f"{SLUG}-pega-coverage-report.json")


def fails(project, message, *args):
    res = run(project, *args)
    assert res.returncode == 1, res.stdout + res.stderr
    assert message in res.stdout + res.stderr, res.stdout + res.stderr
    return res


def test_complete_matrix_passes_and_writes_the_report(project):
    res = run(project)
    assert res.returncode == 0, res.stdout + res.stderr
    assert (project / f"{SLUG}-pega-coverage-report.json").is_file()
    r = report(project)
    assert {"slug", "target", "phase", "checkedAt", "pegaGraphSha256", "counts", "unsupported", "failing", "withoutTest",
            "errors", "warnings", "checksRan", "checksSkipped"} <= set(r)
    assert r["slug"] == SLUG and r["target"] == "camunda7"
    assert r["pegaGraphSha256"] == hashlib.sha256((project / "pega-graph.json").read_bytes()).hexdigest()
    assert r["counts"] == {"workflows": 2, "steps": 3, "edges": 1, "rows": 6, "mapped": 4, "deviation": 1, "unsupported": 1, "failing": 0, "withoutTest": 0}
    assert r["errors"] == []


def test_every_pega_row_is_counted(project):
    assert run(project).returncode == 0
    c = report(project)["counts"]
    assert c["rows"] == c["workflows"] + c["steps"] + c["edges"]
    assert c["mapped"] + c["deviation"] + c["unsupported"] == c["rows"]


def test_unsupported_row_with_a_reason_is_counted_as_not_carried_over(project):
    assert run(project).returncode == 0
    r = report(project)
    assert r["counts"]["unsupported"] == 1
    assert r["unsupported"] == [{"pegaId": "wf2", "reason": "no behaviour in the graph"}]
    assert any("wf2: unsupported" in w for w in r["warnings"])  # reported as a warning, never dropped


def test_unsupported_row_without_a_reason_is_refused(project):
    edit_mapping(project, lambda d: d["rows"][5].pop("reason"))
    fails(project, "does not match pega_mapping_schema.json")


def test_deviation_row_is_counted_as_migrated_with_a_difference(project):
    assert run(project).returncode == 0
    c = report(project)["counts"]
    assert c["deviation"] == 1 and c["mapped"] == 4


def test_deviation_needs_a_scenario_that_states_the_difference(project):
    edit_bindings(project, lambda s: s.pop("purpose"))
    fails(project, "a deviation needs a scenario that states the difference")


def test_deviation_without_a_reason_is_refused(project):
    edit_mapping(project, lambda d: d["rows"][3].pop("reason"))
    fails(project, "does not match pega_mapping_schema.json")


def test_dangling_bpmn_element_id_is_flagged(project):
    edit_mapping(project, lambda d: d["rows"][2].update(bpmnElementId="NoSuchElement"))
    fails(project, "BPMN element 'NoSuchElement' does not exist")
    assert report(project)["errors"]


def test_element_that_does_not_name_the_pega_id_is_flagged(project):
    edit_mapping(project, lambda d: d["rows"][2].update(bpmnElementId="End"))
    fails(project, "element 'End' does not name the pegaId")


def test_workflow_missing_from_the_matrix_is_flagged(project):
    edit_mapping(project, lambda d: d["rows"].__setitem__(slice(None), [r for r in d["rows"] if r["pegaId"] != "wf2"]))
    fails(project, "wf2: the Pega workflow 'System flow' has no row")


def test_step_and_conditioned_edge_missing_from_the_matrix_are_flagged(project):
    edit_mapping(project, lambda d: d["rows"].__setitem__(slice(None), [r for r in d["rows"] if r["pegaId"] not in ("wf1/Assignment1", "wf1/T2")]))
    res = fails(project, "wf1/Assignment1: the Pega step 'Approve order' has no row")
    assert "wf1/T2: the Pega edge" in res.stdout


def test_unconditioned_edge_needs_a_row_only_with_all_edges(project):
    assert run(project).returncode == 0
    fails(project, "wf1/T1: the Pega edge", "--all-edges")


def test_invented_row_is_flagged(project):
    edit_mapping(project, lambda d: d["rows"].append({"pegaId": "wf1/Ghost", "kind": "step", "pegaLabel": "g", "evidence": "", "c7Construct": "x",
                                                      "status": "unsupported", "reason": "why"}))
    fails(project, "wf1/Ghost: row names no Pega workflow, step or edge")


def test_duplicate_row_and_kind_mismatch_are_flagged(project):
    edit_mapping(project, lambda d: (d["rows"].append(copy.deepcopy(d["rows"][1])), d["rows"][2].update(kind="edge")))
    res = fails(project, "wf1/__START__: more than one row")
    assert "wf1/Assignment1: the graph says this is a step, the row says edge" in res.stdout


def test_missing_test_id_fails_in_the_tests_phase_and_warns_in_the_code_phase(project):
    edit_mapping(project, lambda d: d["rows"][2].pop("testId"))
    fails(project, "wf1/Assignment1: no testId")
    res = run(project, "--phase", "code")
    assert res.returncode == 0 and "WARN  wf1/Assignment1: no testId" in res.stdout
    assert report(project)["counts"]["withoutTest"] == 1


def test_test_id_without_a_scenario_is_flagged(project):
    edit_mapping(project, lambda d: d["rows"][2].update(testId="T99"))
    fails(project, "testId 'T99' names no testScenarios[] entry")


def test_scenario_that_does_not_cover_the_element_is_flagged(project):
    edit_bindings(project, lambda s: s["coveredBpmnElementIds"].remove("Approve"))
    fails(project, "scenario 'T1' does not cover 'Approve'")


def test_scenario_not_listing_the_pega_id_is_a_warning(project):
    edit_bindings(project, lambda s: s["pegaIds"].remove("wf1/Assignment1"))
    res = run(project)
    assert res.returncode == 0 and "does not list it in pegaIds" in res.stdout


@pytest.mark.parametrize("status,message", [("failed", "failed in the executed results"), ("skipped", "skipped in the executed results")])
def test_failing_or_skipped_test_fails_the_tests_phase(project, status, message):
    folder = project / "backend" / "target" / "surefire-reports"
    body = {"failed": '<failure message="boom"/>', "skipped": "<skipped/>"}[status]
    (folder / f"TEST-{TEST_CLASS}.xml").write_text(
        f'<?xml version="1.0"?><testsuite name="{TEST_CLASS}" tests="1"><testcase classname="{TEST_CLASS}" name="approvesAnOrder">{body}</testcase></testsuite>',
        encoding="utf-8")
    fails(project, message)
    assert report(project)["counts"]["failing"] == 5
    assert run(project, "--phase", "code").returncode == 0  # the code phase does not look at results


def test_no_surefire_reports_fail_the_tests_phase(project):
    shutil.rmtree(project / "backend" / "target")
    fails(project, "No surefire reports")


def test_stale_pega_graph_is_flagged(project):
    changed = copy.deepcopy(GRAPH)
    changed["workflows"][0]["nodes"][1]["display_name"] = "Renamed"
    (project / "pega-graph.json").write_text(json.dumps(changed), encoding="utf-8")
    fails(project, "The Pega graph changed since the matrix was written")
    assert report(project)["errors"]


def test_wrong_slug_is_flagged(project):
    edit_mapping(project, lambda d: d["meta"].update(slug="other-project"))
    fails(project, "The matrix is for 'other-project'")


def test_a_file_that_is_not_a_pega_graph_is_refused(project):
    (project / "pega-graph.json").write_text(json.dumps({"hello": "world"}), encoding="utf-8")
    fails(project, "is not a readable Pega application graph")
