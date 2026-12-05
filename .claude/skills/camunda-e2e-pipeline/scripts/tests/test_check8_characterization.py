"""Characterization of check 8 as it behaved before the CPT work: declared coverage of end events, flows and gateway
branches, and results-file status handling. The new rules are in test_check8_cpt.py."""
from camunda_check_support import HASH_ME, graph, messages, results_file, two_scenarios

EXECUTED = {"yes-path": "passed", "no-path": "passed"}


def test_full_declared_coverage_with_executed_results_has_no_errors(check8):
    report = check8(two_scenarios(), graph("R1", "R2"), results_file(EXECUTED, HASH_ME))
    assert report.errors == []


def test_an_end_event_no_scenario_covers_is_an_error(check8):
    report = check8(two_scenarios()[:1], graph("R1"))
    assert any("endEvent EndNo" in m for m in messages(report))


def test_a_sequence_flow_no_scenario_covers_is_an_error(check8):
    report = check8(two_scenarios()[:1], graph("R1"))
    assert any("sequenceFlow F3" in m for m in messages(report))


def test_a_gateway_branch_no_scenario_covers_is_an_error(check8):
    report = check8(two_scenarios()[:1], graph("R1"))
    assert any("exclusiveGateway Gw outgoing flow F3" in m for m in messages(report))


def test_no_scenarios_is_a_warning_on_top_of_the_uncovered_errors(check8):
    report = check8([], graph())
    assert "No testScenarios defined in design-bindings" in messages(report, "warnings")
    # 2 end events + 3 flows + 2 gateway branches, and the missing results file
    assert len(report.errors) == 8


def test_declared_scenarios_without_a_results_file_are_not_accepted(check8):
    report = check8(two_scenarios(), graph("R1", "R2"))
    assert [m for m in messages(report) if "test-results.json not found" in m] == messages(report)


def test_a_scenario_missing_from_the_results_is_an_error(check8):
    report = check8(two_scenarios(), graph("R1", "R2"), results_file({"yes-path": "passed"}, HASH_ME))
    assert any("no-path has no entry in executed test results" in m for m in messages(report))


def test_a_failed_scenario_is_an_error(check8):
    results = results_file({"yes-path": "passed", "no-path": "failed"}, HASH_ME)
    report = check8(two_scenarios(), graph("R1", "R2"), results)
    assert any("no-path did not pass" in m for m in messages(report))


def test_status_aliases_count_as_passed(check8):
    results = results_file({"yes-path": "ok", "no-path": "success"}, HASH_ME)
    assert check8(two_scenarios(), graph("R1", "R2"), results).errors == []
