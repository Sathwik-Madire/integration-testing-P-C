"""New check 8 rules: uncovered requirements are errors, results must come from an executed run, and the measured
coverage of a Camunda Process Test run must match what the bindings declare."""
import json

import pytest

from camunda_check_support import BPMN, HASH_ME, graph, messages, results_file, two_scenarios


def measured(status="passed", elements=None, flows=None):
    return {"status": status, "durationMs": 120, "elementsVisited": elements, "flowsTaken": flows, "assertions": 2}


YES = measured(elements=["Start", "Gw", "EndYes"], flows=["F1", "F2"])
NO = measured(elements=["Start", "Gw", "EndNo"], flows=["F1", "F3"])
BARE = {"yes-path": "passed", "no-path": "passed"}


# ---------------------------------------------------------------- phases: declared coverage before the security review, execution after it
def test_the_code_phase_ignores_executed_results(gcheck, tmp_path):
    bpmn = tmp_path / "demo.bpmn"
    bpmn.write_text(BPMN, encoding="utf-8")
    (tmp_path / "demo-test-results.json").write_text('{"results": {"yes-path": "failed"}}', encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_8_test_coverage({"testScenarios": two_scenarios()}, [bpmn], graph("R1", "R2"), report, str(tmp_path), phase="code")
    assert report.errors == [] and report.warnings == []


def test_the_tests_phase_checks_only_execution_and_writes_its_own_report(gcheck, tmp_path):
    bpmn = tmp_path / "demo.bpmn"
    bpmn.write_text(BPMN, encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_8_test_coverage({"testScenarios": two_scenarios()}, [bpmn], graph("R3"), report, str(tmp_path), phase="tests")
    assert report.warnings == [] and any("demo-test-results.json not found" in m for m in messages(report))
    report.write_report(tmp_path, ("tests",))
    rows = [json.loads(line) for line in (tmp_path / "demo-graph-check-tests-report.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [r["check"] for r in rows] == ["8"] and "phase" not in rows[0]
    assert not (tmp_path / "demo-graph-check-report.jsonl").exists()
    report.write_report(tmp_path, ("code",))
    assert not (tmp_path / "demo-graph-check-tests-report.jsonl").exists(), "changed code makes the tests report obsolete"


# ---------------------------------------------------------------- requirement coverage
def test_an_uncovered_requirement_step_is_an_error(check8):
    report = check8(two_scenarios(), graph("R1", "R2", "R3"))
    assert any("Step node R3" in m for m in messages(report))


def test_covered_requirements_are_not_errors(check8):
    report = check8(two_scenarios(), graph("R1", "R2"), results_file(BARE, HASH_ME))
    assert report.errors == []


# ---------------------------------------------------------------- results must come from an executed run
def test_results_without_a_run_header_are_not_accepted(check8):
    report = check8(two_scenarios(), graph("R1", "R2"), {"results": BARE})
    assert any("not produced by an executed run" in m for m in messages(report))


def test_results_from_an_unknown_runner_are_not_accepted(check8):
    results = results_file(BARE, HASH_ME, runner="hand-written")
    assert any("not produced by an executed run" in m for m in messages(check8(two_scenarios(), graph("R1", "R2"), results)))


def test_results_without_an_execution_time_are_not_accepted(check8):
    results = results_file(BARE, HASH_ME, executed_at=None)
    assert any("not produced by an executed run" in m for m in messages(check8(two_scenarios(), graph("R1", "R2"), results)))


def test_results_that_name_no_process_file_are_not_accepted(check8):
    results = results_file(BARE, {})
    assert any("not produced by an executed run" in m for m in messages(check8(two_scenarios(), graph("R1", "R2"), results)))


def test_results_recorded_for_another_version_of_the_process_are_stale(check8):
    results = results_file(BARE, {"demo.bpmn": "0" * 64})
    report = check8(two_scenarios(), graph("R1", "R2"), results, hash_resources=False)
    assert any("stale" in m for m in messages(report))


# ---------------------------------------------------------------- measured against declared coverage
def test_result_objects_are_accepted_and_matching_coverage_passes(check8):
    results = results_file({"yes-path": YES, "no-path": NO}, HASH_ME)
    assert check8(two_scenarios(), graph("R1", "R2"), results).errors == []


def test_a_declared_element_the_run_never_completed_is_an_error(check8):
    shallow = measured(elements=["Start", "Gw"], flows=["F1", "F2"])
    report = check8(two_scenarios(), graph("R1", "R2"), results_file({"yes-path": shallow, "no-path": NO}, HASH_ME))
    assert any("yes-path" in m and "EndYes" in m and "declared" in m for m in messages(report))


def test_a_declared_flow_the_run_never_took_is_an_error(check8):
    wrong = measured(elements=["Start", "Gw", "EndYes"], flows=["F1"])
    report = check8(two_scenarios(), graph("R1", "R2"), results_file({"yes-path": wrong, "no-path": NO}, HASH_ME))
    assert any("yes-path" in m and "F2" in m for m in messages(report))


def test_measured_coverage_the_bindings_do_not_declare_is_a_warning(check8):
    wider = measured(elements=["Start", "Gw", "EndYes", "EndNo"], flows=["F1", "F2", "F3"])
    report = check8(two_scenarios(), graph("R1", "R2"), results_file({"yes-path": wider, "no-path": NO}, HASH_ME))
    assert report.errors == []
    assert any("yes-path" in m and "do not declare" in m for m in messages(report, "warnings"))


def test_a_failed_result_object_is_an_error(check8):
    failed = measured("failed", YES["elementsVisited"], YES["flowsTaken"])
    report = check8(two_scenarios(), graph("R1", "R2"), results_file({"yes-path": failed, "no-path": NO}, HASH_ME))
    assert any("yes-path did not pass" in m for m in messages(report))


def test_bare_status_strings_skip_the_measured_comparison(check8):
    results = results_file({"yes-path": "passed", "no-path": NO}, HASH_ME)
    assert check8(two_scenarios(), graph("R1", "R2"), results).errors == []


def test_a_result_object_without_measured_lists_skips_the_comparison(check8):
    results = results_file({"yes-path": {"status": "passed"}, "no-path": NO}, HASH_ME)
    assert check8(two_scenarios(), graph("R1", "R2"), results).errors == []


# ---------------------------------------------------------------- declared proofs and requirements against the run
def with_proofs(entry, assertions=None, requirements=None):
    return {**entry, **({"assertions": assertions} if assertions is not None else {}),
            **({"requirementIds": requirements} if requirements is not None else {})}


def test_a_declared_assertion_the_run_never_passed_is_an_error(check8):
    scenarios = [{**two_scenarios()[0], "assertions": ["it ends at the yes end event", "it logs the answer"]}, two_scenarios()[1]]
    results = results_file({"yes-path": with_proofs(YES, ["it ends at the yes end event"]), "no-path": NO}, HASH_ME)
    report = check8(scenarios, graph("R1", "R2"), results)
    assert any("yes-path" in m and "it logs the answer" in m for m in messages(report))


def test_declared_assertions_that_all_passed_are_accepted(check8):
    scenarios = [{**two_scenarios()[0], "assertions": ["it ends at the yes end event"]}, two_scenarios()[1]]
    results = results_file({"yes-path": with_proofs(YES, ["it ends at the yes end event", "extra"]), "no-path": NO}, HASH_ME)
    assert check8(scenarios, graph("R1", "R2"), results).errors == []


def test_requirements_the_test_is_tagged_with_must_match_the_declared_ones(check8):
    scenarios = [{**two_scenarios()[0], "requirementIds": ["R1"]}, two_scenarios()[1]]
    results = results_file({"yes-path": with_proofs(YES, requirements=["R1", "R2"]), "no-path": NO}, HASH_ME)
    report = check8(scenarios, graph("R1", "R2"), results)
    assert any("yes-path" in m and "requirement" in m for m in messages(report))


# ---------------------------------------------------------------- a missing results file proves nothing
@pytest.mark.parametrize("phase,expected", [("code", 0), ("tests", 1), ("all", 1)])
@pytest.mark.parametrize("declared", [True, False])
def test_a_missing_results_file_is_an_error_wherever_execution_is_checked(gcheck, tmp_path, phase, expected, declared):
    bpmn = tmp_path / "demo.bpmn"
    bpmn.write_text(BPMN, encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_8_test_coverage({"testScenarios": two_scenarios() if declared else []}, [bpmn], graph("R1", "R2"), report, str(tmp_path), phase=phase)
    assert len([m for m in messages(report) if "demo-test-results.json not found" in m]) == expected


def test_an_unreadable_results_file_proves_nothing_either(gcheck, tmp_path):
    bpmn = tmp_path / "demo.bpmn"
    bpmn.write_text(BPMN, encoding="utf-8")
    (tmp_path / "demo-test-results.json").write_text("{ not json", encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_8_test_coverage({"testScenarios": two_scenarios()}, [bpmn], graph("R1", "R2"), report, str(tmp_path), phase="tests")
    assert any("demo-test-results.json not found or not readable" in m for m in messages(report))
