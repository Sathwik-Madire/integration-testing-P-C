"""migration_check direction 9: uncovered end events fail unless waived with a reason (tests only, via the CLI)."""
from __future__ import annotations

import json

from mfixtures import run_tool

ENDS = ["End_LoanApproved", "End_LoanDeclined", "End_ReviewExpired"]


def _check9(workspace, waivers, covered=("End_LoanApproved", "End_LoanDeclined")):
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    path = next((workspace / "migration").glob("*-bindings.json"))
    b = json.loads(path.read_text(encoding="utf-8"))
    b["testScenarios"] = [{"scenarioId": "s", "processId": "loan-origination", "variables": {}, "steps": [],
                           "expectedEndEventIds": list(covered)}]
    b["scenarioWaivers"] = waivers
    path.write_text(json.dumps(b), encoding="utf-8")
    out = run_tool("migration_check.py", "--project", str(workspace), "--no-evidence").stdout
    return next(ln for ln in out.splitlines() if "SCENARIOS" in ln)


def test_uncovered_end_event_is_an_error(workspace):
    line = _check9(workspace, [])
    assert " ERROR " in line and "End_ReviewExpired" in line


def test_waived_end_event_with_reason_is_not_an_error(workspace):
    line = _check9(workspace, [{"elementId": "End_ReviewExpired", "reason": "timer path needs time travel"}])
    assert " ERROR " not in line and "End_ReviewExpired" not in line


def test_waiver_with_empty_reason_is_an_error_and_does_not_waive(workspace):
    line = _check9(workspace, [{"elementId": "End_ReviewExpired", "reason": "  "}])
    assert " ERROR " in line and "waivers without reason" in line and "End_ReviewExpired" in line
