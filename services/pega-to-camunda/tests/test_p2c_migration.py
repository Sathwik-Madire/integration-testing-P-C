"""The migration step: FEEL translation, decision tables to DMN, flows to BPMN, and the manifest package."""
import json
import xml.etree.ElementTree as ET

import pytest

import dmn_fixtures
import dmn_helper
from migration.bpmn_export import BPMN, PG, workflow_to_bpmn
from migration.decision_tables import analyze_table
from migration.dmn_source import DMN_NS
from migration.expressions import classify_value, translate_condition
from migration.package import write_migration_package


# ----------------------------------------------------------------------------- expressions

@pytest.mark.parametrize("text,kind,feel", [
    (None, "empty", "-"), ("", "empty", "-"), ("   ", "empty", "-"),
    ('"abc"', "literal", '"abc"'), ("42", "literal", "42"), ("-3.5", "literal", "-3.5"), ("TRUE", "literal", "true"),
    (".Total", "property", "Total"), ("Order.Total", "property", "Order.Total"),
    ("@toLowerCase(.Name)", "expression", "lower case(Name)"), ("@length(.Name)", "expression", "string length(Name)"),
    ("= 5", "literal", "5"), ("!=5", "literal", "not(5)"), (">100", "literal", ">100"), ("<= 100", "literal", "<= 100"),
    ("@toUpperCase(@toLowerCase(.A))", "expression", "upper case(lower case(A))"),
])
def test_classify_value_translates_exactly_the_simple_forms(text, kind, feel):
    got = classify_value(text)
    assert got["kind"] == kind and got["feel"] == feel


@pytest.mark.parametrize("text", ["@Custom(.A)", "a + b", ".A > .B", "Some words here", '"unterminated', "@length(.A", "> .B + 1", "x"])
def test_classify_value_never_guesses(text):
    got = classify_value(text)
    assert got["kind"] == "needs_review" and got["feel"] is None and got["source"] == text.strip()


def test_classify_value_keeps_the_original_text_as_source():
    assert classify_value("  .Total ")["source"] == ".Total"


@pytest.mark.parametrize("when,feel", [
    (".Total > 100", "Total > 100"), (".Status == \"Open\"", 'Status = "Open"'), (".A != 3", "A != 3"), (".A <= 2.5", "A <= 2.5"),
    (".Flag == true", "Flag = true"),
])
def test_translate_condition_simple(when, feel):
    assert translate_condition(when) == feel


@pytest.mark.parametrize("when", [None, "", "Total > 100", ".A > .B", ".A == foo()", ".A && .B", "Always"])
def test_translate_condition_returns_none_when_not_exact(when):
    assert translate_condition(when) is None


# ----------------------------------------------------------------------------- decision tables

def _table(rows=None, **over):
    base = {"alignment": "exact", "columns": [{"expression": ".Total", "label": "Total"}], "hit_policy": "first_match",
            "rows": rows if rows is not None else [{"row": 1, "conditions": [[">100"]], "result": '"High"'},
                                                   {"row": 2, "conditions": [["<=100"]], "result": '"Low"'}],
            "default_result": '"Unknown"', "row_count": 2}
    base.update(over)
    return base


def test_analyze_table_ready_when_everything_translates():
    got = analyze_table(_table())
    assert got["ready"] is True and got["review"] == []
    assert got["inputs"] == [{"expression": ".Total", "label": "Total", "kind": "property", "feel": "Total"}]


def test_analyze_table_lists_each_thing_that_needs_a_person():
    t = _table(rows=[{"row": 1, "conditions": [["a + b"]], "result": "@Custom(.X)"}, {"row": 2, "conditions": [[]], "result": ""}],
               default_result="1 + 1", columns=[{"expression": "weird expr"}])
    got = analyze_table(t)
    parts = {(r["part"], r["row"]) for r in got["review"]}
    assert not got["ready"]
    assert {("input 1 expression", None), ("input 1", 1), ("result", 1), ("result", 2), ("default result", None)} <= parts


def test_analyze_table_not_provable_and_empty_inputs():
    got = analyze_table({"alignment": "not_provable", "reason": "layout unclear"})
    assert got["ready"] is False and got["review"][0]["source"] == "layout unclear"
    assert analyze_table(None)["ready"] is False
    assert analyze_table({"alignment": "exact", "rows": ["junk"]})["review"][-1]["source"].startswith("malformed row")


# ----------------------------------------------------------------------------- DMN

def _dmn(rule=None, name="Pricing Table"):
    """The decision's DMN as the pipeline produces it: the rule XML through dmn_migration (the converter has its own, larger tests)."""
    return ET.fromstring(dmn_helper.decision("D", name, rule or dmn_helper.amount_table())["dmn"])


def test_dmn_is_wellformed_with_hit_policy_inputs_outputs_and_rules():
    root = _dmn()
    q = lambda t: f"{{{DMN_NS}}}{t}"  # noqa: E731
    table = root.find(f".//{q('decisionTable')}")
    assert table.get("hitPolicy") == "FIRST"
    assert len(table.findall(q("input"))) == 1 and len(table.findall(q("output"))) == 1
    rules = table.findall(q("rule"))
    assert len(rules) == 2  # the row and the default
    entries = [[e.find(q("text")).text or "" for e in r.findall(q("inputEntry"))] + [r.find(q("outputEntry")).find(q("text")).text] for r in rules]
    assert entries == [["< 100", '"low"'], ["", '"high"']]  # an empty input cell matches anything
    assert table.find(f"{q('input')}/{q('inputExpression')}").get("typeRef") == "number"
    assert table.find(f"{q('output')}").get("typeRef") == "string"
    assert root.find(q("inputData")).get("name") == "Amount"  # the decision's input is declared for the DRD


def test_dmn_evaluate_all_rows_does_not_silently_become_first():
    rule = dmn_fixtures.table_evaluate_all()
    assert _dmn(rule).find(f".//{{{DMN_NS}}}decisionTable").get("hitPolicy") != "FIRST"


def test_dmn_flags_what_it_cannot_translate_for_review_instead_of_guessing():
    decision = dmn_helper.decision("D", "Calls", dmn_fixtures.table_call())
    assert decision["review"] and "another decision table" in decision["review"][0]
    placeholder = [d for d in ET.fromstring(decision["dmn"]).findall(f"{{{DMN_NS}}}decision") if "PLACEHOLDER" in (d.findtext(f"{{{DMN_NS}}}description") or "")]
    assert placeholder  # the called rule is a visible placeholder, not an invented result


def test_a_blank_or_broken_rule_is_skipped_with_its_reason_never_a_decision(tmp_path):
    from migration.dmn_source import convert_decisions
    dmn_helper.write_rule(tmp_path / "xml", dmn_fixtures.table_stub(), "Stub")
    dmn_helper.write_rule(tmp_path / "xml", dmn_fixtures.table_bad_column(), "Broken")
    found = convert_decisions(tmp_path / "xml")
    assert found["decisions"] == [] and {s["name"] for s in found["skipped"]} == {"ORG-APP-WORK STUB", "ORG-APP-WORK BROKEN"}
    assert {s["reason"] for s in found["skipped"]} == {"nothing to convert (a blank or stub rule)", "the rule could not be converted"}


def test_without_a_rule_xml_folder_there_are_no_decisions_and_no_error(tmp_path):
    from migration.dmn_source import convert_decisions
    assert convert_decisions(tmp_path / "missing") == {"decisions": [], "skipped": []} == convert_decisions(None)


def test_dmn_names_with_odd_characters_survive_xml_escaping():
    root = _dmn(name='A & B <x> "q"')
    assert root.find(f"{{{DMN_NS}}}decision").get("name") == 'A & B <x> "q"'


def test_dmn_without_default_has_no_default_rule():
    root = _dmn(dmn_helper.amount_table(default=None))
    assert len(root.findall(f".//{{{DMN_NS}}}rule")) == 1


# ----------------------------------------------------------------------------- BPMN

def _flow(**over):
    wf = {"flow_name": "ORDERFLOW", "display_name": "Order", "id": "workflow:0:ORDERFLOW",
          "nodes": [{"id": "__START__", "type": "start", "display_name": "Start"}, {"id": "Assignment1", "type": "assignment", "display_name": "Enter order"},
                    {"id": "Decision1", "type": "decision", "display_name": "Big?"}, {"id": "Act1", "type": "activity"},
                    {"id": "Sub1", "type": "subprocess"}, {"id": "__END__", "type": "end"}],
          "edges": [{"id": "T1", "from": "__START__", "to": "Assignment1"}, {"id": "T2", "from": "Assignment1", "to": "Decision1"},
                    {"id": "T3", "from": "Decision1", "to": "Act1", "condition": {"type": "When", "when": ".Total > 100", "label": "big"}},
                    {"id": "T4", "from": "Decision1", "to": "Sub1", "condition": {"type": "Else", "label": "else"}},
                    {"id": "T5", "from": "Act1", "to": "__END__"}, {"id": "T6", "from": "Sub1", "to": "__END__"}]}
    wf.update(over)
    return wf


def test_bpmn_maps_types_conditions_default_flow_and_diagram():
    xml, report = workflow_to_bpmn(_flow())
    root = ET.fromstring(xml)
    q = lambda t: f"{{{BPMN}}}{t}"  # noqa: E731
    proc = root.find(q("process"))
    assert proc.get("isExecutable") == "false"
    tags = sorted(el.tag.split("}")[1] for el in proc if not el.tag.endswith("sequenceFlow"))
    assert tags == ["callActivity", "endEvent", "exclusiveGateway", "serviceTask", "startEvent", "userTask"]
    assert len(proc.findall(q("sequenceFlow"))) == 6
    gateway = proc.find(q("exclusiveGateway"))
    flows = {f.get("id"): f for f in proc.findall(q("sequenceFlow"))}
    assert gateway.get("default") in flows  # the Else branch became the default flow
    cond = [f for f in flows.values() if f.find(q("conditionExpression")) is not None]
    assert len(cond) == 1 and cond[0].find(q("conditionExpression")).text == "Total > 100"
    assert report["nodes"] == 6 and report["edges"] == 6 and report["unresolved"] == [] and report["warnings"] == []
    # every element and flow has diagram information
    di = {e.get("bpmnElement") for e in root.iter() if e.tag.endswith(("BPMNShape", "BPMNEdge"))}
    assert di == {e.get("id") for e in proc}


def test_bpmn_unknown_node_type_and_dangling_edges_are_marked_unresolved_not_dropped():
    wf = _flow(nodes=[{"id": "S", "type": "start"}, {"id": "Weird", "type": "hologram"}], edges=[{"from": "S", "to": "Weird"}, {"from": "Weird", "to": "Ghost"}])
    xml, report = workflow_to_bpmn(wf)
    assert 'status="unresolved"' in xml and "UNRESOLVED: Ghost" in xml
    assert {u["id"] for u in report["unresolved"]} == {"Weird", "Ghost"}
    assert "This flow has no end event in the export." in report["warnings"]


def test_bpmn_untranslatable_condition_and_unverified_edge_are_flagged():
    wf = _flow(edges=[{"id": "T1", "from": "__START__", "to": "Assignment1", "verified": False},
                      {"id": "T2", "from": "Assignment1", "to": "Decision1", "condition": {"type": "When", "when": "pyCheck(.A)"}}])
    xml, report = workflow_to_bpmn(wf)
    assert report["unverified_edges"] == 1 and len(report["needs_translation"]) == 1
    assert "/* TODO translate from Pega */ pyCheck(.A)" in xml and 'status="needs_translation"' in xml


def test_bpmn_refuses_a_flow_without_nodes():
    with pytest.raises(ValueError, match="no nodes"):
        workflow_to_bpmn({"flow_name": "X", "nodes": [], "edges": []})
    with pytest.raises(ValueError):
        workflow_to_bpmn({"nodes": [{"no": "id"}]})


def test_bpmn_ids_are_unique_and_valid_for_hostile_names():
    wf = {"flow_name": "a b/../c", "nodes": [{"id": "x y", "type": "start"}, {"id": "x_y", "type": "end"}, {"id": "<>", "type": "task"}],
          "edges": [{"from": "x y", "to": "x_y"}]}
    xml, _ = workflow_to_bpmn(wf)
    root = ET.fromstring(xml)
    ids = [e.get("id") for e in root.iter() if e.get("id")]
    assert len(ids) == len(set(ids))
    assert all(i.replace("_", "").replace("-", "").isalnum() for i in ids)


def test_bpmn_handles_cycles_without_looping_forever():
    wf = {"flow_name": "LOOP", "nodes": [{"id": "A", "type": "start"}, {"id": "B", "type": "assignment"}, {"id": "C", "type": "assignment"}],
          "edges": [{"from": "A", "to": "B"}, {"from": "B", "to": "C"}, {"from": "C", "to": "B"}]}
    xml, report = workflow_to_bpmn(wf)
    assert report["edges"] == 3 and "BPMNEdge" in xml


def test_bpmn_of_a_large_flow_is_produced_in_reasonable_time():
    n = 1500
    nodes = [{"id": f"N{i}", "type": "assignment"} for i in range(n)]
    edges = [{"from": f"N{i}", "to": f"N{i + 1}"} for i in range(n - 1)]
    xml, report = workflow_to_bpmn({"flow_name": "BIG", "nodes": nodes, "edges": edges})
    assert report["nodes"] == n and ET.fromstring(xml) is not None


# ----------------------------------------------------------------------------- package

PRICING_KEY = "RULE-DECLARE-DECISIONTABLE SHOP PRICING #20260101T000000.000 GMT"


def _rule_model():
    table = _table()
    return {"rules": [
        {"id": "rule:RULE-OBJ-FLOW SHOP ORDERFLOW", "kind": "flow", "name": "ORDERFLOW", "class_name": "SHOP", "ruleset": "S:1",
         "readiness": {"complexity": 15, "band": "low", "reasons": ["r"]}},
        {"id": f"rule:{PRICING_KEY}", "kind": "decision_table", "name": "PRICING", "class_name": "SHOP", "ruleset": "S:1", "structure": table,
         "migration": analyze_table(table), "readiness": {"complexity": 10, "band": "low", "reasons": []}},
        {"id": "rule:DT2", "kind": "decision_table", "name": "BROKEN", "class_name": "SHOP", "ruleset": "S:1",
         "structure": {"alignment": "not_provable", "reason": "layout unclear"}, "migration": {},
         "readiness": {"complexity": 40, "band": "medium", "reasons": []}},
    ]}


@pytest.fixture
def run_folder(tmp_path):
    """``<run>/graph`` is where the package goes; ``<run>/xml`` holds the rule XML it converts the decisions from."""
    xml = tmp_path / "xml"
    key = dmn_helper.write_rule(xml, dmn_helper.amount_table(), "PRICING", "SHOP")
    assert key == PRICING_KEY
    graph = tmp_path / "graph"
    graph.mkdir()
    return graph


def test_package_writes_files_manifest_and_lists_what_was_skipped(run_folder):
    wfs = [{**_flow(), "rule_id": "rule:RULE-OBJ-FLOW SHOP ORDERFLOW", "class_name": "SHOP", "ruleset": "S:1"}, {"flow_name": "EMPTYFLOW", "nodes": [], "edges": []}]
    manifest = write_migration_package(wfs, _rule_model(), run_folder)
    root = run_folder / "migration"
    assert manifest["summary"] == {"flows": 1, "decisions": 1, "skipped": 2, "rules": 3}
    assert {s["name"] for s in manifest["skipped"]} == {"EMPTYFLOW", "BROKEN"}
    assert "no converted DMN" in next(s["reason"] for s in manifest["skipped"] if s["name"] == "BROKEN")
    assert [p.suffix for p in sorted((root / "bpmn").iterdir())] == [".bpmn"] and [p.suffix for p in (root / "dmn").iterdir()] == [".dmn"]
    (decision,) = manifest["decisions"]
    assert decision["rule_id"] == f"rule:{PRICING_KEY}" and decision["class_name"] == "SHOP" and decision["ready"] is True and decision["review"] == []
    assert ET.parse(root / decision["dmn"]).getroot().find(f"{{{DMN_NS}}}decision") is not None
    on_disk = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    assert on_disk == manifest
    assert manifest["target"] == "camunda"


def test_package_lists_a_decision_that_needs_review_as_not_ready(run_folder):
    dmn_helper.write_rule(run_folder.parent / "xml", dmn_fixtures.table_call(), "CALLER", "SHOP")
    manifest = write_migration_package([], _rule_model(), run_folder)
    caller = next(d for d in manifest["decisions"] if d["name"] == "UrgencyByAmount" or d["name"] == "CALLER")
    assert caller["ready"] is False and caller["review"]


def test_package_without_the_rule_xml_still_exports_and_says_why_no_decision_was_written(tmp_path):
    graph = tmp_path / "graph"
    graph.mkdir()
    manifest = write_migration_package([], _rule_model(), graph)
    assert manifest["decisions"] == [] and {s["name"] for s in manifest["skipped"]} == {"PRICING", "BROKEN"}
    assert all("xml folder is missing" in s["reason"] for s in manifest["skipped"])


def test_package_removes_files_of_an_earlier_build(run_folder):
    (run_folder / "migration" / "bpmn").mkdir(parents=True)
    stale = run_folder / "migration" / "bpmn" / "stale.bpmn"
    stale.write_text("old")
    write_migration_package([], {"rules": []}, run_folder)
    assert not stale.exists()
    assert json.loads((run_folder / "migration" / "manifest.json").read_text())["summary"]["flows"] == 0


def test_package_gives_two_flows_with_the_same_name_different_files(run_folder):
    a = {**_flow(), "id": "workflow:0:ORDERFLOW", "class_name": "A"}
    b = {**_flow(), "id": "workflow:1:ORDERFLOW", "class_name": "B"}
    manifest = write_migration_package([a, b], {"rules": []}, run_folder)
    assert len({f["bpmn"] for f in manifest["flows"]}) == 2
