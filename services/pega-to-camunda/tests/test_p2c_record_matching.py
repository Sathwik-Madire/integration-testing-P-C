"""A rule gets the record that IS that rule. Regression: a flow whose name starts with another rule's name lost its record (and showed 0 steps)."""
from parsers.instances_parser import _names, _own_rule_type, _record_match_score, resolve_rules_records

CLASS = "ACME-APP-WORK-CASE"


def record(own_key, ins_name, rule_name, strings, obj_class="Embed-MethodParams"):
    return {"offset": 1, "record_size": 100, "strings": strings,
            "metadata": {"pzInsKey": own_key, "pxInsName": ins_name, "pyRuleName": rule_name, "pxObjClass": obj_class}}


def rules():
    return [{"rule_name": "REVIEW_FLOW", "class_name": CLASS, "rule_type": "RULE-OBJ-FLOW", "instance_key": f"RULE-OBJ-FLOW {CLASS} REVIEW_FLOW #1 GMT"},
            {"rule_name": "REVIEW", "class_name": CLASS, "rule_type": "RULE-OBJ-FLOWACTION", "instance_key": f"RULE-OBJ-FLOWACTION {CLASS} REVIEW #1 GMT"},
            {"rule_name": "REVIEW", "class_name": CLASS, "rule_type": "RULE-UI-VIEW", "instance_key": f"RULE-UI-VIEW {CLASS} REVIEW #1 GMT"}]


def records():
    # Exactly what real exports show: the serializer puts one length byte before the key and the name.
    flow = record(f"+RULE-OBJ-FLOW {CLASS} REVIEW_FLOW #1 GMT", f"z{CLASS}!REVIEW_FLOW", "Review_Flow",
                  ["Review_Flow", f"{CLASS}!REVIEW_FLOW", "REVIEW_FLOW", "pyActionPrompt Review", f"{CLASS}!REVIEW", "Data-MO-Activity-Assignment"])
    case_type = record(f"RULE-OBJ-CASETYPE {CLASS} PYDEFAULT #1 GMT", f"ORULE-OBJ-CASETYPE {CLASS} PYDEFAULT #1 GMT", "pyDefault",
                       ["Review_Flow", "REVIEW_FLOW", f"{CLASS}!REVIEW_FLOW"], "Embed-ChooseRule")
    action = record(f"+RULE-OBJ-FLOWACTION {CLASS} REVIEW #1 GMT", f"{CLASS}!REVIEW", "Review", [f"{CLASS}!REVIEW", "REVIEW"])
    view = record(f"RULE-UI-VIEW {CLASS} REVIEW #1 GMT", f"{CLASS}!REVIEW", "Review", [f"{CLASS}!REVIEW", "REVIEW"])
    return [flow, case_type, action, view]


def test_a_shorter_rule_name_is_not_found_inside_a_longer_one():
    assert _names("A!REVIEW_FLOW", "REVIEW_FLOW") and not _names("A!REVIEW_FLOW", "REVIEW")
    assert _names("x\nA!REVIEW\ny", "A!REVIEW") and not _names("A!REVIEW2", "A!REVIEW")


def test_a_record_states_its_own_rule_type():
    assert _own_rule_type("+RULE-OBJ-FLOW C X #1") == "RULE-OBJ-FLOW" and _own_rule_type("RULE-UI-VIEW C X") == "RULE-UI-VIEW"
    assert _own_rule_type("@Z:sIY:") == "" and _own_rule_type("") == ""


def test_a_flow_action_never_takes_the_record_of_a_flow_whose_name_starts_with_its_own():
    flow_rule, action_rule, view_rule = rules()
    flow, _, action, view = records()
    assert _record_match_score(flow, action_rule) == 0 and _record_match_score(flow, view_rule) == 0
    assert _record_match_score(flow, flow_rule) > 0 and _record_match_score(action, action_rule) > 0 and _record_match_score(view, view_rule) > 0


def test_every_rule_gets_its_own_record_even_when_a_case_type_mentions_the_flow():
    recs = records()
    assigned = resolve_rules_records(recs, rules())
    assert assigned[0] is recs[0]          # the flow gets the flow, not the case type that merely names it
    assert assigned[1] is recs[2] and assigned[2] is recs[3]
