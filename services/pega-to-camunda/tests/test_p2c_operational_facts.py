"""Service levels, urgency, routing, timers and escalations: read from the export, never invented. All data is synthetic."""
import json

from graph.graph_builder import build_graph_document
from parsers.operations import classify_properties, decode_service_level, rule_sla_facts, shape_operations
from parsers.record_extractor import BUSINESS_RULE_KINDS
from parsers.workflow_topology import _page_flow_evidence
from report import build_report
from test_p2c_graph import analysis, flow, rec


def shape(cls="Data-MO-Activity-Assignment", **props):
    return {"id": "Assignment1", "object_class": cls, "properties": props, "label": "Review", "x": "1", "y": "2"}


def page(cls, **scalars):
    props = {"pxObjClass": {"kind": "s", "value": cls}}
    props.update({k: {"kind": "s", "value": v} for k, v in scalars.items()})
    return {"index": 0, "properties": props}


# ----------------------------------------------------------------------------- classification

def test_property_names_are_read_by_their_words_not_by_letters():
    found = classify_properties({"pyClassLabel": "Claims", "pyGoalMessageType": "Default", "pyUrgencySLA": "20", "pxCreateOpName": "x",
                                 "pyServiceLevel": "Std", "pyPassedDeadlineAction": "Notify"})
    assert "pyClassLabel" not in found["raw"]            # 'Class' contains the letters s-l-a
    assert found["goal"] is None                          # a message type is not an interval
    assert found["urgency"] == "20" and found["serviceLevel"] == "Std" and found["passedDeadline"] == "Notify"
    assert "pyGoalMessageType" in found["raw"]            # but it is kept as evidence


def test_a_never_assignment_is_not_set_on_step_not_no_service_level():
    ops = shape_operations(shape(pySLAType="Never", pyRouteTo="Current operator", pyWorkBasket="Basket"))
    assert ops["sla"]["status"] == "not_set_on_step" and ops["sla"]["goal"] is None and ops["sla"]["confidence"] == 1.0
    assert ops["sla"]["evidence"]["properties"] == {"pySLAType": "Never"} and ops["sla"]["provenance"] == "export"
    assert ops["routing"]["route_to"] == "Current operator" and ops["routing"]["work_basket"] == "Basket"


def test_an_assignment_with_no_service_level_property_is_not_in_export_never_defaulted():
    ops = shape_operations(shape(pyRouteTo="Operator"))
    assert ops["sla"]["status"] == "not_in_export" and ops["sla"]["confidence"] == 0.0 and ops["sla"]["goal"] is None


def test_a_named_service_level_without_durations_points_at_the_rule_not_at_invented_numbers():
    sla = shape_operations(shape(pySLAType="Specify", pyServiceLevel="StdSLA"))["sla"]
    assert sla["status"] == "configured" and sla["serviceLevelRule"] == "StdSLA" and sla["goal"] is None
    assert sla["durationSource"] == "service_level_rule"


def test_non_assignment_shapes_make_no_claim_and_timers_are_recorded_verbatim():
    assert shape_operations(shape("Data-MO-Event-End", pyFlowType="x")) is None
    timer = shape_operations(shape("Data-MO-Event-Wait", pyWaitDuration="PT4H"))["timer"]
    assert timer["properties"] == {"pyWaitDuration": "PT4H"} and timer["confidence"] == 1.0


# ----------------------------------------------------------------------------- service-level rule

def sla_pages():
    main = page("Rule-Obj-ServiceLevel", pyGoalDefaultHours="4", pyGoalDefaultMinutes="30", pyDeadlineDefaultDays="1", pyLateDefaultHours="2",
                pyUrgencySLA="10", pyUrgencySLAGoal="20", pyUrgencySLADeadline="30", pyUrgencySLALate="40", pyCalculateTimesFrom="ASSIGNSTART",
                pyGoalInBusinessDays="true")
    esc = page("Embed-SLEscalation", pyHours="1", pyDays="0", pyMinutes="0", pyEscalationUrgency="50", pyDeadlineMessageType="Default")
    empty = page("Embed-SLEscalation", pyHours="0", pyDays="0", pyMinutes="0", pyEscalationUrgency="0")
    action = page("Embed-EscalationAction", pyActionSelect="Notify")
    return [main, esc, empty, action]


def test_a_service_level_record_gives_exact_intervals_urgency_and_escalations():
    sl = decode_service_level(sla_pages())
    assert sl["goal"]["iso"] == "PT4H30M" and sl["deadline"]["iso"] == "P1D" and sl["passedDeadline"]["iso"] == "PT2H"
    assert sl["goal"]["businessDays"] == "true" and sl["calculateTimesFrom"] == "ASSIGNSTART"
    assert sl["urgency"] == {"initial": 10, "goal": 20, "deadline": 30, "passedDeadline": 40}
    assert len(sl["escalations"]) == 1 and sl["escalations"][0]["after"]["iso"] == "PT1H" and sl["escalations"][0]["urgency"] == 50
    assert sl["escalationActions"] == [{"pyActionSelect": "Notify"}]


def test_a_service_level_with_all_zero_intervals_states_no_interval():
    pages = [page("Rule-Obj-ServiceLevel", pyGoalDefaultHours="0", pyDeadlineDefaultDays="0")]
    facts = rule_sla_facts({}, rule_name="Empty", service_level=decode_service_level(pages))
    assert facts["status"] == "no_interval_stated" and facts["goal"] is None and facts["deadline"] is None
    assert decode_service_level([page("Rule-Obj-Flow")]) is None and decode_service_level(None) is None


def test_the_export_class_of_a_service_level_rule_is_recognised():
    assert BUSINESS_RULE_KINDS["RULE-OBJ-SERVICELEVEL"] == "sla" and BUSINESS_RULE_KINDS["RULE-OBJ-SLA"] == "sla"


# ----------------------------------------------------------------------------- graph

def doc_with(nodes, records=None):
    return build_graph_document(analysis([flow("ORDERFLOW", nodes=nodes)], inventory={"records": records or [], "total_rule_count": len(records or [])}))


def assignment(ops=None, nid="Assignment1"):
    node = {"id": nid, "name": nid, "display_name": "Review", "type": "assignment", "evidence_type": "decoded_flow_page"}
    if ops is not None:
        node["operations"] = ops
    return node


def test_shape_facts_reach_the_graph_node_with_the_flow_record_as_evidence():
    doc = doc_with([assignment(shape_operations(shape(pySLAType="Never", pyRouteTo="Operator")))])
    node = doc["workflows"][0]["nodes"][0]
    assert node["sla"]["status"] == "not_set_on_step" and node["sla"]["evidence"]["record"] == "RULE-OBJ-FLOW SHOP-WORK ORDERFLOW"
    assert node["routing"]["route_to"] == "Operator"
    facts = doc["operational_facts"]
    assert facts["assignment_steps"] == 1 and facts["sla_status_counts"]["not_set_on_step"] == 1 and facts["sla_stated_in_export"] is False
    assert "No service level was found" in facts["statement"] and "decoded" in facts["statement"]


def test_an_assignment_whose_page_was_not_decoded_is_unknown_not_none():
    node = doc_with([assignment()])["workflows"][0]["nodes"][0]
    assert node["sla"]["status"] == "not_parsed" and node["sla"]["confidence"] == 0.0


def test_a_step_naming_a_service_level_is_linked_to_the_rule_that_states_the_intervals():
    record = rec("StdSLA", "sla", rule_type="RULE-OBJ-SERVICELEVEL")
    record["service_level"] = decode_service_level(sla_pages())
    ops = shape_operations(shape(pySLAType="Specify", pyServiceLevel="StdSLA"))
    doc = doc_with([assignment(ops)], [record])
    sla = doc["workflows"][0]["nodes"][0]["sla"]
    assert sla["rule"]["goal"] == "PT4H30M" and sla["rule"]["deadline"] == "P1D" and sla["rule"]["passedDeadline"] == "PT2H"
    assert doc["operational_facts"]["sla_used_by_steps"] is True and doc["operational_facts"]["sla_rule_count"] == 1


def test_a_reference_to_a_missing_service_level_rule_is_reported_not_resolved():
    doc = doc_with([assignment(shape_operations(shape(pySLAType="Specify", pyServiceLevel="Gone")))])
    sla = doc["workflows"][0]["nodes"][0]["sla"]
    assert sla["rule"] is None and sla["ruleStatus"] == "referenced_not_in_export"
    assert doc["operational_facts"]["service_level_references_unresolved"] == 1


def test_a_rule_that_no_step_uses_is_said_so():
    record = rec("Lonely", "sla", rule_type="RULE-OBJ-SERVICELEVEL")
    record["service_level"] = decode_service_level(sla_pages())
    facts = doc_with([assignment(shape_operations(shape(pySLAType="Never")))], [record])["operational_facts"]
    assert facts["sla_stated_in_export"] is True and facts["sla_used_by_steps"] is False and "names one" in facts["statement"]


def test_the_page_evidence_carries_operations_and_a_graph_without_facts_stays_valid():
    activities, _, _ = _page_flow_evidence({"shapes": [shape(pySLAType="Never")], "connectors": []})
    assert activities[0]["operations"]["sla"]["status"] == "not_set_on_step"
    doc = build_graph_document(analysis([flow()]))   # nodes with no operations (older shape of data)
    assert doc["graph_type"] == "pega_application_graph" and doc["operational_facts"]["assignment_steps"] == 1


# ----------------------------------------------------------------------------- report

def test_the_report_lists_each_assignment_with_its_service_level_and_the_camunda_mapping(tmp_path):
    doc = doc_with([assignment(shape_operations(shape(pySLAType="Never", pyRouteTo="Operator")))])
    (tmp_path / "graph").mkdir()
    doc.pop("_rule_model", None)
    (tmp_path / "graph" / "graph_results.json").write_text(json.dumps(doc), encoding="utf-8")
    text = build_report(tmp_path)
    assert "## Service levels, routing and timers" in text and "not_set_on_step (Never)" in text and "`dueDate`" in text


# ----------------------------------------------------------------------------- the real page layout of a service-level rule
# Built in the structure seen in real exports: the record's own page holds the "default time" fields (all zero here) and the escalation
# pages, named by pxSubscript Goal / Late / Deadline, hold the intervals and the urgency each stage raises to.

def real_layout_pages(name="SLA"):
    main = page("Rule-Obj-ServiceLevel", pyRuleName=name, pyServiceLevelName=name, pyCalculateTimesFrom="ASSIGNSTART", pyMaxLateEvents="1",
                pyGoalDefaultHours="0", pyDeadlineDefaultHours="0", pyLateDefaultHours="0", pyUrgencySLA="0", pyUrgencySLAGoal="0")
    goal = page("Embed-SLEscalation", pxSubscript="Goal", pyHours="1", pyDays="0", pyMinutes="0", pySeconds="0", pyEscalationUrgency="10", pyInBusinessDays="false")
    late = page("Embed-SLEscalation", pxSubscript="Late", pyHours="2", pyDays="0", pyMinutes="0", pySeconds="0", pyEscalationUrgency="10")
    deadline = page("Embed-SLEscalation", pxSubscript="Deadline", pyHours="2", pyDays="0", pyMinutes="0", pySeconds="0", pyEscalationUrgency="20")
    return [main, goal, page("Embed-EscalationAction"), late, deadline]


def test_goal_and_deadline_come_from_the_escalation_pages_when_the_default_times_are_zero():
    sl = decode_service_level(real_layout_pages())
    assert (sl["goal"]["iso"], sl["deadline"]["iso"], sl["passedDeadline"]["iso"]) == ("PT1H", "PT2H", "PT2H")
    assert sl["goal"]["intervalSource"] == "escalation page 'Goal'" and sl["deadline"]["intervalSource"] == "escalation page 'Deadline'"
    assert (sl["goal"]["urgencyAfter"], sl["deadline"]["urgencyAfter"], sl["passedDeadline"]["urgencyAfter"]) == (10, 20, 10)
    facts = rule_sla_facts({}, rule_name="SLA", service_level=sl)
    assert facts["status"] == "configured" and facts["goal"] == "PT1H" and facts["deadline"] == "PT2H" and facts["urgencyAfter"]["deadline"] == 20
    assert facts["intervalSources"]["goal"] == "escalation page 'Goal'" and facts["maxLateEvents"] == "1" and facts["confidence"] < 1.0


def test_a_default_time_wins_over_the_escalation_interval_and_says_so():
    pages = real_layout_pages()
    pages[0]["properties"]["pyGoalDefaultHours"]["value"] = "4"
    goal = decode_service_level(pages)["goal"]
    assert goal["iso"] == "PT4H" and goal["intervalSource"] == "pyGoalDefault*"


def case_pages():
    return [page("Rule-Obj-CaseType", pySLAType="Use existing", pyReference="pyConfigSLAWrapper", pyInitialCaseUrgency="10"),
            page("Embed-Stage", pyStageName="Review", pySLAType="Never"),
            page("Embed-ModelParams", pyPropertiesName=".pySLAName", pyPropertiesValue='"SLA"'),
            page("Embed-ModelParams", pyPropertiesName=".pyCustomerName", pyPropertiesValue='"Bob"'),
            page("Embed-MethodParams", pyParametersParamName="ApprovalSLA", pyParametersParamDesc="Approval SLA")]


def test_the_case_type_stages_default_model_and_sla_named_parameters_are_read():
    from parsers.operations import decode_sla_scope
    scope = decode_sla_scope(case_pages())
    assert scope["caseType"] == {"pySLAType": "Use existing", "pyReference": "pyConfigSLAWrapper", "pyInitialCaseUrgency": "10"}
    assert scope["stages"] == [{"name": "Review", "slaType": "Never"}]
    assert scope["modelDefaults"] == [{"property": ".pySLAName", "value": '"SLA"'}]   # the customer-name default is not an SLA fact
    assert scope["parameters"][0]["name"] == "ApprovalSLA"
    assert decode_sla_scope([page("Rule-Obj-Flow")]) is None


def hsbc_like_document():
    from parsers.operations import decode_sla_scope
    sla = rec("SLA", "sla", rule_type="RULE-OBJ-SERVICELEVEL")
    sla["service_level"] = decode_service_level(real_layout_pages())
    case = rec("PYDEFAULT", "case_type", rule_type="RULE-OBJ-CASETYPE")
    model = rec("PYDEFAULT", "data_transform", rule_type="RULE-OBJ-MODEL")
    flow_rec = rec("CHECKER_FLOW", "flow", rule_type="RULE-OBJ-FLOW")
    scope = decode_sla_scope(case_pages())
    case["sla_scope"] = {**scope, "modelDefaults": [], "parameters": []}
    model["sla_scope"] = {"caseType": None, "stages": [], "parameters": [], "modelDefaults": scope["modelDefaults"]}
    flow_rec["sla_scope"] = {"caseType": None, "stages": [], "modelDefaults": [], "parameters": scope["parameters"]}
    nodes = [assignment(shape_operations(shape(pySLAType="Never")))]
    return doc_with(nodes, [sla, case, model, flow_rec])


def test_a_never_step_inherits_the_case_level_service_level_that_a_default_model_names():
    doc = hsbc_like_document()
    sla = doc["workflows"][0]["nodes"][0]["sla"]
    assert sla["status"] == "not_set_on_step"
    assert (sla["effective"]["goal"], sla["effective"]["deadline"], sla["effective"]["passedDeadline"]) == ("PT1H", "PT2H", "PT2H")
    assert sla["effective"]["urgencyAfter"]["deadline"] == 20 and sla["effective"]["urgency"] == "10" and sla["effective"]["needsReview"] is True
    facts = doc["operational_facts"]
    assert facts["sla_used_by_steps"] is True and facts["steps_inheriting_case_level"] == 1
    case = facts["case_service_levels"][0]
    assert case["ruleName"] == "SLA" and case["ruleStatus"] == "linked" and case["caseTypeSetting"]["pySLAType"] == "Use existing"
    assert case["stages"] == [{"name": "Review", "slaType": "Never"}]
    assert "case-level service level named 'SLA'" in facts["statement"] and "PT1H" in facts["statement"] and "No service level was found" not in facts["statement"]


def test_an_sla_named_step_parameter_is_reported_but_never_taken_for_a_rule_reference():
    facts = hsbc_like_document()["operational_facts"]
    assert facts["name_mentions"][0]["name"] == "ApprovalSLA" and "not a service-level rule reference" in facts["name_mentions"][0]["note"]
    assert facts["service_level_references_unresolved"] == 0


def test_a_model_naming_a_service_level_that_is_not_in_the_export_is_flagged():
    from parsers.operations import decode_sla_scope
    model = rec("PYDEFAULT", "data_transform", rule_type="RULE-OBJ-MODEL")
    model["sla_scope"] = {"caseType": None, "stages": [], "parameters": [], "modelDefaults": decode_sla_scope(case_pages())["modelDefaults"]}
    facts = doc_with([assignment(shape_operations(shape(pySLAType="Never")))], [model])["operational_facts"]
    assert facts["case_service_levels"][0]["ruleStatus"] == "referenced_not_in_export" and facts["case_service_levels"][0]["rule"] is None
    assert facts["steps_inheriting_case_level"] == 0


def test_absence_is_claimed_only_when_decoding_succeeded_and_found_nothing():
    decoded = doc_with([assignment(shape_operations(shape(pySLAType="Never")))])["operational_facts"]["statement"]
    assert "No service level was found at case, stage or step level in the decoded export" in decoded
    undecoded = doc_with([assignment()])["operational_facts"]["statement"]
    assert "unknown" in undecoded and "No service level was found" not in undecoded


def test_the_live_block_of_a_rule_beats_the_history_snapshot_the_catalog_paired_with_it(monkeypatch):
    import parsers.record_extractor as rx
    old = [page("History-Rule"), page("Rule-Obj-CaseType", pzInsKey="RULE-OBJ-CASETYPE A PYDEFAULT #20260101T000000.000 GMT")]
    live = [page("Rule-Obj-CaseType", pzInsKey="RULE-OBJ-CASETYPE A PYDEFAULT #20260201T000000.000 GMT", pySLAType="Use existing", pyInitialCaseUrgency="10")]
    by_marker = {b"old": old, b"live": live}
    monkeypatch.setattr(rx, "decode_pages", lambda sections: by_marker[sections["S"]])
    found = rx._live_sla_facts([{"sections": {"S": b"old"}}, {"sections": {"S": b"live"}}])
    assert list(found) == ["RULE-OBJ-CASETYPE A PYDEFAULT"] and found["RULE-OBJ-CASETYPE A PYDEFAULT"]["sla_scope"]["caseType"]["pySLAType"] == "Use existing"


def test_the_report_shows_the_case_level_service_level_with_intervals_urgency_and_the_mapping(tmp_path):
    doc = hsbc_like_document()
    doc.pop("_rule_model", None)
    (tmp_path / "graph").mkdir()
    (tmp_path / "graph" / "graph_results.json").write_text(json.dumps(doc), encoding="utf-8")
    text = build_report(tmp_path)
    assert 'Case-level service level "SLA"' in text and "Goal: PT1H; deadline: PT2H" in text and "raised to 10 at the goal and 20 at the deadline" in text
    assert "goal PT1H, deadline PT2H" in text and "followUpDate" in text and "not a service-level rule reference" in text


# ----------------------------------------------------------------------------- local only: a real export (never committed, never copied)

import os  # noqa: E402
import pytest  # noqa: E402


@pytest.mark.skipif(not os.environ.get("PEGA_LOCAL_EXPORT_ZIP"), reason="set PEGA_LOCAL_EXPORT_ZIP to a real export zip to run this local check")
def test_local_real_export_states_goal_deadline_and_urgency(tmp_path):
    import zipfile
    from parsers.instances_parser import build_record_index
    from parsers.record_extractor import _live_sla_facts
    with zipfile.ZipFile(os.environ["PEGA_LOCAL_EXPORT_ZIP"]) as z:
        jar = next(n for n in z.namelist() if n.endswith("_rules.jar"))
        z.extract(jar, tmp_path)
    with zipfile.ZipFile(tmp_path / jar) as inner:
        live: dict = {}
        for name in [n for n in inner.namelist() if n.startswith("instances")]:
            live.update(_live_sla_facts(build_record_index(inner.read(name))))
    levels = [f["service_level"] for f in live.values() if "service_level" in f]
    assert levels, "the export holds no live service-level rule"
    assert any(level["goal"]["iso"] and level["deadline"]["iso"] for level in levels)
