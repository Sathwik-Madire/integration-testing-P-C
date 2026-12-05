"""camunda7/pega_coverage.py: a small synthetic Pega graph mapped onto the real leave-request BPMN. Passes when every workflow, step and
conditioned edge has one row, each migrated row is in the BPMN and proven by an executed passing test; fails on each gap."""
import copy
import hashlib
import json
import re
import shutil
import subprocess
import sys

import pytest

from c7fixtures import C7, REAL, build_artifacts, copy_backend, load, real_present, save, write_surefire, cp

TOOL = C7 / "pega_coverage.py"
SCHEMA = C7 / "pega_mapping_schema.json"
LEAVE = REAL[0]
PROCESS = "leave-request"

pytestmark = pytest.mark.skipif(not real_present(), reason="the real projects under projects/ are not in this checkout")

GRAPH = {
    "graph_type": "pega_application_graph", "graph_version": "1",
    "workflows": [
        {"id": "wf1", "flow_name": "LeaveFlow", "display_name": "Leave flow",
         "nodes": [{"id": "__START__", "type": "start", "display_name": "Start"},
                   {"id": "Assignment1", "type": "assignment", "display_name": "Submit leave"},
                   {"id": "Utility1", "type": "utility", "display_name": "Send confirmation"}],
         "edges": [{"id": "T1", "from": "__START__", "to": "Assignment1", "condition": None},
                   {"id": "T2", "from": "Assignment1", "to": "Utility1", "condition": {"type": "Action", "when": "Submit"}}]},
        {"id": "wf2", "flow_name": "SystemFlow", "display_name": "System flow", "nodes": [], "edges": []},
    ],
}
# pegaId -> (kind, status, bpmn element id); the element also names the pegaId in its bpmn:documentation
ROWS = {
    "wf1": ("workflow", "mapped", PROCESS),
    "wf1/__START__": ("step", "mapped", "Start_LeaveRequested"),
    "wf1/Assignment1": ("step", "mapped", "SubmitLeave"),
    "wf1/Utility1": ("step", "deviation", "NotifySubmitted"),
    "wf1/T2": ("edge", "mapped", "F02"),
    "wf2": ("workflow", "unsupported", None),
}


def annotate(bpmn_path, ids):
    text = bpmn_path.read_text(encoding="utf-8")
    for element_id, pega_id in ids.items():
        pattern = re.compile(r'<(bpmn:\w+) id="%s"([^>]*?)(/?)>' % re.escape(element_id))
        assert pattern.search(text), element_id

        def put(m):
            doc = f"<bpmn:documentation>{pega_id}</bpmn:documentation>"
            return f'<{m.group(1)} id="{element_id}"{m.group(2)}>{doc}</{m.group(1)}>' if m.group(3) else f"{m.group(0)}{doc}"
        text = pattern.sub(put, text, count=1)
    bpmn_path.write_text(text, encoding="utf-8")


def mapping_for(slug, graph_path):
    rows = []
    for pid, (kind, status, element) in ROWS.items():
        row = {"pegaId": pid, "kind": kind, "pegaLabel": pid, "evidence": "graph", "c7Construct": "x", "status": status}
        if element:
            row.update(bpmnElementId=element, testId="T1")
        if status != "mapped":
            row["reason"] = "stated difference" if status == "deviation" else "no behaviour in the graph"
        rows.append(row)
    return {"meta": {"schemaVersion": "1.0", "slug": slug, "pegaGraphSha256": hashlib.sha256(graph_path.read_bytes()).hexdigest()}, "rows": rows}


def bindings_path(project):
    return project / "requirements" / f"{LEAVE}-design-bindings.json"


def edit_bindings(project, fn):
    data = load(bindings_path(project))
    fn(data["testScenarios"][0])
    save(bindings_path(project), data)


@pytest.fixture
def project(tmp_path):
    p = copy_backend(LEAVE, tmp_path)
    build_artifacts(p)
    edit_bindings(p, lambda s: s.update(purpose="Sending the confirmation is a stated deviation from Pega", pegaIds=list(ROWS)))
    annotate(p / "backend/src/main/resources/processes/leave-request.bpmn", {e: pid for pid, (_, _, e) in ROWS.items() if e})
    graph = p / "pega-graph.json"
    graph.write_text(json.dumps(GRAPH), encoding="utf-8")
    save(p / "requirements" / f"{LEAVE}-pega-mapping.json", mapping_for(LEAVE, graph))
    return p


def run(project, *args):
    return subprocess.run([sys.executable, str(TOOL), "--project", str(project), "--pega-graph", str(project / "pega-graph.json"), *args],
                          capture_output=True, text=True)


def mapping_path(project):
    return project / "requirements" / f"{LEAVE}-pega-mapping.json"


def edit_mapping(project, fn):
    data = load(mapping_path(project))
    fn(data)
    save(mapping_path(project), data)


def report(project):
    return load(project / f"{LEAVE}-pega-coverage-report.json")


def fails(project, message, *args):
    res = run(project, *args)
    assert res.returncode == 1, res.stdout
    assert message in res.stdout + res.stderr, res.stdout + res.stderr
    return res


def test_complete_matrix_passes_and_writes_the_counts(project):
    res = run(project)
    assert res.returncode == 0, res.stdout + res.stderr
    r = report(project)
    assert r["counts"] == {"workflows": 2, "steps": 3, "edges": 1, "rows": 6, "mapped": 4, "deviation": 1, "unsupported": 1, "failing": 0, "withoutTest": 0}
    assert r["unsupported"] == [{"pegaId": "wf2", "reason": "no behaviour in the graph"}] and r["errors"] == []
    assert any("wf2: unsupported" in w for w in r["warnings"])


def test_schema_file_is_a_valid_schema():
    import jsonschema
    jsonschema.Draft7Validator.check_schema(json.loads(SCHEMA.read_text(encoding="utf-8")))


def test_unmapped_pega_step_fails(project):
    edit_mapping(project, lambda d: d["rows"].remove(next(r for r in d["rows"] if r["pegaId"] == "wf1/Assignment1")))
    fails(project, "wf1/Assignment1: the Pega step 'Submit leave' has no row")
    assert report(project)["errors"]


def test_unmapped_workflow_and_conditioned_edge_fail(project):
    edit_mapping(project, lambda d: d["rows"].__setitem__(slice(None), [r for r in d["rows"] if r["pegaId"] not in ("wf2", "wf1/T2")]))
    res = fails(project, "wf2: the Pega workflow")
    assert "wf1/T2: the Pega edge" in res.stdout


def test_unconditioned_edge_needs_a_row_only_with_all_edges(project):
    assert run(project).returncode == 0
    fails(project, "wf1/T1: the Pega edge", "--all-edges")


def test_invented_row_fails(project):
    edit_mapping(project, lambda d: d["rows"].append({"pegaId": "wf1/Ghost", "kind": "step", "pegaLabel": "g", "evidence": "", "c7Construct": "x",
                                                      "status": "unsupported", "reason": "why"}))
    fails(project, "wf1/Ghost: row names no Pega workflow, step or edge")


def test_duplicate_row_and_kind_mismatch_fail(project):
    edit_mapping(project, lambda d: (d["rows"].append(copy.deepcopy(d["rows"][1])), d["rows"][2].update(kind="edge")))
    res = fails(project, "wf1/__START__: more than one row")
    assert "wf1/Assignment1: the graph says this is a step, the row says edge" in res.stdout


def test_dangling_bpmn_element_id_fails(project):
    edit_mapping(project, lambda d: d["rows"][2].update(bpmnElementId="NoSuchElement"))
    fails(project, "BPMN element 'NoSuchElement' does not exist")


def test_element_that_does_not_name_the_pega_id_fails(project):
    edit_mapping(project, lambda d: d["rows"][2].update(bpmnElementId="ManagerApproval"))
    fails(project, "element 'ManagerApproval' does not name the pegaId")


def test_missing_test_id_fails_in_the_tests_phase_and_warns_in_the_code_phase(project):
    edit_mapping(project, lambda d: d["rows"][2].pop("testId"))
    fails(project, "wf1/Assignment1: no testId")
    res = run(project, "--phase", "code")
    assert res.returncode == 0 and "WARN  wf1/Assignment1: no testId" in res.stdout
    assert report(project)["counts"]["withoutTest"] == 1


def test_test_id_without_a_scenario_fails(project):
    edit_mapping(project, lambda d: d["rows"][2].update(testId="T99"))
    fails(project, "testId 'T99' names no testScenarios[] entry")


def test_scenario_that_does_not_cover_the_element_fails(project):
    edit_bindings(project, lambda s: s["coveredBpmnElementIds"].remove("SubmitLeave"))
    fails(project, "scenario 'T1' does not cover 'SubmitLeave'")


def test_deviation_needs_a_scenario_that_states_the_difference(project):
    edit_bindings(project, lambda s: s.pop("purpose"))
    fails(project, "a deviation needs a scenario that states the difference")


def test_scenario_not_listing_the_pega_id_is_a_warning(project):
    edit_bindings(project, lambda s: s["pegaIds"].remove("wf1/Assignment1"))
    res = run(project)
    assert res.returncode == 0 and "does not list it in pegaIds" in res.stdout


@pytest.mark.parametrize("status,message", [("failed", "failed in the executed results"), ("skipped", "skipped in the executed results")])
def test_failing_or_skipped_test_fails_the_tests_phase(project, status, message):
    s = load(bindings_path(project))["testScenarios"][0]
    write_surefire(cp.Backend(project), s["testClass"], s["testMethod"], status)
    fails(project, message)
    assert report(project)["counts"]["failing"] == 5
    assert run(project, "--phase", "code").returncode == 0  # the code phase does not look at results


def test_no_surefire_reports_fail_the_tests_phase(project):
    shutil.rmtree(project / "backend" / "target")
    fails(project, "No surefire reports")


def test_scenario_never_run_fails(project):
    edit_bindings(project, lambda s: s.update(testMethod="neverRun"))
    fails(project, "did not run in the executed results")


def test_stale_pega_graph_fails(project):
    changed = copy.deepcopy(GRAPH)
    changed["workflows"][0]["nodes"][1]["display_name"] = "Renamed"
    (project / "pega-graph.json").write_text(json.dumps(changed), encoding="utf-8")
    fails(project, "The Pega graph changed since the matrix was written")


def test_wrong_slug_fails(project):
    edit_mapping(project, lambda d: d["meta"].update(slug="other-project"))
    fails(project, "The matrix is for 'other-project'")


@pytest.mark.parametrize("mutate", [
    lambda d: d["rows"][5].update(bpmnElementId="SubmitLeave"),   # unsupported row with an element
    lambda d: d["rows"][3].pop("reason"),                         # deviation without a reason
    lambda d: d["rows"][5].pop("reason"),                         # unsupported without a reason
    lambda d: d["rows"][2].pop("bpmnElementId"),                  # mapped without an element
    lambda d: d["rows"][2].update(status="done"),
    lambda d: d["meta"].pop("pegaGraphSha256"),
])
def test_rows_the_schema_refuses_fail(project, mutate):
    edit_mapping(project, mutate)
    fails(project, "does not match pega_mapping_schema.json")


def test_a_file_that_is_not_a_pega_graph_is_refused(project):
    (project / "pega-graph.json").write_text(json.dumps({"hello": "world"}), encoding="utf-8")
    fails(project, "is not a readable Pega application graph")


# ------------------------------------------------------------------ Camunda 8 target: results come from the CPT results file
@pytest.fixture
def c8(project):
    shutil.copytree(project / "backend/src/main/resources/processes", project / "resources")
    shutil.rmtree(project / "backend")
    return project


def write_results(project, status="passed", resources=None):
    resources = resources or {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (project / "resources").glob("*.bpmn")}
    save(project / f"{LEAVE}-test-results.json", {"run": {"runner": "camunda-process-test", "executedAt": "2026-01-01T00:00:00Z", "resources": resources},
                                                   "results": {"T1": {"status": status}}})


def test_camunda8_target_passes_with_an_executed_results_file(c8):
    write_results(c8)
    res = run(c8, "--target", "camunda8")
    assert res.returncode == 0, res.stdout + res.stderr
    assert report(c8)["target"] == "camunda8" and report(c8)["counts"]["mapped"] == 4


def test_camunda8_target_needs_the_results_file(c8):
    fails(c8, "test-results.json not found", "--target", "camunda8")


def test_camunda8_target_refuses_a_hand_written_results_file(c8):
    write_results(c8)
    data = load(c8 / f"{LEAVE}-test-results.json")
    del data["run"]
    save(c8 / f"{LEAVE}-test-results.json", data)
    fails(c8, "was not produced by an executed run", "--target", "camunda8")


def test_camunda8_target_refuses_stale_results(c8):
    write_results(c8, resources={"leave-request.bpmn": "0" * 64})
    fails(c8, "is stale: leave-request.bpmn changed", "--target", "camunda8")


def test_camunda8_target_fails_on_a_failed_scenario(c8):
    write_results(c8, status="failed")
    fails(c8, "scenario 'T1' failed in the executed results", "--target", "camunda8")
