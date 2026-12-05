"""Remediation plan: generated from what is not converted, edited by the person, approved, then followed step by step with hard stops."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from mfixtures import run_tool  # first: puts tools/migrate on sys.path

import remediation  # noqa: E402


def rem(ws, *args):
    return run_tool("remediation.py", "--project", str(ws), *args)


def nxt(ws):
    out = rem(ws, "next")
    return out.returncode, json.loads(out.stdout)


@pytest.fixture
def planned(workspace):
    done = run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force")
    assert done.returncode == 0, done.stdout + done.stderr
    assert rem(workspace, "generate").returncode == 0
    return workspace


def approve(ws, by="Ada"):
    return rem(ws, "approve", "--by", by, "--confirm", f"I APPROVE PLAN {ws.name}")


def plan(ws):
    return json.loads((ws / "migration" / f"{ws.name}-remediation-plan.json").read_text(encoding="utf-8"))


def test_plan_covers_what_is_not_converted_and_ends_with_gates_and_a_final_step(planned):
    steps = plan(planned)["steps"]
    text = " ".join(s["title"] for s in steps)
    assert "transaction" in text and "engine API" in text and "embedded HTML form" in text
    assert steps[-1]["id"] == f"S-{len(steps):03d}" and "Regenerate the reports" in steps[-1]["title"]
    assert all(s["actions"] and s["why"] is not None for s in steps)
    gates = [s for s in steps if s["type"] == "verify" and "evidence check" in s["title"]]
    assert gates and all(set(g["depends"]) >= {steps[0]["id"]} for g in gates)  # gates wait for the fixes
    assert (planned / "docs" / f"{planned.name}-remediation-plan.md").is_file()


def test_nothing_runs_until_the_person_approves_with_the_exact_phrase(planned):
    code, out = nxt(planned)
    assert code == 2 and "not approved" in out["reason"]
    assert rem(planned, "approve", "--by", "Ada", "--confirm", "yes").returncode == 1
    assert rem(planned, "done", "S-001").returncode == 1
    assert approve(planned).returncode == 0


def test_a_decision_stops_the_run_until_the_person_answers(planned):
    approve(planned)
    code, out = nxt(planned)
    assert code == 2 and out["step"] == "S-001" and "DECISION NEEDED" in out["reason"]
    assert rem(planned, "done", "S-001").returncode == 2  # cannot be closed while the question is open
    assert rem(planned, "decide", "S-001", "--answer", "retries plus incident").returncode == 1  # --by is required
    assert rem(planned, "decide", "S-001", "--answer", "retries plus incident", "--by", "Ada").returncode == 0
    code, out = nxt(planned)
    assert code == 0 and out["state"] == "step" and out["step"]["id"] == "S-001" and out["step"]["actions"]


def test_a_step_that_needs_research_stops_until_sources_are_recorded(planned):
    p = plan(planned)
    target = next(s for s in p["steps"] if s["research"]["required"])
    # make it the first open step by closing everything before it
    approve(planned)
    for s in p["steps"]:
        if s["id"] == target["id"]:
            break
        rem(planned, "accept", s["id"], "--by", "Ada", "--reason", "test: skip")
    code, out = nxt(planned)
    assert code == 2 and ("RESEARCH FIRST" in out["reason"] or "DECISION NEEDED" in out["reason"])
    if "DECISION" in out["reason"]:
        rem(planned, "decide", target["id"], "--answer", "x", "--by", "Ada")
        code, out = nxt(planned)
    assert code == 2 and "RESEARCH FIRST" in out["reason"]
    assert rem(planned, "research", target["id"], "--source", "my memory", "--note", "n").returncode == 1  # a real source is required
    assert rem(planned, "research", target["id"], "--source", "https://docs.camunda.io/docs/guides/migrating-from-camunda-7/", "--note", "mapping table").returncode == 0
    code, out = nxt(planned)
    assert out.get("step", {}).get("id") == target["id"] or code == 0


def test_the_agent_can_flag_ambiguity_and_everything_stops(planned):
    approve(planned)
    for s in plan(planned)["steps"]:
        if s["decision"] is None and s["owner"] == "agent":
            sid = s["id"]
            break
    else:
        pytest.skip("no agent step without a decision in this plan")
    rem(planned, "accept", "S-001", "--by", "Ada", "--reason", "x")
    assert rem(planned, "ask", sid, "--question", "The C7 source is missing; what should this do?").returncode == 2
    code, out = nxt(planned)
    assert code == 2 and "DECISION NEEDED" in out["reason"]


def test_done_runs_the_verify_commands_three_failures_stop_the_plan(planned):
    approve(planned)
    assert rem(planned, "add", "--title", "Failing check", "--verify", f"python .claude/skills/migrate-pipeline/scripts/readiness.py --project {planned}", "--after", "S-001").returncode == 0
    new = [s for s in plan(planned)["steps"] if s["title"] == "Failing check"][0]
    assert rem(planned, "approve", "--by", "Ada", "--confirm", f"I APPROVE PLAN {planned.name}").returncode == 0
    # close the steps before it
    for s in plan(planned)["steps"]:
        if s["id"] == new["id"]:
            break
        rem(planned, "accept", s["id"], "--by", "Ada", "--reason", "test")
    for attempt in range(3):
        out = rem(planned, "done", new["id"])
        assert out.returncode in (1, 2)
    assert plan(planned)["steps"][[s["id"] for s in plan(planned)["steps"]].index(new["id"])]["status"] == "failed"
    code, out = nxt(planned)
    assert code == 2 and "FAILED" in out["reason"]


def test_a_passing_verify_marks_the_step_done_and_writes_evidence(planned):
    rem(planned, "add", "--title", "Passing check", "--verify", f"python .claude/skills/c7-intake/scripts/intake.py show --project {planned}")
    approve(planned)
    sid = [s for s in plan(planned)["steps"] if s["title"] == "Passing check"][0]["id"]
    for s in plan(planned)["steps"]:
        if s["id"] == sid:
            break
        rem(planned, "accept", s["id"], "--by", "Ada", "--reason", "test")
    assert rem(planned, "done", sid).returncode == 0
    ev = json.loads((planned / ".camunda-migration" / "remediation" / f"{sid}.json").read_text(encoding="utf-8"))
    assert ev["results"][0]["exit"] == 0


def test_verify_commands_are_allow_listed_and_shell_free(planned):
    bad = rem(planned, "add", "--title", "Evil", "--verify", "rm -rf /")
    assert bad.returncode == 1 and "allow-list" in bad.stderr
    bad2 = rem(planned, "add", "--title", "Evil2", "--verify", "python .claude/skills/c7-intake/scripts/intake.py show; echo hi")
    assert bad2.returncode == 1 and "shell" in bad2.stderr


def test_editing_the_markdown_after_approval_clears_the_approval(planned):
    approve(planned)
    md = planned / "docs" / f"{planned.name}-remediation-plan.md"
    md.write_text(md.read_text(encoding="utf-8").replace("Title: Decide and implement", "Title: Edited: decide and implement", 1), encoding="utf-8")
    code, out = nxt(planned)
    assert code == 2  # the first step waits for a decision; the person's Markdown edit must survive this call
    assert "Edited: decide and implement" in md.read_text(encoding="utf-8")
    sync = rem(planned, "sync")
    assert sync.returncode == 0 and "approval was cleared" in sync.stdout
    code, out = nxt(planned)
    assert code == 2 and "not approved" in out["reason"]
    assert any("Edited:" in s["title"] for s in plan(planned)["steps"])


def test_the_person_can_add_remove_and_reorder_steps(planned):
    n = len(plan(planned)["steps"])
    assert rem(planned, "add", "--title", "Check with the business owner", "--owner", "human", "--action", "Call the owner", "--after", "S-002").returncode == 0
    assert len(plan(planned)["steps"]) == n + 1
    assert rem(planned, "remove", "S-005").returncode == 0
    assert rem(planned, "move", "S-006", "--after", "S-001").returncode == 0
    assert plan(planned)["steps"][1]["id"] == "S-006"


def test_accepting_a_risk_needs_the_persons_words_not_an_approver(planned):
    approve(planned)
    assert rem(planned, "accept", "S-001", "--by", "Ada").returncode == 1
    assert rem(planned, "accept", "S-001", "--by", "Ada", "--reason", "we accept the duplicate risk").returncode == 0
    assert plan(planned)["steps"][0]["status"] == "accepted"


def test_finish_needs_every_step_terminal_and_the_report_shows_before_and_after(planned):
    assert rem(planned, "finish").returncode == 1
    approve(planned)
    for s in plan(planned)["steps"]:
        rem(planned, "accept", s["id"], "--by", "Ada", "--reason", "test: all accepted")
    fin = rem(planned, "finish")
    assert fin.returncode == 0 and "Before:" in fin.stdout and "After:" in fin.stdout
    run_tool("outcome_report.py", "--project", str(planned), "generate")
    text = (planned / "MIGRATION_OUTCOME_REPORT.md").read_text(encoding="utf-8")
    assert "Remediation plan" in text and "Before the plan" in text and "Accepted or retired by a person" in text


def test_a_category_without_a_template_becomes_a_research_step(planned):
    p = plan(planned)
    inv_path = planned / "migration" / f"{planned.name}-c7-inventory.json"
    inv = json.loads(inv_path.read_text(encoding="utf-8"))
    inv["findings"].append({"id": "F9999", "severity": "TASK", "category": "brand-new-construct", "message": "unknown thing", "nodeId": "el:x/y"})
    inv_path.write_text(json.dumps(inv), encoding="utf-8")
    assert rem(planned, "generate", "--force").returncode == 0
    s = [x for x in plan(planned)["steps"] if x.get("category") == "brand-new-construct"][0]
    assert s["type"] == "research" and s["research"]["required"]
