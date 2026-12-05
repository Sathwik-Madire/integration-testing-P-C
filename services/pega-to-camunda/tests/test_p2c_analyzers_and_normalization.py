"""Analyzers (on parsed results) and the normalization layer."""
import asyncio
import json

import pytest

from analyzers import analyze_dependencies, analyze_manifest, analyze_pega_structure, analyze_project, analyze_workflows
from analyzers.pega_version_analyzer import analyze_pega_version
from analyzers.workflow_analyzer import _dedupe_graphs, _graph_quality, _workflow_status
from normalization import NameNormalizer, WorkflowNormalizer
from normalization.models import NormalizedEdge, NormalizedNode, NormalizedWorkflow




def test_analysis_counts_all_rule_families_not_only_rule_obj(tmp_path):
    parsed = [{
        "file_name": "rules.jar",
        "all_rule_index": [
            {"instance_class": "RULE-OBJ-FLOW"},
            {"instance_class": "RULE-DECLARE-DECISIONTABLE"},
            {"instance_class": "RULE-OBJ-WHEN"},
        ],
        "rule_index": [
            {"instance_class": "RULE-OBJ-FLOW"},
            {"instance_class": "RULE-OBJ-WHEN"},
        ],
        "instance_index": [],
        "record_catalog": [],
        "instance_records": [],
        "schema_objects": [],
    }]
    source = tmp_path / "parsed.json"
    target = tmp_path / "analysis.json"
    source.write_text(json.dumps(parsed), encoding="utf-8")
    asyncio.run(analyze_project(source, target))
    result = json.loads(target.read_text(encoding="utf-8"))
    inventory = result["inventory"]

    assert inventory["total_rule_count"] == 3
    assert inventory["all_rule_count"] == 3
    assert inventory["object_rule_count"] == 2
    assert inventory["rule_class_counts"] == {
        "RULE-DECLARE-DECISIONTABLE": 1,
        "RULE-OBJ-FLOW": 1,
        "RULE-OBJ-WHEN": 1,
    }


# ----------------------------------------------------------------------------- manifest / structure / dependencies

APP = {"file_name": "Application.xml", "application_name": "Shop", "description": "d",
       "schema_archive": {"name": "s.sar", "order": "1"}, "rules_archive": {"name": "r.par", "order": "2"}}


def test_manifest_analyzer_takes_the_first_manifest_and_defaults_to_empty():
    assert analyze_manifest([]) == {}
    assert analyze_manifest([{"file_name": "a.xml"}, {"manifest": {}}]) == {}
    assert analyze_manifest([{"manifest": {"Instance-Count": "3"}}, {"manifest": {"Instance-Count": "9"}}]) == {"Instance-Count": "3"}


def test_application_structure_reads_only_application_xml():
    assert analyze_pega_structure([]) == {}
    assert analyze_pega_structure([{"file_name": "Other.xml", "application_name": "x"}]) == {}
    got = analyze_pega_structure([APP])
    assert got["application_name"] == "Shop" and got["rules_archive"] == {"name": "r.par", "order": "2"}


def test_dependencies_list_schema_then_rules_archive():
    assert analyze_dependencies([]) == {"dependencies": []}
    assert analyze_dependencies([APP])["dependencies"] == [APP["schema_archive"], APP["rules_archive"]]
    assert analyze_dependencies([{"file_name": "Application.xml"}]) == {"dependencies": []}


# ----------------------------------------------------------------------------- Pega version

def test_version_is_unknown_without_explicit_evidence_and_never_guessed():
    got = analyze_pega_version([{"file_name": "a.xml", "application_name": "Shop 24.1 release"}, {"file_name": "m", "manifest": {"Created": "2024"}}])
    assert got["status"] == "unknown" and got["detected"] is False and got["version"] is None and got["supported"] is None


def test_version_detected_from_a_manifest_key_and_supported():
    got = analyze_pega_version([{"file_name": "MANIFEST.MF", "manifest": {"Pega-Version": "25.1.0"}}])
    assert got["status"] == "supported" and got["version"] == "25.1.0" and got["major"] == 25 and got["supported"] is True
    assert got["evidence"][0]["confidence"] == "high"


@pytest.mark.parametrize("value,line,major", [("8.8.1", "8.8", 8), ("23.1", "23", 23), ("24.2", "24", 24), ("25.1.0", "25", 25), ("26.1", "26", 26)])
def test_every_listed_line_is_supported_with_its_own_line(value, line, major):
    got = analyze_pega_version([{"file_name": "m", "manifest": {"Pega-Version": value}}])
    assert got["status"] == "supported" and got["supported"] is True and got["line"] == line and got["major"] == major
    assert got["evidence_level"] in ("verified", "not_verified") and got["supported_lines"] == ["8.8", "23", "24", "25", "26"]
    assert "unsupported" not in got["detail"].lower()


@pytest.mark.parametrize("key,value", [("Platform-Version", "8.7.2"), ("Pega-Version", "22.1"), ("Pega-Version", "27.1")])
def test_a_detected_version_outside_the_listed_lines_is_unsupported(key, value):
    got = analyze_pega_version([{"file_name": "m", "manifest": {key: value}}])
    assert got["status"] == "unsupported" and got["supported"] is False and got["line"] is None and got["detected"] is True


def test_8_8_is_taken_from_pega_text_but_never_from_a_bare_number():
    assert analyze_pega_version([{"file_name": "a", "product": "Pega 8.8"}])["line"] == "8.8"
    for noise in ({"application_name": "Shop 8.8 edition"}, {"ruleset_version": "08.08.01"}, {"Pega-Version": "1.8.8"}, {"Pega-Version": "8"}):
        assert analyze_pega_version([{"file_name": "a", **noise}])["status"] == "unknown", noise


def test_pegas_own_release_stamp_belongs_to_the_year_line_it_is_documented_for():
    got = analyze_pega_version([{"file_name": "r", "properties": {"pySavedInPegaVersion": "\"8.24.52\""}}])
    assert got["status"] == "supported" and got["line"] == "24" and got["version"] == "8.24.52"
    for stamp, line in (("8.23.1", "23"), ("8.25.1", "25"), ("8.26.0", "26")):
        got = analyze_pega_version([{"file_name": "r", "properties": {"pySavedInPegaVersion": stamp}}])
        assert got["status"] == "supported" and got["line"] == line and got["version"] == stamp
    got = analyze_pega_version([{"file_name": "r", "properties": {"pySavedInPegaVersion": "8.27.1"}}])
    assert got["status"] == "unsupported" and got["line"] is None


def _stamp(index, value):
    return {"file_name": "r.jar", "record_catalog": [{"properties": {"pySavedInPegaVersion": value}} for _ in range(index)]}


def test_record_stamps_from_before_an_upgrade_are_not_a_conflict_the_newest_listed_line_wins():
    got = analyze_pega_version([_stamp(2, "8.8.1"), _stamp(3, "8.24.5"), _stamp(1, "8.7.3")])
    assert got["status"] == "supported" and got["line"] == "24"


def test_export_level_metadata_wins_over_record_stamps_and_conflicts_among_it_remain():
    parsed = [{"file_name": "m", "manifest": {"Pega-Version": "25.1"}}, _stamp(3, "8.24.5")]
    assert analyze_pega_version(parsed)["line"] == "25"
    two = [{"file_name": "a", "manifest": {"Pega-Version": "25.1"}}, {"file_name": "b", "manifest": {"Pega-Version": "23.2"}}, _stamp(1, "8.24.5")]
    assert analyze_pega_version(two)["status"] == "conflicting"


def test_record_stamps_that_are_all_unlisted_are_still_reported_unsupported():
    assert analyze_pega_version([_stamp(2, "8.7.3")])["status"] == "unsupported"


def test_conflicting_explicit_versions_are_reported_not_resolved():
    got = analyze_pega_version([{"file_name": "a", "manifest": {"Pega-Version": "25.1"}}, {"file_name": "b", "manifest": {"Pega-Version": "23.2"}}])
    assert got["status"] == "conflicting" and got["detected"] is False and got["supported"] is False and got["line"] is None
    got = analyze_pega_version([{"file_name": "a", "manifest": {"Pega-Version": "8.8"}}, {"file_name": "b", "manifest": {"Pega-Version": "24.2"}}])
    assert got["status"] == "conflicting"


def test_two_releases_of_one_line_are_not_a_conflict():
    got = analyze_pega_version([{"file_name": "a", "manifest": {"Pega-Version": "24.1"}}, {"file_name": "b", "manifest": {"Pega-Version": "24.2"}}])
    assert got["status"] == "supported" and got["line"] == "24"


def test_version_found_in_multiline_text_entries():
    got = analyze_pega_version([{"file_name": "j.jar", "text_files": {"META-INF/MANIFEST.MF": "A: b\nPega-Version: 26.1\n"}}])
    assert got["status"] == "supported" and got["major"] == 26


def test_version_analyzer_tolerates_non_dict_items():
    assert analyze_pega_version([None, "x", 3])["status"] == "unknown"


# ----------------------------------------------------------------------------- workflows

def _graph(name, status="decoded_from_evidence", edges=1, nodes=2, **extra):
    return {"flow_name": name, "class_name": "SHOP-WORK", "ruleset": "S:1", "rule_version": "", "instance_key": f"k-{name}",
            "topology_status": {"status": status}, "edges": [{}] * edges, "nodes": [{}] * nodes, **extra}


def _rule(name, rule_type="RULE-OBJ-FLOW"):
    return {"rule_name": name, "rule_type": rule_type, "class_name": "SHOP-WORK", "ruleset": "S:1", "last_updated": "t"}


def test_graph_quality_prefers_decoded_then_more_edges_then_more_nodes():
    assert _graph_quality(_graph("a", "decoded_from_evidence")) > _graph_quality(_graph("a", "partially_decoded", edges=9))
    assert _graph_quality(_graph("a", edges=3)) > _graph_quality(_graph("a", edges=2, nodes=99))
    assert _graph_quality({"topology_status": "weird"}) == (0, 0, 0)
    assert _graph_quality({"topology_status": "decoded_from_evidence"})[0] == 4


def test_dedupe_keeps_the_best_graph_for_the_same_identity():
    weak, strong = _graph("A", "partially_decoded"), _graph("A", "decoded_from_evidence")
    got = _dedupe_graphs([{"flow_graph": weak}, {"flow_graph": strong}])
    assert got == [strong]
    assert len(_dedupe_graphs([{"flow_graph": _graph("A")}, {"flow_graph": _graph("B")}])) == 2


def test_workflow_status_values():
    assert _workflow_status({}) == "not_parsed"
    assert _workflow_status({"topology_status": {"status": "partially_decoded"}}) == "partially_decoded"
    assert _workflow_status({"topology_status": {"topology_unresolved_count": 0}}) == "decoded"
    assert _workflow_status({"topology_status": {"topology_unresolved_count": 2, "resolved_edge_count": 1}}) == "partially_decoded"
    assert _workflow_status({"topology_status": {"topology_unresolved_count": 2}}) == "discovered_only"


def test_analyze_workflows_of_nothing_is_empty_not_an_error():
    got = analyze_workflows([])
    assert got["workflow_inventory"] == [] and got["flow_graphs"] == []
    assert got["workflow_summary"]["rule_count"] == 0


def test_analyze_workflows_groups_rules_by_type_and_flags_system_flows():
    parsed = [{"rule_index": [_rule("ORDER"), _rule("PYSTART"), _rule("Act", "RULE-OBJ-ACTIVITY"), _rule("W", "RULE-OBJ-WHEN"),
                              _rule("S", "RULE-HTML-SECTION"), _rule("H", "RULE-OBJ-HARNESS"), _rule("FA", "RULE-OBJ-FLOWACTION")],
               "instance_records": [{"flow_graph": _graph("ORDER")}, {"flow_graph": None}]}]
    got = analyze_workflows(parsed)
    assert len(got["all_rules"]) == 7 and len(got["workflow_rules"]) == 2
    assert [len(got[k]) for k in ("activities", "when_rules", "sections", "harnesses", "flow_actions")] == [1, 1, 1, 1, 1]
    inv = {i["rule_name"]: i for i in got["workflow_inventory"]}
    assert inv["ORDER"]["parser_status"] == "decoded_from_evidence" and inv["ORDER"]["is_system_flow"] is False
    assert inv["PYSTART"]["is_system_flow"] is True and inv["PYSTART"]["parser_status"] == "not_parsed"
    assert [w["rule_name"] for w in got["business_workflows"]] == ["ORDER"]
    assert [w["rule_name"] for w in got["system_workflows"]] == ["PYSTART"]
    # every inventory rule appears as a flow graph, with a placeholder for the one that did not decode
    names = {g["flow_name"]: g for g in got["flow_graphs"]}
    assert names["PYSTART"]["nodes"] == [] and names["PYSTART"]["topology_status"]["status"] == "not_parsed"
    assert got["workflow_summary"]["decoded_count"] == 1


def test_a_rule_without_its_graph_still_gets_a_placeholder_so_it_is_never_dropped():
    got = analyze_workflows([{"rule_index": [_rule("LONELY")], "instance_records": []}])
    assert [g["flow_name"] for g in got["flow_graphs"]] == ["LONELY"]


# ----------------------------------------------------------------------------- analyze_project (the whole stage)

def _parsed_for_project():
    return [
        APP,
        {"file_name": "MANIFEST.MF", "manifest": {"Instance-Count": "2", "Pega-Version": "25.1"}},
        {"file_name": "r.jar", "rule_index": [_rule("ORDER")], "instance_index": [
            {"instance_key": "RULE-OBJ-FLOW SHOP-WORK ORDER", "instance_class": "RULE-OBJ-FLOW", "category": "rule"},
            {"instance_key": "DATA-X Y", "instance_class": "DATA-X", "category": "data"}],
         "instance_records": [{"flow_graph": _graph("ORDER")}],
         "record_catalog": [{"instance_key": "RULE-OBJ-FLOW SHOP-WORK ORDER", "is_business_rule": True, "rule_kind": "flow", "decoded": True}],
         "schema_objects": [{"name": "T"}], "schema_object_count": 3},
    ]


def test_analyze_project_inventory_counts_and_reconciliation(tmp_path):
    parsed = tmp_path / "parsed.json"
    parsed.write_text(json.dumps(_parsed_for_project()))
    out = tmp_path / "output" / "analysis" / "analysis_results.json"
    asyncio.run(analyze_project(parsed, out))
    inv = json.loads(out.read_text())["inventory"]
    assert inv["total_rule_count"] == 1 and inv["indexed_instance_count"] == 2
    assert inv["archive_instance_count"] == 2 and inv["instance_count_reconciled"] is True and inv["instance_count_delta"] == 0
    assert inv["instance_category_counts"] == {"rule": 1, "data": 1, "other": 0}
    assert inv["business_rule_count"] == 1 and inv["business_rule_kind_counts"] == {"flow": 1}
    assert inv["schema_object_count"] == 3  # the declared count wins over the one table found
    assert inv["total_pega_records"] == 5 and inv["decoded_record_count"] == 1


def test_analyze_project_reports_a_manifest_mismatch_instead_of_hiding_it(tmp_path):
    data = _parsed_for_project()
    data[1]["manifest"]["Instance-Count"] = "10"
    parsed = tmp_path / "p.json"
    parsed.write_text(json.dumps(data))
    out = tmp_path / "o" / "analysis" / "a.json"
    asyncio.run(analyze_project(parsed, out))
    inv = json.loads(out.read_text())["inventory"]
    assert inv["instance_count_reconciled"] is False and inv["instance_count_delta"] == -8


def test_analyze_project_without_a_manifest_count_leaves_reconciliation_unknown(tmp_path):
    parsed = tmp_path / "p.json"
    parsed.write_text(json.dumps([APP]))
    out = tmp_path / "o" / "analysis" / "a.json"
    asyncio.run(analyze_project(parsed, out))
    inv = json.loads(out.read_text())["inventory"]
    assert inv["instance_count_reconciled"] is None and inv["archive_instance_count"] is None


def test_analyze_project_empty_export_and_junk_entries(tmp_path):
    parsed = tmp_path / "p.json"
    out = tmp_path / "o" / "analysis" / "a.json"
    parsed.write_text("[]")
    asyncio.run(analyze_project(parsed, out))
    res = json.loads(out.read_text())
    assert res["inventory"]["indexed_instance_count"] == 0 and res["workflows"]["workflow_inventory"] == []
    assert res["pega_version"]["status"] == "unknown"


def test_analyze_project_requires_the_parsed_file(tmp_path):
    with pytest.raises(FileNotFoundError, match="Parsed results"):
        asyncio.run(analyze_project(tmp_path / "none.json", tmp_path / "o.json"))


def test_analyze_project_is_idempotent(tmp_path):
    parsed = tmp_path / "p.json"
    parsed.write_text(json.dumps(_parsed_for_project()))
    out = tmp_path / "o" / "analysis" / "a.json"
    asyncio.run(analyze_project(parsed, out))
    first = out.read_text()
    asyncio.run(analyze_project(parsed, out))
    assert out.read_text() == first


# ----------------------------------------------------------------------------- normalization

def test_name_normalizer_prefers_explicit_labels():
    n = NameNormalizer()
    got = n.normalize("ASSIGN1", {"display_name": "enter order"})
    assert (got.display_name, got.source, got.confidence) == ("Enter Order", "explicit_evidence", 1.0)
    assert n.normalize("X", {"metadata": {"pyLabel": "api key"}}).display_name == "API Key"
    assert n.normalize("X", {"label": "   "}).source != "explicit_evidence"


@pytest.mark.parametrize("raw,display", [
    ("ApproveOrder", "Approve Order"),
    ("approve_order", "Approve Order"),
    ("Assignment2", "Assignment 2"),
    ("HTTPServer", "HTTP Server"),
    ("get.url-id", "Get URL ID"),
])
def test_name_normalizer_splits_structural_boundaries(raw, display):
    got = NameNormalizer().normalize(raw)
    assert got.display_name == display and got.source == "deterministic" and got.confidence == 0.90


def test_name_normalizer_does_not_invent_splits_for_opaque_uppercase_identifiers():
    got = NameNormalizer().normalize("ORDERFLOW")
    assert (got.display_name, got.source, got.confidence) == ("ORDERFLOW", "raw_identifier", 0.40)
    assert NameNormalizer().normalize(None).display_name == ""
    assert NameNormalizer().normalize("  ").display_name == ""


def test_workflow_normalizer_builds_nodes_edges_and_drops_dangling_edges():
    wf = {"flow_name": "ApproveOrder", "id": "w1", "topology_status": {"status": "decoded_from_evidence"}, "topology": {"source": "explicit"},
          "nodes": [{"id": "n1", "name": "Start", "type": "start"}, {"id": "n2", "name": "ReviewStep", "type": "assignment", "confidence": 0.5}, "junk"],
          "edges": [{"from": "n1", "to": "n2", "condition": {"expression": ".A > 1", "label": "big"}},
                    {"from": "n2", "to": "missing"},
                    {"source": "Start", "target": "ReviewStep", "condition": " yes "}, "junk"]}
    got = WorkflowNormalizer().normalize(wf)
    assert isinstance(got, NormalizedWorkflow)
    assert got.display_name == "Approve Order" and got.topology_status == "decoded_from_evidence" and got.visualizable is True
    assert [n.node_type for n in got.nodes] == ["start", "assignment"]
    assert len(got.edges) == 2  # the dangling one is dropped, the by-name one is resolved to ids
    assert got.edges[0].condition.expression == ".A > 1" and got.edges[1].condition.expression == "yes"
    assert got.confidence == 0.4  # the weakest piece of evidence: "Start" is an opaque identifier (0.40)


def test_workflow_normalizer_empty_workflow_is_not_visualizable_and_has_zero_confidence():
    got = WorkflowNormalizer().normalize({})
    assert got.nodes == [] and got.visualizable is False and got.confidence == 0.0


def test_models_serialize_to_plain_dicts():
    node = NormalizedNode(id="a", raw_name="a", display_name="A")
    edge = NormalizedEdge(source="a", target="b")
    assert node.to_dict()["node_type"] == "step" and edge.to_dict()["condition"] is None
    wf = NormalizedWorkflow(id="w", raw_name="w", display_name="W", nodes=[node], edges=[edge])
    json.dumps(wf.to_dict())
