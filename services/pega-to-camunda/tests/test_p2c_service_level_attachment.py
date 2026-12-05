"""Every way a Pega export can attach a service level (case, stage, process, assignment), read generically. All data is synthetic.

Facts about Pega these tests rely on (official pages read; see the comments in parsers/operations.py and graph/graph_builder.py): a service level
can be set on case types, stages, processes and collect-information or approval steps; case, stage and assignment service levels run
independently of one another; the goal and deadline are a fixed interval or the value of a DateTime property. Pega's pages state no precedence
between levels, so no test expects one: the result says all levels found and that a person must confirm which applies.
"""
import json

from parsers.operations import decode_service_level, decode_sla_scope, rule_sla_facts, shape_operations
from report import build_report
from test_p2c_graph import rec
from test_p2c_operational_facts import assignment, doc_with, page, shape


def sla_rule(name, cls="SHOP-WORK", hours="1", **extra):
    main = page("Rule-Obj-ServiceLevel", pyRuleName=name, pyGoalDefaultHours=hours, pyDeadlineDefaultHours=str(int(hours) * 2), **extra)
    record = rec(name, "sla", cls=cls, rule_type="RULE-OBJ-SERVICELEVEL")
    record["service_level"] = decode_service_level([main])
    return record


def with_scope(record, pages):
    record["sla_scope"] = decode_sla_scope(pages)
    return record


def case_type(*pages, name="CASETYPE"):
    return with_scope(rec(name, "case_type", rule_type="RULE-OBJ-CASETYPE"), list(pages))


def model(value='"CaseSLA"'):
    return with_scope(rec("PYDEFAULT", "data_transform", rule_type="RULE-OBJ-MODEL"),
                      [page("Embed-ModelParams", pyPropertiesName=".pySLAName", pyPropertiesValue=value)])


def facts_of(records, step_ops=None):
    return doc_with([assignment(step_ops if step_ops is not None else shape_operations(shape(pySLAType="Never")))], records)["operational_facts"]


def levels(facts, kind):
    return [lv for lv in facts["service_levels"]["levels"] if lv["level"] == kind]


# ----------------------------------------------------------------------------- one attachment mode per test

def test_case_level_only_names_the_rule_and_says_which_level_carries_it():
    f = facts_of([sla_rule("CaseSLA"), model(), case_type(page("Rule-Obj-CaseType", pySLAType="Use existing"))])
    assert f["service_levels"]["levelsFound"] == ["case"]
    case = levels(f, "case")[0]
    assert case["ruleStatus"] == "linked" and case["rule"]["goal"] == "PT1H" and case["setBy"]["property"] == ".pySLAName"
    assert f["service_levels"]["precedence"] is None      # one level only: nothing to rank


def test_stage_level_only_resolves_the_rule_a_stage_names():
    stage = case_type(page("Embed-Stage", pyStageName="Review", pySLAType="Specify", pySLAName="StageSLA"))
    f = facts_of([sla_rule("StageSLA", hours="3"), stage])
    st = levels(f, "stage")[0]
    assert st["name"] == "Review" and st["ruleStatus"] == "linked" and st["rule"]["goal"] == "PT3H" and st["setting"] == "Specify"
    assert levels(f, "case") == []                         # no case-level claim is made
    assert "a stage" in f["statement"] and f["sla_stated_in_export"] is True


def test_assignment_level_only_links_the_rule_of_the_step():
    f = facts_of([sla_rule("StepSLA", hours="2")], shape_operations(shape(pySLAType="Specify", pySLAName="StepSLA")))
    assert f["sla_status_counts"]["configured"] == 1 and levels(f, "case") == [] and levels(f, "stage") == []
    assert f["service_levels"]["levelsFound"] == ["assignment"]


def test_process_level_is_read_from_the_flow_record_when_it_names_a_service_level():
    flow_rec = with_scope(rec("MAINFLOW", "flow", rule_type="RULE-OBJ-FLOW"), [page("Rule-Obj-Flow", pyRuleName="MainFlow", pySLAName="FlowSLA")])
    f = facts_of([sla_rule("FlowSLA", hours="5"), flow_rec])
    proc = levels(f, "process")[0]
    assert proc["name"] == "MainFlow" and proc["ruleStatus"] == "linked" and proc["rule"]["goal"] == "PT5H"


def test_several_levels_are_all_listed_and_no_precedence_is_invented():
    records = [sla_rule("CaseSLA"), sla_rule("StageSLA", hours="3"), model(),
               case_type(page("Rule-Obj-CaseType", pySLAType="Use existing"), page("Embed-Stage", pyStageName="Review", pySLAName="StageSLA"))]
    f = facts_of(records, shape_operations(shape(pySLAType="Specify", pySLAName="CaseSLA")))
    assert f["service_levels"]["levelsFound"] == ["case", "stage", "assignment"]
    precedence = f["service_levels"]["precedence"]
    assert "a person must confirm which applies" in precedence and "independently" in precedence
    assert "first" not in precedence and "overrides" not in precedence and "wins" not in precedence
    assert "the whole case, a stage, assignment steps" in f["statement"]


def test_the_same_rule_name_in_two_classes_is_not_resolved_the_candidates_are_listed():
    records = [sla_rule("CaseSLA", cls="ORG-A-WORK"), sla_rule("CaseSLA", cls="ORG-B-WORK", hours="9"), model()]
    f = facts_of(records)
    case = levels(f, "case")[0]
    assert case["ruleStatus"] == "ambiguous" and case["rule"] is None
    assert sorted(c["class"] for c in case["candidates"]) == ["ORG-A-WORK", "ORG-B-WORK"]
    assert f["steps_inheriting_case_level"] == 0           # nothing is inherited from a rule nobody can pick


def test_a_property_based_interval_is_neither_a_duration_nor_none():
    main = page("Rule-Obj-ServiceLevel", pyRuleName="DueBy", pyGoalTimeProperty=".pyDueDate", pyGoalDefaultHours="0", pyDeadlineDefaultHours="0", pyLateDefaultHours="0")
    sl = decode_service_level([main])
    assert sl["goal"]["iso"] is None and sl["goal"]["intervalKind"] == "property" and sl["goal"]["intervalSource"] == "property .pyDueDate"
    assert sl["deadline"]["intervalKind"] == "not_stated"
    facts = rule_sla_facts({}, rule_name="DueBy", service_level=sl)
    assert facts["status"] == "configured" and facts["goal"] is None and facts["intervalProperties"] == {"goal": ".pyDueDate"}
    static = decode_service_level([page("Rule-Obj-ServiceLevel", pyGoalDefaultHours="1")])
    assert static["goal"]["intervalKind"] == "static"


def test_a_service_level_named_but_missing_from_the_export_is_unknown_not_none():
    stage = case_type(page("Embed-Stage", pyStageName="Review", pySLAName="Gone"))
    f = facts_of([stage])
    st = levels(f, "stage")[0]
    assert st["ruleStatus"] == "referenced_not_in_export" and st["rule"] is None and st["ruleName"] == "Gone"


def test_never_is_an_explicit_statement_and_a_missing_setting_is_not_a_level():
    never = facts_of([case_type(page("Rule-Obj-CaseType", pySLAType="Never"), page("Embed-Stage", pyStageName="Review", pySLAType="Never"))])
    assert levels(never, "case")[0]["ruleStatus"] == "never" and levels(never, "stage")[0]["ruleStatus"] == "never"
    assert never["service_levels"]["levelsFound"] == []
    missing = facts_of([case_type(page("Rule-Obj-CaseType", pyInitialCaseUrgency="10"))])
    assert levels(missing, "case") == [] and levels(missing, "stage") == []


def test_a_case_type_setting_without_a_named_rule_is_stated_as_unknown():
    f = facts_of([case_type(page("Rule-Obj-CaseType", pySLAType="Specify"))])
    case = levels(f, "case")[0]
    assert case["ruleStatus"] == "not_named" and case["rule"] is None and "unknown" in case["note"] and f["sla_stated_in_export"] is True


def test_two_case_types_are_not_merged_with_a_default_model():
    records = [sla_rule("CaseSLA"), model(), case_type(page("Rule-Obj-CaseType", pySLAType="Use existing"), name="A"),
               case_type(page("Rule-Obj-CaseType", pySLAType="Never"), name="B")]
    case = levels(facts_of(records), "case")[0]
    assert case["caseTypeSetting"] is None and len(case["caseTypeSettings"]) == 2 and "must confirm which case type" in case["note"]


def test_constellation_style_goal_and_deadline_properties_are_kept_as_evidence_only():
    scope = decode_sla_scope([page("Rule-Obj-CaseType", pySLAType="Specify", pyGoalDays="2", pyDeadlineDays="4", pyClassLabel="x")])
    assert scope["caseTypeProperties"] == {"pyDeadlineDays": "4", "pyGoalDays": "2"}   # how Constellation exports them is UNVERIFIED


# ----------------------------------------------------------------------------- the report says it in the same words for every level

def test_the_report_block_words_stage_and_process_levels_like_the_case_level(tmp_path):
    records = [sla_rule("StageSLA", hours="3"),
               case_type(page("Rule-Obj-CaseType", pySLAType="Specify"), page("Embed-Stage", pyStageName="Review", pySLAName="StageSLA"))]
    doc = doc_with([assignment(shape_operations(shape(pySLAType="Never")))], records)
    doc.pop("_rule_model", None)
    (tmp_path / "graph").mkdir()
    (tmp_path / "graph" / "graph_results.json").write_text(json.dumps(doc), encoding="utf-8")
    text = build_report(tmp_path)
    assert "unknown, not none" in text
    from pega_migration_report import level_block
    block = level_block(doc, [])
    stage = next(b for b in block["levels"] if b["level"] == "stage")
    assert "goal 3 hours" in stage["plain"] and "subprocess" in stage["camundaPlan"]
