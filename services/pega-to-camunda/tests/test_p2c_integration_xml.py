"""integration_migration reads the pipeline's rule XML (not the zip): reader rules, run() layout, status and failure handling.

Everything is built from literals: a small ``xml`` folder in the layout of ``parsers.rule_xml_export`` (manifest.csv + one XML
file per record under other/<class>/).
"""
from __future__ import annotations

import base64
import csv
import json
import xml.sax.saxutils as sx
from pathlib import Path

import pytest

import integration_migration as im
from integration_migration import inventory, xml_reader

DAILY = {"pyRuleName": "DAILYJOB", "pyMode": "Daily", "pyRecurringFrequency": "Daily", "pyActivityName": "RunIt",
         "pyBaseClass": "Org-App-Work", "pyIsEnabled": "true", "pyApplicableTo": "One associated node",
         "pyNodeTypesText": "BackgroundProcessing",
         "pyRecurrencePattern": {"pyDayFrequency": "Daily-EveryNDays", "pyDailyInterval": "1", "pyStartTime": "063000",
                                 "pyUseTimeZone": "Asia/Kolkata", "pxObjClass": "Embed-Data-Event-Schedule-Pattern"}}
REST = {"pyClassName": "Org-Int-Cust", "pyEndpointURL": "https://api.example.com/customers/{id}", "pyServiceName": "GetCustomer",
        "pyAuthenticationProfile": "CustBasic", "pyUseAuthentication": "true", "pyResponseTimeout": "1500",
        "pyClientSecret": "s3cret-value", "pyOwnerEmail": "jane.doe@example.com"}
ROLE = {"pyRoleName": "App:Admin"}


def _scalar(name, value, typ="sTN"):
    return f'<{name} pegaType="@Z:{typ}:">{sx.escape(value)}</{name}>'


def to_xml(props: dict, pad="  ") -> list[str]:
    """Properties -> the pipeline's XML elements (the inverse of xml_reader.element_to_json)."""
    out = []
    for name, v in props.items():
        if isinstance(v, str):
            out.append(pad + _scalar(name, v))
        elif isinstance(v, list) and v and isinstance(v[0], dict):
            out.append(f'{pad}<{name} pegaType="@Z:L*NEmbed-X:">')
            for i, page in enumerate(v, 1):
                out.append(f'{pad}  <page index="{i}">')
                out.extend(to_xml(page, pad + "    "))
                out.append(f"{pad}  </page>")
            out.append(f"{pad}</{name}>")
        elif isinstance(v, list):
            out.append(f'{pad}<{name} pegaType="@Z:lTN:">')
            out.extend(f"{pad}  <item>{sx.escape(i)}</item>" for i in v)
            out.append(f"{pad}</{name}>")
        else:
            out.append(f'{pad}<{name} pegaType="@Z:S*NEmbed-X:">')
            out.extend(to_xml(v, pad + "  "))
            out.append(f"{pad}</{name}>")
    return out


def make_xml_dir(root: Path, records, *, extra_rows=()) -> Path:
    """records: (class, instance key, ruleset, properties, extra root-level xml lines, decodeStatus)."""
    xml = root / "xml"
    rows = []
    for n, (cls, key, ruleset, props, extra, status) in enumerate(records):
        rel = f"other/{cls}/instances_00000_{n:05d}_{n}.xml"
        (xml / rel).parent.mkdir(parents=True, exist_ok=True)
        body = ['<?xml version="1.0" encoding="UTF-8"?>',
                f'<pegaRule class="{cls}" instanceKey="{key}" sourceBin="instances_00000.bin" recordNo="{n}" '
                f'ruleSet="{ruleset}" ruleSetVersion="01-01-01" decodeStatus="{status}">',
                *to_xml(props), *extra, "</pegaRule>"]
        (xml / rel).write_text("\n".join(body), encoding="utf-8")
        rows.append({"file": rel, "status": status, "reasons": "layout variant" if status == "partial" else "", "classification": "other",
                     "class": cls, "instanceKey": key, "sourceBin": "instances_00000.bin", "recordNo": str(n), "ruleSet": ruleset,
                     "ruleSetVersion": "01-01-01"})
    rows.extend(extra_rows)
    with (xml / "manifest.csv").open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["file", "status", "reasons", "classification", "class", "instanceKey", "sourceBin",
                                          "recordNo", "ruleSet", "ruleSetVersion"])
        w.writeheader()
        w.writerows(rows)
    return xml


GROUP_EXTRA = ['  <pyUserRoles pegaType="@Z:lTN:">', "    <item>App:Users</item>", "    <item>App:Admin</item>",
               '    <slack note="stored after the declared item count: allocated but unused capacity">',
               "      <item>App:Api</item>", "    </slack>", "  </pyUserRoles>"]


def records():
    return [
        ("Rule-Async-JobScheduler", "RULE-ASYNC-JOBSCHEDULER DAILYJOB #20260101T000000.000 GMT", "App", DAILY, [], "decoded"),
        ("Rule-Connect-REST", "RULE-CONNECT-REST ORG-INT-CUST GETCUSTOMER #20260101T000000.000 GMT", "App", REST, [], "decoded"),
        ("Rule-Access-Role-Name", "RULE-ACCESS-ROLE-NAME APP:ADMIN", "App", ROLE, [], "decoded"),
        ("Data-Admin-Operator-AccessGroup", "DATA-ADMIN-OPERATOR-ACCESSGROUP APP:USERS", "App",
         {"pyAccessGroup": "App:Users", "pyPortal": "Portal"}, GROUP_EXTRA, "decoded"),
        ("History-Rule", "HISTORY-RULE RULE-CONNECT-REST X", "App", {"pyRuleName": "ignored"}, [], "decoded"),
        ("Rule-Obj-Flow", "RULE-OBJ-FLOW ORG-WORK FLOW #20260101T000000.000 GMT", "App", {"pyLabel": "not an integration"}, [], "decoded"),
        ("Rule-Application", "RULE-APPLICATION APP 01.01.01", "App",
         {"pyLabel": "My App", "pyRuleSet": "App", "pyRuleSetList": ["App:01-01", "AppInt:01-01"]}, [], "decoded"),
    ]


@pytest.fixture
def xml_dir(tmp_path):
    return make_xml_dir(tmp_path, records())


# ------------------------------------------------------------------ reader rules
def _el(text):
    import xml.etree.ElementTree as ET
    return ET.fromstring(text)


def test_reader_is_the_inverse_of_the_xml_writer_for_ordinary_values():
    page = {"pyA": "1", "pyList": ["x", "y"], "pyPages": [{"pyB": "2"}, {"pyB": "3"}], "pyEmbedded": {"pyC": "4"}}
    root = _el("<pegaRule>" + "\n".join(to_xml(page)) + "</pegaRule>")
    assert xml_reader.element_to_json(root) == page


def test_reader_drops_system_properties_nulls_and_empties_and_keeps_pxObjClass():
    root = _el('<pegaRule><pxCreateOpName pegaType="@Z:sTY:">me</pxCreateOpName><pzInsKey pegaType="@Z:sIY:">K</pzInsKey>'
               '<pxObjClass pegaType="@Z:s?N:">Rule-X</pxObjClass><pyGone pegaType="@Z:sTN:" null="true"/>'
               '<pyBlank pegaType="@Z:sTN:" empty="true"/><pyEmptyText pegaType="@Z:sTN:"></pyEmptyText>'
               '<pyEmptyList pegaType="@Z:lTN:"><item null="true"/></pyEmptyList><pyKeep pegaType="@Z:sTN:">v</pyKeep>'
               '<pegaPageRef>Some-Page</pegaPageRef><orphanStrings><s>x</s></orphanStrings></pegaRule>')
    assert xml_reader.element_to_json(root) == {"pxObjClass": "Rule-X", "pyKeep": "v", "pegaPageRef": "Some-Page"}
    assert "pxCreateOpName" in xml_reader.element_to_json(root, keep_system=True)


def test_reader_redacts_secrets_but_not_benign_names_and_masks_emails_on_request():
    root = _el('<r><pyClientSecret pegaType="@Z:sTN:">hunter2</pyClientSecret><pyTokenEndpointURL pegaType="@Z:sTN:">https://t</pyTokenEndpointURL>'
               '<pyMail pegaType="@Z:sTN:">jane.doe@example.com</pyMail></r>')
    plain = xml_reader.element_to_json(root)
    assert plain["pyClientSecret"] == "***REDACTED***" and plain["pyTokenEndpointURL"] == "https://t"
    assert plain["pyMail"] == "jane.doe@example.com"
    assert xml_reader.element_to_json(root, mask=True)["pyMail"] == "j***@example.com"


def test_reader_keeps_the_first_of_a_duplicate_property_name():
    root = _el('<r><pyA pegaType="@Z:sTN:">first</pyA><pyA pegaType="@Z:sTN:">second</pyA></r>')
    assert xml_reader.element_to_json(root) == {"pyA": "first"}


def test_reader_slack_items_become_the_count_mismatch_shape_and_nothing_is_lost():
    root = _el("<r>" + "\n".join(GROUP_EXTRA) + "</r>")
    assert xml_reader.element_to_json(root) == {"pyUserRoles": {
        "_array_count_mismatch": True, "stored_count": 2, "entries": ["App:Users", "App:Admin", "App:Api"]}}
    word = _el('<r><pyL pegaType="@Z:lTN:"><item>a</item><slack><word>0xff</word></slack></pyL></r>')
    assert xml_reader.element_to_json(word) == {"pyL": ["a"]}  # not a string array: the declared items only


def test_reader_blobs_are_summarised_not_copied():
    raw = b"\xac\xed\x00\x05binary"
    root = _el(f'<r><pyBlob pegaType="@Z:sTN:" encoding="base64">{base64.b64encode(raw).decode()}</pyBlob></r>')
    v = xml_reader.element_to_json(root)["pyBlob"]
    assert v["_binary_bytes"] == len(raw) and len(v["_sha256_prefix"]) == 16


def test_prop_elements_carry_their_name_and_utf16_hex_text_is_decoded():
    root = _el('<r><prop name="py.Odd Name" pegaType="@Z:sTN:">v</prop><pyH pegaType="@Z:sTN:" encoding="utf16be-hex">0041</pyH></r>')
    assert xml_reader.element_to_json(root) == {"py.Odd Name": "v", "pyH": "A"}


# ------------------------------------------------------------------ run()
def test_run_writes_the_documented_layout_and_reads_the_xml(tmp_path, xml_dir):
    out = tmp_path / "integrations"
    r = im.run(xml_dir, out)
    assert r["status"] in ("ok", "review") and r["exit_code"] == {"ok": 0, "review": 2}[r["status"]]
    json.dumps(r)  # serializable
    for rel in ("parsed/integration-extract.json", "parsed/details.json", "parsed/parse-report.json", "parsed/specs/schedulers.json",
                "parsed/specs/connectors.json", "parsed/specs/services.json", "parsed/specs/access.json", "inventory.json",
                "mapped/c8-8.10/connectors.bpmn", "mapped/c8-8.10/connector-mapping.json", "mapped/c8-8.9/connector-mapping.json",
                "mapped/c7/c7-connector-mapping.json", "mapped/jobs-c8/jobscheduler-mapping.json", "converted/schedulers-c8.json",
                "converted/connectors-c8.json", "converted/connectors-c7.json", "converted/access-c8.json", "converted/access-c7.json",
                "plan/c8/migration-plan.json", "plan/c7/MIGRATION_PLAN.md", "run-summary.json"):
        assert (out / rel).is_file() and rel in r["files"], rel
    assert sorted(r["files"]) == r["files"] and all((out / f).is_file() for f in r["files"])
    cats = json.loads((out / "parsed/integration-extract.json").read_text(encoding="utf-8"))["categories"]
    assert sorted(cats) == ["access_groups", "access_roles", "connectors", "job_schedulers"]  # flow + history ignored
    assert cats["job_schedulers"][0]["properties"] == DAILY
    props = cats["connectors"][0]["properties"]
    assert props["pyClientSecret"] == "***REDACTED***" and props["pyOwnerEmail"] == "jane.doe@example.com"
    assert cats["job_schedulers"][0]["summary"]["start_time"] == "06:30"
    roles = cats["access_groups"][0]["properties"]["pyUserRoles"]
    assert roles["entries"] == ["App:Users", "App:Admin", "App:Api"]
    spec = json.loads((out / "parsed/specs/access.json").read_text(encoding="utf-8"))
    assert "App:Api" in json.dumps(spec)
    assert r["summary"]["per_category"] == {"access_groups": 1, "access_roles": 1, "connectors": 1, "job_schedulers": 1}
    assert json.loads((out / "run-summary.json").read_text(encoding="utf-8"))["status"] == r["status"]
    assert "***REDACTED***" in (out / "parsed/integration-extract.json").read_text(encoding="utf-8")
    assert "s3cret" not in "".join(p.read_text(encoding="utf-8", errors="replace") for p in out.rglob("*") if p.is_file() and p.suffix in (".json", ".bpmn", ".md"))


def test_run_is_deterministic(tmp_path, xml_dir):
    a, b = tmp_path / "a", tmp_path / "b"
    im.run(xml_dir, a)
    im.run(xml_dir, b)
    names = sorted(p.relative_to(a).as_posix() for p in a.rglob("*") if p.is_file())
    assert names == sorted(p.relative_to(b).as_posix() for p in b.rglob("*") if p.is_file())
    assert all((a / n).read_bytes() == (b / n).read_bytes() for n in names)


def test_application_scope_comes_from_the_application_record(tmp_path):
    recs = records() + [("Rule-Async-JobScheduler", "RULE-ASYNC-JOBSCHEDULER OTHERAPP #20260101T000000.000 GMT", "Elsewhere",
                         {**DAILY, "pyRuleName": "OTHERAPP"}, [], "decoded")]
    out = tmp_path / "o"
    im.run(make_xml_dir(tmp_path, recs), out)
    cats = json.loads((out / "parsed/integration-extract.json").read_text(encoding="utf-8"))
    assert cats["scope_rulesets"] == ["App", "AppInt"]
    assert [i["name"] for i in cats["categories"]["job_schedulers"]] == ["DAILYJOB"]


def test_camunda_targets_limit_what_is_written(tmp_path, xml_dir):
    out = tmp_path / "c7only"
    r = im.run(xml_dir, out, camunda_targets=["c7"])
    assert (out / "mapped/c7").is_dir() and not (out / "mapped/c8-8.10").exists() and not (out / "mapped/jobs-c8").exists()
    assert not any(f.startswith(("mapped/c8", "plan/c8")) for f in r["files"])
    out = tmp_path / "c89"
    im.run(xml_dir, out, camunda_targets=["8.9"])
    assert (out / "mapped/c8-8.9").is_dir() and not (out / "mapped/c8-8.10").exists() and not (out / "mapped/c7").exists()


def test_mask_emails_masks_the_outputs(tmp_path, xml_dir):
    out = tmp_path / "m"
    im.run(xml_dir, out, mask_emails=True)
    text = (out / "parsed/integration-extract.json").read_text(encoding="utf-8")
    assert "jane.doe@example.com" not in text and "j***@example.com" in text


def test_unresolved_fields_make_the_status_review_and_are_listed(tmp_path):
    rec = [("Rule-Connect-REST", "RULE-CONNECT-REST ORG-INT-NOURL X #20260101T000000.000 GMT", "App", {"pyClassName": "Org-Int-NoUrl"}, [], "decoded")]
    r = im.run(make_xml_dir(tmp_path, rec), tmp_path / "o")
    assert r["status"] == "review" and r["exit_code"] == 2
    assert any(i["kind"] == "unresolved" and "endpoint URL not in the rule" in i["reason"] for i in r["issues"])


def test_nothing_to_convert_is_empty_not_an_error(tmp_path):
    rec = [("Rule-Obj-Flow", "RULE-OBJ-FLOW A B", "App", {"pyLabel": "x"}, [], "decoded")]
    r = im.run(make_xml_dir(tmp_path, rec), tmp_path / "o")
    assert r["status"] == "empty" and r["exit_code"] == 3 and "inventory.json" in r["files"]
    assert not (tmp_path / "o" / "mapped").exists()


def test_bad_input_is_an_error_result_never_an_exception(tmp_path):
    r = im.run(tmp_path / "missing", tmp_path / "o")
    assert r["status"] == "error" and r["exit_code"] == 1 and r["issues"][0]["severity"] == "error"
    (tmp_path / "empty").mkdir()
    assert im.run(tmp_path / "empty", tmp_path / "o")["status"] == "error"


def test_undecoded_unreadable_and_partial_records_become_issues(tmp_path):
    recs = records() + [("Rule-Connect-REST", "RULE-CONNECT-REST PARTIAL X", "App", REST, [], "partial")]
    extra = [{"file": "other/Rule-Connect-REST/missing.xml", "status": "decoded", "reasons": "", "classification": "other",
              "class": "Rule-Connect-REST", "instanceKey": "RULE-CONNECT-REST GONE X", "sourceBin": "instances_00000.bin", "recordNo": "98",
              "ruleSet": "App", "ruleSetVersion": ""},
             {"file": "", "status": "not_decoded", "reasons": "bad header", "classification": "other", "class": "",
              "instanceKey": "", "sourceBin": "instances_00001.bin", "recordNo": "99", "ruleSet": "", "ruleSetVersion": ""}]
    out = tmp_path / "o"
    r = im.run(make_xml_dir(tmp_path, recs, extra_rows=extra), out)
    kinds = {(i["severity"], i["kind"]) for i in r["issues"]}
    assert ("error", "decode") in kinds and ("warning", "decode") in kinds and r["status"] == "error"
    report = json.loads((out / "parsed/parse-report.json").read_text(encoding="utf-8"))
    assert report["totals"]["failed"] == 2 and len(report["failures"]) == 2
    assert any("partially decoded" in w for w in report["warnings"])


def test_inventory_comes_from_the_manifest_and_the_application_record(xml_dir):
    inv = inventory.build_inventory(xml_dir)
    assert inv["skipped"] == {"HISTORY-*": 1} and len(inv["instances"]) == 6
    job = next(i for i in inv["instances"] if i["class"] == "RULE-ASYNC-JOBSCHEDULER")
    assert job == {"class": "RULE-ASYNC-JOBSCHEDULER", "name": "DAILYJOB", "ruleset": "App", "version": "01-01-01", "availability": "",
                   "updated": "", "owning_file": "instances_00000.bin", "rule_timestamp": "20260101T000000.000 GMT", "kind": "rule"}
    assert inv["applications"][0]["ruleset_list"] == ["App:01-01", "AppInt:01-01"] and inv["applications"][0]["label"] == "My App"


def test_the_exports_own_ruleset_index_wins_when_the_source_folder_is_there(tmp_path, xml_dir):
    import zipfile
    src = tmp_path / "source"
    src.mkdir()
    with zipfile.ZipFile(src / "x_rules.jar", "w") as z:
        z.writestr("META-INF/contents.txt", "Key*Ruleset*Avail*Updated*Bin\nRULE-ASYNC-JOBSCHEDULER DAILYJOB #20260101T000000.000 GMT*Other:02-02*Yes*Fri*instances_00000.bin\n")
    inv = inventory.build_inventory(xml_dir, source_dir=str(src))
    job = next(i for i in inv["instances"] if i["class"] == "RULE-ASYNC-JOBSCHEDULER")
    assert (job["ruleset"], job["version"], job["availability"], job["updated"]) == ("Other", "02-02", "Yes", "Fri")


def test_cli_exit_code_and_missing_input(tmp_path, xml_dir):
    from integration_migration.__main__ import main
    assert main([str(xml_dir), str(tmp_path / "o"), "--camunda", "c7"]) in (0, 2)
    assert main([str(tmp_path / "nope"), str(tmp_path / "o2")]) == 1


def test_bpmn_output_does_not_depend_on_the_process_wide_namespace_registry(tmp_path, xml_dir):
    """migration.bpmn_export re-registers the BPMN namespace as the default namespace; our BPMN must still be well formed."""
    import xml.etree.ElementTree as ET
    ET.register_namespace("", "http://www.omg.org/spec/BPMN/20100524/MODEL")
    ET.register_namespace("", "https://www.omg.org/spec/DMN/20191111/MODEL/")
    out = tmp_path / "o"
    im.run(xml_dir, out)
    bpmns = sorted(out.rglob("*.bpmn"))
    assert len(bpmns) >= 4
    for p in bpmns:
        root = ET.fromstring(p.read_text(encoding="utf-8").split("\n", 1)[1])
        assert root.tag == "{http://www.omg.org/spec/BPMN/20100524/MODEL}definitions", p
        assert "ns0:" not in p.read_text(encoding="utf-8")
