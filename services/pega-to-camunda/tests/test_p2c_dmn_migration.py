"""dmn_migration: Pega decision tables / trees -> Camunda 7 and 8 DMN (single rule converters, package run, CLI, real exports)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

import dmn_fixtures as F
from skill_packages import HOME
from dmn_migration import run, table, tree
from dmn_migration.common import DMN_NS, validate_dmn
from dmn_migration.runner import application_rulesets

REPO = Path(__file__).resolve().parents[1]
C7, C8 = "camunda7", "camunda8"


def write(tmp_path: Path, name: str, rule: dict, fmt: str = "pagedata") -> Path:
    path = tmp_path / name
    path.write_text(F.pagedata(rule) if fmt == "pagedata" else F.pega_rule(rule), encoding="utf-8")
    return path


def convert(module, src: Path, target: str, tmp_path: Path, **opts):
    out = tmp_path / f"{src.stem}.{target}.dmn"
    args = module.default_args(target, rule_xml=str(src), output=str(out), **opts)
    report, code = module.convert(args, target)
    return report, code, out


def root_of(path: Path) -> ET.Element:
    return ET.parse(path).getroot()


def q(tag: str) -> str:
    return "{%s}%s" % (DMN_NS, tag)


# ------------------------------------------------------------------ decision tables
@pytest.mark.parametrize("fmt", ["pagedata", "pegarule"])
@pytest.mark.parametrize("target", [C7, C8])
def test_table_converts_in_both_xml_formats(tmp_path, fmt, target):
    report, code, out = convert(table, write(tmp_path, "t.xml", F.table(), fmt), target, tmp_path)
    assert code == 0 and report["status"] == "ok" and report["hitPolicy"] == "FIRST"
    assert report["rules"] == 3 and report["inputs"] == ["Amount"]
    root = root_of(out)
    assert root.tag == q("definitions")
    assert validate_dmn(str(out), target) == []
    assert [e.get("hitPolicy") for e in root.iter(q("decisionTable"))] == ["FIRST"]


def test_both_xml_formats_give_the_same_dmn(tmp_path):
    a = convert(table, write(tmp_path, "a.xml", F.table(), "pagedata"), C8, tmp_path)[2].read_bytes()
    b = convert(table, write(tmp_path, "b.xml", F.table(), "pegarule"), C8, tmp_path)[2].read_bytes()
    assert a.replace(b"a.xml", b"") == b.replace(b"b.xml", b"")


def test_camunda7_and_camunda8_differ_where_the_docs_say(tmp_path):
    src = write(tmp_path, "t.xml", F.table())
    r7, _, o7 = convert(table, src, C7, tmp_path)
    r8, _, o8 = convert(table, src, C8, tmp_path)
    d7, d8 = root_of(o7), root_of(o8)
    ns = "{http://camunda.org/schema/modeler/1.0}"
    assert (d7.get(ns + "executionPlatform"), d8.get(ns + "executionPlatform")) == ("Camunda Platform", "Camunda Cloud")
    assert next(d7.iter(q("decision"))).get("{http://camunda.org/schema/1.0/dmn}historyTimeToLive") == "180"
    assert next(d8.iter(q("decision"))).get("{http://camunda.org/schema/1.0/dmn}historyTimeToLive") is None
    type7 = next(d7.iter(q("inputExpression"))).get("typeRef")
    type8 = next(d8.iter(q("inputExpression"))).get("typeRef")
    assert (type7, type8) == ("double", "number")          # Camunda 7 has no `number` type
    assert r7["target"] == C7 and r8["target"] == C8


def test_camunda7_history_ttl_can_be_omitted_and_is_reported(tmp_path):
    report, code, out = convert(table, write(tmp_path, "t.xml", F.table()), C7, tmp_path, history_ttl="none")
    assert code == 0 and "historyTimeToLive" not in out.read_text(encoding="utf-8")
    assert any("historyTimeToLive" in n for n in report["notes"])


def test_range_or_default_property_sets_and_evaluate_all(tmp_path):
    cases = {"range": F.table_with_range(), "or": F.table_with_or_rows(), "defsets": F.table_default_and_sets(), "evalall": F.table_evaluate_all()}
    for name, rule in cases.items():
        for target in (C7, C8):
            report, code, out = convert(table, write(tmp_path, f"{name}.xml", rule), target, tmp_path)
            assert code == 0, (name, target, report)
            assert validate_dmn(str(out), target) == []
    r, _, _ = convert(table, write(tmp_path, "eval.xml", F.table_evaluate_all()), C8, tmp_path)
    assert r["hitPolicy"] == "RULE ORDER"
    r, _, out = convert(table, write(tmp_path, "def.xml", F.table_default_and_sets()), C8, tmp_path)
    assert r["rules"] == 3 and r["outputs"] == ["Discount", "Approved"]          # two rows + Otherwise; result and property set
    r, _, _ = convert(table, write(tmp_path, "or.xml", F.table_with_or_rows()), C8, tmp_path)
    assert any("OR conditions" in n for n in r["notes"])


def test_hit_policy_and_aggregation_overrides(tmp_path):
    src = write(tmp_path, "t.xml", F.table())
    report, code, out = convert(table, src, C8, tmp_path, hit_policy="COLLECT", aggregation="SUM")
    assert code == 0 and next(root_of(out).iter(q("decisionTable"))).get("aggregation") == "SUM"
    report, code, _ = convert(table, src, C8, tmp_path, hit_policy="BOGUS")
    assert code == 1 and "not supported" in report["error"]
    report, code, _ = convert(table, src, C8, tmp_path, aggregation="SUM")
    assert code == 1 and "COLLECT" in report["error"]


def test_no_input_data_leaves_out_the_drd_input_nodes(tmp_path):
    src = write(tmp_path, "t.xml", F.table())
    with_data = convert(table, src, C8, tmp_path)[2].read_text(encoding="utf-8")
    without = convert(table, src, C8, tmp_path, no_input_data=True)[2].read_text(encoding="utf-8")
    assert "<inputData" in with_data and "<inputData" not in without


def test_stub_table_has_nothing_to_convert(tmp_path):
    report, code, out = convert(table, write(tmp_path, "s.xml", F.table_stub()), C8, tmp_path)
    assert (code, report["status"]) == (3, "empty") and not out.exists()


def test_review_needed_writes_nothing_until_allowed(tmp_path):
    src = write(tmp_path, "c.xml", F.table_call())
    report, code, out = convert(table, src, C8, tmp_path)
    assert (code, report["status"]) == (2, "needs_review") and not out.exists()
    assert any("Call OtherTable" in r["problem"] for r in report["review"])
    report, code, out = convert(table, src, C8, tmp_path, allow_review=True)
    assert code == 2 and report["status"] == "needs_review" and out.is_file()          # exit code stays 2 so nobody mistakes it for clean
    assert validate_dmn(str(out), C8) == []


def test_invalid_input_is_exit_1(tmp_path):
    bad_column, code, _ = convert(table, write(tmp_path, "b.xml", F.table_bad_column()), C8, tmp_path)
    assert code == 1 and "no property" in bad_column["error"]
    wrong_class, code, _ = convert(table, write(tmp_path, "w.xml", F.tree()), C8, tmp_path)
    assert code == 1 and "expected Rule-Declare-DecisionTable" in wrong_class["error"]
    broken = tmp_path / "x.xml"
    broken.write_text("<pegaRule><oops></pegaRule>", encoding="utf-8")
    report, code, _ = convert(table, broken, C8, tmp_path)
    assert code == 1 and "parse error" in report["error"]
    junk = tmp_path / "j.xml"
    junk.write_text("not xml at all", encoding="utf-8")
    assert convert(table, junk, C8, tmp_path)[1] == 1


# ------------------------------------------------------------------ decision trees
@pytest.mark.parametrize("target", [C7, C8])
def test_tree_is_flattened_top_down_with_first(tmp_path, target):
    report, code, out = convert(tree, write(tmp_path, "tr.xml", F.tree(), "pegarule"), target, tmp_path)
    assert code == 0 and report["hitPolicy"] == "FIRST"
    assert report["rules"] == 4                      # Gold; Silver+Active; Silver+Otherwise; default
    assert validate_dmn(str(out), target) == []
    assert len(list(root_of(out).iter(q("rule")))) == 4


def test_tree_empty_error_review_and_limits(tmp_path):
    assert convert(tree, write(tmp_path, "e.xml", F.tree_empty()), C8, tmp_path)[1] == 3
    report, code, _ = convert(tree, write(tmp_path, "b.xml", F.tree_bad_action()), C8, tmp_path)
    assert code == 1 and "TELEPORT" in report["error"]
    report, code, _ = convert(tree, write(tmp_path, "m.xml", F.tree()), C8, tmp_path, max_rules=1)
    assert code == 1 and "more than 1 rules" in report["error"]
    report, code, out = convert(tree, write(tmp_path, "c.xml", F.tree_call()), C8, tmp_path)
    assert code == 2 and not out.exists()
    report, code, out = convert(tree, write(tmp_path, "c2.xml", F.tree_call()), C8, tmp_path, allow_review=True)
    assert code == 2 and out.is_file()
    report, code, out = convert(tree, write(tmp_path, "n.xml", F.tree()), C8, tmp_path, output_name="seg")
    assert code == 0 and report["outputs"][0] == "seg"


# ------------------------------------------------------------------ package run over an xml folder
def make_xml_dir(tmp_path: Path, rulesets=("Demo",), extra: dict | None = None) -> Path:
    xml = tmp_path / "xml"
    (xml / "decision_tables").mkdir(parents=True)
    (xml / "decision_trees").mkdir()
    (xml / "other" / "Rule-Application").mkdir(parents=True)
    (xml / "other" / "Rule-Application" / "app.xml").write_text(F.application_record(["Demo", "DemoInt"]), encoding="utf-8")
    files = {"decision_tables/t_ok.xml": (F.table(), "Demo"), "decision_tables/t_call.xml": (F.table_call(), "Demo"),
             "decision_tables/t_stub.xml": (F.table_stub(), "Demo"), "decision_tables/t_bad.xml": (F.table_bad_column(), "Demo"),
             "decision_tables/t_platform.xml": (F.table(), "Pega-ProcessEngine"), "decision_trees/tree_ok.xml": (F.tree(), "Demo")}
    for rel, (rule, ruleset) in files.items():
        key = f"RULE-DECLARE-DECISIONTABLE DEMO {rel.split('/')[1][:-4].upper()} #20260101T000000.000 GMT"
        (xml / rel).write_text(F.pega_rule(rule, key, ruleset), encoding="utf-8")
    return xml


def test_run_converts_the_application_rules_and_reports_everything(tmp_path):
    xml = make_xml_dir(tmp_path)
    result = run(xml, tmp_path / "out", camunda="both")
    json.dumps(result)                                                   # JSON-serialisable
    s = result["summary"]
    assert (s["tables"], s["trees"], s["skipped_scope"]) == (4, 1, 1)    # the Pega-ProcessEngine table is out of scope
    assert (s["converted"], s["needs_review"], s["errors"], s["empty"]) == (4, 2, 2, 2)   # per version: ok table + ok tree
    assert result["status"] == "error" and result["exit_code"] == 1
    assert sorted(i["severity"] for i in result["issues"]) == ["error"] * 2 + ["info"] * 2 + ["review"] * 2
    for rel in result["files"]:
        assert (tmp_path / "out" / rel).is_file(), rel
    dmns = [f for f in result["files"] if f.endswith(".dmn")]
    assert len(dmns) == 6                                                # ok table + ok tree + review table, per version; review rules are written
    for rel in dmns:
        assert validate_dmn(str(tmp_path / "out" / rel), rel.split("/")[0]) == [], rel
    assert (tmp_path / "out" / "dmn_report.json").is_file()
    assert not any(i["rule"].endswith("T_PLATFORM #20260101T000000.000 GMT") for i in result["issues"])


def test_run_single_version_and_review_policy(tmp_path):
    xml = make_xml_dir(tmp_path)
    r7 = run(xml, tmp_path / "o7", camunda="7")
    assert r7["summary"]["targets"] == [C7] and all(f.split("/")[0] in ("camunda7", "reports", "dmn_report.json") for f in r7["files"])
    strict = run(xml, tmp_path / "strict", camunda="8", allow_review=False)
    assert len([f for f in strict["files"] if f.endswith(".dmn")]) == 2              # review rules are not written
    with pytest.raises(ValueError):
        run(xml, tmp_path / "bad", camunda="9")


def test_run_scope_follows_the_application_record(tmp_path):
    xml = make_xml_dir(tmp_path)
    assert application_rulesets(xml) == {"Demo", "DemoInt"}
    (xml / "other" / "Rule-Application" / "app.xml").unlink()
    assert application_rulesets(xml) is None
    result = run(xml, tmp_path / "all", camunda="8")                     # no application record: everything is converted
    assert result["summary"]["skipped_scope"] == 0 and result["summary"]["tables"] == 5
    assert result["summary"]["scope_rulesets"] == "all"


def test_run_is_deterministic_and_handles_empty_input(tmp_path):
    xml = make_xml_dir(tmp_path)
    run(xml, tmp_path / "a")
    run(xml, tmp_path / "b")
    names_a = sorted(p.relative_to(tmp_path / "a").as_posix() for p in (tmp_path / "a").rglob("*") if p.is_file())
    names_b = sorted(p.relative_to(tmp_path / "b").as_posix() for p in (tmp_path / "b").rglob("*") if p.is_file())
    assert names_a == names_b
    for rel in names_a:
        assert (tmp_path / "a" / rel).read_bytes() == (tmp_path / "b" / rel).read_bytes(), rel
    empty = tmp_path / "emptyxml"
    empty.mkdir()
    result = run(empty, tmp_path / "e")
    assert (result["status"], result["exit_code"], result["files"]) == ("empty", 3, ["dmn_report.json"])


def test_run_survives_an_unexpected_failure_in_one_rule(tmp_path, monkeypatch):
    xml = make_xml_dir(tmp_path)
    original = table.Converter.convert

    def boom(self):
        if self.rule.get("pyRuleName") == "UrgencyByAmount":
            raise RuntimeError("boom")
        return original(self)

    monkeypatch.setattr(table.Converter, "convert", boom)
    result = run(xml, tmp_path / "o", camunda="8")
    assert any("unexpected RuntimeError: boom" in i["message"] for i in result["issues"])
    assert result["summary"]["tables"] == 4


# ------------------------------------------------------------------ command line
def cli(*args: str, cwd: Path = REPO):
    return subprocess.run([sys.executable, str(HOME["dmn_migration"] / "dmn_migration"), *args], capture_output=True, text=True, encoding="utf-8", cwd=cwd)


def test_cli_table_tree_inspect_validate_and_run(tmp_path):
    t = write(tmp_path, "t.xml", F.table())
    out = tmp_path / "t.dmn"
    done = cli("table", str(t), "-o", str(out), "--camunda", "8", "--report", str(tmp_path / "r.json"))
    assert done.returncode == 0 and json.loads(done.stdout)["status"] == "ok" and out.is_file()
    assert json.loads((tmp_path / "r.json").read_text(encoding="utf-8"))["target"] == C8
    assert cli("validate", str(out)).returncode == 0
    assert json.loads(cli("inspect", str(t)).stdout)["pyRuleName"] == "UrgencyByAmount"
    tr = write(tmp_path, "tr.xml", F.tree())
    assert cli("tree", str(tr), "-o", str(tmp_path / "tr.dmn")).returncode == 0            # default Camunda 7
    assert cli("table", str(write(tmp_path, "s.xml", F.table_stub())), "-o", str(tmp_path / "s.dmn")).returncode == 3
    assert cli("table", str(t), "-o", str(out), "--camunda", "9").returncode == 1
    assert cli().returncode == 1
    xml = make_xml_dir(tmp_path)
    ran = cli("run", str(xml), str(tmp_path / "ro"), "--camunda", "8")
    assert ran.returncode == 1 and json.loads(ran.stdout)["summary"]["tables"] == 4


# ------------------------------------------------------------------ real exports (optional)
EXPORTS = Path(os.environ.get("PEGA_TEST_EXPORTS", r"S:\projects"))
# Decoding an export takes a minute for the big ones: by default only the export that holds decision rules; "*.zip" runs them all.
EXPORT_GLOB = os.environ.get("PEGA_DMN_EXPORT_GLOB", "HSBCPaym*.zip")


@pytest.fixture(scope="module")
def real_xml(tmp_path_factory):
    zips = sorted(EXPORTS.glob(EXPORT_GLOB)) if EXPORTS.is_dir() else []
    if not zips:
        pytest.skip(f"no Pega export zips in {EXPORTS} (set PEGA_TEST_EXPORTS)")
    from parsers.rule_xml_export import export_rule_xml
    from projects import ProjectEntry, prepare_source

    built = {}
    for zip_path in zips:
        work = tmp_path_factory.mktemp(zip_path.stem[:12])
        entry = ProjectEntry(name=zip_path.name, stem=zip_path.stem, path=zip_path, is_zip=True, mtime=zip_path.stat().st_mtime)
        export_rule_xml(prepare_source(entry, work), work / "xml")
        built[zip_path.stem] = work / "xml"
    return built


def test_real_exports_convert_without_raising_and_every_dmn_is_valid(real_xml, tmp_path):
    for stem, xml in real_xml.items():
        for _ in range(2):                                        # a second run over the same folder gives the same answer
            result = run(xml, tmp_path / stem, camunda="both")
        s = result["summary"]
        assert s["converted"] + s["needs_review"] + s["errors"] + s["empty"] == 2 * (s["tables"] + s["trees"]), stem
        for rel in (f for f in result["files"] if f.endswith(".dmn")):
            path = tmp_path / stem / rel
            assert validate_dmn(str(path), rel.split("/")[0]) == [], (stem, rel)
            ET.parse(path)
        if stem.startswith("HSBCPaym"):
            assert (s["tables"], s["trees"]) == (5, 1)
            assert result["status"] == "review"                    # the tree needs review; the Urgency table converts cleanly
            assert s["converted"] == 2 and s["needs_review"] == 2 and s["empty"] == 8 and s["errors"] == 0
