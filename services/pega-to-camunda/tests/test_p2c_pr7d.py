"""The structural PR7d decoder, the Java value reader and the XML export with its decode report.

Records come from the independent encoder in synth.py (written from the documented layout, not from the decoder).
"""
import io
import json
import zipfile
from pathlib import Path

import pytest

import synth
from parsers import java_serial, pr7d
from parsers.record_extractor import extract_all_records
from parsers.rule_xml_export import export_rule_xml

KEY = "RULE-OBJ-CLASS SHOP-WORK"
EMPTY_MAP = synth.java_empty_hashmap()


def one(record: bytes, name: str = "instances_00000.bin"):
    return pr7d.decode_bin(synth.pr7d_bin([record]), name)


def tree(props, **kw):
    bd = one(synth.structural_record(KEY, "Rule-Obj-Class", props, **kw))
    assert bd.ok and not bd.failures, (bd.framing_error, bd.failures)
    return bd.records[0]


def node(rec, name):
    return next(n for n in rec.root if n[1] == name)


# ------------------------------------------------------------------------------------------------ structure
def test_a_record_round_trips_through_the_encoder_and_decoder():
    rec = tree([("pyLabel", "s", "Hello"), ("pyNothing", "s", None), ("pyBlank", "s", "EMPTY"), ("pyIds", "l", ["a", None, "b"]),
                ("pyPage", "g", [("pyInner", "s", "x")]),
                ("pyRows", "L", [[("pyN", "s", "1")], [("pyN", "s", "2")]])])
    assert rec.cls == "Rule-Obj-Class" and rec.key == KEY and rec.warnings == []
    t = pr7d.to_tree(rec.root)
    assert t["pyLabel"] == "Hello" and "pyNothing" not in t and t["pyBlank"] == ""
    assert t["pyIds"] == ["a", None, "b"] and t["pyPage"] == {"pyInner": "x"}
    assert t["pyRows"] == [{"pyN": "1"}, {"pyN": "2"}]
    assert pr7d.assess(rec) == ("decoded", [])


def test_flatten_keeps_record_level_values_first_and_reports_embedded_classes():
    rec = tree([("pyLabel", "s", "top"), ("pyPage", "g", [("pyLabel", "s", "nested"), ("pxObjClass", "s", "Embed-Thing")])])
    props, embeds = pr7d.flatten(rec)
    assert props["pyLabel"] == ["top", "nested"] and embeds == ["Embed-Thing"]


def test_unreferenced_strings_are_kept_as_orphans():
    rec = one(synth.structural_record(KEY, "Rule-Obj-Class", extra_strings=["leftover"])).records[0]
    assert rec.orphans == ["leftover"]


# ------------------------------------------------------------------------------------------------ java values
def test_the_java_reader_decodes_the_empty_hashmap_pega_stores_as_validationmap():
    assert java_serial.decode(EMPTY_MAP) == {"@class": "java.util.HashMap", "entries": []}


@pytest.mark.parametrize("data", [b"", b"\xac\xed\x00\x05", b"\xac\xed\x00\x05\x73", EMPTY_MAP[:-3], EMPTY_MAP + b"\x00\x01", b"\xac\xed\x00\x05\x99"])
def test_the_java_reader_rejects_anything_it_cannot_read_completely(data):
    with pytest.raises(java_serial.JavaSerialError):
        java_serial.decode(data)


def test_a_java_value_is_decoded_and_the_record_is_fully_decoded():
    rec = tree([("ValidationMap", "s", ("blob", EMPTY_MAP))])
    blob = node(rec, "ValidationMap")[3]
    assert isinstance(blob, pr7d.JavaBlob) and blob.decoded["@class"] == "java.util.HashMap"
    assert pr7d.assess(rec) == ("decoded", [])
    assert pr7d.to_tree(rec.root)["ValidationMap"] == {"@java": blob.decoded}


def test_a_binary_value_that_is_not_java_stays_raw_and_the_record_is_partial():
    rec = tree([("pyBlob", "s", ("blob", b"\x01\x02\x03\x04\x05\x06\x07"))])
    status, reasons = pr7d.assess(rec)
    assert status == "partial" and "kept raw" in reasons[0]


# ------------------------------------------------------------------------------------------------ value lists with slack
def test_words_after_the_declared_count_are_kept_as_slack_not_as_items():
    rec = tree([("pyRoles", "l", ("slack", ["A:1", "A:2"], ["A:3", 0x47A4]))])
    value = node(rec, "pyRoles")[3]
    assert list(value) == ["A:1", "A:2"] and value.slack == ["A:3", 0x47A4]
    assert pr7d.flatten(rec)[0]["pyRoles"] == ["A:1", "A:2"]
    assert pr7d.assess(rec)[0] == "decoded" and rec.orphans == []


# ------------------------------------------------------------------------------------------------ version tolerance
def test_layout_variants_are_kept_and_reported_not_fatal():
    rec = tree([("pyOdd", "Q", "value"), ("pyLabel", "s", "x")], flag=16)
    assert node(rec, "pyOdd")[3] == "value" and rec.p_flag == 16
    status, reasons = pr7d.assess(rec)
    assert status == "partial" and any("type-mode" in r for r in reasons)


def test_one_bad_record_fails_alone_and_the_rest_still_decode():
    good = synth.structural_record(KEY, "Rule-Obj-Class")
    bad = bytearray(synth.structural_record("RULE-OBJ-CLASS BAD", "Rule-Obj-Class"))
    bad[4:8] = b"XXXX"                                   # break the record magic
    bd = pr7d.decode_bin(synth.pr7d_bin([good, bytes(bad), good]), "instances_00000.bin")
    assert len(bd.records) == 2 and len(bd.failures) == 1 and bd.failures[0]["record"] == 1 and "magic" in bd.failures[0]["error"]


@pytest.mark.parametrize("data", [b"", b"\x00" * 7, b"\x00\x00\x00\x01rest", b"\x00\x00\x00\x00\x00\x00\xff\xffjunk"])
def test_a_file_with_unusable_framing_is_reported_never_raised(data):
    bd = pr7d.decode_bin(data, "instances_00000.bin")
    assert bd.framing_error and not bd.ok


def test_the_layout_fingerprint_summarises_the_variants_seen():
    bd = one(synth.structural_record(KEY, "Rule-Obj-Class", [("v", "s", ("blob", EMPTY_MAP)), ("r", "l", ("slack", ["a"], ["b"]))]))
    fp = bd.fingerprint()
    assert fp["records"] == 1 and fp["section_sets"] == {"HLMPS": 1} and fp["binary_values"]["java_decoded"] == 1
    assert fp["binary_values"]["lists_with_slack"] == 1 and fp["framing_error"] is None


# ------------------------------------------------------------------------------------------------ catalog
def _instance(key, storage="instances_00000.bin"):
    cls = key.partition(" ")[0]
    return {"instance_key": key, "instance_class": cls, "rule_type": cls, "category": "rule", "storage_file": storage}


def test_instances_are_paired_with_records_by_exact_key_and_status_is_reported():
    content = synth.pr7d_bin([synth.structural_record(KEY, "Rule-Obj-Class", [("pyLabel", "s", "L")])])
    out = extract_all_records(content, [_instance(KEY), _instance("RULE-OBJ-CLASS SHOP-WORK MISSING")])
    assert out[0]["decode_status"] == "decoded" and out[0]["decoder"] == "pr7d" and out[0]["properties"]["pyLabel"] == "L"
    assert out[1]["decode_status"] == "not_decoded" and out[1]["decoded"] is False and "no record with this key" in out[1]["decode_reasons"][0]


def test_an_unreadable_binary_file_makes_every_instance_not_decoded_with_the_reason():
    out = extract_all_records(b"not a pr7d file at all", [_instance(KEY)])
    assert out[0]["decode_status"] == "not_decoded" and "cannot be read" in out[0]["decode_reasons"][0]


# ------------------------------------------------------------------------------------------------ XML export
def _export_dir(tmp_path: Path, records: list[bytes], listed: list[str]) -> Path:
    src = tmp_path / "src"
    src.mkdir()
    rows = [(k, "Shop:01-01-01", "Yes", "instances_00000.bin") for k in listed]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("META-INF/contents.txt", synth.contents_txt(rows))
        z.writestr("instances_00000.bin", synth.pr7d_bin(records))
    (src / "Shop_010101_20250101T000000_GMT_rules.jar").write_bytes(buf.getvalue())
    return src


def test_every_record_is_written_as_xml_and_the_report_counts_decoded_partial_and_not_decoded(tmp_path):
    records = [
        synth.structural_record("RULE-OBJ-CLASS A", "Rule-Obj-Class", [("pyLabel", "s", "a & <b>")]),
        synth.structural_record("RULE-OBJ-CLASS B", "Rule-Obj-Class", [("pyBlob", "s", ("blob", b"\x01\x02\x03\x04\x05\x06\x07"))]),
        synth.structural_record("RULE-DECLARE-DECISIONTABLE T", "Rule-Declare-DecisionTable"),
    ]
    src = _export_dir(tmp_path, records, ["RULE-OBJ-CLASS A", "RULE-OBJ-CLASS B", "RULE-DECLARE-DECISIONTABLE T", "RULE-OBJ-CLASS GONE"])
    report = export_rule_xml(src, tmp_path / "xml")
    s = report["summary"]
    assert (s["instances_listed"], s["decoded"], s["partial"], s["not_decoded"], s["xml_files_written"]) == (4, 2, 1, 1, 3)
    assert (tmp_path / "xml" / "decision_tables").is_dir() and (tmp_path / "xml" / "other" / "Rule-Obj-Class").is_dir()
    gone = next(r for r in report["records"] if r["instanceKey"] == "RULE-OBJ-CLASS GONE")
    assert gone["status"] == "not_decoded" and gone["file"] == "" and "no record" in gone["reasons"][0]
    md = (tmp_path / "xml" / "decode_report.md").read_text(encoding="utf-8")
    assert "Not decoded: **1**" in md and "Partially decoded: **1**" in md
    assert json.loads((tmp_path / "xml" / "decode_report.json").read_text(encoding="utf-8"))["summary"]["partial"] == 1
    assert (tmp_path / "xml" / "manifest.csv").read_text(encoding="utf-8").count("\n") == 5


def test_binary_values_no_property_references_are_written_to_the_xml_not_dropped(tmp_path):
    """Regression for pega_zip_parser.py, which counted these and wrote nothing, while its own check still passed."""
    enc = synth._Enc()
    enc.blob(EMPTY_MAP)                                         # a binary entry in the string table that no property references
    rec = enc.record([("pxObjClass", "s", "Rule-Obj-Class"), ("pzInsKey", "s", KEY)])
    assert len(one(rec).records[0].orphan_binary) == 1
    report = export_rule_xml(_export_dir(tmp_path, [rec], [KEY]), tmp_path / "xml")
    assert report["summary"]["decoded"] == 1 and report["summary"]["partial"] == 0
    xml = next((tmp_path / "xml" / "other").rglob("*.xml")).read_text(encoding="utf-8")
    assert "<orphanBlobs" in xml and 'encoding="java-serialized"' in xml and '<map class="java.util.HashMap"/>' in xml


def test_slack_and_java_values_are_written_and_round_trip(tmp_path):
    rec = synth.structural_record(KEY, "Rule-Obj-Class", [("pyRoles", "l", ("slack", ["A:1"], ["A:2", 0x47A4])), ("ValidationMap", "s", ("blob", EMPTY_MAP))])
    report = export_rule_xml(_export_dir(tmp_path, [rec], [KEY]), tmp_path / "xml")
    assert report["summary"]["decoded"] == 1                    # a record whose XML did not read back identically would be partial
    xml = next((tmp_path / "xml" / "other").rglob("*.xml")).read_text(encoding="utf-8")
    assert "<slack" in xml and "<word>0x47a4</word>" in xml and "<item>A:2</item>" in xml


def test_a_second_export_replaces_the_first_and_never_touches_other_folders(tmp_path):
    src = _export_dir(tmp_path, [synth.structural_record(KEY, "Rule-Obj-Class")], [KEY])
    export_rule_xml(src, tmp_path / "xml")
    stray = tmp_path / "keep.txt"
    stray.write_text("x")
    again = export_rule_xml(src, tmp_path / "xml")
    assert again["summary"]["decoded"] == 1 and stray.exists() and len(list((tmp_path / "xml" / "other").rglob("*.xml"))) == 1


# ----------------------------------------------------------------------------- PEGA-03: list section amplification

def _l_section(offs, lists_bytes: bytes, total=None):
    import struct
    body = struct.pack(">II", 0, len(offs)) + b"".join(struct.pack(">I", o) for o in offs) + lists_bytes
    total = len(body) if total is None else total
    return struct.pack(">I", total) + body[4:]


def _read_lists(section: bytes):
    rec = object.__new__(pr7d.Record)
    rec._read_lists(section, 0)
    return rec.lists


def test_list_section_with_shared_offsets_decodes_each_list_once():
    import struct
    k = 5000
    lst = struct.pack(">I", k) + b"".join(struct.pack(">I", i) for i in range(k))
    n = 2000  # 2000 offsets all naming the same 5000-entry list: 10 million ints if copied
    lists = _read_lists(_l_section([0] * n, lst))
    assert len(lists) == n and len(lists[0]) == k
    assert all(x is lists[0] for x in lists)


def test_list_section_declaring_more_than_it_holds_is_refused_before_allocation():
    import struct
    with pytest.raises(pr7d.Pr7dError):  # a table of 2**28 entries in a 12-byte section
        _read_lists(struct.pack(">III", 12, 1 << 28, 0))
    lst = struct.pack(">I", 1 << 28)  # a list that claims 268 million entries in a 4-byte tail
    with pytest.raises(pr7d.Pr7dError):
        _read_lists(_l_section([0], lst))


def test_a_regular_list_section_still_decodes():
    import struct
    lst = struct.pack(">I", 2) + struct.pack(">II", 7, 9)
    assert _read_lists(_l_section([0], lst)) == [[7, 9]]
