""".claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py: what was migrated from Pega into the chosen Camunda version, and how it performs (synthetic projects only)."""
import json
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(_SKILLS / "pega-camunda8-e2e-pipeline" / "scripts"))
import graph_common as gc  # noqa: E402
import pega_migration_report as pmr  # noqa: E402

C7_BPMN = """<?xml version="1.0"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d">
  <bpmn:process id="order" isExecutable="true">
    <bpmn:startEvent id="start"/>
    <bpmn:userTask id="review" name="Review" camunda:candidateGroups="clerks" camunda:dueDate="${dateTime().plusDays(2).toDate()}"/>
    <bpmn:boundaryEvent id="late" attachedToRef="review"><bpmn:timerEventDefinition><bpmn:timeDuration>PT48H</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>
    <bpmn:endEvent id="end"/>
  </bpmn:process>
</bpmn:definitions>"""
C8_BPMN = """<?xml version="1.0"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d">
  <bpmn:process id="order" isExecutable="true">
    <bpmn:startEvent id="start"/>
    <bpmn:userTask id="review" name="Review"><bpmn:extensionElements><zeebe:taskSchedule dueDate="P2D"/><zeebe:assignmentDefinition candidateGroups="clerks"/></bpmn:extensionElements></bpmn:userTask>
    <bpmn:endEvent id="end"/>
  </bpmn:process>
</bpmn:definitions>"""


def node(i, name, typ, **extra):
    return {"id": i, "display_name": name, "type": typ, **extra}


def graph(sla=None):
    review = node("A1", "Review", "assignment", **({"sla": sla} if sla else {}))
    return {"graph_type": "pega_application_graph", "graph_version": "2.3", "workflows": [
        {"id": "w:0:ORDER", "flow_name": "ORDER", "display_name": "Order", "is_system_flow": False,
         "nodes": [node("S", "Start", "start"), review, node("D1", "Big?", "decision"), node("E", "End", "end")],
         "edges": [{"id": "T1", "from": "A1", "to": "D1", "condition": {"label": "Submit"}}]},
        {"id": "w:1:SYS", "flow_name": "SYS", "display_name": "Startup", "is_system_flow": True, "nodes": [], "edges": []}]}


def rows(graph_sha, slug="shop", ids=None):
    ids = ids or {"A1": "review", "S": "start", "E": "end", "D1": "review"}
    out = [{"pegaId": "w:0:ORDER", "kind": "workflow", "pegaLabel": "Order", "evidence": "w", "c7Construct": "process", "status": "mapped", "bpmnElementId": "order", "testId": "sc-1"}]
    for n, el in ids.items():
        out.append({"pegaId": f"w:0:ORDER/{n}", "kind": "step", "pegaLabel": n, "evidence": "e", "c7Construct": "userTask", "status": "mapped", "bpmnElementId": el, "testId": "sc-1"})
    out.append({"pegaId": "w:0:ORDER/T1", "kind": "edge", "pegaLabel": "A1 -> D1", "evidence": "c", "c7Construct": "flow", "status": "deviation", "bpmnElementId": "review", "reason": "Only when ticked", "testId": "sc-1"})
    out.append({"pegaId": "w:1:SYS", "kind": "workflow", "pegaLabel": "Startup", "evidence": "s", "c7Construct": "none", "status": "unsupported", "reason": "Platform start-up flow"})
    return {"meta": {"schemaVersion": "1.0", "slug": slug, "pegaGraphSha256": graph_sha}, "rows": out}


def make(tmp_path, engine="pega-camunda7", mapping=True, with_graph=True, sla=None, run=None, results=None, bpmn=True):
    root = tmp_path / "projects" / "shop"
    (root / ".agents").mkdir(parents=True)
    (root / ".agents" / "generation-state.json").write_text(json.dumps({"schemaVersion": 1, "engine": engine, "projectSlug": "shop", "engineVersion": "7.24.0" if engine.endswith("7") else "8.9"}))
    brd = tmp_path / "BRD" / "shop"
    brd.mkdir(parents=True)
    gp = brd / "pega-graph.json"
    if with_graph:
        gp.write_text(json.dumps(graph(sla)))
    req = root / "requirements"
    req.mkdir()
    (req / "shop-design-bindings.json").write_text(json.dumps({"testScenarios": [
        {"scenarioId": "sc-1", "description": "Happy", "kind": "happy-path", "coveredBpmnElementIds": ["start", "review", "end"], "execution": {"x": 1}},
        {"scenarioId": "sc-2", "description": "Paper only", "coveredBpmnElementIds": ["review"]}]}))
    if mapping and with_graph:
        (req / "shop-pega-mapping.json").write_text(json.dumps(rows(gc.sha256_file(gp))))
    model = root.joinpath(*pmr.pp.C7_MODEL_ROOT) if engine.endswith("7") else root / pmr.pp.RESOURCES_DIR
    if bpmn:
        model.mkdir(parents=True)
        (model / "order.bpmn").write_text(C7_BPMN if engine.endswith("7") else C8_BPMN)
    if run:
        files = {p.relative_to(root).as_posix(): gc.sha256_file(p) for p in model.glob("*.bpmn")}
        (root / "shop-scenario-run-report.json").write_text(json.dumps({"engine": engine, "status": run["status"], "reason": run.get("reason", ""), "ranAt": "2026-01-01T00:00:00Z",
                                                                         "runtimeVersion": "7.24.0", "files": files if not run.get("stale") else {**files, "x/order.bpmn": "0"}, "scenarios": run.get("scenarios", []), "static": ["sc-2"]}))
    if results:
        (root / "shop-test-results.json").write_text(json.dumps(results))
    return root, gp


def build(root, gp):
    return pmr.build(root, gp)


def test_c7_report_counts_and_camunda_elements(tmp_path):
    root, gp = make(tmp_path)
    r = build(root, gp)
    assert r["state"] == "ready" and r["title"] == "Migration to Camunda 7"
    assert r["summary"]["steps"] == {"found": 4, "migrated": 4, "difference": 0, "yet_to_migrate": 0, "not_migrated": 0, "decision": 0}
    assert r["summary"]["workflows"]["not_migrated"] == 1 and r["summary"]["conditions"]["difference"] == 1
    assert r["summary"]["decisions"]["found"] == 1
    wf = r["workflows"][0]
    review = next(s for s in wf["steps"] if s["name"] == "Review")
    assert review["camunda"]["type"] == "User task" and review["camunda"]["id"] == "review" and review["statusWord"] == pmr.STATUS_WORDS["migrated"]
    assert wf["connections"][0]["statusWord"] == pmr.STATUS_WORDS["difference"] and "ticked" in wf["connections"][0]["reason"]
    sysflow = r["workflows"][1]
    assert sysflow["statusWord"] == pmr.STATUS_WORDS["not_migrated"] and "start-up" in sysflow["reason"]
    assert r["verdict"].startswith("4 of 4 Pega steps are the same as in Pega; 1 of 2 workflows not carried over.")
    assert "have not been run on Camunda 7 yet" in r["verdict"]


def test_c8_variant_reads_zeebe_and_titles(tmp_path):
    root, gp = make(tmp_path, engine="pega-camunda8")
    r = build(root, gp)
    assert r["title"] == "Migration to Camunda 8" and r["target"] == "camunda8"
    item = r["operational"]["items"][0]
    assert "due date of 2 days" in item["camundaCarries"] and item["camundaAssignedTo"] == "the group 'clerks'"
    review = next(s for s in r["workflows"][0]["steps"] if s["name"] == "Review")
    assert review["camunda"]["plain"] == "A user task for the group 'clerks'"


def test_sla_absent_and_present_are_worded_honestly(tmp_path):
    root, gp = make(tmp_path)  # graph has no sla key: unknown, never "none"
    r = build(root, gp)
    item = r["operational"]["items"][0]
    assert item["sla"]["status"] == "not_read" and "none" not in item["sla"]["text"].lower().replace("not “none”", "")
    assert any("No service level has been read" in n["text"] for n in r["needs"])
    for status, word in (("not_in_export", "Not stated in the Pega export."), ("not_parsed", "unknown"), ("none_configured", "No deadline is set on this step")):
        root2, gp2 = make(tmp_path / status, sla={"status": status})
        assert word in build(root2, gp2)["operational"]["items"][0]["sla"]["text"]
    root3, gp3 = make(tmp_path / "cfg", sla={"status": "configured", "goal": {"iso": "PT4H"}, "deadline": "P1D"})
    got = build(root3, gp3)["operational"]["items"][0]
    assert "goal 4 hours" in got["sla"]["text"] and "deadline 1 day" in got["sla"]["text"]
    assert got["camundaCarries"].startswith("In Camunda this step has a due date")
    assert got["statusKey"] == "migrated"


def test_configured_sla_without_a_carrier_needs_a_decision(tmp_path):
    root, gp = make(tmp_path, engine="pega-camunda8", sla={"status": "configured", "deadline": "P1D"})
    (root / "resources" / "order.bpmn").write_text(C8_BPMN.replace('<zeebe:taskSchedule dueDate="P2D"/>', ""))
    got = build(root, gp)["operational"]["items"][0]
    assert got["statusKey"] == "decision" and "no deadline" in got["camundaCarries"]


def test_supplied_fact_is_attached_and_marked_for_review(tmp_path):
    root, gp = make(tmp_path)
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [
        {"kind": "sla", "provenance": "document", "source": "brd.docx p3", "quote": "reviewed within 2 days", "values": {"deadline": "P2D"}, "step": "Review", "workflow": "Order"},
        {"kind": "bogus"}]}))
    r = build(root, gp)
    item = r["operational"]["items"][0]
    assert item["supplied"][0]["needsReview"] is True and item["supplied"][0]["source"] == "brd.docx p3"
    assert any("could not be used" in n["text"] for n in r["needs"])


def test_a_scenario_the_runner_could_not_start_is_not_run_not_failed(tmp_path):
    ok = {"scenarioId": "sc-1", "status": "pass", "seconds": 1.5, "executedElements": ["start"], "failures": []}
    skipped = {"scenarioId": "sc-2", "status": "not-run", "seconds": 0.0, "failures": [], "notRunReason": "process 'daily' cannot be started by the scenario run: its start event(s) are s (timer)"}
    root, gp = make(tmp_path, run={"status": "pass", "scenarios": [ok, skipped]})
    perf = build(root, gp)["performance"]["scenarios"]
    assert perf["counts"] == {"passed": 1, "failed": 0, "not_run": 1, "total": 2}
    assert perf["items"][1]["status"] == "not_run" and "(timer)" in perf["items"][1]["why"]


def test_scenario_run_pass_fail_not_run(tmp_path):
    passed = {"scenarioId": "sc-1", "status": "pass", "seconds": 1.5, "executedElements": ["start", "review", "end"], "failures": []}
    root, gp = make(tmp_path / "a", run={"status": "pass", "scenarios": [passed]})
    r = build(root, gp)
    perf = r["performance"]["scenarios"]
    assert perf["state"] == "ran" and perf["counts"] == {"passed": 1, "failed": 0, "not_run": 1, "total": 2}
    assert perf["items"][1]["why"].startswith("It has no executable check")
    assert "1 of 2 business scenarios pass on Camunda 7 (Run 7.24.0); 1 could not be run." in r["verdict"]
    failed = {**passed, "status": "fail", "executedElements": ["start"], "failures": ["declared but not executed: review"]}
    root, gp = make(tmp_path / "b", run={"status": "fail", "scenarios": [failed]})
    r = build(root, gp)
    assert r["performance"]["scenarios"]["items"][0]["status"] == "failed" and r["performance"]["scenarios"]["items"][0]["executedCount"] == 1
    assert any(n["kind"] == "scenario-failed" for n in r["needs"])
    root, gp = make(tmp_path / "c", run={"status": "not-run", "reason": "no runtime"})
    r = build(root, gp)
    assert r["performance"]["scenarios"]["state"] == "not_run" and "no runtime" in r["performance"]["scenarios"]["reason"]
    assert all(i["status"] == "not_run" for i in r["performance"]["scenarios"]["items"])


def test_stale_run_does_not_count(tmp_path):
    root, gp = make(tmp_path, run={"status": "pass", "stale": True, "scenarios": [{"scenarioId": "sc-1", "status": "pass", "seconds": 1, "executedElements": [], "failures": []}]})
    r = build(root, gp)
    assert r["performance"]["scenarios"]["state"] == "stale" and r["performance"]["scenarios"]["counts"]["passed"] == 0
    assert "older model" in r["verdict"]


def test_unit_test_results_counts_and_staleness(tmp_path):
    root, gp = make(tmp_path, engine="pega-camunda8")
    h = gc.sha256_file(root / "resources" / "order.bpmn")
    (root / "shop-test-results.json").write_text(json.dumps({"run": {"runner": "camunda-process-test", "executedAt": "t", "resources": {"order.bpmn": h}}, "results": {"a": {"status": "passed"}, "b": {"status": "failed"}}}))
    ut = build(root, gp)["performance"]["unitTests"]
    assert (ut["state"], ut["passed"], ut["failed"], ut["total"]) == ("ran", 1, 1, 2)
    (root / "resources" / "order.bpmn").write_text(C8_BPMN + "\n")
    assert build(root, gp)["performance"]["unitTests"]["state"] == "stale"


def test_missing_graph_matrix_and_models_degrade_in_plain_words(tmp_path):
    root, gp = make(tmp_path / "g", with_graph=False)
    r = build(root, gp)
    assert r["state"] == "no-graph" and "not available" in r["verdict"] and r["needs"]
    root, gp = make(tmp_path / "m", mapping=False, bpmn=False)
    r = build(root, gp)
    assert r["state"] == "no-matrix" and "mapping" in r["verdict"] and r["summary"]["steps"]["migrated"] == 0
    # Before the mapping exists nothing has failed: every step is "yet to migrate", never "not migrated".
    steps = r["summary"]["steps"]
    assert steps["yet_to_migrate"] == steps["found"] > 0 and steps["not_migrated"] == 0
    assert all(st["status"] == "yet_to_migrate" for w in r["workflows"] for st in w["steps"])
    assert any("No Camunda 7 workflow model" in n["text"] for n in r["needs"])


def test_stale_graph_hash_is_flagged_and_digest_changes(tmp_path):
    root, gp = make(tmp_path)
    before = build(root, gp)
    gp.write_text(json.dumps({**graph(), "extra": 1}))
    after = build(root, gp)
    assert any("changed after the mapping" in p for p in after["problems"])
    assert before["inputsDigest"] != after["inputsDigest"]


def test_not_a_pega_project_and_if_stale_cli(tmp_path):
    root, gp = make(tmp_path, engine="camunda")
    script = str(_SKILLS / "pega-camunda8-e2e-pipeline" / "scripts" / "pega_migration_report.py")
    r = subprocess.run([sys.executable, "-B", script, "--project", str(root)], capture_output=True, text=True)
    assert r.returncode == 2 and "not a Pega project" in r.stderr
    root, gp = make(tmp_path / "ok")
    args = [sys.executable, "-B", script, "--project", str(root), "--pega-graph", str(gp), "--if-stale"]
    assert subprocess.run(args, capture_output=True, text=True).returncode == 0
    out = root / "shop-pega-migration-report.json"
    first = out.read_text(encoding="utf-8")
    assert json.loads(first)["schemaVersion"] == 1
    assert subprocess.run(args, capture_output=True, text=True).stdout.startswith("fresh")
    assert out.read_text(encoding="utf-8") == first  # deterministic and untouched
    gp.write_text(json.dumps({**graph(), "x": 2}))
    assert not subprocess.run(args, capture_output=True, text=True).stdout.startswith("fresh")


def test_operational_statement_summarises_when_the_export_has_none(tmp_path):
    root, gp = make(tmp_path)
    assert pmr.build(root, gp)["operational"]["statement"] == "Of 1 step checked for a deadline, urgency, who does the work and timers: 1 have not been read yet."


def test_a_step_that_says_never_is_not_shown_as_nothing_to_migrate(tmp_path):
    root, gp = make(tmp_path, sla={"status": "not_set_on_step"})
    item = build(root, gp)["operational"]["items"][0]
    assert item["sla"]["status"] == "none_configured" and item["status"] == "No deadline on this step in Pega"
    assert "Nothing to migrate" not in json.dumps(item)


def test_service_level_rules_are_listed_in_words_and_flagged_when_no_step_uses_them(tmp_path):
    root, gp = make(tmp_path, sla={"status": "not_set_on_step"})
    g = json.loads(gp.read_text())
    g["operational_facts"] = {"statement": "x", "service_level_rules": [
        {"name": "Fast", "goal": "PT1H", "deadline": "PT2H", "passedDeadline": "PT3H", "urgency": {"initial": 10}, "urgencyAfter": {"deadline": 20}},
        {"name": "Slow", "goal": "P1D", "deadline": "P2DT4H"}]}
    gp.write_text(json.dumps(g))
    ops = build(root, gp)["operational"]
    fast = next(r for r in ops["serviceLevelRules"] if r["name"] == "Fast")
    assert fast["goal"] == "1 hour" and fast["deadline"] == "2 hours" and fast["lateAfter"] == "3 hours"
    assert fast["plain"] == "Goal 1 hour, deadline 2 hours, late after 3 hours. Urgency starts at 10, then 20 at the deadline."
    assert next(r for r in ops["serviceLevelRules"] if r["name"] == "Slow")["deadline"] == "2 days 4 hours"
    assert fast["usedBy"] == [] and "no step we could read points to this rule" in fast["usage"].lower()
    assert ops["serviceLevelRulesStatement"].startswith("The export holds 2 service-level rules.")
    assert "no step we could read points to them. The case type may still apply one by default; please confirm." in ops["statement"]


def test_a_rule_named_by_a_step_says_which_step_uses_it(tmp_path):
    root, gp = make(tmp_path, sla={"status": "configured", "serviceLevelRule": "Fast"})
    g = json.loads(gp.read_text())
    g["operational_facts"] = {"service_level_rules": [{"name": "Fast", "goal": "PT1H"}]}
    gp.write_text(json.dumps(g))
    ops = build(root, gp)["operational"]
    assert ops["serviceLevelRules"][0]["usedBy"] == ["Review (Order)"]
    assert "1 of them is used" in ops["serviceLevelRulesStatement"]


def test_an_older_export_shows_the_rules_from_the_facts_file_beside_it(tmp_path):
    root, gp = make(tmp_path, sla={"status": "configured", "serviceLevelRule": "Fast"})
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [], "service_level_rules": [
        {"name": "Fast", "goal": "PT1H", "deadline": "PT2H"}, {"name": "", "goal": "P1D"}, "junk"]}))
    ops = build(root, gp)["operational"]
    assert [r["name"] for r in ops["serviceLevelRules"]] == ["Fast"]
    rule = ops["serviceLevelRules"][0]
    assert rule["source"] == "supplied" and rule["goal"] == "1 hour" and rule["deadline"] == "2 hours" and rule["usedBy"] == ["Review (Order)"]
    assert "facts file beside the export" in rule["usage"] and rule["needsReview"]


def test_rules_in_the_graph_win_over_the_facts_file(tmp_path):
    root, gp = make(tmp_path, sla={"status": "not_set_on_step"})
    g = json.loads(gp.read_text())
    g["operational_facts"] = {"service_level_rules": [{"name": "Fast", "goal": "PT1H"}]}
    gp.write_text(json.dumps(g))
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [], "service_level_rules": [{"name": "Other", "goal": "P1D"}]}))
    rules = build(root, gp)["operational"]["serviceLevelRules"]
    assert [(r["name"], r["source"]) for r in rules] == [("Fast", "export")]


def test_with_no_rules_anywhere_the_honest_statement_stays(tmp_path):
    root, gp = make(tmp_path, sla={"status": "not_set_on_step"})
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": []}))
    ops = build(root, gp)["operational"]
    assert ops["serviceLevelRules"] == [] and ops["serviceLevelRulesStatement"] == ""


def test_no_email_address_or_operator_id_reaches_the_report(tmp_path):
    root, gp = make(tmp_path, engine="pega-camunda8", sla={"status": "none_configured"})
    g = json.loads(gp.read_text())
    g["workflows"][0]["nodes"][1]["routing"] = {"operator": "jane.doe@bank.example", "work_basket": "CHECKERS"}
    gp.write_text(json.dumps(g))
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [
        {"kind": "routing", "provenance": "person", "source": "chat", "quote": "send to jane.doe@bank.example", "values": {"routing": "jane.doe@bank.example"}, "step": "Review", "workflow": "Order"}]}))
    (root / "resources" / "order.bpmn").write_text(C8_BPMN.replace('candidateGroups="clerks"', 'assignee="jane.doe@bank.example" candidateGroups="clerks"'))
    r = build(root, gp)
    text = json.dumps(r)
    assert "@" not in text and "jane" not in text
    item = r["operational"]["items"][0]
    assert item["routing"]["text"] == "Goes to the work queue “CHECKERS”; a named person"
    assert "a named person" in item["camundaAssignedTo"]


def test_reasons_are_plain_and_the_original_is_kept(tmp_path):
    assert pmr.plain_reason("Needs the four-eyes principle [plan decision Q2] with pxApproval") == "Needs the rule that the checker must be a different person than the maker with a standard Pega rule"
    root, gp = make(tmp_path)
    m = json.loads((root / "requirements" / "shop-pega-mapping.json").read_text())
    next(x for x in m["rows"] if x["pegaId"].endswith("/T1"))["reason"] = "Only when ticked [plan decision Q2]"
    (root / "requirements" / "shop-pega-mapping.json").write_text(json.dumps(m))
    conn = build(root, gp)["workflows"][0]["connections"][0]
    assert conn["reason"] == "Only when ticked" and conn["reasonOriginal"] == "Only when ticked [plan decision Q2]"


def test_a_missing_camunda_element_is_worded_as_planned_but_missing(tmp_path):
    root, gp = make(tmp_path, engine="pega-camunda8")
    (root / "resources" / "order.bpmn").write_text(C8_BPMN.replace('id="review"', 'id="other"'))
    step = next(s for s in build(root, gp)["workflows"][0]["steps"] if s["name"] == "Review")
    assert step["status"] == "yet_to_migrate" and step["reason"] == "It is planned in Camunda but is missing from the process."


def test_iso_words():
    assert pmr.iso_words("PT1H") == "1 hour" and pmr.iso_words("P1DT2H30M") == "1 day 2 hours 30 minutes" and pmr.iso_words("soon") == "soon"


def test_a_camunda8_project_reads_the_matrix_stage_2_writes_the_same_way_as_camunda7(tmp_path):
    """The Pega to Camunda 8 process design stage writes requirements/<slug>-pega-mapping.json (same file and rows as Camunda 7): the report is
    a preview until there are process models, no-matrix when models exist but the matrix does not, and ready with both."""
    root, gp = make(tmp_path / "a", engine="pega-camunda8", mapping=True, bpmn=False)
    r = build(root, gp)
    assert r["phase"] == "preview" and r["state"] == "ready"
    root, gp = make(tmp_path / "b", engine="pega-camunda8", mapping=False, bpmn=True)
    r = build(root, gp)
    assert r["state"] == "no-matrix" and r["phase"] == "results" and r["summary"]["steps"]["migrated"] == 0
    root, gp = make(tmp_path / "c", engine="pega-camunda8")
    r = build(root, gp)
    assert r["state"] == "ready" and r["phase"] == "results" and r["target"] == "camunda8"
    assert r["inputs"]["mapping"]["path"] == "requirements/shop-pega-mapping.json"
    same = build(*make(tmp_path / "d", engine="pega-camunda7"))
    assert r["summary"]["steps"] == same["summary"]["steps"]


# ---- plain wording of a difference: generated from patterns, never from one fixed sample
import itertools
import re as _re

_REFS = ["(plan decision Q{n})", "[plan decision Q{n}]", "(assumption A{n})", "(conflict C{n})", "plan decision Q{n}"]
_IDS = ["ServiceTask_SendRejectionNotice", "Flow_Checker_Reject", "EndEvent_RejectedByChecker", "Gateway_1x{n}k2", "UserTask_ReviewOrder"]
_JARGON = ["incoming flow", "the maker listener", "a delegate", "an exclusive gateway", "a sub-flow", "a service task"]
_OLD_PHRASES = ("Migrated with a difference", "Carried over, but changed")


def _cases():
    for n, (ref, ident, jargon) in enumerate(itertools.product(_REFS, _IDS, _JARGON), start=2):
        yield f"Entering the task uses {jargon} through {ident} {ref.format(n=n)} and the approval rule body is not in the export."


@pytest.mark.parametrize("raw", list(_cases()))
def test_a_difference_reads_plainly_whatever_internal_wording_it_came_with(raw):
    out = pmr.plain_reason(raw)
    assert not pmr._ELEMENT_ID.search(out) and not _re.search(r"(?<![A-Za-z0-9])[QAC]\d+", out) and "_" not in out
    assert not _re.search(r"(?:plan decision|assumption|conflict|listener|delegate|gateway|sub-?flow|incoming flow)", out, _re.I)
    assert pmr.is_plain(out) and not any(p in out for p in _OLD_PHRASES)


@pytest.mark.parametrize("kind", sorted(pmr.PEGA_KIND_WORDS))
@pytest.mark.parametrize("empty", ["", "   ", "(plan decision Q5)", "Flow_A_B"])
def test_an_empty_or_unplain_reason_becomes_a_generated_sentence(kind, empty):
    out = pmr.plain_or_generated(empty, kind, "An automatic step done by code")
    assert pmr.is_plain(out) and not any(p in out for p in _OLD_PHRASES) and "does not work in exactly the same way" not in out


def test_a_start_with_no_shape_in_camunda_is_explained_in_plain_words():
    assert pmr.plain_or_generated("", "start") == "Pega's stage start has no matching shape in Camunda; the task starts from the previous step instead."


def test_no_status_word_uses_the_old_phrase_and_a_difference_is_never_a_bare_label():
    assert not any(p in w for w in pmr.STATUS_WORDS.values() for p in _OLD_PHRASES)
    assert pmr.STATUS_WORDS["difference"] == "Changed"


# ---- real-world reason texts (generic wording, no personal data): the cleaner must leave whole, readable sentences
REAL_REASONS = [
    "A Pega stage start has no element; entering the task is the incoming flow.",
    "The mail activity body is not in the export; plan decision Q5 sends a short notice to the e-mail in the payment record. The same delegate also sends the rejection notice (ServiceTask_SendRejectionNotice); wording is supplied by the business (assumption A4).",
    "The single Pega end becomes two end events with the case status set (statuses Resolved-Completed and Resolved-Rejected); the rejected end is EndEvent_RejectedByChecker.",
    "The Pega standard approval becomes a user task plus Approve/Reject gateway (conflict C2; the approval rule body is not in the export). A four-eyes listener refuses the maker as checker (plan decision Q2).",
    "Pega shows one route out of the approval; the screen has Approve and Reject (conflict C2), so two outcomes are modelled (plan decision Q4). The default flow is Flow_Checker_Reject.",
    "Routing 'Current operator' becomes candidate group claim-intake (plan decision Q2); merged with the second Claim Intake flow's task (conflict C1); due and follow-up dates come from the case-wide deadline.",
    "Merged with CLAIMINTAKE into one Claim Intake path (plan); neither source says which is live.",
    "Plan decision Q7 and interview decision 1: an external task worker that stays switched off until an AI provider address and key are supplied; when off or failed the form is filled manually.",
    "A named person's e-mail is not put in the model; the task goes to candidate group claim-intake (plan decision Q2, conflict C7). Merged with the other Claim Intake flow's task.",
    "Creating a case is starting the process; no user task is needed. The form holds only the optional text of the AI step (plan assumption A1).",
    "A Pega stage start has no element; entering the task is the incoming flow. The payment look-up (ServiceTask_LookupPayment) is new: it fills the payment record the maker sees (plan section 4.1, element 4).",
    "The target stage is not in the export (conflict C3); the plan decision Q3 ends the case as Resolved-Rejected.",
    "Routing 'Current operator' becomes candidate group payment-maker (plan decision Q2); a complete listener stores the maker for the four-eyes rule.",
    "A stage change becomes a flow back to the Claim Information task. Interview decision 4 limits the loop to 3 returns (counter returnCount); after that the case ends Resolved-Rejected.",
    "Interview decision 4: at most 3 returns to Claim Information, then Resolved-Rejected. The Pega when-rule body is not in the export.",
    "The approval becomes a choice between paths (; the approval rule body is not in the export)",
    "the task goes to candidate group claim-intake (,)",
    "A the rule that the checker must be a different person than the maker listener refuses the maker as checker",
]
HOLES = ("(;", "(,", "()", " ,", ";;", "A the", "the the", "the ends", "interview decision", "plan section", "(plan")
HOLE_PATTERNS = (r"element \d", r"(?<![A-Za-z0-9_])[A-Z]{8,}(?![A-Za-z0-9_])", r"^(?:and|but) ", r"\b[A-Za-z]+_[A-Za-z0-9_]+", r"\b(?:Q|A|C)\d+\b")


def assert_reads_whole(text: str):
    low = text.lower()
    for hole in HOLES:
        assert hole.lower() not in low, (hole, text)
    for pattern in HOLE_PATTERNS:
        assert not _re.search(pattern, text, _re.I if pattern.startswith("^") else 0), (pattern, text)
    for sentence in _re.split(r"(?<=[.!?])\s+", text):
        first = sentence[:1]
        assert not first.isalpha() or first.isupper(), ("sentence starts small", sentence)


@pytest.mark.parametrize("raw", REAL_REASONS)
def test_real_reason_texts_read_as_whole_sentences(raw):
    out = pmr.plain_or_generated(raw, "assignment", "A user task for the group 'x'")
    assert_reads_whole(out)
    assert pmr.is_plain(out)


def test_stray_punctuation_and_conjunctions_are_cleaned():
    assert pmr.plain_reason("choice between paths (; the approval rule body is not in the export)") == "Choice between paths (the approval rule body is not in the export)"
    assert pmr.plain_reason("the task goes to candidate group claim-intake (,)") == "The task goes to candidate group claim-intake"
    assert pmr.plain_reason("Plan decision Q7 and interview decision 1: an external task worker.") == "An external task worker."
    assert pmr.plain_reason("and the form is filled manually") == "The form is filled manually"


def test_pointers_ids_and_names_are_replaced_without_leaving_holes():
    assert pmr.plain_reason("the plan decision Q3 ends the case") == "The design ends the case"
    assert pmr.plain_reason("It is new (plan section 4.1, element 4).") == "It is new."
    assert pmr.plain_reason("Merged with Foo (plan); done") == "Merged with Foo; done"
    assert pmr.plain_reason("A four-eyes listener refuses the maker.") == "The automatic check that the checker is a different person than the maker refuses the maker."
    assert pmr.plain_reason("Dropped the Gateway_9z9 here.") == "Dropped here."
    assert pmr.plain_reason("Is EndEvent_RejectedByChecker.") == "Is “rejected by checker”."


def test_an_all_caps_rule_name_becomes_the_flow_name_or_is_title_cased():
    pmr.set_known_names([{"display_name": "Claim Intake (Paymentapplication)", "flow_name": "CLAIMINTAKE"}])
    try:
        assert pmr.plain_reason("Merged with CLAIMINTAKE into one path.") == "Merged with Claim Intake into one path."
        assert pmr.plain_reason("Sent to UNKNOWNRULE today.") == "Sent to Unknownrule today."
    finally:
        pmr.set_known_names([])


def test_a_workflow_difference_is_written_from_the_names():
    assert pmr.generated_difference("workflow", None, "Claim Intake", "Payment refund case", True) == "The Pega flow “Claim Intake” becomes part of the single Camunda process “Payment refund case” (all the Pega flows are one process)."
    assert pmr.generated_difference("workflow", None, "Order", "Order process", False) == "The Pega flow “Order” becomes part of the Camunda process “Order process”."
    assert pmr.generated_difference("assignment", "A user task for the group 'x'") == "Pega's task for a person becomes a user task for the group 'x'."


def test_a_service_step_says_how_it_is_carried_out():
    assert pmr.IMPLEMENTATION_WORDS["external-task"].startswith("An external task worker")
    assert all(pmr.is_plain(w) for w in pmr.IMPLEMENTATION_WORDS.values())


def test_the_verdict_says_what_the_numbers_mean():
    summary = {"steps": {"found": 20, "migrated": 2, "difference": 18, "yet_to_migrate": 0, "not_migrated": 0, "decision": 0}, "workflows": {"found": 1, "yet_to_migrate": 0, "not_migrated": 0}}
    perf = {"scenarios": {"state": "not_run", "counts": {"total": 0, "passed": 0, "failed": 0}}}
    out = pmr.verdict_text(summary, perf, "Camunda 7", "", True, "")
    assert out == "2 of 20 Pega steps are the same as in Pega; 18 are changed (each one says what is different). The business scenarios have not been run on Camunda 7 yet."


SYNTH_NAMES = ["Start", "ASSIGNMENT63", "[Utility]", "Decision1", "End"]


def _synthetic_project(tmp_path):
    """A project built only from the generic reason texts above: every Pega item is a difference and carries one of the texts, or none."""
    root, gp = make(tmp_path)
    g = {"graph_type": "pega_application_graph", "graph_version": "2.3", "workflows": []}
    mapping_rows = []
    kinds = ["start", "assignment", "utility", "decision", "end"]
    targets = ["start", "review", "review", "review", "end"]
    texts = iter(REAL_REASONS * 4 + ["(plan decision Q9)"] * 40)
    for wi, name in enumerate(["Claim Intake (Paymentapplication)", "Claim Intake (Paymentapplication) (2)", "Maker Review"]):
        wid = f"w:{wi}:FLOW{wi}"
        nodes = [node(f"N{i}", SYNTH_NAMES[i], k) for i, k in enumerate(kinds)]
        edges = [{"id": f"E{i}", "from": f"N{i}", "to": f"N{i + 1}", "condition": {"label": "Submit"}} for i in range(len(kinds) - 1)]
        g["workflows"].append({"id": wid, "flow_name": f"FLOW{wi}" if wi else "CLAIMINTAKE", "display_name": name, "is_system_flow": False, "nodes": nodes, "edges": edges})
        mapping_rows.append({"pegaId": wid, "kind": "workflow", "pegaLabel": name, "evidence": "w", "c7Construct": "process", "status": "deviation", "bpmnElementId": "order", "reason": "(plan decision Q1)" if wi == 0 else next(texts)})
        for i, tgt in enumerate(targets):
            mapping_rows.append({"pegaId": f"{wid}/N{i}", "kind": "step", "pegaLabel": f"N{i}", "evidence": "e", "c7Construct": "userTask", "status": "deviation", "bpmnElementId": tgt, "reason": next(texts)})
        for i in range(len(kinds) - 1):
            mapping_rows.append({"pegaId": f"{wid}/E{i}", "kind": "edge", "pegaLabel": "e", "evidence": "c", "c7Construct": "flow", "status": "deviation", "bpmnElementId": "review", "reason": next(texts)})
    gp.write_text(json.dumps(g))
    (root / "requirements" / "shop-pega-mapping.json").write_text(json.dumps({"meta": {"schemaVersion": "1.0", "slug": "shop", "pegaGraphSha256": gc.sha256_file(gp)}, "rows": mapping_rows}))
    return root, gp


def test_every_visible_text_of_a_generated_report_reads_as_whole_sentences(tmp_path):
    root, gp = _synthetic_project(tmp_path)
    r = build(root, gp)
    visible = [r["verdict"], r["operational"]["statement"], *[n["text"] for n in r["needs"]]]
    for w in r["workflows"]:
        visible += [w["reason"], (w["camunda"] or {}).get("plain", "")]
        for item in w["steps"] + w["connections"]:
            visible += [item["reason"], (item["camunda"] or {}).get("plain", "")]
        for c in w["connections"]:
            visible += [f"From {c['fromLabel']} to {c['toLabel']}", c["when"]]
    assert len([v for v in visible if v]) > 60
    for text in visible:
        assert_reads_whole(text)
        assert_no_id_like_token(text)
    assert not any(p in text for text in visible for p in _OLD_PHRASES)
    assert any("single Camunda process" in w["reason"] for w in r["workflows"])
    labels = {c["fromLabel"] for w in r["workflows"] for c in w["connections"]} | {c["toLabel"] for w in r["workflows"] for c in w["connections"]}
    assert {"the end of the flow", "the start of the flow"} & labels and "the decision" in labels and "the automatic step" in labels


# ---- condition labels, identifiers in prose, plan-versus-model implementation (round 3)
ID_LIKE_TOKENS = (r"\b[A-Za-z]+\d+\b", r"__\w+__", r"\b[a-z]+(?:[A-Z][a-z0-9]+)+\b", r"\b(?:[A-Z][a-z0-9]+){2,}\b")


def assert_no_id_like_token(text: str):
    outside_names = _re.sub("“[^”]*”", "", text)
    for pattern in ID_LIKE_TOKENS:
        assert not _re.search(pattern, outside_names), (pattern, text)


@pytest.mark.parametrize("name", ["Decision1", "Utility2", "ASSIGNMENT63", "MakerReview", "CheckerDecision", "__END__", "[Utility]", "", "Flow_Done"])
def test_an_id_or_placeholder_is_not_a_readable_name(name):
    assert not pmr.readable_name(name)


@pytest.mark.parametrize("name", ["Start", "Maker Review", "Claim Information", "Change to a specific stage", "Approve/Reject"])
def test_a_business_name_is_readable(name):
    assert pmr.readable_name(name)


def test_the_two_ends_of_a_condition_are_named_by_name_or_plain_kind():
    nodes = [node("__START__", "Start", "start"), node("Decision1", "Decision1", "decision"), node("Decision2", "Decision2", "decision"), node("A", "Maker Review", "assignment"),
             node("Utility1", "[Utility]", "activity"), node("__END__", "End", "end")]
    label = lambda i: pmr.endpoint_label(nodes, i)  # noqa: E731
    assert label("__END__") == "the end of the flow" and label("__START__") == "the start of the flow"
    assert label("A") == "“Maker Review”"
    assert (label("Decision1"), label("Decision2")) == ("the first decision", "the second decision")
    assert label("Utility1") == "the automatic step"
    assert label("Missing") == "another step"


def test_a_button_or_an_id_is_not_a_condition():
    nodes = [node("A", "Claim Information", "assignment")]
    assert pmr.condition_words({"type": "Action", "label": "Claim Information"}, nodes, "A") == ""
    assert pmr.condition_words({"type": "Always", "label": "Checker Decision"}, nodes, "A") == ""
    assert pmr.condition_words({"type": "When", "label": "MakerReview"}, nodes, "A") == ""
    assert pmr.condition_words({"type": "When", "label": "Claim Information"}, nodes, "A") == ""
    assert pmr.condition_words({"type": "When", "label": "Amount is over 100"}, nodes, "A") == "Amount is over 100"


@pytest.mark.parametrize("raw", ["limits the loop to 3 returns (counter returnCount); after that it ends", "the value is kept in (variable approval_state) for later",
                                 "a flag in (field ClaimStatusCode) is set", "it reads (property .DueDate) first", "the action MakerReview is the Submit button"])
def test_variable_and_counter_names_are_removed_from_prose(raw):
    out = pmr.plain_reason(raw)
    assert_no_id_like_token(out)
    assert not _re.search(r"\((?:counter|variable|field|property)", out)
    assert pmr.plain_reason("Approve/Reject ends as Resolved-Rejected") == "Approve/Reject ends as Resolved-Rejected"


@pytest.mark.parametrize(("plan", "model", "differs"), [
    ("built as an external task worker", "delegate", True), ("built as an external task worker", "external-task", False), ("a Java delegate does it", "external-task", True),
    ("a Java delegate does it", "class", False), ("uses the mail connector", "connect", True), ("calls a connector", "connect", False), ("is a job worker", "delegate", True),
    ("sends a short notice to the e-mail", "delegate", False), ("no implementation is named", "delegate", False), ("built as an external task worker", None, False)])
def test_the_plan_and_the_model_are_compared_and_a_difference_is_shown_plainly(plan, model, differs):
    note = pmr.implementation_note(plan, model)
    assert bool(note) is differs
    if differs:
        assert note.startswith("The plan says: ") and "; the process model uses: " in note and note.endswith(".")
        assert_no_id_like_token(note)
        assert pmr.is_plain(note)


def test_a_step_whose_plan_says_external_task_but_whose_model_uses_a_delegate_shows_the_note(tmp_path):
    root, gp = make(tmp_path)
    model = next((root.joinpath(*pmr.pp.C7_MODEL_ROOT)).glob("*.bpmn"))
    model.write_text(model.read_text().replace('<bpmn:userTask id="review" name="Review" camunda:candidateGroups="clerks"', '<bpmn:serviceTask id="review" name="Review" camunda:delegateExpression="${aiDelegate}"').replace(' camunda:dueDate="${dateTime().plusDays(2).toDate()}"/>', "/>"))
    path = root / "requirements" / "shop-pega-mapping.json"
    m = json.loads(path.read_text())
    row = next(x for x in m["rows"] if x["pegaId"].endswith("/A1"))
    row.update(status="deviation", reason="Built as an external task worker that stays switched off until the provider is set (plan decision Q7).")
    path.write_text(json.dumps(m))
    step = next(s for s in build(root, gp)["workflows"][0]["steps"] if s["name"] == "Review")
    assert step["implementationNote"] == f"The plan says: {pmr.IMPLEMENTATION_PLAIN['external-task']}; the process model uses: {pmr.IMPLEMENTATION_PLAIN['delegate']}."
    assert step["camunda"]["implementation"] == "delegate" and "external task worker" in step["reason"]


def test_every_condition_and_step_in_a_generated_report_is_named_without_ids(tmp_path):
    root, gp = make(tmp_path)
    g = json.loads(gp.read_text())
    names = ["Decision1", "Utility1", "ASSIGNMENT63", "MakerReview", "Step Five"]
    wf = g["workflows"][0]
    for n, name in zip(wf["nodes"], names):
        n["display_name"] = name
    wf["nodes"].append(node("__END__", "End", "end"))
    wf["edges"] = [{"id": "T1", "from": wf["nodes"][1]["id"], "to": wf["nodes"][0]["id"], "condition": {"type": "Action", "when": "MakerReview", "label": "MakerReview"}},
                   {"id": "T2", "from": wf["nodes"][0]["id"], "to": "__END__", "condition": {"type": "When", "when": "CheckerDecision", "label": "CheckerDecision"}}]
    gp.write_text(json.dumps(g))
    path = root / "requirements" / "shop-pega-mapping.json"
    m = json.loads(path.read_text())
    m["meta"]["pegaGraphSha256"] = gc.sha256_file(gp)
    m["rows"] = [x for x in m["rows"] if "/T1" not in x["pegaId"]] + [{"pegaId": f"w:0:ORDER/T{i}", "kind": "edge", "pegaLabel": "e", "evidence": "c", "c7Construct": "flow", "status": "deviation", "bpmnElementId": "review", "reason": "Only when ticked"} for i in (1, 2)]
    path.write_text(json.dumps(m))
    r = build(root, gp)
    conns = r["workflows"][0]["connections"]
    assert len(conns) == 2
    for c in conns:
        for label in (c["fromLabel"], c["toLabel"], c["when"]):
            assert_no_id_like_token(label)
    assert conns[0]["fromLabel"] == "the decision" or conns[0]["fromLabel"].startswith("the ") or conns[0]["fromLabel"].startswith("“")
    assert conns[1]["toLabel"] == "the end of the flow" and conns[0]["when"] == "" and conns[1]["when"] == ""
    for n in r["needs"]:
        assert_no_id_like_token(n["text"])
