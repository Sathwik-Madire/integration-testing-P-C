"""The XML catalog: what an agent can read about a decoded export. All data is synthetic and built here."""
from __future__ import annotations

import csv
import json
from pathlib import Path

import xml_catalog

ACTIVITY_KEY = "RULE-OBJ-ACTIVITY WORK-PAYMENT SENDMAIL #20260101T000000.000 GMT"
ACTIVITY_XML = """<?xml version="1.0"?>
<pegaRule class="Rule-Obj-Activity" instanceKey="{key}">
  <pxSiblingCount null="true"/>
  <pzSystemThing>noise</pzSystemThing>
  <pyActivityName>SendMail</pyActivityName>
  <pyLabel></pyLabel>
  <pySteps>
    <page><pyStepsActivityName>Property-Set</pyStepsActivityName><PropertiesName>Param.Email</PropertiesName><PropertiesValue>.EmailId</PropertiesValue></page>
    <page><pyStepsActivityName>Call SendSimpleEmail</pyStepsActivityName><pyStepsCallParams><To>Param.Email</To><Page>D_Customer</Page></pyStepsCallParams></page>
  </pySteps>
</pegaRule>
"""
OPERATOR_KEY = "DATA-ADMIN-OPERATOR-ID jane.doe@example.com"
OPERATOR_XML = '<pegaRule class="Data-Admin-Operator-ID" instanceKey="{key}"><pyUserName>Jane Doe</pyUserName><pyEmail>jane.doe@example.com</pyEmail></pegaRule>'
HISTORY_KEY = "HISTORY-RULE WORK-PAYMENT SOMETHING #20250101T000000.000 GMT"
HISTORY_XML = '<pegaRule class="History-Rule" instanceKey="{key}"><pyNote>old change</pyNote></pegaRule>'


def _export(tmp_path: Path, rows: list[tuple[str, str, str, str]]) -> Path:
    """An output folder with xml/manifest.csv and the XML files. rows: (relative file, class, instanceKey, xml)."""
    output = tmp_path / "output"
    (output / "xml").mkdir(parents=True)
    with open(output / "xml" / "manifest.csv", "w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["file", "status", "reasons", "classification", "class", "instanceKey", "sourceBin", "recordNo", "ruleSet", "ruleSetVersion"])
        for file, kind, key, xml in rows:
            target = output / "xml" / file
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(xml.format(key=key), encoding="utf-8")
            writer.writerow([file, "decoded", "", "other", kind, key, "instances_00000.bin", 0, "HSBCPaym", "01-01-01"])
    return output


def _tree(path: Path) -> dict[str, bytes]:
    return {str(p.relative_to(path)): p.read_bytes() for p in sorted(path.rglob("*")) if p.is_file()}


def _build(tmp_path: Path) -> tuple[Path, dict]:
    output = _export(tmp_path, [
        ("other/Rule-Obj-Activity/a.xml", "Rule-Obj-Activity", ACTIVITY_KEY, ACTIVITY_XML),
        ("other/Data-Admin-Operator-ID/o.xml", "Data-Admin-Operator-ID", OPERATOR_KEY, OPERATOR_XML),
        ("other/History-Rule/h.xml", "History-Rule", HISTORY_KEY, HISTORY_XML),
    ])
    return output, xml_catalog.build_catalog(output)


def test_the_digest_shows_what_the_rule_does_and_leaves_the_system_fields_out(tmp_path):
    output, totals = _build(tmp_path)
    assert totals["records"] == 3 and totals["history"] == 1 and totals["rules"] == 2
    digest = next((output / "catalog" / "rules" / "rule-obj-activity").glob("sendmail-*.md")).read_text(encoding="utf-8")
    assert "- pySteps/page[1]/PropertiesName = Param.Email" in digest
    assert "- pySteps/page[2]/pyStepsCallParams/To = Param.Email" in digest
    assert "pxSiblingCount" not in digest and "pzSystemThing" not in digest and "pyLabel" not in digest  # system, null and empty fields
    assert "## Data pages mentioned\n\nD_Customer" in digest and "Param.Email" in digest
    assert "- Raw XML: xml/other/Rule-Obj-Activity/a.xml" in digest


def test_the_index_and_the_kind_profile_say_what_data_exists(tmp_path):
    output, _ = _build(tmp_path)
    index = (output / "catalog" / "rules-index.tsv").read_text(encoding="utf-8").splitlines()
    assert index[0].split("\t") == ["kind", "name", "applies_to", "ruleset", "fields", "digest", "raw_xml"]
    row = next(line.split("\t") for line in index if "SENDMAIL" in line)
    assert row[0] == "Rule-Obj-Activity" and row[2] == "WORK-PAYMENT" and row[3] == "HSBCPaym 01-01-01"
    profile = (output / "catalog" / "classes" / "rule-obj-activity.md").read_text(encoding="utf-8")
    assert "| pySteps/page/PropertiesName | 1 of 1 | 1 | Param.Email |" in profile
    readme = (output / "catalog" / "README.md").read_text(encoding="utf-8")
    assert "1 are old change history (not rules) and 2 are real records" in readme
    assert "- History-Rule: 1" in readme


def test_people_and_security_records_are_counted_and_never_written(tmp_path):
    output, totals = _build(tmp_path)
    everything = "\n".join(path.read_text(encoding="utf-8") for path in (output / "catalog").rglob("*") if path.is_file())
    assert "jane.doe" not in everything.lower() and "Jane Doe" not in everything
    operators = next(c for c in totals["classes"] if c["class"] == "Data-Admin-Operator-ID")
    assert operators["count"] == 1 and operators["withheld"] is True


def test_the_same_export_always_gives_the_same_files(tmp_path):
    rows = [("other/Rule-Obj-Activity/a.xml", "Rule-Obj-Activity", ACTIVITY_KEY, ACTIVITY_XML)]
    first = _export(tmp_path / "one", rows)
    second = _export(tmp_path / "two", rows)
    xml_catalog.build_catalog(first)
    xml_catalog.build_catalog(second)
    xml_catalog.build_catalog(second)  # building again replaces the folder, it does not add to it
    assert _tree(first / "catalog") == _tree(second / "catalog")
    assert json.loads((first / "catalog" / "catalog.json").read_text(encoding="utf-8"))["schema"] == xml_catalog.SCHEMA


def test_an_unreadable_record_is_reported_not_hidden(tmp_path):
    output = _export(tmp_path, [("other/Rule-Obj-Activity/bad.xml", "Rule-Obj-Activity", ACTIVITY_KEY, "<pegaRule><unclosed>")])
    totals = xml_catalog.build_catalog(output)
    assert totals["rules"] == 0 and any("bad.xml" in item for item in totals["unreadable"])
    assert "bad.xml" in (output / "catalog" / "README.md").read_text(encoding="utf-8")
