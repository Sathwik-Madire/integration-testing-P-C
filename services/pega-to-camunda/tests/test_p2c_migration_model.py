"""Assignment routing, stage jumps, approvals, inheritance, conditions and the target-neutral case model. All data is synthetic."""

import pytest

from analyzers.case_design import build_case_design, render_markdown
from analyzers.version_reader import read_report
from migration.case_model import build_model
from migration.conditions import parse_expression, to_feel, to_java, to_juel, translate_when
from test_p2c_case_design import CASE, rec


def records():
    def shape(**props):
        return props

    return [
        rec("RULE-OBJ-CASETYPE", "pyDefault", {
            "pyLabel": "Claim",
            "pyStages": [{"pyStageID": "PRIM1", "pyStageName": "Review", "pyProcesses": [{"pyFlowName": "Review_Flow", "pyLabel": "Review"}]},
                         {"pyStageID": "PRIM2", "pyStageName": "Pay", "pyStageTransition": "resolution", "pyStageWorkStatus": "Resolved-Completed"}],
            "pyAlternateStages": [{"pyStageID": "ALT1", "pyStageName": "Rejected", "pyStageTransition": "resolution",
                                   "pyStageWorkStatus": "Resolved-Rejected"}],
        }),
        rec("RULE-OBJ-FLOW", "Review_Flow", {"pyModelProcess": {"pyShapes": {
            "A1": shape(pyImplementation="WorkBasket", pyRouteTo="Workbasket", pyWorkBasket="Maker@org"),
            "J1": shape(pyImplementation="pxChangeToSpecifiedStage", pyCallParams={"TargetStage": "ALT1"}),
            "S1": shape(pyImplementation="pxApproval", pyCallParams={"ApproverType": "WorkBasket", "OperatorID": "Checker@org",
                                                                      "RejectionStatus": "Rejected", "RejectionMetaData": "Resolved-Rejected",
                                                                      "pyApprovalSectionName": "Check"}),
        }}}),
        rec("RULE-OBJ-FLOWACTION", "Create", {"pyViewReference": "Create"}, klass="Work-"),
        rec("RULE-OBJ-FLOWACTION", "Create", {"pyViewReference": "Create"}, klass="Org-App-Work-Sibling"),
        rec("RULE-OBJ-FLOWACTION", "Review", {}),
        rec("RULE-UI-VIEW", "Check", {"pxViewMetadata": '{"children":[{"type":"TextInput","config":{"value":"@P .Reason","label":"@L Why"}}]}'}),
        rec("RULE-OBJ-WHEN", "IsBad", {"pyLogic": "(1)", "pyCondition": [
            {"pyConditionLabel": "1", "pyConditionValue1": '@(Pega-RULES:ExpressionEvaluators).compareTwoStrings(.Outcome, "EQUALS", "Bad")'}]}),
        {"instance_key": "RULE-OBJ-CLASS ORG-APP-WORK-CLAIM", "instance_class": "RULE-OBJ-CLASS",
         "properties": {"pyClassName": CASE, "pyDerivesFrom": "Org-App-Work"}},
    ]


GRAPHS = [{"flow_name": "REVIEW_FLOW", "class_name": CASE, "nodes": [
    {"id": "__START__", "type": "start"}, {"id": "A1", "type": "assignment", "display_name": "Review it"},
    {"id": "D1", "type": "decision"}, {"id": "J1", "type": "activity"}, {"id": "S1", "type": "subprocess"}, {"id": "__END__", "type": "end"}],
    "transitions": [
        {"from": "__START__", "to": "A1"}, {"from": "A1", "to": "D1", "condition": {"type": "Action", "when": "Review"}},
        {"from": "D1", "to": "J1", "condition": {"type": "When", "when": "IsBad"}},
        {"from": "D1", "to": "S1", "condition": {"type": "When", "when": "Unknown"}},
        {"from": "J1", "to": "__END__"}, {"from": "S1", "to": "__END__"}]}]


def design():
    return build_case_design(records(), GRAPHS)


def steps(d):
    return {s["id"]: s for s in d["case_types"][0]["stages"][0]["processes"][0]["steps"]}


def test_an_assignment_states_who_gets_it_and_never_shows_the_queue_type_as_a_rule():
    step = steps(design())["A1"]
    assert step["assigned_to"]["type"] == "work_queue" and step["assigned_to"]["work_queue"] == "Maker@org"
    assert "runs" not in step


def test_a_jump_names_its_stage_and_an_approval_is_expanded_from_its_settings():
    by_id = steps(design())
    assert by_id["J1"]["jump"] == {"kind": "stage", "status": "resolved", "stage_id": "ALT1", "stage": "Rejected"}
    approval = by_id["S1"]["approval"]
    assert approval["approver"] == "Checker@org" and approval["on_reject"]["stage"]["stage_id"] == "ALT1"
    assert [f["property"] for f in approval["screen"]["fields"]] == [".Reason"]


def test_a_rule_in_several_classes_is_taken_from_an_ancestor_never_from_a_sibling():
    from analyzers.case_design import _Index
    found = _Index(records()).resolve("RULE-OBJ-FLOWACTION", "Create", CASE)
    assert found["status"] == "resolved" and found["resolved_in"] == "Work-"


def test_a_nested_view_is_looked_up_in_the_class_the_reference_names():
    def view(name, klass, children):
        return rec("RULE-UI-VIEW", name, {"pxViewMetadata": __import__("json").dumps({"children": children})}, klass=klass)

    recs = [
        view("Details", CASE, [{"type": "reference", "config": {"name": "Details", "ruleClass": "Org-App-Data-Item"}}]),
        view("Details", "Org-App-Data-Item", [{"type": "TextInput", "config": {"value": "@P .Sku"}}]),
    ]
    screen = next(s for s in build_case_design(recs, [])["screens"] if s["class"] == CASE)
    assert [f["property"] for f in screen["includes"][0]["screen"]["fields"]] == [".Sku"]


def test_the_version_reader_lists_what_it_could_not_take():
    report = read_report(design(), {"line": None})
    assert {i["name"] for i in report["items"] if i["kind"] == "pega_platform_rule"} == {"pxApproval", "pxChangeToSpecifiedStage"}
    assert report["evidence_level"] == "unknown_line"


def test_conditions_translate_exactly_or_not_at_all():
    tree = parse_expression('.A!="x" || .B>5')
    assert to_feel(tree) == '(A != "x") or (B > 5)'
    assert to_juel(tree).startswith("${(execution.getVariable('A') != 'x') || ")
    assert to_java(tree) == '(!("x".equals(vars.get("A")))) || (num(vars.get("B")) > 5.0)'
    assert to_java(["cmp", "==", "N", 10000000000, False]) == 'num(vars.get("N")) == 10000000000.0'
    assert to_java(["cmp", ">", "N", None, False]) == "false"
    assert parse_expression("@SomeLibrary.custom(.A)") is None and parse_expression(".A==.B") is None
    assert translate_when({"logic": "1 AND 2", "conditions": [{"label": "1", "expression": '.A=="x"'}, {"label": "2", "expression": "?"}]}) is None


def test_the_model_gives_every_node_one_way_out_and_every_gateway_one_default():
    model = build_model({"case_design": design()})
    case = model["cases"][0]
    assert [s["next"] for s in case["stages"]] == ["PRIM2", "END", "END"]
    flow = case["flows"][0]
    for node in flow["nodes"]:
        out = [e for e in flow["edges"] if e["from"] == node["id"]]
        if node["type"] == "gateway":
            assert sum(e["default"] for e in out) == 1 and all(e["default"] or e["condition"] for e in out)
        else:
            assert len(out) == (0 if node["type"] == "end" else 1)
    tasks = [n for n in flow["nodes"] if n["type"] == "user_task"]
    assert [t["assignment"]["value"] for t in tasks] == ["Maker@org", "Checker@org"]
    assert {n["target"] for n in flow["nodes"] if n["type"] == "jump"} == {"ALT1"}
    assert case["work_queues"] == ["Checker@org", "Maker@org"]
    assert any(v["name"] == "rule_Unknown" and v["type"] == "boolean" for v in case["variables"])
    assert any(m["handled"] == "manual" and m["name"] == "Unknown" for m in model["mapping"])


def test_a_negated_rule_name_negates_the_rule_instead_of_naming_a_new_flag():
    from migration.case_model import _Builder
    builder = _Builder(design())
    builder.used = {}
    assert builder.condition("!IsBad", CASE)["tree"] == ["not", ["cmp", "==", "Outcome", "Bad", False]]
    assert builder.condition("!pxIsEmail", CASE)["tree"] == ["not", ["flag", "rule_pxIsEmail"]]


def test_a_reserved_word_is_not_used_as_a_java_package():
    assert build_model({"pega_application": {"application_name": "New"}})["application"]["java_package"] == "com.migrated.newapp"


def test_a_generated_file_may_pass_the_windows_path_limit(tmp_path):
    from migration.targets.common import long_path, write
    relative = "/".join(["segment_of_a_deep_java_package"] * 10) + "/Worker.java"
    write(tmp_path, relative, "class Worker {}")
    with open(long_path(tmp_path / relative), encoding="utf-8") as handle:
        assert handle.read() == "class Worker {}"


def test_sla_events_at_or_before_each_other_all_fire():
    from migration.targets.common import sla_waits
    assert sla_waits({"goal": "PT1H", "deadline": "PT1H", "passed_deadline": None}) == [("goal", "PT3600S"), ("deadline", "PT0S")]
    assert sla_waits({"goal": "PT2H", "deadline": "PT1H", "passed_deadline": "PT30M"}) == [
        ("deadline", "PT3600S"), ("goal", "PT3600S"), ("passed_deadline", "PT0S")]       # due 1h30m, already past
    assert sla_waits({"goal": "PT1H", "deadline": "PT2H", "passed_deadline": "PT2H"})[-1] == ("passed_deadline", "PT7200S")


def test_steps_with_the_same_first_action_get_their_own_choice_form_and_assignee_properties_are_declared():
    actions = [{"name": "Approve", "status": "not_in_export"}, {"name": "Reject", "status": "not_in_export"}]
    step = lambda sid: {"id": sid, "type": "assignment", "label": sid, "actions": actions,  # noqa: E731
                        "assigned_to": {"type": "property", "property": "Handler"},
                        "next": [{"to": "__END__", "condition": {"type": "Action", "when": "Approve"}},
                                 {"to": "__END__", "condition": {"type": "Action", "when": "Reject"}}]}
    steps = [{"id": "__START__", "type": "start", "next": [{"to": "A1"}]}, step("A1"), step("A2"), {"id": "__END__", "type": "end"}]
    process = {"flow": "F", "label": "F", "flow_rule": {"rule": "R"}, "steps": steps}
    stage = {"id": "PRIM1", "name": "S", "kind": "primary", "processes": [process], "optional_processes": []}
    source = {"case_type": "C", "class": CASE, "stages": [stage], "alternate_stages": [], "statuses": [],
              "service_levels": {"case": {"applies": False}, "stages": []}}
    model = build_model({"case_design": {"case_types": [source]}})
    tasks = [n for n in model["cases"][0]["flows"][0]["nodes"] if n["type"] == "user_task"]
    forms = {f["id"]: f for f in model["forms"]}
    assert tasks[0]["form"] != tasks[1]["form"]
    for task in tasks:
        assert any(f["key"] == task["outcome_variable"] for f in forms[task["form"]]["fields"])
    assert any(v["name"] == "Handler" for v in model["cases"][0]["variables"])


def test_activity_steps_and_connector_settings_are_kept_with_secrets_redacted():
    recs = [
        rec("RULE-OBJ-ACTIVITY", "Mail", {"pySteps": [
            {"pyStepsActivityName": "Property-Set", "pyParamArray": [{"PropertiesName": "Param.To", "PropertiesValue": ".EmailId"},
                                                                   {"PropertiesName": "Param.apiKey", "PropertiesValue": '"k-123"'}]},
            {"pyStepsActivityName": "Java", "pyStepsJavaSource": "int x = 1;", "pyStepsCallParams": {"Subject": "Hi", "Password": "p"}}]}),
        rec("RULE-CONNECT-REST", "Fetch", {"pyResourcePath": "https://example.test/api", "pyAuthenticationProfile": "Prof",
                                           "pyClientSecret": "s", "pxCreateOpName": "someone"}),
    ]
    design = build_case_design(recs, [])
    steps = design["activities"][0]["steps"]
    assert steps[0]["assignments"] == [{"to": "Param.To", "from": ".EmailId"}, {"to": "Param.apiKey", "from": "<redacted>"}]
    assert steps[1]["java"] == "int x = 1;" and steps[1]["parameters"] == {"Subject": "Hi", "Password": "<redacted>"}
    settings = design["connectors"][0]["settings"]
    assert settings == {"pyResourcePath": "https://example.test/api", "pyAuthenticationProfile": "Prof", "pyClientSecret": "<redacted>"}
    model = build_model({"case_design": design})
    assert model["connectors"][0]["url"] == "https://example.test/api"
    assert "  set Param.To = .EmailId" in model["activities"][0]["logic"]


def test_pega_text_cannot_end_a_generated_comment_or_hide_code_in_it():
    from migration.case_model import comment_safe
    nasty = "done */ System.exit(1); /*\n" + chr(92) + "u000a danger"
    safe = comment_safe(nasty)
    assert "*/" not in safe and "\n" not in safe and chr(92) + "u" not in safe


def test_a_property_of_an_unexpected_shape_is_treated_as_not_stated_never_as_a_crash():
    odd = [["x"], {"@blob_bytes": 3}, [{}], "x"]
    for i, value in enumerate(odd):
        recs = records()
        case = recs[0]["decoded_tree"]
        case.update(pyLabel=value, pySLAType=value)
        case["pyStages"][0].update(pyStageName=value, pyStageID=value, pySLAType=value, pyProcesses=[{"pyFlowName": value, "pyLabel": value}])
        recs[1]["decoded_tree"]["pyModelProcess"] = value
        recs.append(rec("RULE-OBJ-ACTIVITY", "A", {"pySteps": [{"pyStepsActivityName": value, "pyStepsCallParams": value, "pyParamArray": value}]}))
        design = build_case_design(recs, GRAPHS)
        build_model({"case_design": design})
        read_report(design, {"line": None})
        render_markdown(design)


def test_expressions_hidden_in_export_text_cannot_reach_an_engine():
    recs = records()
    recs[0]["decoded_tree"].update(pyLabel="${System.exit(1)}")
    recs[0]["decoded_tree"]["pyStages"][0]["pyStageName"] = "= danger()"
    recs[1]["decoded_tree"]["pyModelProcess"]["pyShapes"]["A1"]["pyWorkBasket"] = "#{evil}@org"
    model = build_model({"case_design": build_case_design(recs, GRAPHS)})
    case = model["cases"][0]
    assert case["name"] == "$ {System.exit(1)}" and case["stages"][0]["name"] == "danger()"
    assert "# {evil}@org" in case["work_queues"]
    assert any(e["condition"] and e["condition"]["tree"][0] == "cmp" for e in case["flows"][0]["edges"])


def test_the_preview_page_cannot_be_broken_out_of_by_export_text():
    from migration.targets.common import preview_html
    page = preview_html({"application": {"name": "</script><!--<img src=x>"}, "cases": [], "forms": []})
    assert page.count("</script>") == 1 and "<img" not in page


def test_an_archive_that_expands_too_far_is_refused(tmp_path, monkeypatch):
    import zipfile

    import projects
    path = tmp_path / "bomb.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("a.bin", b"0" * 2_000_000)
    monkeypatch.setattr(projects, "MAX_UNZIPPED_BYTES", 1_000_000)
    with zipfile.ZipFile(path) as z, pytest.raises(ValueError, match="expands beyond"):
        projects.check_archive_size(z, path.name)


def test_a_table_view_keeps_its_list_and_columns_and_reaches_the_form():
    table = {"config": {"template": "SimpleTable", "referenceList": "@P .Items", "renderMode": "ReadOnly", "heading": "@L Items",
                        "children": [{"name": "Columns", "type": "Region", "children": [
                            {"type": "TextInput", "config": {"value": "@P .Sku", "label": "@L Sku"}}]}]}}
    recs = records()
    recs.append(rec("RULE-UI-VIEW", "Items", {"pxViewMetadata": __import__("json").dumps(table)}))
    recs.append(rec("RULE-UI-VIEW", "Check2", {"pxViewMetadata": '{"children":[{"type":"reference","config":{"name":"Items"}}]}'}))
    recs[1]["decoded_tree"]["pyModelProcess"]["pyShapes"]["S1"]["pyCallParams"]["pyApprovalSectionName"] = "Check2"
    model = build_model({"case_design": build_case_design(recs, GRAPHS)})
    tables = [f for form in model["forms"] for f in form["fields"] if f["type"] == "table"]
    assert [(t["key"], [c["key"] for c in t["columns"]]) for t in tables] == [("Items", ["Sku"])]


def test_credentials_are_redacted_wherever_they_are_recognisable():
    from analyzers.case_design import redact_text, settings_of
    out = settings_of({"headers": [{"pyParameterName": "Authorization", "pyMapFromKey": "abc123"},
                                   {"pyParameterName": "X-API-Key", "pyMapFromKey": "k"},
                                   {"pyParameterName": "Content-Type", "pyMapFromKey": "application/json"}],
                       "pyPassword": {"pyValue": "p"}, "pyAuthenticationProfile": "Profile", "pyAuthProfileSelectionType": "AUTH_PROFILE",
                       "pyResourcePath": "https://user:pw@host.test/a?token=t1&x=1"})
    assert [h["pyMapFromKey"] for h in out["headers"]] == ["<redacted>", "<redacted>", "application/json"]
    assert out["pyPassword"] == "<redacted>" and out["pyAuthenticationProfile"] == "Profile" and out["pyAuthProfileSelectionType"] == "AUTH_PROFILE"
    assert out["pyResourcePath"] == "https://<redacted>@host.test/a?token=<redacted>&x=1"
    java = 'String password = "hunter2"; conn.setRequestProperty("Authorization", "Bearer abc.def.123456"); int tokenCount = 3;'
    cleaned = redact_text(java)
    assert "hunter2" not in cleaned and "abc.def" not in cleaned and "tokenCount = 3" in cleaned
    assert redact_text("Basic information about the claim") == "Basic information about the claim"


def test_a_decision_that_needs_review_is_flagged_and_noted_never_passed_as_ready():
    import dmn_fixtures
    import dmn_helper
    ok = dmn_helper.decision("Org_Work_Risk", "Risk", dmn_helper.amount_table())
    flagged = dmn_helper.decision("Org_Work_Calls", "Calls", dmn_fixtures.table_call())
    assert ok["review"] == [] and flagged["review"] and "another decision table" in flagged["review"][0]
    model = build_model({"case_design": {"case_types": []}}, [ok, flagged], [{"name": "Stub", "reason": "nothing to convert (a blank or stub rule)"}])
    notes = {m["name"]: (m["handled"], m["note"]) for m in model["mapping"] if m["element"] == "Decision Table"}
    assert notes["Risk"][0] == "mapped" and notes["Calls"][0] == "manual" and "not deployed" in notes["Calls"][1]
    assert notes["Stub"] == ("manual", "Not converted: nothing to convert (a blank or stub rule).")
    assert to_feel(["cmp", "==", "in", "x", False]) == '`in` = "x"'


def test_an_export_without_a_case_type_still_gives_a_model():
    model = build_model({"case_design": {"case_types": []}})
    assert model["cases"] == [] and model["application"]["slug"] == "pegaapp"
