"""Migration report: the case-level deadline, the preview before Camunda exists, and what the export holds but does not convert (synthetic data only)."""
import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TESTS = _SKILLS / "orkest-core" / "scripts" / "tests"
sys.path.insert(0, str(_SKILLS / "pega-camunda8-e2e-pipeline" / "scripts" / "tests"))
from test_pega_migration_report import make, pmr  # noqa: E402  (the sibling module puts .claude/skills/orkest-core/scripts on the path)

RULE = {"name": "SLA", "goal": "PT1H", "deadline": "PT2H", "passedDeadline": "PT2H", "urgency": {"initial": 10, "goal": 20, "deadline": 10}}
CASE = {"ruleName": "SLA", "ruleStatus": "linked", "rule": RULE, "caseTypeSetting": {"pySLAType": "Use existing"}, "initialUrgency": "10",
        "stages": [{"name": "Review", "slaType": "Never"}, {"name": "Approve", "slaType": "Never"}], "needsReview": True}
TIMER_PROCESS = """<?xml version="1.0"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d">
  <bpmn:process id="order" isExecutable="true">
    <bpmn:startEvent id="start"/>
    <bpmn:userTask id="review" name="Review"/>
    <bpmn:subProcess id="late" triggeredByEvent="true"><bpmn:startEvent id="lateStart" isInterrupting="false"><bpmn:timerEventDefinition><bpmn:timeDuration>PT2H</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:startEvent></bpmn:subProcess>
    <bpmn:endEvent id="end"/>
  </bpmn:process>
</bpmn:definitions>"""


def with_graph(tmp_path, engine="pega-camunda8", mutate=None, **kw):
    root, gp = make(tmp_path, engine=engine, sla={"status": "not_set_on_step"}, **kw)
    g = json.loads(gp.read_text())
    if mutate:
        mutate(g)
    gp.write_text(json.dumps(g))
    return root, gp


def case_graph(g):
    g["operational_facts"] = {"statement": "x", "case_service_levels": [CASE], "service_level_rules": [RULE]}


def test_the_deadline_for_the_whole_case_leads_and_steps_follow_it(tmp_path):
    root, gp = with_graph(tmp_path, mutate=case_graph)
    ops = pmr.build(root, gp)["operational"]
    case = ops["caseLevel"][0]
    assert case["plain"].startswith("Deadline for the whole case: goal 1 hour, deadline 2 hours (late after 2 hours; urgency starts at 10, then 20 at the goal and 10 at the deadline)")
    assert case["plain"].endswith("Set once on the case type, not on stages or steps.")
    assert case["followText"] == "2 stages say “no separate deadline” and 1 step sets none of its own: they follow the case’s."
    item = ops["items"][0]
    assert item["sla"]["status"] == "follows_case" and item["status"] == "Follows the case deadline"
    assert "No deadline on this step" not in json.dumps(item) and "Follows the case deadline" in item["sla"]["text"]
    assert "does it have one" not in json.dumps(item)


def test_camunda_side_says_not_built_until_a_process_timer_exists_then_built(tmp_path):
    root, gp = with_graph(tmp_path, mutate=case_graph)
    case = pmr.build(root, gp)["operational"]["caseLevel"][0]
    assert case["camunda"]["state"] == "not_built"
    assert case["camunda"]["text"].startswith("Not built yet: the Camunda process has no timer for the whole case. In Camunda this becomes: a due date and a timer on the whole process")
    (root / "resources" / "order.bpmn").write_text(TIMER_PROCESS)
    built = pmr.build(root, gp)["operational"]
    assert built["caseLevel"][0]["camunda"]["state"] == "built"
    assert "sits on the whole process" in built["items"][0]["camundaCarries"]
    root2, gp2 = with_graph(tmp_path / "pre", mutate=case_graph, bpmn=False)
    assert pmr.build(root2, gp2)["operational"]["caseLevel"][0]["camunda"]["text"].startswith("Not built yet. In Camunda this becomes:")


def test_a_person_supplied_fact_marks_the_case_deadline_confirmed_and_nothing_else_does(tmp_path):
    root, gp = with_graph(tmp_path, mutate=case_graph)
    r = pmr.build(root, gp)
    assert r["operational"]["caseLevel"][0]["confirmed"] is None
    assert any(n["kind"] == "case-deadline-confirm" for n in r["needs"])
    fact = {"kind": "sla", "provenance": "person", "source": "chat", "quote": "the deadline is 2 hours", "values": {"deadline": "PT2H"}}
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [fact]}))
    r = pmr.build(root, gp)
    c = r["operational"]["caseLevel"][0]
    assert c["confirmed"]["by"] == "you" and c["confirmed"]["differs"] == [] and c["needsReview"] is False
    assert not any(n["kind"].startswith("case-deadline") and n["kind"] != "case-deadline" for n in r["needs"])
    other = {**fact, "provenance": "document"}
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [other]}))
    assert pmr.build(root, gp)["operational"]["caseLevel"][0]["confirmed"] is None
    differing = {**fact, "values": {"deadline": "PT4H"}}
    gp.with_name("pega-operational-facts.json").write_text(json.dumps({"schema": 1, "facts": [differing]}))
    r = pmr.build(root, gp)
    assert r["operational"]["caseLevel"][0]["confirmed"]["differs"] == ["deadline"]
    assert any(n["kind"] == "case-deadline-differs" for n in r["needs"])


def test_without_a_case_level_service_level_nothing_changes(tmp_path):
    root, gp = with_graph(tmp_path)
    ops = pmr.build(root, gp)["operational"]
    assert ops["caseLevel"] == [] and ops["items"][0]["sla"]["status"] == "none_configured"


# ------------------------------------------------------------------ preview
def test_before_the_process_exists_the_report_is_a_preview_with_will_become_lines(tmp_path):
    def routed(g):
        g["workflows"][0]["nodes"][1]["routing"] = {"work_basket": "checker"}
    root, gp = with_graph(tmp_path, mutate=routed, bpmn=False)
    r = pmr.build(root, gp)
    assert r["phase"] == "preview" and r["verdict"].startswith("Preview: 4 steps in 2 Pega workflows were found. Nothing is built in Camunda 8 yet")
    steps = {s["name"]: s["willBecome"] for s in r["workflows"][0]["steps"]}
    assert steps["Review"]["text"] == "A user task for the group “checker” (the Pega work queue it goes to)" and steps["Review"]["source"] == "mapping"
    assert steps["Start"]["text"] == "A user task (a task for a person)"  # the mapping names userTask for every row of this synthetic matrix
    assert r["workflows"][1]["willBecome"]["moves"] is False and "Not moved automatically: Platform start-up flow" in r["workflows"][1]["willBecome"]["text"]
    assert any("Startup" in x["text"] for x in r["notMoved"]) and "1 item cannot be moved automatically and need a person" in r["verdict"]
    assert not any("Run the business scenarios" in n["text"] for n in r["needs"])


def test_the_preview_without_a_mapping_says_what_each_kind_generally_becomes(tmp_path):
    root, gp = with_graph(tmp_path, mapping=False, bpmn=False)
    r = pmr.build(root, gp)
    assert r["phase"] == "preview" and r["state"] == "no-matrix" and "mapping" in r["verdict"]
    by = {s["name"]: s["willBecome"] for s in r["workflows"][0]["steps"]}
    assert by["Start"] == {"text": "A start event", "source": "general", "moves": True}
    assert by["End"]["text"] == "An end event" and by["Big?"]["text"] == "A gateway or a decision table" and by["Review"]["text"] == "A user task (a task for a person)"


def test_once_models_exist_the_report_shows_results_not_a_preview(tmp_path):
    root, gp = with_graph(tmp_path)
    r = pmr.build(root, gp)
    assert r["phase"] == "results" and r["state"] == "ready" and not r["verdict"].startswith("Preview")


# ------------------------------------------------------------------ what the export holds
def inventory(*pairs, ruleset="SHOPAPP:01-01-01"):
    return [{"instance_class": c, "rule_name": n, "ruleset": ruleset, "rule_version": "01-01-01"} for c, n in pairs]


def add_inventory(items):
    def go(g):
        g["instance_inventory"] = items
    return go


def test_the_catalogue_counts_and_names_what_is_found_and_says_none_found_only_when_the_list_was_read(tmp_path):
    items = inventory(("RULE-CONNECT-REST", "CheckAddress"), ("RULE-CONNECT-REST", "CheckAddress"), ("RULE-CONNECT-GENERATIVEAI", "Summarise"),
                      ("RULE-SERVICE-EMAIL", "Inbox"), ("RULE-OBJ-CORR", "WelcomeLetter"), ("DATA-ADMIN-WORKBASKET", "Checkers"), ("DATA-ADMIN-WORKBASKET", "Makers"),
                      ("DATA-ADMIN-OPERATOR-ACCESSGROUP", "Shop:Users"), ("RULE-ACCESS-ROLE-NAME", "Shop:User"), ("RULE-OBJ-REPORT-DEFINITION", "OpenCases"),
                      ("HISTORY-RULE", "Ignored"), ("RULE-OBJ-FLOW", "Order"))
    items.append({"instance_class": "RULE-OBJ-FLOW", "rule_name": "Other", "ruleset": "SHOPAPP:01-01-02"})
    root, gp = with_graph(tmp_path, mutate=add_inventory(items))
    r = pmr.build(root, gp)
    cat = {g["key"]: g for g in r["exportCatalogue"]["groups"]}
    assert r["exportCatalogue"]["available"] is True
    assert (cat["rest"]["count"], cat["rest"]["names"]) == (1, ["CheckAddress"])
    assert cat["generativeAi"]["count"] == 1 and cat["email"]["count"] == 1 and cat["workbaskets"]["names"] == ["Checkers", "Makers"]
    assert cat["correspondence"]["names"] == ["WelcomeLetter"] and cat["correspondence"]["becomes"] == "An email template that an automatic step (service task) sends."
    assert cat["accessGroups"]["count"] == 1 and cat["roles"]["count"] == 1 and cat["reports"]["count"] == 1
    assert cat["rulesets"]["names"] == ["SHOPAPP (versions 01-01-01, 01-01-02)"]
    assert cat["jobs"]["status"] == "none_found" and cat["rest"]["status"] == "found"
    assert cat["rest"]["becomes"].endswith("The real endpoint must be supplied.")
    texts = {n["kind"]: n["text"] for n in r["needs"]}
    assert "production" in texts["catalogue-rulesets"] and "open now" in texts["catalogue-open-cases"]
    assert texts["catalogue-integrations"].startswith("Describe in business words what each of these does")
    assert texts["catalogue-jobs"] == "Confirm that there are no background jobs."
    root2, gp2 = with_graph(tmp_path / "unread")
    r2 = pmr.build(root2, gp2)
    assert r2["exportCatalogue"]["available"] is False and all(g["status"] == "unknown" for g in r2["exportCatalogue"]["groups"])
    assert "no background jobs" not in next(n for n in r2["needs"] if n["kind"] == "catalogue-jobs")["text"]


def test_catalogue_never_carries_an_email_address(tmp_path):
    items = inventory(("DATA-ADMIN-WORKBASKET", "Checkers@shop.example.com"))
    root, gp = with_graph(tmp_path, mutate=add_inventory(items))
    text = json.dumps(pmr.build(root, gp)["exportCatalogue"])
    assert "@" not in text and "a named person" in text
