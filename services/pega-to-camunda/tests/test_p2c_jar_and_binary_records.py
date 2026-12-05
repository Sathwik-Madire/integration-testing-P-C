"""The rules-archive parser and the binary (PR7d) record decoders, on archives built in code (synth.py)."""
import io
import struct
import time
import zipfile

import pytest

import synth
from parsers import instances_parser as ip
from parsers import jar_parser as jp
from parsers.record_extractor import extract_all_records
from parsers.record_structure import decode_decision_table, decode_items, decode_record


# ----------------------------------------------------------------------------- contents.txt / instance keys

@pytest.mark.parametrize("key,expected", [
    ("RULE-OBJ-FLOW SHOP-WORK ORDER", ("RULE-OBJ-FLOW", "SHOP-WORK", "ORDER", "")),
    ("RULE-OBJ-ACTIVITY SHOP-WORK DO IT #20240101T101010.123 GMT", ("RULE-OBJ-ACTIVITY", "SHOP-WORK", "DO IT", "#20240101T101010.123 GMT")),
    ("RULE-OBJ-CLASS SHOP", ("RULE-OBJ-CLASS", "SHOP", "", "")),
    ("ONLY", ("", "", "", "")),
    ("", ("", "", "", "")),
])
def test_parse_instance_key(key, expected):
    got = jp.parse_instance_key(key)
    assert (got["rule_type"], got["class_name"], got["rule_name"], got["rule_version"]) == expected


def test_contents_index_categories_and_fields():
    text = synth.contents_txt([
        ("RULE-OBJ-FLOW SHOP-WORK A", "Shop:01", "Yes", "a.bin"),
        ("DATA-ADMIN-OPERATOR-ID BOB", "Shop:01", "Yes", "b.bin"),
        ("LINK-FOLDER X", "Shop:01", "No", "c.bin"),
    ])
    items = jp.parse_contents_instances(text)
    assert [i["category"] for i in items] == ["rule", "data", "other"]
    assert [i["is_rule"] for i in items] == [True, False, False]
    assert items[0]["ruleset"] == "Shop:01" and items[0]["storage_file"] == "a.bin" and items[0]["line_number"] == 2
    # only RULE-OBJ-* is a "rule" for the older parsers
    assert [i["instance_key"] for i in jp.parse_contents_file(text)] == ["RULE-OBJ-FLOW SHOP-WORK A"]


def test_contents_index_skips_blank_header_and_short_lines():
    text = "Instance Key * x * y * z * f\n\nRULE-OBJ-FLOW A B * rs\n * rs * a * b * c\n"
    assert jp.parse_contents_instances(text) == []
    assert jp.parse_contents_instances("") == []


def test_contents_index_of_a_large_export_is_fast_and_complete():
    rows = [(f"RULE-OBJ-ACTIVITY SHOP-WORK ACT{i}", "Shop:01", "Yes", f"f{i % 50}.bin") for i in range(20000)]
    text = synth.contents_txt(rows)
    start = time.perf_counter()
    items = jp.parse_contents_instances(text)
    assert len(items) == 20000
    assert time.perf_counter() - start < 10




def test_parse_jar_keeps_all_rule_families_without_changing_workflow_rule_index(tmp_path):
    rows = [
        ("RULE-OBJ-FLOW SHOP-WORK ORDERFLOW", "Shop:01", "Yes", "instances.bin"),
        ("RULE-DECLARE-DECISIONTABLE SHOP-WORK ROUTEDECISION", "Shop:01", "Yes", "instances.bin"),
        ("RULE-OBJ-WHEN SHOP-WORK ISVALID", "Shop:01", "Yes", "instances.bin"),
        ("DATA-ADMIN-OPERATOR-ID BOB", "Shop:01", "Yes", "instances.bin"),
    ]
    jar = tmp_path / "rules.jar"
    with zipfile.ZipFile(jar, "w") as archive:
        archive.writestr("contents.txt", synth.contents_txt(rows))
        archive.writestr("instances.bin", b"")
    got = jp.parse_jar(str(jar))

    assert [r["instance_class"] for r in got["all_rule_index"]] == [
        "RULE-OBJ-FLOW", "RULE-DECLARE-DECISIONTABLE", "RULE-OBJ-WHEN"
    ]
    # Existing workflow consumers still receive only RULE-OBJ-* entries.
    assert [r["instance_class"] for r in got["rule_index"]] == [
        "RULE-OBJ-FLOW", "RULE-OBJ-WHEN"
    ]
    assert len(got["instance_index"]) == 4
    assert [r["instance_class"] for r in got["record_catalog"]] == [
        "RULE-OBJ-FLOW", "RULE-DECLARE-DECISIONTABLE", "RULE-OBJ-WHEN", "DATA-ADMIN-OPERATOR-ID"
    ]


# ----------------------------------------------------------------------------- parse_jar

def test_parse_jar_of_a_flow_decodes_nodes_edges_and_catalogs(tmp_path):
    jar = tmp_path / "rules.par.jar"
    jar.write_bytes(synth.rule_archive([("RULE-OBJ-FLOW", "SHOP-WORK", "ORDERFLOW", synth.flow_strings("ORDERFLOW", "SHOP-WORK"))]))
    got = jp.parse_jar(str(jar))
    assert got["errors"] == []
    assert len(got["rule_index"]) == 1 and len(got["instance_records"]) == 1
    graph = got["instance_records"][0]["flow_graph"]
    assert graph["flow_name"] == "ORDERFLOW" and graph["class_name"] == "SHOP-WORK"
    ids = [n["id"] for n in graph["nodes"]]
    assert ids == ["__START__", "Assignment1", "Decision1", "__END__"]
    assert [(e["from"], e["to"]) for e in graph["edges"]] == [("__START__", "Assignment1"), ("Assignment1", "Decision1"), ("Decision1", "__END__")]
    assert all(e["verified"] and e["evidence_type"] == "structured_task_block" for e in graph["edges"])
    assert graph["topology_status"]["status"] == "decoded_from_evidence"
    cat = got["record_catalog"][0]
    assert cat["rule_kind"] == "flow" and cat["is_business_rule"] and cat["decoded"]


def test_parse_jar_catalogs_nested_archives_and_collects_text_files(tmp_path):
    jar = tmp_path / "x.jar"
    jar.write_bytes(synth.rule_archive([], extra={"inner/data.par": b"PK-not-opened", "notes.txt": b"hello", "cfg.json": b'{"a": 1}', "bad.json": b"{oops"}))
    got = jp.parse_jar(str(jar))
    assert got["nested_archives"] == [{"name": "inner/data.par", "size": 13}]
    assert got["text_files"]["notes.txt"] == "hello"
    assert got["text_files"]["cfg.json"] == {"a": 1}
    assert got["text_files"]["bad.json"] == "{oops"  # unparsable JSON stays text
    assert got["errors"] == [] and got["instance_records"] == []


def test_parse_jar_reads_schema_objects_and_the_declared_count(tmp_path):
    xml = ('<schema databaseName="PegaDATA"><table name="PC_WORK"><column name="a"/><column name="b"/></table>'
           '<table name="PC_DATA"><column name="x"/></table></schema>')
    jar = tmp_path / "schema.sar.jar"
    jar.write_bytes(synth.rule_archive([], extra={"META-INF/MANIFEST.MF": b"SchemaObjectCount: 2\n", "schema/tables.xml": xml.encode()}))
    got = jp.parse_jar(str(jar))
    assert got["schema_object_count"] == 2
    assert [(o["name"], o["column_count"], o["database"]) for o in got["schema_objects"]] == [("PC_WORK", 2, "PegaDATA"), ("PC_DATA", 1, "PegaDATA")]


@pytest.mark.parametrize("payload", [b"", b"not a zip at all", b"PK\x03\x04truncated"])
def test_parse_jar_reports_corrupt_archives_without_raising(tmp_path, payload):
    jar = tmp_path / "bad.jar"
    jar.write_bytes(payload)
    got = jp.parse_jar(str(jar))
    assert got["errors"] and got["errors"][0]["archive"] == "bad.jar"
    assert got["instance_records"] == [] and got["rule_index"] == []


def test_parse_jar_missing_file_is_an_error_entry(tmp_path):
    assert jp.parse_jar(str(tmp_path / "gone.jar"))["errors"]


def test_parse_jar_empty_archive_has_empty_results(tmp_path):
    buffer = io.BytesIO()
    zipfile.ZipFile(buffer, "w").close()
    jar = tmp_path / "empty.jar"
    jar.write_bytes(buffer.getvalue())
    got = jp.parse_jar(str(jar))
    assert got["errors"] == [] and got["rule_index"] == [] and got["text_files"] == {}


def test_a_rule_whose_binary_record_is_missing_is_reported_unresolved(tmp_path):
    files = {"rules/contents.txt": synth.contents_txt([("RULE-OBJ-FLOW SHOP-WORK GHOST", "Shop:01", "Yes", "instances1.bin")]).encode(),
             "rules/instances1.bin": synth.pr7d_record(["pxInsName", "OTHER!THING", "pyRuleName", "THING"])}
    jar = tmp_path / "x.jar"
    with zipfile.ZipFile(jar, "w") as z:
        for k, v in files.items():
            z.writestr(k, v)
    got = jp.parse_jar(str(jar))
    rec = got["instance_records"][0]
    assert rec["error"] == "Current rule record could not be resolved." and rec["flow_graph"] is None
    assert got["record_catalog"][0]["decoded"] is False


def test_a_single_rule_lookup_refuses_a_tie_between_equally_good_records():
    strings = synth.flow_strings("DUP", "SHOP-WORK")
    index = ip.build_record_index(synth.pr7d_record(strings) + synth.pr7d_record(strings))
    rule = {"rule_type": "RULE-OBJ-FLOW", "class_name": "SHOP-WORK", "rule_name": "DUP"}
    assert len(index) == 2
    assert ip.resolve_rule_record(index, rule) is None


def test_rules_share_no_record_when_resolved_together():
    a, b = synth.flow_strings("ONEFLOW", "SHOP-WORK"), synth.flow_strings("TWOFLOW", "SHOP-WORK")
    content = synth.pr7d_record(b) + synth.pr7d_record(a)
    rules = [{"rule_type": "RULE-OBJ-FLOW", "class_name": "SHOP-WORK", "rule_name": n, "instance_key": n, "storage_file": "s.bin"} for n in ("ONEFLOW", "TWOFLOW")]
    got = ip.parse_instances_binary(content, rules)
    assert [g["flow_graph"]["flow_name"] for g in got] == ["ONEFLOW", "TWOFLOW"]
    assert got[0]["record_offset"] != got[1]["record_offset"]


def test_history_rule_records_are_never_taken_as_the_rule(tmp_path):
    hist = synth.pr7d_record(["pxObjClass", "History-Rule", "pxInsName", "SHOP-WORK!ORDERFLOW", "pyRuleName", "ORDERFLOW"])
    rule = {"rule_type": "RULE-OBJ-FLOW", "class_name": "SHOP-WORK", "rule_name": "ORDERFLOW", "instance_key": "k", "storage_file": "s.bin"}
    assert ip.parse_instances_binary(hist, [rule])[0]["error"]


def test_system_flows_are_marked_and_have_no_nodes():
    content = synth.pr7d_record(synth.flow_strings("PYSTARTCASE", "SHOP-WORK"))
    rule = {"rule_type": "RULE-OBJ-FLOW", "class_name": "SHOP-WORK", "rule_name": "PYSTARTCASE", "instance_key": "k", "storage_file": "s.bin"}
    graph = ip.parse_instances_binary(content, [rule])[0]["flow_graph"]
    assert graph["is_system_flow"] is True and graph["nodes"] == []
    assert graph["topology_status"]["status"] == "system_flow_discovered"


# ----------------------------------------------------------------------------- PR7d low level

def test_record_sections_reads_the_header_and_sections():
    rec = synth.pr7d_record(["abc", "defg"])
    parsed = ip.parse_record_sections(rec, 0)
    assert parsed["record_size"] == len(rec) and list(parsed["sections"]) == ["P"]
    assert ip.extract_utf16_strings(parsed["sections"]["P"]) == ["abc", "defg"]


@pytest.mark.parametrize("mutate,message", [
    (lambda r: r[:6], "Invalid record offset"),
    (lambda r: r[:4] + b"XXXX" + r[8:], "magic"),
    (lambda r: struct.pack(">I", len(r) + 100) + r[4:], "size"),
    (lambda r: struct.pack(">I", 0) + r[4:], "size"),
])
def test_record_sections_refuses_damaged_records(mutate, message):
    with pytest.raises(ValueError, match=message):
        ip.parse_record_sections(mutate(synth.pr7d_record(["abc"])), 0)


def test_record_sections_refuses_negative_offset():
    with pytest.raises(ValueError):
        ip.parse_record_sections(synth.pr7d_record(["abc"]), -1)


def test_record_index_skips_garbage_and_finds_every_record():
    a, b = synth.pr7d_record(["pxInsName", "A!ONE"]), synth.pr7d_record(["pxInsName", "A!TWO"])
    content = b"junk" + a + b"\x00\x01\x02" + b + b"PR7d"  # trailing bare magic with no record
    index = ip.build_record_index(content)
    assert [r["metadata"]["pxInsName"] for r in index] == ["A!ONE", "A!TWO"]


def test_record_index_of_random_noise_is_empty():
    assert ip.build_record_index(bytes(range(256)) * 50) == []
    assert ip.build_record_index(b"") == []


def test_extract_properties_takes_the_value_after_the_name_and_skips_control_text():
    strings = ["pyLabel", "@Z:junk", "My label", "pyFlowAction", "Submit", "pyFlowAction", "Reject", "pyUnknown", "x"]
    props = ip.extract_properties(strings)
    assert props["pyLabel"] == "My label"
    assert props["pyFlowAction"] == ["Submit", "Reject"]
    assert "pyUnknown" not in props


def test_decision_table_rows_hit_policy_and_default():
    table = decode_decision_table(synth.decision_table_blob([(">100", "High"), ("<=100", "Low"), (None, "Zero")], evaluate_all="Yes"))
    assert table["alignment"] == "exact" and table["row_count"] == 3
    assert table["hit_policy"] == "evaluate_all_rows" and table["default_result"] == "Unknown"
    assert table["columns"] == [{"expression": ".Total", "label": "Total"}]
    assert [r["result"] for r in table["rows"]] == ["High", "Low", "Zero"]
    assert table["rows"][2]["conditions"] == [[]]  # an empty cell means "any"


def test_decision_table_hit_policy_unknown_when_not_stated():
    table = decode_decision_table(synth.decision_table_blob([("1", "a"), ("2", "b")], evaluate_all=None))
    assert table["alignment"] == "exact" and table["hit_policy"] is None


def test_decision_table_without_lists_is_not_provable_and_says_why():
    table = decode_decision_table(synth.pr7d_record(["pyProperty", ".Total"]))
    assert table["alignment"] == "not_provable" and table["rows"] == [] and table["reason"]


@pytest.mark.parametrize("blob", [b"", b"\x00" * 64, bytes(range(256))])
def test_decision_table_of_noise_never_raises(blob):
    assert decode_decision_table(blob)["alignment"] == "not_provable"


def test_decode_items_finds_strings_and_arrays():
    t = synth.TableBuilder()
    t.string("pyCondition").string("x").array(["x"])
    items = decode_items(bytes(t.buf))
    assert [i.kind for i in items] == ["s", "s", "a"] and items[1].text == "x"
    assert decode_record(bytes(t.buf)).shift is not None


def test_record_catalog_marks_decision_tables_and_attaches_structure(tmp_path):
    jar = tmp_path / "r.jar"
    jar.write_bytes(synth.rule_archive([("RULE-DECLARE-DECISIONTABLE", "SHOP-WORK", "PRICING",
                                         synth.decision_table_blob([(">100", "High")], key=synth.PRICING_KEY))]))
    got = jp.parse_jar(str(jar))
    rec = got["record_catalog"][0]
    assert rec["rule_kind"] == "decision_table" and rec["is_business_rule"] and rec["decoded"]
    assert rec["structure"]["alignment"] == "exact"


def test_extract_all_records_with_no_instances_or_no_matching_record():
    assert extract_all_records(b"", []) == []
    out = extract_all_records(synth.pr7d_record(["pxInsName", "X!Y"]), [{"instance_key": "RULE-OBJ-FLOW A MISSING", "rule_type": "RULE-OBJ-FLOW",
                                                                        "instance_class": "RULE-OBJ-FLOW", "rule_name": "MISSING", "class_name": "A"}])
    assert out[0]["decoded"] is False and out[0]["record_offset"] is None


def test_unsupported_rule_types_are_catalogued_but_not_business_rules(tmp_path):
    jar = tmp_path / "r.jar"
    jar.write_bytes(synth.rule_archive([("RULE-OBJ-CLASS", "SHOP", "", ["pxInsName", "SHOP", "pzInsKey", "RULE-OBJ-CLASS SHOP"])]))
    rec = jp.parse_jar(str(jar))["record_catalog"][0]
    assert rec["rule_kind"] is None and rec["is_business_rule"] is False


def test_flow_with_connector_condition_keeps_the_condition():
    strings = synth.flow_strings("COND", "SHOP-WORK")
    strings = strings[:-6] + ["Embed-Rule-Obj-Flow-FromTasks", "pyFromTaskName", "Decision1", "pyToTasks", "Assignment9", "pyID", "Transition3",
                              "pyTaskStatusOrWhen", "When", "pyTaskWhen", "IsBig"]
    content = synth.pr7d_record(strings)
    rule = {"rule_type": "RULE-OBJ-FLOW", "class_name": "SHOP-WORK", "rule_name": "COND", "instance_key": "k", "storage_file": "s.bin"}
    graph = ip.parse_instances_binary(content, [rule])[0]["flow_graph"]
    edge = next(e for e in graph["edges"] if e["from"] == "Decision1")
    assert edge["to"] == "Assignment9"
    assert edge["condition"]["type"] == "When" and edge["condition"]["when"] == "IsBig"


def test_parse_jar_catalogs_every_archive_entry(tmp_path):
    jar = tmp_path / "entries.jar"
    with zipfile.ZipFile(jar, "w") as archive:
        archive.writestr("META-INF/contents.txt", synth.contents_txt([
            ("RULE-OBJ-FLOW SHOP-WORK FLOW1", "Shop:01", "Yes", "instances.bin"),
        ]))
        archive.writestr("instances.bin", b"")
        archive.writestr("assets/readme.md", "not parsed as a rule")
        archive.writestr("nested.jar", b"not-a-real-nested-archive")
    got = jp.parse_jar(str(jar))
    assert {item["name"] for item in got["archive_entries"]} == {
        "META-INF/contents.txt", "instances.bin", "assets/readme.md", "nested.jar"
    }
    assert next(x for x in got["archive_entries"] if x["name"] == "assets/readme.md")["classification"] == "unclassified_asset"
    assert next(x for x in got["archive_entries"] if x["name"] == "nested.jar")["classification"] == "nested_archive"
