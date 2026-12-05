"""Stage 8 check 11 of .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py: the Pega mapping coverage for a Pega to Camunda 8 project, on a SYNTHETIC Pega graph,
matrix and Camunda 8 process written to tmp_path (no client data, no projects/ folder). The coverage rules themselves are tested in
.claude/skills/camunda7-e2e-pipeline/scripts/tests/test_c7_pega_coverage*.py; here the point is that graph_check runs them for a project that has a Pega graph, reports
their findings, and does nothing new for a project that has none.

Each test runs graph_check.py as the pipeline does (a subprocess on --project) with BRD_DIR pointing at the temp BRD folder."""
import hashlib
import json
import os
import subprocess
import sys

import pytest

from conftest import CAMUNDA

SLUG = "synthetic-order-approval"
TOOL = CAMUNDA / "graph_check.py"
SRC = {"ref": "S1", "page": None, "line": None, "bbox": None, "fragment": "fixture", "confidence": 0.9,
       "extractionModel": "m", "extractionModelVersion": "m", "promptVersion": "p"}

FLAGS = ("has.dmn", "has.feelAuthoring", "has.camundaForms", "has.aiAgentSubprocess", "has.integrationCandidates", "has.ootbConnectors", "has.customConnectors",
         "has.multiInstance", "has.embeddedSubprocess", "has.callActivity", "has.eventSubprocess", "has.adHocSubprocess", "has.serviceWorkers", "has.userTasks",
         "has.persistence", "has.messageCatch")

GRAPH = {
    "graph_type": "pega_application_graph", "graph_version": "1",
    "workflows": [{"id": "wf1", "flow_name": "OrderFlow", "display_name": "Order flow",
                   "nodes": [{"id": "Assignment1", "type": "assignment", "display_name": "Approve order"}],
                   "edges": [{"id": "T1", "from": "Assignment1", "to": "Assignment1", "condition": None}]}],
}
# pegaId -> (kind, BPMN element id)
ROWS = {"wf1": ("workflow", "orderApproval"), "wf1/Assignment1": ("step", "Approve")}

BPMN = """<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="Defs" targetNamespace="http://example.org/synthetic">
  <bpmn:process id="orderApproval" isExecutable="true"><bpmn:documentation>wf1</bpmn:documentation>
    <bpmn:startEvent id="Start"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="Approve" name="Approve order"><bpmn:documentation>wf1/Assignment1</bpmn:documentation><bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing>
      <bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements></bpmn:userTask>
    <bpmn:endEvent id="End"><bpmn:incoming>F2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="F1" sourceRef="Start" targetRef="Approve" />
    <bpmn:sequenceFlow id="F2" sourceRef="Approve" targetRef="End" />
  </bpmn:process>
</bpmn:definitions>
"""


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(tmp_path, with_pega=True):
    """A project whose own Stage 8 checks pass (one step, bound), with or without a Pega graph and matrix."""
    root, brd = tmp_path / "projects" / SLUG, tmp_path / "BRD" / SLUG
    write(root / "resources" / "orderApproval.bpmn", BPMN)
    write(root / "brd.md", "fixture requirements")
    req = {"meta": {"schemaVersion": "1.2", "slug": SLUG, "graphVersion": 1, "lastModified": "2026-01-01T00:00:00+00:00",
                    "sources": [{"id": "S1", "file": str(root / "brd.md"), "sha256": sha(root / "brd.md"), "extractedAt": "2026-01-01T00:00:00+00:00",
                                 "extractionModel": "m", "extractionModelVersion": "m", "promptVersion": "p"}]},
           "nodes": [{"id": "R1", "type": "step", "seq": 1, "summary": "Approve order", "actors": [], "rules": [], "openItems": [], "sources": [SRC],
                      "aiTier": "none", "aiTierRationale": "", "relationship": "clean", "relatedNodes": [], "resolutionStatus": "clean"}],
           "edges": [], "aiHints": {"tier": "none", "rationale": "", "evidenceNodes": []}, "capabilityFlags": {k: False for k in FLAGS}}
    scenario = {"scenarioId": "T1", "description": "approve", "coveredStepNodeIds": ["R1"], "coveredBpmnElementIds": ["Start", "Approve", "End", "orderApproval"],
                "coveredSequenceFlowIds": ["F1", "F2"], "inputVariables": {}, "expectedOutcome": "done"}
    bindings = {"meta": {"schemaVersion": "1.2", "slug": SLUG, "reqGraphVersion": 1, "lastModified": "2026-01-01T00:00:00+00:00"},
                "stepBindings": [{"stepNodeId": "R1", "implementationType": "userTask", "bpmnElementIds": ["Approve"], "status": "bound"}],
                "connectorBindings": [], "workerBindings": [], "decisionBindings": [], "openQuestionResolutions": [], "capabilityOverrides": {},
                "testScenarios": [scenario]}
    write(root / "requirements" / f"{SLUG}-req-graph.json", req)
    write(root / "requirements" / f"{SLUG}-design-bindings.json", bindings)
    if with_pega:
        write(brd / "pega-graph.json", GRAPH)
        rows = [{"pegaId": pid, "kind": kind, "pegaLabel": pid, "evidence": "graph", "c7Construct": "Camunda 8 construct", "status": "mapped",
                 "bpmnElementId": element, "testId": "T1"} for pid, (kind, element) in ROWS.items()]
        write(root / "requirements" / f"{SLUG}-pega-mapping.json",
              {"meta": {"schemaVersion": "1.0", "slug": SLUG, "pegaGraphSha256": sha(brd / "pega-graph.json")}, "rows": rows})
    return root


def graph_check(root, tmp_path, *args):
    env = {**os.environ, "BRD_DIR": str(tmp_path / "BRD")}
    return subprocess.run([sys.executable, str(TOOL), "--req-graph", str(root / "requirements" / f"{SLUG}-req-graph.json"),
                           "--bindings", str(root / "requirements" / f"{SLUG}-design-bindings.json"), "--project", str(root), *args],
                          capture_output=True, text=True, env=env)


def out(res):
    return res.stdout + res.stderr


def test_a_pega_project_with_a_complete_matrix_passes_check_11_in_the_code_phase(tmp_path):
    res = graph_check(build(tmp_path), tmp_path, "--phase", "code")
    assert "[11] PEGA MAPPING COVERAGE" in out(res)
    assert "[11] Pega mapping coverage" in out(res)  # listed among the checks that ran
    assert "ERROR [11]" not in out(res), out(res)


def test_a_step_without_a_matrix_row_fails_the_check(tmp_path):
    root = build(tmp_path)
    path = root / "requirements" / f"{SLUG}-pega-mapping.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["rows"] = [r for r in data["rows"] if r["pegaId"] != "wf1/Assignment1"]
    write(path, data)
    res = graph_check(root, tmp_path, "--phase", "code")
    assert res.returncode == 1
    assert "ERROR [11]" in out(res) and "wf1/Assignment1" in out(res)


def test_a_process_element_that_does_not_name_the_pega_id_fails_the_check(tmp_path):
    root = build(tmp_path)
    bpmn = root / "resources" / "orderApproval.bpmn"
    bpmn.write_text(BPMN.replace("<bpmn:documentation>wf1/Assignment1</bpmn:documentation>", ""), encoding="utf-8")
    res = graph_check(root, tmp_path, "--phase", "code")
    assert res.returncode == 1
    assert "does not name the pegaId" in out(res)


def test_a_project_without_a_matrix_fails_the_check_in_plain_words(tmp_path):
    root = build(tmp_path)
    (root / "requirements" / f"{SLUG}-pega-mapping.json").unlink()
    res = graph_check(root, tmp_path, "--phase", "code")
    assert res.returncode == 1
    assert "ERROR [11]" in out(res) and "did not finish" in out(res)


def test_the_tests_phase_needs_an_executed_passing_scenario(tmp_path):
    root = build(tmp_path)
    res = graph_check(root, tmp_path, "--phase", "tests")
    assert res.returncode == 1 and "ERROR [11]" in out(res) and "test-results.json not found" in out(res)
    write(root / f"{SLUG}-test-results.json", {"run": {"runner": "camunda-process-test", "executedAt": "2026-01-01T00:00:00Z",
                                                        "resources": {"orderApproval.bpmn": sha(root / "resources" / "orderApproval.bpmn")}},
                                               "results": {"T1": {"status": "passed"}}})
    res = graph_check(root, tmp_path, "--phase", "tests")
    assert "ERROR [11]" not in out(res), out(res)


def test_a_process_in_a_subfolder_of_resources_counts_as_it_does_for_the_other_checks(tmp_path):
    root = build(tmp_path)
    moved = root / "resources" / "orders" / "orderApproval.bpmn"
    moved.parent.mkdir()
    (root / "resources" / "orderApproval.bpmn").rename(moved)
    res = graph_check(root, tmp_path, "--phase", "code")
    assert "ERROR [11]" not in out(res), out(res)
    # and a changed process there still makes the recorded results stale
    write(root / f"{SLUG}-test-results.json", {"run": {"runner": "camunda-process-test", "executedAt": "2026-01-01T00:00:00Z",
                                                       "resources": {"orderApproval.bpmn": sha(moved)}}, "results": {"T1": {"status": "passed"}}})
    res = graph_check(root, tmp_path, "--phase", "tests")
    assert "ERROR [11]" not in out(res), out(res)
    moved.write_text(moved.read_text(encoding="utf-8").replace("Approve order", "Approve the order"), encoding="utf-8")
    res = graph_check(root, tmp_path, "--phase", "tests")
    assert "ERROR [11]" in out(res) and "is stale: orderApproval.bpmn changed" in out(res), out(res)


@pytest.mark.parametrize("phase", ["code", "all"])
def test_a_project_without_a_pega_graph_is_checked_exactly_as_before(tmp_path, phase):
    root = build(tmp_path, with_pega=False)
    res = graph_check(root, tmp_path, "--phase", phase)
    assert "[11]" not in out(res) and "PEGA" not in out(res)
    # the findings are those the other checks give the same project with a Pega graph: check 11 adds findings, it never changes the others
    other = tmp_path / "with-pega"
    with_pega = graph_check(build(other), other, "--phase", phase)
    findings = lambda r, base: sorted(line.replace(str(base), "") for line in out(r).splitlines()  # noqa: E731
                                      if line.lstrip().startswith(("ERROR [", "WARN  [")) and "[11]" not in line)
    assert findings(res, tmp_path) == findings(with_pega, other)
    assert not (root / f"{SLUG}-pega-coverage-report.json").exists()
