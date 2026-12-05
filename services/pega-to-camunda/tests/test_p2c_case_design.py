"""Case design: stages, processes, steps, screens and fields, statuses and service levels, read from decoded trees."""

import json
import types

from analyzers.case_design import build_case_design, render_markdown
from parsers.record_extractor import pr7d_pages
from parsers.operations import decode_sla_scope

CASE = "Org-App-Work-Claim"


def rec(cls, name, tree, klass=CASE, stamp="20240101T000000.000 GMT", **extra):
    key = f"{cls} {klass.upper()} {name.upper()} #{stamp}"
    return {"instance_key": key, "instance_class": cls, "class_name": klass, "rule_name": name,
            "decoded_tree": {"pyClassName": klass, "pyRuleName": name, **tree}, **extra}


def view_meta(children, **config):
    return json.dumps({"name": "v", "type": "View", "config": config, "children": children})


def field(prop, kind="TextInput", label=None, **cfg):
    return {"type": kind, "config": {"value": f"@P .{prop}", "label": label or f"@FL .{prop}", **cfg}}


def records():
    return [
        rec("RULE-OBJ-CASETYPE", "pyDefault", {
            "pyLabel": "Claim", "pySLAType": "Use existing", "pyInitialCaseUrgency": "10",
            "pyStages": [
                {"pyStageID": "PRIM0", "pyStageName": "Create", "pyIsInitializationStage": "true", "pyStageEntryStatus": "New"},
                {"pyStageID": "PRIM1", "pyStageName": "Review", "pySLAType": "Never", "pyStageTransition": "automatic",
                 "pyProcesses": [{"pyFlowName": "Review_Flow", "pyLabel": "Review", "pyStartType": "SEQUENTIAL",
                                  "pySkipOrAllowType": "when", "pyWhenToSkip": "IsBig", "pyLabelRef": "Amount > 10", "pySLAType": "Never"}]},
            ],
            "pyAlternateStages": [{"pyStageID": "ALT1", "pyStageName": "Rejected", "pyIsTerminalStage": "true",
                                   "pyStageWorkStatus": "Resolved-Rejected", "pyStageTransition": "resolution"}],
            "pyProcessList": [{"pyFlowName": "Review_Flow", "pyFlowLabel": "Review"}, {"pyFlowName": "Create_Flow", "pyFlowLabel": "Create"}],
            "pyCaseWideLocalActions": [{"pyActionName": "pyChangeStage", "pyActionLabel": "Change stage"}],
        }),
        rec("RULE-OBJ-FLOW", "Review_Flow", {"pyModelProcess": {"pyShapes": {"A1": {"pyMOName": "Review it", "pyRouteTo": "Operator"}}}}),
        rec("RULE-OBJ-FLOW", "Create_Flow", {}),
        rec("RULE-OBJ-FLOWACTION", "Approve", {"pyViewReference": "Approve", "pyLabel": "Approve"}),
        rec("RULE-UI-VIEW", "Approve", {"pyLabel": "Approve", "pxViewMetadata": view_meta([
            {"name": "Fields", "type": "Region", "children": [
                field("Amount", "Currency", readOnly=True),
                field("Comment", "TextArea", label="@L Your comment", required=True),
                {"type": "reference", "config": {"name": "Lines", "type": "view"}},
            ]}])}),
        # The nested view sits on a parent class: found by inheritance by class name. Its columns sit in the config.
        rec("RULE-UI-VIEW", "Lines", {"pxViewMetadata": view_meta([
            {"type": "SimpleTableSelect", "config": {"referenceList": "@P .Lines", "presets": [
                {"children": [{"name": "Columns", "type": "Region", "children": [field("Sku")]}]}]}}])}, klass="Org-App-Work"),
        rec("RULE-OBJ-PROPERTY", "Amount", {"pyPropertyName": "Amount", "pyLabel": "Claim amount", "pyStringType": "Decimal"}),
        rec("RULE-OBJ-FIELDVALUE", "pyStatusWork New", {"pyFieldName": "pyStatusWork", "pyFieldValue": "New"}),
        rec("RULE-OBJ-MODEL", "pyDefault", {"pyProperties": [{"pyPropertiesName": ".pySLAName", "pyPropertiesValue": '"CaseSLA"', "pyActionName": "SET"}]}),
        rec("RULE-OBJ-SERVICELEVEL", "CaseSLA", {}, service_level=_sla("PT1H", "PT2H")),
        rec("RULE-OBJ-SERVICELEVEL", "Unused", {}, service_level=_sla("P1D", None)),
        # A history snapshot and an older save of the case type must not be read.
        rec("HISTORY-RULE", "pyDefault", {"pyLabel": "old"}),
        rec("RULE-OBJ-CASETYPE", "pyDefault", {"pyLabel": "Older save"}, stamp="20230101T000000.000 GMT"),
    ]


def _sla(goal, deadline):
    part = lambda iso: {"iso": iso, "intervalKind": "static" if iso else "not_stated", "intervalSource": None, "urgencyAfter": 10}
    return {"name": "x", "goal": part(goal), "deadline": part(deadline), "passedDeadline": part(None),
            "urgency": {"initial": 0}, "escalations": [], "escalationActions": [], "calculateTimesFrom": None}


GRAPHS = [
    {"flow_name": "REVIEW_FLOW", "class_name": CASE, "nodes": [
        {"id": "__END__", "type": "end"},
        {"id": "A1", "type": "assignment", "display_name": "Review it",
         "operations": {"sla": {"status": "not_set_on_step", "type": "Never"}}},
        {"id": "__START__", "type": "start"},
    ], "transitions": [
        {"from": "__START__", "to": "A1"},
        {"from": "A1", "to": "__END__", "condition": {"type": "Action", "when": "Approve"}},
        {"from": "A1", "to": "__END__", "condition": {"type": "Action", "when": "pyStandardReject"}},
    ]},
    {"flow_name": "CREATE_FLOW", "class_name": CASE, "nodes": [{"id": "__START__", "type": "start"}], "transitions": []},
]


def design():
    return build_case_design(records(), GRAPHS)


def test_the_life_cycle_lists_primary_and_alternate_stages_in_order_from_the_latest_save():
    case = design()["case_types"][0]
    assert case["case_type"] == "Claim"
    assert [s["name"] for s in case["stages"]] == ["Create", "Review"]
    assert [s["name"] for s in case["alternate_stages"]] == ["Rejected"]
    rejected = case["alternate_stages"][0]
    assert rejected["is_terminal"] and rejected["resolution_status"] == "Resolved-Rejected" and rejected["transition"] == "resolution"
    assert case["stages"][0]["is_creation_stage"] and case["stages"][0]["entry_status"] == "New"
    assert case["case_wide_actions"] == [{"name": "pyChangeStage", "label": "Change stage", "when": None}]


def test_a_process_keeps_its_start_condition_and_its_steps_run_in_order():
    review = design()["case_types"][0]["stages"][1]
    proc = review["processes"][0]
    assert proc["flow"] == "Review_Flow" and proc["start"] == "SEQUENTIAL" and proc["flow_rule"]["status"] == "resolved"
    assert proc["condition"] == {"type": "when", "when_rule": "IsBig", "readable": "Amount > 10"}
    assert [s["id"] for s in proc["steps"]] == ["__START__", "A1", "__END__"]
    step = proc["steps"][1]
    assert step["shape"]["pyRouteTo"] == "Operator"            # every setting of the shape is kept
    assert step["sla"]["type"] == "Never"


def test_an_unlisted_creation_flow_is_placed_under_the_stage_its_label_names():
    create = design()["case_types"][0]["stages"][0]
    assert [p["flow"] for p in create["processes"]] == ["Create_Flow"]
    assert "linked_by" in create["processes"][0]


def test_each_action_shows_its_screen_with_every_field_including_nested_views():
    step = design()["case_types"][0]["stages"][1]["processes"][0]["steps"][1]
    approve, reject = step["actions"]
    assert reject["status"] == "not_in_export"                 # a platform action is reported, not guessed
    screen = approve["screen"]
    fields = {f["property"]: f for f in screen["fields"]}
    assert fields[".Amount"]["label"] == "Claim amount" and fields[".Amount"]["read_only"] is True
    assert fields[".Comment"]["label"] == "Your comment" and fields[".Comment"]["required"] is True
    nested = screen["includes"][0]["screen"]
    assert nested["class"] == "Org-App-Work"                   # found up the class name
    assert [f["property"] for f in nested["fields"]] == [".Lines", ".Sku"]


def test_the_service_level_in_use_is_the_one_the_default_model_names():
    sl = design()["case_types"][0]["service_levels"]
    assert sl["case"]["applies"] is True and sl["case"]["rule"]["name"] == "CaseSLA"
    assert sl["case"]["rule"]["goal"] == "PT1H" and sl["case"]["rule"]["deadline"] == "PT2H"
    assert [u["level"] for u in sl["used"]] == ["case"]
    assert {r["name"]: r["used"] for r in sl["rules_in_export"]} == {"CaseSLA": True, "Unused": False}
    assert all(s["applies"] is False for s in sl["steps"])     # the step says Never: it adds none of its own


def test_a_never_setting_means_no_case_level_service_level():
    recs = records()
    recs[0]["decoded_tree"]["pySLAType"] = "Never"
    assert build_case_design(recs, GRAPHS)["case_types"][0]["service_levels"]["case"]["applies"] is False


def test_statuses_data_model_and_report():
    d = design()
    assert d["case_types"][0]["statuses"][0]["value"] == "New"
    assert d["data_model"][0]["properties"][0]["type"] == "Decimal"
    md = render_markdown(d)
    assert "Life cycle: Create → Review" in md and "`.Comment` Your comment" in md


def test_a_sparse_record_from_any_release_does_not_break_the_reader():
    # A case type that writes none of the optional lists (an older or newer release may not), and a stage with only a name.
    sparse = [rec("RULE-OBJ-CASETYPE", "pyDefault", {"pyStages": {"pyStageName": "Only"}})]
    case = build_case_design(sparse, [])["case_types"][0]
    assert [s["name"] for s in case["stages"]] == ["Only"] and case["alternate_stages"] == []
    assert case["service_levels"]["case"]["applies"] is False      # nothing configured: not "unknown"


def test_section_cells_give_fields_and_included_sections():
    recs = [
        rec("RULE-HTML-SECTION", "Main", {"pyLayout": [{"pyCellId": "1", "pyType": "FIELD", "pyValue": ".Amount", "pyRequired": "true"},
                                                       {"pyCellId": "2", "pyType": "LABEL", "pyValue": "Heading"},
                                                       {"pyCellId": "3", "pyInclude": "Sub"}]}),
        rec("RULE-HTML-SECTION", "Sub", {"pyLayout": [{"pyCellId": "1", "pyType": "FIELD", "pyValue": ".Note"}]}),
    ]
    main = next(s for s in build_case_design(recs, [])["screens"] if s["name"] == "Main")
    assert [f["property"] for f in main["fields"]] == [".Amount"] and main["labels"] == ["Heading"]
    assert main["includes"][0]["screen"]["fields"][0]["property"] == ".Note"


def test_service_level_facts_fall_back_to_the_structural_pages_when_the_page_reader_returns_none():
    # Nodes as parsers.pr7d writes them: (kind, name, type, value); an embedded page list holds node lists.
    model = types.SimpleNamespace(root=[
        ("s", "pxObjClass", None, "Rule-Obj-Model"),
        ("L", "pyProperties", None, [[("s", "pxObjClass", None, "Embed-ModelParams"), ("s", "pyPropertiesName", None, ".pySLAName"),
                                      ("s", "pyPropertiesValue", None, '"CaseSLA"')]]),
    ])
    pages = pr7d_pages(model)
    assert [p["properties"]["pxObjClass"]["value"] for p in pages] == ["Rule-Obj-Model", "Embed-ModelParams"]
    assert decode_sla_scope(pages)["modelDefaults"] == [{"property": ".pySLAName", "value": '"CaseSLA"'}]
    assert pr7d_pages(None) == []
