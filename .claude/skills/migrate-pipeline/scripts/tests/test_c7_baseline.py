"""c7_baseline: synthetic C7 REST payloads -> baseline entry; CLI failure modes. No engine needed."""
from __future__ import annotations

import json
from pathlib import Path

from c7c8 import c7rest
from c7c8.baseline import compare
from mfixtures import run_tool

FIXTURE = Path(__file__).parent / "fixtures" / "loan-scenarios.json"


def act(aid, typ, end="2026-01-01T10:00:01.000+0000", canceled=False):
    return {"activityId": aid, "activityType": typ, "canceled": canceled, "endTime": end}


def test_end_events_exclude_canceled_and_non_end_and_unfinished():
    acts = [act("Task_A", "serviceTask"), act("End_Sub", "noneEndEvent", "2026-01-01T10:00:02.000+0000"),
            act("End_Err", "errorEndEvent", canceled=True), act("End_Open", "noneEndEvent", end=None),
            act("End_Main", "noneEndEvent", "2026-01-01T10:00:03.000+0000")]
    assert c7rest.end_events(acts) == ["End_Sub", "End_Main"]


def test_end_events_ordered_and_deduplicated():
    acts = [act("End_B", "noneEndEvent", "2026-01-01T10:00:05.000+0000"),
            act("End_A", "errorEndEvent", "2026-01-01T10:00:01.000+0000"),
            act("End_B", "noneEndEvent", "2026-01-01T10:00:06.000+0000")]
    assert c7rest.end_events(acts) == ["End_A", "End_B"]


def var(name, typ, value, **kw):
    return {"name": name, "type": typ, "value": value, "valueInfo": kw.pop("valueInfo", {}),
            "executionId": "p1", "processInstanceId": "p1", "state": "CREATED", **kw}


def test_variable_decoding_plain_date_object_json():
    got, problems = c7rest.variables([
        var("n", "Integer", 8000), var("b", "Boolean", False), var("z", "Null", None),
        var("d", "Date", "2026-10-22T17:04:05.185+0530"),
        var("risk", "Object", {"riskLevel": "LOW", "maxInterestRate": 4.2},
            valueInfo={"objectTypeName": "java.util.HashMap", "serializationDataFormat": "application/x-java-serialized-object"}),
        var("j", "Json", '{"a": [1, 2]}')])
    assert problems == []
    assert got == {"n": 8000, "b": False, "z": None, "d": "2026-10-22T17:04:05.185+0530",
                   "risk": {"riskLevel": "LOW", "maxInterestRate": 4.2}, "j": {"a": [1, 2]}}


def test_decoded_values_normalize_against_c8_forms():
    base, _ = c7rest.baseline_entry([act("End", "noneEndEvent")], [
        var("d", "Date", "2026-10-22T17:04:05.185+0530"), var("risk", "Object", {"a": 1}),
        var("j", "Json", '{"a": 1}')])
    c8 = {"endEvents": ["End"], "variables": {"d": "2026-10-22T17:04:05.185000+05:30", "risk": {"a": 1}, "j": {"a": 1}}}
    assert compare(base, c8, set()) == []


def test_opaque_or_invalid_values_are_problems_not_silently_equal():
    _, problems = c7rest.variables([var("blob", "Bytes", "AAAA"), var("o", "Object", "rO0AB", valueInfo={
        "serializationDataFormat": "application/x-java-serialized-object"}), var("j", "Json", "{bad")])
    assert len(problems) == 3


def test_deleted_and_local_shadow_variables_dropped():
    local = var("x", "String", "local", executionId="e2")
    got, _ = c7rest.variables([var("x", "String", "proc"), local, var("gone", "String", "v", state="DELETED")])
    assert got == {"x": "proc"}


def test_to_c7_variables_types_json():
    assert c7rest.to_c7_variables({"a": 1, "m": {"k": 1}}) == {"a": {"value": 1}, "m": {"value": '{"k": 1}', "type": "Json"}}


def test_cli_exits_nonzero_when_engine_unreachable(workspace):
    done = run_tool("c7_baseline.py", "--project", str(workspace), "--rest", "http://127.0.0.1:9/engine-rest",
                    "--scenarios", str(FIXTURE))
    assert done.returncode == 1
    assert "not reachable" in done.stderr


def test_loan_fixture_shape():
    ss = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert [s["scenarioId"] for s in ss] == ["blocked-domain", "low-score", "auto-approved", "review-approved", "review-declined"]
    assert all("expectedVariables" not in s and "expectedEndEventIds" not in s for s in ss)


def test_failed_scenario_does_not_overwrite_existing_baseline(tmp_path, monkeypatch, workspace):
    import c7_baseline
    out = tmp_path / "base.json"
    out.write_text('{"keep": 1}', encoding="utf-8")

    class Fake:
        def __init__(self, base, timeout=60): pass
        def call(self, method, path, body=None, query=None): return {"version": "7"}
    monkeypatch.setattr(c7_baseline, "C7Rest", Fake)
    monkeypatch.setattr(c7_baseline, "run_scenario", lambda c7, s, t: (None, ["boom"], []))
    monkeypatch.setattr("sys.argv", ["c7_baseline.py", "--project", str(workspace), "--out", str(out), "--scenarios", str(FIXTURE)])
    assert c7_baseline.main() == 1
    assert out.read_text(encoding="utf-8") == '{"keep": 1}'


def test_scenarios_not_merged_when_engine_unreachable(workspace):
    bind = next((workspace / "migration").glob("*-migration-bindings.json"))
    before = bind.read_bytes()
    run_tool("c7_baseline.py", "--project", str(workspace), "--rest", "http://127.0.0.1:9/engine-rest", "--scenarios", str(FIXTURE))
    assert bind.read_bytes() == before


def test_fixture_ignores_only_the_value_of_creditCheckedAt():
    ss = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert all(s["baselineIgnoreValue"] == ["creditCheckedAt"] for s in ss)
    assert all("baselineIgnore" not in s for s in ss)


def test_fixture_review_scenarios_claim_before_complete():
    ss = {s["scenarioId"]: s for s in json.loads(FIXTURE.read_text(encoding="utf-8"))}
    for sid in ("review-approved", "review-declined"):
        steps = ss[sid]["steps"]
        assert steps[0] == {"action": "claim-user-task", "elementId": "Task_ReviewLoan", "assignee": "demo"}
        assert steps[1]["action"] == "complete-user-task" and steps[1]["variables"]["reviewedBy"] == "demo"


def test_c7_claim_step_posts_claim_for_the_found_task():
    import c7_baseline

    calls = []

    class Fake:
        def call(self, method, path, body=None, query=None):
            calls.append((method, path, body))
            if path.endswith("/start"):
                return {"id": "pi1"}
            if path == "/task":
                return [{"id": "t1"}]
            return None

    s = {"scenarioId": "x", "processId": "p",
         "steps": [{"action": "claim-user-task", "elementId": "T", "assignee": "demo"}, {"action": "bogus"}]}
    entry, log, _ = c7_baseline.run_scenario(Fake(), s, 2)
    assert entry is None
    assert ("POST", "/task/t1/claim", {"userId": "demo"}) in calls
    assert any("claimed user task T" in m for m in log)


def test_c8_claim_step_assigns_the_created_task():
    import runtime_smoke

    calls = []

    class Fake:
        def call(self, method, path, body=None, **kw):
            calls.append((method, path, body))
            return {"processInstanceKey": 7}

        def search(self, what, flt):
            return [{"userTaskKey": 99}] if what == "user-tasks" else []

    s = {"scenarioId": "x", "processId": "p",
         "steps": [{"action": "claim-user-task", "elementId": "T", "assignee": "demo"}, {"action": "bogus"}]}
    res = runtime_smoke.run_scenario(Fake(), s, 2)
    assert ("POST", "/user-tasks/99/assignment", {"assignee": "demo", "allowOverride": True}) in calls
    assert any("claimed user task T" in m for m in res["log"])
