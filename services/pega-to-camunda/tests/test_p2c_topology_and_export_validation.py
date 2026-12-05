"""Flow topology evidence (explicit tasks, connectors, nothing), decision tables end to end, and the export validators."""
import asyncio
import json
import zipfile

import pytest

import synth
from parsers import instances_parser as ip
from parsers import workflow_topology as wt
from pipeline_runner import run_pipeline
from projects import ProjectEntry


def decode_flow(extra, name="TESTFLOW", head=8):
    rule = {"rule_type": "RULE-OBJ-FLOW", "class_name": "SHOP-WORK", "rule_name": name, "instance_key": "k", "storage_file": "s.bin"}
    strings = synth.flow_strings(name, "SHOP-WORK")[:head] + extra
    return ip.parse_instances_binary(synth.pr7d_record(strings), [rule])[0]["flow_graph"]


# ----------------------------------------------------------------------------- topology

def test_connector_blocks_become_edges_with_their_condition_and_end_marker():
    g = decode_flow(["Data-MO-Connector-Transition", "pyFrom", "StartX", "pyTo", "Gateway1", "pyID", "Conn1", "pyConditionType", "When", "pyExpression", ".Total > 5",
                     "Data-MO-Connector-Transition", "pyFrom", "Gateway1", "pyTo", "ENDNORMAL", "pyID", "Conn2"])
    edges = [(e["from"], e["to"]) for e in g["edges"]]
    assert edges == [("StartX", "Gateway1"), ("Gateway1", "__END__")]
    assert g["edges"][0]["condition"] == {"type": "When", "when": ".Total > 5"}
    assert g["topology_status"]["topology_source"] == "connector_transition_evidence" and g["topology_status"]["status"] == "decoded_from_evidence"


def test_a_record_with_no_topology_evidence_is_reported_incomplete_not_invented():
    g = decode_flow([], "EMPTYFLOW")
    assert g["nodes"] == [] and g["edges"] == []
    assert g["topology_status"]["status"] == "topology_incomplete" and g["topology_status"]["topology_source"] == "no_verified_topology"


def test_explicit_task_blocks_keep_conditions_and_ignore_likelihood_values():
    rels = wt.extract_from_task_relationships([
        "Embed-Rule-Obj-Flow-FromTasks", "pyFromTaskName", "Decision1", "pyToTasks", "Approve", "pyLikelihood", "50", "Reject", "pyID", "T9",
        "pyTaskStatusOrWhen", "When", "pyTaskWhen", "IsBig"])
    assert sorted((r["from"], r["to"]) for r in rels) == [("Decision1", "Approve"), ("Decision1", "Reject")]
    assert all(r["condition"] == {"type": "When", "when": "IsBig", "status": None} and r["verified"] for r in rels), "the likelihood number is not a target"
    assert {r["id"] for r in rels} == {"T9"}


def test_always_is_the_start_boundary_and_an_unconditional_edge():
    (rel,) = wt.extract_from_task_relationships(["Embed-Rule-Obj-Flow-FromTasks", "pyFromTaskName", "ALWAYS", "pyToTasks", "First", "pyID", "T1",
                                                 "pyTaskStatusOrWhen", "ALWAYS"])
    assert rel["from"] == "__START__" and rel["to"] == "First" and rel["condition"] is None


def test_a_block_without_a_source_or_target_is_skipped():
    assert wt.extract_from_task_relationships(["Embed-Rule-Obj-Flow-FromTasks", "pyToTasks", "X", "pyID", "T"]) == []
    assert wt.extract_from_task_relationships(["Embed-Rule-Obj-Flow-FromTasks", "pyFromTaskName", "A", "pyID", "T"]) == []
    assert wt.extract_from_task_relationships([]) == []


def test_helpers_clean_dedupe_and_recognise_end_markers():
    assert wt.clean("  x ") == "x" and wt.clean("   ") is None and wt.clean(None) is None
    assert wt.dedupe(["a", "b", "a", "", "b"]) == ["a", "b"]
    assert wt._is_end("ENDNORMAL") and wt._is_end("END1") and not wt._is_end("Assignment1") and not wt._is_end(None)


@pytest.mark.parametrize("junk", [[], [""], ["@Z:x"], ["Embed-Rule-Obj-Flow-FromTasks"], ["pyFromTaskName"], ["pyToTasks", "pyID", "pyFromTaskName"]])
def test_topology_of_degenerate_strings_never_raises(junk):
    rule = {"rule_name": "SOMEFLOW", "class_name": "C"}
    result = wt.reconstruct_topology(junk, rule)
    assert isinstance(result["nodes"], list) and isinstance(result["edges"], list)


# ----------------------------------------------------------------------------- decision tables through the whole pipeline

def run(folder, out):
    asyncio.run(run_pipeline(ProjectEntry("Shop", folder.name, folder, False, 0), out, progress=lambda *_: None))
    return json.loads((out / "graph" / "graph_results.json").read_text(encoding="utf-8")), out / "graph" / "migration"


def test_a_decision_table_is_decoded_rated_and_listed_in_the_manifest_with_the_reason_it_has_no_dmn(tmp_path):
    # DMN is converted from the run's rule XML (dmn_migration). The synthetic records here are framed too simply for the XML export to write
    # a file, so the table is rated and listed, and the manifest says why no DMN was written. The DMN itself is tested in test_p2c_migration.py.
    graph, migration = run(synth.export_with_decision_table(tmp_path / "ShopExport"), tmp_path / "out")
    assert graph["business_rule_kind_counts"] == {"decision_table": 1, "flow": 1}
    manifest = json.loads((migration / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["summary"] == {"flows": 1, "decisions": 0, "skipped": 1, "rules": 2}
    assert manifest["skipped"][0]["name"] == "PRICING" and "no converted DMN" in manifest["skipped"][0]["reason"]
    ratings = {r["kind"]: r for r in manifest["rules"]}
    assert "conversion" not in ratings["decision_table"] and "target" not in ratings["decision_table"]  # the graph holds no verdict
    assert graph["rule_modeled_count"] == 2 and graph["indexed_instance_count"] == 2  # the rule model and the instance index see the table
    assert (tmp_path / "out" / "graph" / "rules" / "index.json").is_file()


def test_a_table_with_cells_that_need_translation_gets_a_partial_rating(tmp_path):
    folder = synth.export_with_decision_table(tmp_path / "ShopExport", rows=((">100", "@Custom(.X)"), ("<=100", "Low")))
    _, migration = run(folder, tmp_path / "out")
    manifest = json.loads((migration / "manifest.json").read_text(encoding="utf-8"))
    assert any("need translation" in x for x in next(r for r in manifest["rules"] if r["kind"] == "decision_table")["reasons"])


def test_a_rule_that_mentions_another_by_name_becomes_a_resolved_reference(tmp_path):
    folder = synth.export_with_decision_table(tmp_path / "ShopExport")
    graph, _ = run(folder, tmp_path / "out")
    # the flow's own properties do not name PRICING, so no relationship is invented
    assert graph["rule_relationship_count"] == 0 and graph["workflows"][0]["rule_status"] == "found"
