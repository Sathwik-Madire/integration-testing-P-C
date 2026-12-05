"""UI migration (ui_migration/): questionnaires -> SurveyJS, correspondence -> React e-mail, reports -> React charts, portals -> React.

Ported from the standalone package's run_tests.py. The input is the pipeline's decoded rule XML (<output>/xml), built here from a
synthetic fixture (tests/ui_build_fixtures.py) or, when present, from the real exports in PEGA_TEST_EXPORTS (default S:\\projects).
The React/SurveyJS runtime checks need node + node_modules (PEGA_UI_NODE_MODULES) and are skipped without them.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import pytest

from ui_migration import FEATURES, run
from ui_migration.foundation import pegaxml as PX
from ui_migration.runner import _run_feature

HERE = Path(__file__).resolve().parent
PKG = Path(__file__).resolve().parents[3] / ".claude" / "skills" / "pega-ui-foundation" / "scripts" / "ui_migration"
NODE_MODULES = os.environ.get("PEGA_UI_NODE_MODULES")
EXPORTS = Path(os.environ.get("PEGA_TEST_EXPORTS", r"S:\projects"))
REVIEW_ARTEFACTS = {"issues.json", "REVIEW_REQUIRED.md", "reporting_model.json"}


def load(p):
    return json.loads(Path(p).read_text(encoding="utf-8"))


def lp(p):
    """Windows long-path form (rule file names are long)."""
    p = os.path.abspath(str(p))
    return "\\\\?\\" + p if os.name == "nt" and not p.startswith("\\\\?\\") else p


def conv(feature, *args):
    """Run one converter in-process: -> (exit code, output)."""
    code, last, full = _run_feature(feature, [str(a) for a in args])
    return code, full


# --------------------------------------------------------------------------- fixtures
@pytest.fixture(scope="module")
def fx_xml(tmp_path_factory):
    d = tmp_path_factory.mktemp("ui_fixture") / "xml"
    subprocess.run([sys.executable, str(HERE / "ui_build_fixtures.py"), str(d)], check=True, capture_output=True)
    return d


@pytest.fixture(scope="module")
def fx_out(fx_xml, tmp_path_factory):
    out = tmp_path_factory.mktemp("ui_fixture_out")
    r = run(fx_xml, out, camunda="both", allow_review=True, include_users=True)
    # principle: the fixture holds an unmapped control, so the run must report an error (exit 1) and still write files
    assert r["exit_code"] == 1, r["summary"]
    return out


# --------------------------------------------------------------------------- public contract
def test_run_contract(fx_xml, fx_out):
    r = run(fx_xml, fx_out, camunda="both", allow_review=True, include_users=True)
    assert set(r) >= {"status", "exit_code", "files", "summary", "issues"}
    assert r["status"] == "error" and r["exit_code"] == 1
    assert json.loads(json.dumps(r)) == r
    assert "MIGRATION_REPORT.md" in r["files"] and "run_summary.json" in r["files"]
    assert set(r["summary"]) == set(FEATURES) and all(f in r["files"] for f in ("questionnaires/issues.json", "portals/portalConfig.json"))
    assert all(i["feature"] in FEATURES for i in r["issues"])


def test_run_is_repeatable_in_one_process(fx_xml, tmp_path):
    """No state may leak between runs: two runs give byte-identical output."""
    a = run(fx_xml, tmp_path / "a", allow_review=True)
    b = run(fx_xml, tmp_path / "b", allow_review=True)
    assert a["files"] == b["files"]
    for rel in a["files"]:
        if rel in ("MIGRATION_REPORT.md", "run_summary.json"):
            continue
        x, y = (tmp_path / "a" / rel).read_bytes(), (tmp_path / "b" / rel).read_bytes()
        assert x.replace(str(tmp_path / "a").encode(), b"").replace(str(tmp_path / "a").replace("\\", "\\\\").encode(), b"") == \
            y.replace(str(tmp_path / "b").encode(), b"").replace(str(tmp_path / "b").replace("\\", "\\\\").encode(), b""), rel


def test_run_rejects_bad_arguments(fx_xml, tmp_path):
    with pytest.raises(ValueError):
        run(fx_xml, tmp_path, camunda="9")
    with pytest.raises(ValueError):
        run(fx_xml, tmp_path, features=["nope"])


def test_features_subset(fx_xml, tmp_path):
    r = run(fx_xml, tmp_path, features="reports", allow_review=True)
    assert set(r["summary"]) == {"reports"}
    assert not (tmp_path / "questionnaires").exists()


# --------------------------------------------------------------------------- common checks (fixture)
def test_bpmn_wellformed_with_the_right_vocabulary(fx_out):
    seen = 0
    for t in ("7", "8"):
        for feat in ("questionnaires", "correspondence"):
            d = fx_out / feat / f"camunda{t}"
            for f in sorted(d.iterdir()) if d.is_dir() else []:
                txt = f.read_text(encoding="utf-8")
                ET.fromstring(txt.encode("utf-8"))
                seen += 1
                if t == "7":
                    assert "camunda:" in txt and "zeebe:" not in txt.replace("xmlns:zeebe", ""), f
                    if "userTask" in txt:
                        assert 'camunda:formKey="surveyjs:' in txt, f
                    if "serviceTask" in txt:
                        assert 'camunda:type="external"' in txt, f
                else:
                    assert "zeebe:" in txt and "camunda:formKey" not in txt, f
                    if "userTask" in txt:
                        assert "<zeebe:userTask" in txt and 'externalReference="surveyjs:' in txt and "formId" not in txt, f
                    if "serviceTask" in txt:
                        assert 'zeebe:taskDefinition type="pega-send-correspondence"' in txt, f
    assert seen >= 6


def test_camunda_notes_and_report(fx_out):
    for feat in FEATURES:
        txt = (fx_out / feat / "CAMUNDA_NOTES.md").read_text(encoding="utf-8")
        assert "## Camunda 7" in txt and "## Camunda 8" in txt, feat
    assert "## Camunda version" in (fx_out / "MIGRATION_REPORT.md").read_text(encoding="utf-8")


def test_no_secrets_and_no_camunda_forms_in_any_output(fx_out):
    leaks, forms = [], []
    for p in fx_out.rglob("*"):
        if p.suffix in (".json", ".js", ".jsx", ".md", ".sql", ".bpmn", ".xml", ".html", ".mjs"):
            t = p.read_text(encoding="utf-8", errors="replace")
            if re.search(r"\{pr\}|\{br\}|\$2a\$\d\d\$|pzPassword|pyPassword", t):
                leaks.append(p.name)
            if p.suffix == ".bpmn" and "formId=" in t:
                forms.append(p.name)
    assert not leaks, leaks
    assert not forms, forms


# --------------------------------------------------------------------------- fixture content checks
def test_fixture_questionnaires(fx_out):
    q = fx_out / "questionnaires"
    surveys = {f.stem for f in (q / "surveys").iterdir()}
    assert {"ApplicantDetails", "LegacyApplicant", "HealthPage", "LifestylePage", "HealthQuestionnaireQuestionnaire"} <= surveys
    els = {e.get("name"): e for e in load(q / "surveys" / "ApplicantDetails.json")["pages"][0]["elements"]}
    assert els["Country"]["type"] == "dropdown" and els["Country"]["choices"][0] == {"value": "IN", "text": "India"}
    assert els["Consent"]["type"] == "boolean" and els["Consent"]["visibleIf"] == "{Age} > 17"
    assert els["DOB"].get("inputType") == "date" and els["Age"].get("inputType") == "number" and els["Email"].get("inputType") == "email"
    assert els["Name"].get("isRequired") is True and els["Amount"].get("requiredIf") == "{Country} = 'IN'"
    assert [x["name"] for x in els["panel_addressview"]["elements"]] == ["Address.Street", "Address.City"]
    lg = load(q / "surveys" / "LegacyApplicant.json")["pages"][0]["elements"]
    assert lg[0]["title"] == "Applicant name" and lg[1]["type"] == "dropdown"
    assert lg[-1]["type"] == "matrixdynamic" and [c["name"] for c in lg[-1]["columns"]] == ["Name", "Age"]
    assert len(load(q / "surveys" / "HealthQuestionnaireQuestionnaire.json")["pages"]) == 2
    hp = {e["name"]: e for e in load(q / "surveys" / "HealthPage.json")["pages"][0]["elements"]}
    assert hp["Smoker"]["pegaScores"] == {"Y": "5", "N": "0"} and hp["symptoms"]["type"] == "matrix" and hp["intro"]["type"] == "html"
    disc = load(q / "pegaq_discovery.json")
    assert "pyMysteryProperty" in disc["Rule-PegaQ-QuestionCollection"]["not_understood"]
    b = load(q / "bindings.json")
    assert any(x["form_id"] == "LegacyApplicant" and x["assignment"] == {"candidateGroups": ["intake-fix"], "pega_workbasket": "Intake@fix"} for x in b)
    assert any(x["form_id"] == "ApplicantDetails" and x["assignment"]["assignee"] == "pxCreateOperator" for x in b)


def test_fixture_correspondence(fx_out):
    c = fx_out / "correspondence"
    fr = c / "fidelity_report.json"
    if fr.is_file():
        assert load(fr)["failed"] == 0
    s = load(c / "correspondence.json")["sends"][0]
    assert s["recipient"] == {"kind": "property", "path": "Email"} and s["account"] == "claims"
    assert s["subject_js"] == '`Welcome ${fmt(get(d, "Name"))} - claim ${fmt(get(d, "pyID"))}`'
    assert [t["kind"] for t in s["triggers"]] == ["after-form-submit"]
    jsx = (c / "emails" / "Welcome.jsx").read_text(encoding="utf-8")
    assert 'when("IsAdult"' in jsx and ".map((item1, i1)" in jsx and 'get(d, "Address")' in jsx and "<FragFooter" in jsx
    assert "template-markup" in {i["kind"] for i in load(c / "issues.json")["items"]}


def test_fixture_reports(fx_out):
    r = load(fx_out / "reports" / "reports.sql.json")["reports"]
    sq = r["ClaimsByCountry"]["sql"]
    assert "date_trunc('month', now())" in sq and ":MinAmount" in sq and "IN ('IN', 'US')" in sq
    assert "AND ((amount > :MinAmount) OR" in sq and "sum(amount)" in sq
    assert "lower(name) LIKE '%' || lower('a') || '%'" in r["ClaimsList"]["sql"] and "TODO operator IsMagic" in r["ClaimsList"]["sql"]
    spec = load(fx_out / "reports" / "reports.json")
    ch = spec["reports"]["ClaimsByCountry"]["chart"]
    assert ch["kind"] == "bar" and ch["stacked"] and ch["series_by"] == "pyStatusWork"
    assert spec["reports"]["ClaimsByStage"]["chart"]["kind"] == "donut"
    assert spec["data_pages"]["D_Claims"]["report"] == "ClaimsList"
    assert spec["dashboards"]["ClaimsDashboard"]["widgets"][1]["report"] == "InsightClaimsByStatus"


def test_fixture_portals(fx_out):
    pc = load(fx_out / "portals" / "portalConfig.json")
    p = pc["portals"][0]
    assert p["id"] == "claimsportal" and p["roles"] == ["fixapp-agents"]
    assert [n["page"] for n in p["navigation"]] == ["home", "worklist", "landing", "notMigrated"]
    assert pc["default_portal_by_role"] == {"fixapp-agents": "claimsportal"}
    assert list(pc["work_queues"]) == ["Intake@fix"]
    c7 = load(fx_out / "portals" / "identity" / "camunda7.json")
    assert {"fixapp-agents", "intake-fix"} <= {g["id"] for g in c7["groups"]}
    assert any(a["resourceType"] == 6 and "CREATE_INSTANCE" in a["permissions"] for a in c7["authorizations"])
    c8 = load(fx_out / "portals" / "identity" / "camunda8.json")
    assert any(a["permissionTypes"] and "CREATE_PROCESS_INSTANCE" in a["permissionTypes"] for a in c8["authorizations"])


@pytest.mark.parametrize("t", ["7", "8"])
def test_single_camunda_version_writes_only_that_vocabulary(fx_xml, tmp_path, t):
    out = tmp_path / f"only_c{t}"
    r = run(fx_xml, out, camunda=t, allow_review=True)
    assert r["exit_code"] in (0, 1, 2)
    other = "8" if t == "7" else "7"
    dirs = {d.name for d in out.rglob("*") if d.is_dir()}
    assert f"camunda{other}" not in dirs and f"camunda{t}" in dirs
    for p in out.rglob("*"):
        if p.suffix == ".bpmn" or p.name.endswith(".fragment.xml"):
            body = p.read_text(encoding="utf-8").split("?>", 1)[-1]
            if t == "7":
                assert not re.search(r"<zeebe:|zeebe:[a-zA-Z]+=", body.replace("xmlns:zeebe", "")), p.name
            else:
                assert not re.search(r"camunda:(formKey|candidateGroups|assignee|type|topic|inputParameter)", body), p.name
    notes = (out / "questionnaires" / "CAMUNDA_NOTES.md").read_text(encoding="utf-8")
    assert f"## Camunda {t}" in notes and f"## Camunda {other}" not in notes


# --------------------------------------------------------------------------- docs travel with the package
def test_docs_carry_camunda_and_principle_guidance():
    skills = Path(__file__).resolve().parents[3] / ".claude" / "skills"
    owner = {"foundation": "pega-ui-foundation", "questionnaires": "pega-questionnaire-to-surveyjs", "correspondence": "pega-correspondence-to-react-email",
             "reports": "pega-reports-to-react-charts", "portals": "pega-portals-to-react"}
    for d, skill in owner.items():
        t = (skills / skill / "SKILL.md").read_text(encoding="utf-8")
        if d == "foundation":
            assert "Choose the Camunda version FIRST" in t
        else:
            assert "Camunda 7 vs Camunda 8" in t and "CAMUNDA_NOTES.md" in t, d
        assert "zeebe:" in t and "camunda:" in t
        assert "## Design principle and exit codes" in t and "--allow-review" in t and "never guesses silently" in t, d
    assert "## 1. Which version?" in (skills / "pega-ui-foundation" / "references" / "camunda-7-vs-8.md").read_text(encoding="utf-8")
    for feat, name in (("questionnaires", "convert_questionnaires"), ("correspondence", "convert_correspondence"),
                       ("reports", "convert_reports"), ("portals", "convert_portals")):
        src = (PKG / feat / f"{name}.py").read_text(encoding="utf-8")
        assert "CAMUNDA 7 vs 8" in src and "EXIT CODES (design principle" in src, name


def test_flag_catalogue_documents_every_flag_kind():
    cat = (Path(__file__).resolve().parents[3] / ".claude" / "skills" / "pega-ui-foundation" / "references" / "review-flags.md").read_text(encoding="utf-8")
    kinds = set()
    for p in PKG.rglob("*.py"):
        kinds |= set(re.findall(r"\.add\(\s*'(?:error|defect|warning|info)'\s*,\s*'([a-z0-9-]+)'", p.read_text(encoding="utf-8")))
    assert len(kinds) > 30
    assert not sorted(k for k in kinds if f"`{k}`" not in cat)


# --------------------------------------------------------------------------- the design principle (exit codes)
CLS = "Mini-Work-Case"


def _x(tag, text):
    return '<%s pegaType="@Z:s?N:">%s</%s>' % (tag, text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"), tag)


def _rule(root, cls, name, body, ruleset="Mini"):
    d = Path(root) / "other" / cls
    d.mkdir(parents=True, exist_ok=True)
    n = len(list(d.iterdir())) + 1
    (d / f"r{n:03d}.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<pegaRule class="%s" instanceKey="%s %s #20260101T000000.%03d GMT" ruleSet="%s" '
        'ruleSetVersion="01-01-01">\n%s\n</pegaRule>\n' % (cls, cls.upper(), name.upper(), n, ruleset, body), encoding="utf-8")


def _base_app(root):
    _rule(root, "Rule-Application", "MINI!01.01.01", _x("pxInsName", "MINI!01.01.01") + "<pyRuleSetList><item>Mini:01-01</item></pyRuleSetList>")


def _fld(t, p, label=None, **cfg):
    c = {"value": "@P .%s" % p, "label": label or "@FL .%s" % p}
    c.update(cfg)
    return {"type": t, "config": c}


def _view(root, name, children):
    meta = {"name": name, "type": "View", "config": {"template": "DefaultForm"}, "children": [{"name": "Fields", "type": "Region", "children": children}]}
    _rule(root, "Rule-UI-View", "%s!VIEW!%s" % (CLS, name), _x("pyClassName", CLS) + _x("pyRuleName", name) + _x("pyLabel", name) +
          _x("pxViewMetadata", json.dumps(meta)) + _x("pxContextMetadata", "{}") + _x("pyRuleAvailable", "Yes"))


def _mini(root, extra_views=()):
    """A tiny, fully understood app: three verified controls, labelled properties. Expected: exit 0."""
    shutil.rmtree(root, ignore_errors=True)
    _base_app(root)
    for n, l in (("Name", "Full name"), ("Email", "E-mail"), ("Notes", "Notes")):
        _rule(root, "Rule-Obj-Property", "%s %s" % (CLS, n), _x("pyPropertyName", n) + _x("pyClassName", CLS) + _x("pyLabel", l) +
              _x("pyStringType", "Text") + _x("pyRuleAvailable", "Yes"))
    _view(root, "Intake", [_fld("TextInput", "Name"), _fld("Email", "Email"), _fld("TextArea", "Notes")])
    for name, children in extra_views:
        _view(root, name, children)
    return root


def _pipeline(xml, out, features, allow=False):
    shutil.rmtree(out, ignore_errors=True)
    r = run(xml, out, camunda="8", features=features, allow_review=allow)
    return r["exit_code"], r


def _converted(out, feat):
    d = Path(out) / feat
    return sorted(n.name for n in d.iterdir() if n.name not in REVIEW_ARTEFACTS) if d.is_dir() else []


def _issues(out, feat):
    return load(Path(out) / feat / "issues.json")


def test_principle_exit0_clean(tmp_path):
    xml = _mini(tmp_path / "xml")
    code, _ = _pipeline(xml, tmp_path / "o", "questionnaires")
    assert code == 0
    assert "surveys" in _converted(tmp_path / "o", "questionnaires") and not (tmp_path / "o" / "questionnaires" / "REVIEW_REQUIRED.md").exists()
    iss = _issues(tmp_path / "o", "questionnaires")
    assert iss["exit_code"] == 0 and iss["files_written"] is True


def test_principle_exit2_review_gate(tmp_path):
    xml = _mini(tmp_path / "xml", [("WithDropdown", [_fld("Dropdown", "Name")])])
    out = tmp_path / "o"
    code, r = _pipeline(xml, out, "questionnaires")
    assert code == 2 and r["status"] == "review"
    assert _converted(out, "questionnaires") == []
    txt = (out / "questionnaires" / "REVIEW_REQUIRED.md").read_text(encoding="utf-8")
    assert "control-mapping-unverified" in txt and "WITHDROPDOWN" in txt.upper() and "Name" in txt and "documentation only" in txt
    code, _ = _pipeline(xml, out, "questionnaires", allow=True)
    assert code == 2 and "surveys" in _converted(out, "questionnaires")
    assert _issues(out, "questionnaires")["files_written"] is True
    code, _ = _pipeline(xml, out, "questionnaires", allow=False)       # a later gated run must not leave stale output
    assert code == 2 and _converted(out, "questionnaires") == []
    code, _ = conv("questionnaires", xml, tmp_path / "direct", "--camunda", "8")
    assert code == 2


def test_principle_exit1_unsupported_control(tmp_path):
    xml = _mini(tmp_path / "xml", [("WithHologram", [_fld("Hologram3D", "Name")])])
    out = tmp_path / "o"
    code, r = _pipeline(xml, out, "questionnaires")
    assert code == 1 and r["status"] == "error" and _converted(out, "questionnaires") == []
    flag = next(i for i in _issues(out, "questionnaires")["items"] if i["kind"] == "unmapped-control")
    assert "WITHHOLOGRAM" in flag["rule"].upper() and flag["where"] and "Hologram3D" in flag["reason"]
    code, _ = _pipeline(xml, out, "questionnaires", allow=True)
    assert code == 1 and "surveys" in _converted(out, "questionnaires")


def test_principle_exit3_nothing_to_convert(tmp_path):
    xml = tmp_path / "xml"
    _base_app(xml)
    _rule(xml, "Rule-Obj-Corr", "%s PLACEHOLDER!EMAIL" % CLS, _x("pyClassName", CLS) + _x("pyStreamName", "Placeholder") + _x("pyCorrType", "Email") +
          _x("pySourceStream", "") + _x("pyRuleAvailable", "Yes"))
    out = tmp_path / "o"
    code, r = _pipeline(xml, out, ",".join(FEATURES))
    assert code == 3 and r["status"] == "empty"
    assert all(_converted(out, f) == [] for f in FEATURES)
    corr = _issues(out, "correspondence")
    assert corr["exit_code"] == 3 and any(i["kind"] == "empty-template" and "PLACEHOLDER" in i.get("rule", "").upper() for i in corr["items"])


def test_principle_flags_are_cleared_by_review_inputs(fx_xml, fx_out, tmp_path):
    kinds = lambda o, f: {i["kind"] for i in _issues(o, f)["items"]}
    assert "reporting-model-assumed" in kinds(fx_out, "reports") and "process-key-assumed" in kinds(fx_out, "portals")
    m = load(fx_out / "reports" / "reporting_model.json")
    m["reviewed"] = True
    (tmp_path / "model.json").write_text(json.dumps(m), encoding="utf-8")
    conv("reports", fx_xml, tmp_path / "p_model", "--model", tmp_path / "model.json", "--allow-review")
    assert "reporting-model-assumed" not in kinds(tmp_path / "p_model", "reports")
    run(fx_xml, tmp_path / "p_pk", features="portals", allow_review=True, process_keys={"Fix-App-Work-Claim": "ClaimProcess"})
    assert "process-key-assumed" not in kinds(tmp_path / "p_pk", "portals")


def test_principle_assumptions_are_flagged_not_silent(fx_out):
    kinds = lambda f: {i["kind"] for i in _issues(fx_out, f)["items"]}
    assert {"control-mapping-unverified", "pegaq-unverified"} <= kinds("questionnaires")
    assert "nested-property-column-assumed" in kinds("reports") and "sql-operator" in kinds("reports")


def _complete_flags(out):
    bad = []
    for f in FEATURES:
        p = Path(out) / f / "issues.json"
        if not p.is_file():
            continue
        for i in load(p)["items"]:
            if i["action"] == "info":
                continue
            if i.get("incomplete") or not i.get("rule") or i["rule"] == "(not attributed)" or not i.get("where") or len(i.get("reason") or "") < 15:
                bad.append((f, i["kind"], i.get("rule"), i.get("where")))
    return bad


def test_every_flag_names_rule_field_and_reason(fx_out):
    assert _complete_flags(fx_out) == []


# --------------------------------------------------------------------------- xml-dir input: gates, odd shapes, packaging
def test_not_a_decoded_xml_folder(tmp_path):
    r = run(tmp_path, tmp_path / "o")
    assert r["exit_code"] == 1 and r["status"] == "error" and "other/" in (tmp_path / "o" / "MIGRATION_REPORT.md").read_text(encoding="utf-8")
    assert not (tmp_path / "o" / "questionnaires").exists()


def test_cli_refuses_a_zip_and_a_non_xml_folder(tmp_path):
    z = tmp_path / "app.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("x.txt", "x")
    for src in (z, tmp_path):
        p = subprocess.run([sys.executable, str(PKG), str(src), str(tmp_path / "o")], capture_output=True, text=True, cwd=HERE.parent)
        assert p.returncode == 2 and "decoded rule XML" in p.stderr, p.stderr


def test_cli_runs_on_the_fixture(fx_xml, tmp_path):
    p = subprocess.run([sys.executable, str(PKG), str(fx_xml), str(tmp_path / "o"), "--camunda", "7", "--allow-review"],
                       capture_output=True, text=True, cwd=HERE.parent)
    assert p.returncode == 1 and "EXIT 1" in p.stdout, p.stdout + p.stderr
    assert (tmp_path / "o" / "questionnaires" / "camunda7").is_dir() and not (tmp_path / "o" / "questionnaires" / "camunda8").exists()


def _copy_with_report(fx_xml, dst, summary):
    shutil.copytree(lp(fx_xml), lp(dst))
    (Path(dst) / "decode_report.json").write_text(json.dumps({"summary": summary}), encoding="utf-8")


def test_decode_gate_not_decoded_is_an_error_and_blocks_without_allow_review(fx_xml, tmp_path):
    xml = tmp_path / "xml"
    _copy_with_report(fx_xml, xml, {"decoded": 10, "partial": 0, "not_decoded": 2, "instances_listed": 12, "xml_files_written": 10})
    r = run(xml, tmp_path / "gated", allow_review=False)
    assert r["exit_code"] == 1 and not any(f.endswith("issues.json") for f in r["files"])
    assert "records_not_decoded" in (tmp_path / "gated" / "MIGRATION_REPORT.md").read_text(encoding="utf-8")
    r = run(xml, tmp_path / "allowed", allow_review=True)
    assert r["exit_code"] == 1 and any(f.endswith("questionnaires/issues.json") for f in r["files"])


def test_decode_gate_partial_is_review_and_empty_export_is_exit3(fx_xml, tmp_path):
    xml = tmp_path / "xml"
    _copy_with_report(fx_xml, xml, {"decoded": 10, "partial": 1, "not_decoded": 0, "instances_listed": 11, "xml_files_written": 11})
    assert run(xml, tmp_path / "o", allow_review=False)["exit_code"] == 2
    empty = tmp_path / "empty"
    (empty / "other").mkdir(parents=True)
    (empty / "decode_report.json").write_text(json.dumps({"summary": {"instances_listed": 0, "xml_files_written": 0}}), encoding="utf-8")
    r = run(empty, tmp_path / "oe")
    assert r["exit_code"] == 3 and r["status"] == "empty"


def test_odd_rule_shapes_never_stop_the_run(fx_xml, tmp_path):
    """Valid XML with unexpected content, plus a broken file: every converter completes and reports per rule."""
    wx = tmp_path / "weird"
    shutil.copytree(lp(fx_xml), lp(wx))
    weird = {
        "Rule-UI-View": '<pyClassName>X-Work</pyClassName><pyRuleName>WeirdView</pyRuleName><pxViewMetadata>{"type":"View","config":{"template":"DefaultForm"},"children":[{"type":"Region","children":"not-a-list"},{"type":"TextInput","config":"not-a-dict"},5,null]}</pxViewMetadata>',
        "Rule-Obj-Report-Definition": '<pyClassName>X-Work</pyClassName><pyStreamName>WeirdReport</pyStreamName><pyContent><pyFields><pyAggregate><page index="1"><pyAggregateFunction>MEDIAN</pyAggregateFunction></page></pyAggregate><pyGroupBy><page index="1"><pyGroupByField><pyFieldName>@@pxNoSuchFn(.x)</pyFieldName></pyGroupByField></page></pyGroupBy></pyFields></pyContent><pyUI><pyChart><pyGraphType>Hologram</pyGraphType></pyChart></pyUI>',
        "Rule-UI-Insight": '<pyClassName>X-Work</pyClassName><pyLabel>WeirdInsight</pyLabel><pyContent>{"query":{"columns":[1,null,{"field":42}],"measures":"x","filters":[{"filter":7}]}}</pyContent>',
        "Rule-Obj-Corr": '<pyClassName>X-Work</pyClassName><pyStreamName>WeirdMail</pyStreamName><pyCorrType>Email</pyCorrType><pySourceStream>&lt;p&gt;unclosed &lt;b&gt;bold &lt;pega:when&gt;no test&lt;/p&gt; &lt;pega:forEach&gt;&lt;/pega:forEach&gt; &lt;/div&gt;&lt;pega:unknownTag x="1"/&gt;</pySourceStream>',
        "Rule-Portal": '<pyRuleName>WeirdPortal</pyRuleName><pyPrimaryNavPages><page index="1"><pyLabel/></page></pyPrimaryNavPages>',
        "Rule-Obj-Flow": '<pyClassName>X-Work</pyClassName><pyRuleName>WeirdFlow</pyRuleName><pyModelProcess><pyShapes><S1><pyFromMODefName>Assignment</pyFromMODefName></S1></pyShapes><pyConnectors><page index="1"><pyFrom>S1</pyFrom></page></pyConnectors></pyModelProcess>',
        "Data-Admin-Operator-AccessGroup": '<pyAccessGroup>Weird:Group</pyAccessGroup><pyUserPortals><page index="1"/></pyUserPortals>',
    }
    for i, (cls, body) in enumerate(weird.items()):
        d = wx / "other" / cls
        d.mkdir(parents=True, exist_ok=True)
        (d / f"weird_{i}.xml").write_text('<?xml version="1.0" encoding="UTF-8"?>\n<pegaRule class="%s" instanceKey="%s WEIRD%d" ruleSet="" ruleSetVersion="">%s</pegaRule>\n'
                                          % (cls, cls.upper(), i, body), encoding="utf-8")
    (wx / "other" / "Rule-UI-View" / "broken.xml").write_text('<pegaRule class="Rule-UI-View"><unclosed>', encoding="utf-8")
    (wx / "manifest.csv").unlink(missing_ok=True)        # force the directory walk so the new files are seen
    r = run(wx, tmp_path / "o", camunda="both", scope="all", allow_review=True)
    assert r["exit_code"] == 1
    assert all((tmp_path / "o" / f / "issues.json").is_file() for f in FEATURES)
    assert any(i["kind"] == "rule-not-converted" for i in r["issues"])
    assert any(i["kind"] == "xml-unreadable" for i in r["issues"])


# --------------------------------------------------------------------------- compatibility with the pipeline's XML (what the port must handle)
def _rule_from(xml):
    return PX.Rule(ET.fromstring(xml), "x.xml")


def test_items_include_the_list_overflow_in_slack():
    """The pipeline wraps value-list items stored after the declared count in <slack> (e.g. the last role of an access group)."""
    r = _rule_from('<pegaRule class="Data-Admin-Operator-AccessGroup" instanceKey="K" ruleSet="" ruleSetVersion="">'
                   '<pyUserRoles pegaType="@L:s"><item>HSBCPaym:UsersManaged</item><item>HSBCPaym:User4</item>'
                   '<slack note="stored after the declared item count: allocated but unused capacity"><item>HSBCPaym:PegaAPI</item></slack></pyUserRoles></pegaRule>')
    assert r.items("pyUserRoles") == ["HSBCPaym:UsersManaged", "HSBCPaym:User4", "HSBCPaym:PegaAPI"]


def test_slack_that_is_not_all_strings_is_unread_capacity_not_items():
    r = _rule_from('<pegaRule class="X" instanceKey="K"><L><item>a</item><slack><item null="true"/><word>0x10</word></slack></L></pegaRule>')
    assert r.items("L") == ["a"]


def test_a_list_without_slack_is_unchanged():
    r = _rule_from('<pegaRule class="X" instanceKey="K"><L><item>a</item><item null="true"/><item>b</item></L></pegaRule>')
    assert r.items("L") == ["a", "b"] and r.items("Missing") == []


def test_java_serialized_values_and_orphan_blobs_do_not_disturb_reading():
    r = _rule_from('<pegaRule class="History-Rule" instanceKey="K" decodeStatus="decoded"><pyLabel>L</pyLabel>'
                   '<ValidationMap pegaType="@Z:J?N:" encoding="java-serialized" raw="rO0="><map class="java.util.HashMap"/></ValidationMap>'
                   '<orphanStrings><s>one</s></orphanStrings><orphanBlobs><blob encoding="base64">AAA=</blob></orphanBlobs></pegaRule>')
    assert r.t("pyLabel") == "L" and r.t("ValidationMap") is None
    assert "ValidationMap" not in r.scalars() and r.orphans() == ["one"]


def test_access_group_roles_survive_through_the_portal_converter(tmp_path):
    xml = tmp_path / "xml"
    _base_app(xml)
    _rule(xml, "Data-Admin-Operator-AccessGroup", "MINI:USERS",
          _x("pyAccessGroup", "Mini:Users") + '<pyUserRoles pegaType="@L:s"><item>Mini:UsersManaged</item><slack note="n"><item>Mini:PegaAPI</item></slack></pyUserRoles>',
          ruleset="")
    r = run(xml, tmp_path / "o", features="portals", allow_review=True)
    assert load(tmp_path / "o" / "portals" / "portalConfig.json")["access_groups"]["Mini:Users"]["roles"] == ["Mini:UsersManaged", "Mini:PegaAPI"], r["summary"]


# --------------------------------------------------------------------------- Node: compile + run the generated React/JS (optional)
def _node_ready():
    need = ["react", "react-dom", "react-router-dom", "survey-core", "survey-react-ui", "recharts", "esbuild", "express", "pg"]
    return bool(NODE_MODULES) and shutil.which("node") and all((Path(NODE_MODULES) / n).is_dir() for n in need)


@pytest.mark.skipif(not _node_ready(), reason="needs node and PEGA_UI_NODE_MODULES with react, react-dom, react-router-dom, survey-core, survey-react-ui, recharts, esbuild, express, pg")
def test_generated_react_compiles_and_behaves(fx_out, tmp_path):
    build = tmp_path / "build.cjs"
    build.write_text(r"""
const path = require('path'); const [,, nm, entry, out, outfile] = process.argv;
const esbuild = require(path.join(nm, 'esbuild'));
const outAbs = path.resolve(out);
esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile, nodePaths: [nm],
  jsx: 'transform', loader: { '.js': 'jsx', '.jsx': 'jsx', '.css': 'empty' }, logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: 'out', setup(b) {
    b.onResolve({ filter: /^OUT\// }, (a) => ({ path: path.join(outAbs, a.path.slice(4)) }));
    b.onResolve({ filter: /\/dist\/emails\.mjs$/ }, () => ({ path: path.join(outAbs, 'correspondence', 'emails', 'index.js') }));
  } }] }).catch((e) => { console.error(e.message); process.exit(1); });
""", encoding="utf-8")
    bundle = tmp_path / "checks.mjs"
    p = subprocess.run(["node", str(build), NODE_MODULES, str(HERE / "ui_node_checks.jsx"), str(fx_out), str(bundle)], capture_output=True, text=True, encoding="utf-8")
    assert p.returncode == 0, (p.stderr or p.stdout)[-2000:]
    p = subprocess.run(["node", str(bundle)], capture_output=True, text=True, encoding="utf-8", cwd=tmp_path)
    res = json.loads(p.stdout.strip().splitlines()[-1])
    failed = [c for c in res["checks"] if not c["ok"]]
    assert not failed, failed


# --------------------------------------------------------------------------- real exports (decoded by the pipeline's own decoder)
def _export(prefix):
    return next(iter(sorted(EXPORTS.glob(prefix + "*.zip"))), None) if EXPORTS.is_dir() else None


@pytest.fixture(scope="session")
def real_xml(tmp_path_factory):
    from parsers.rule_xml_export import export_rule_xml
    cache = {}

    def get(prefix):
        z = _export(prefix)
        if z is None:
            pytest.skip(f"no {prefix}*.zip in {EXPORTS} (set PEGA_TEST_EXPORTS)")
        if prefix not in cache:
            base = tmp_path_factory.mktemp("real_" + prefix)
            with zipfile.ZipFile(z) as zf:
                zf.extractall(base / "src")
            export_rule_xml(base / "src", base / "xml")
            cache[prefix] = base / "xml"
        return cache[prefix]
    return get


@pytest.fixture(scope="session")
def hsbc_out(real_xml, tmp_path_factory):
    out = tmp_path_factory.mktemp("hsbc_out")
    r = run(real_xml("HSBCPaym"), out, camunda="both", allow_review=True)
    assert r["exit_code"] == 2, r["summary"]
    return out


def test_real_hsbc_reference_numbers(hsbc_out):
    o = hsbc_out
    q = o / "questionnaires"
    assert {f.stem for f in (q / "surveys").iterdir()} == {"CheckerDecision", "ClaimInformation", "ClaimInformation1", "MakerReview", "PyPrimaryFields"}
    mr = {e["name"]: e for e in load(q / "surveys" / "MakerReview.json")["pages"][0]["elements"]}
    assert mr["ValidationOutcome"]["choices"] == ["Valid", "Invalid", "Details Mismatch"]
    assert mr["MismatchComments"]["visibleIf"] == "{ValidationOutcome} = 'Details Mismatch'"
    fr = load(o / "correspondence" / "fidelity_report.json")
    assert fr["failed"] == 0 and len(fr["items"]) == 7
    defects = [i["kind"] for i in load(o / "correspondence" / "issues.json")["items"] if i["severity"] == "defect"]
    assert sorted(defects) == ["scheduled-activity-sends-nothing", "send-guard-mismatch"]
    assert len(load(o / "correspondence" / "correspondence.json")["sends"]) == 5
    pc = load(o / "portals" / "portalConfig.json")
    assert sorted(pc["work_queues"]) == ["Checker@hsbc", "Maker@hsbc"]
    # the last role of this access group is stored after the declared count (<slack>): it must still be read
    assert pc["access_groups"]["HSBCPaym:Users"]["roles"] == ["HSBCPaym:UsersManaged", "HSBCPaym:User4", "HSBCPaym:PegaAPI"]
    rs = load(o / "reports" / "reports.sql.json")["reports"]["PyDefaultSummaryReport"]["sql"]
    assert "date_trunc('day', created_at)::date" in rs and "NOT LIKE 'Resolve' || '%'" in rs


def test_real_hsbc_output_is_clean(hsbc_out):
    assert _complete_flags(hsbc_out) == []
    for p in hsbc_out.rglob("*"):
        if p.suffix in (".json", ".js", ".jsx", ".md", ".sql", ".bpmn", ".xml", ".html", ".mjs"):
            assert not re.search(r"\{pr\}|\{br\}|\$2a\$\d\d\$|pzPassword|pyPassword", p.read_text(encoding="utf-8", errors="replace")), p


@pytest.mark.parametrize("prefix,expect", [("USBank", {"forms": 2}), ("Loan_Managament", {"forms": 3})])
def test_real_exports_convert_for_both_engines(real_xml, tmp_path, prefix, expect):
    r = run(real_xml(prefix), tmp_path, camunda="both", allow_review=True)
    assert r["exit_code"] in (0, 2), r["summary"]
    assert len(list((tmp_path / "questionnaires" / "surveys").glob("*.json"))) == expect["forms"]
    assert _complete_flags(tmp_path) == []


# ---- security audit PEGA-11, PEGA-12, PEGA-13: values from a Pega export must not break out of generated code ----

def test_correspondence_rule_name_stays_in_its_comment():
    from ui_migration.correspondence.convert_correspondence import component_src

    class FakeRule:
        def ref(self):
            return "Rule-Corr-Email Evil" + chr(10) + "globalThis.pwned = 1;" + chr(0x2028) + "globalThis.pwned2 = 1;" + chr(13) + "x"

    src = component_src("Comp", FakeRule(), {"includes": [], "merge_fields": [], "lists": [], "whens": [], "body": "<p/>"}, "email")
    lines = src.split(chr(10))  # not splitlines(): U+2028 inside the JSON string literal of `meta` is valid JavaScript
    assert all(not ln.lstrip().startswith("globalThis") for ln in lines), lines[:3]
    assert chr(0x2028) not in lines[0] and chr(13) not in lines[0]
    assert "globalThis.pwned" in lines[0]  # still shown, but only as comment text


def test_report_sql_unmapped_operator_cannot_close_the_comment():
    from ui_migration.reports.convert_reports import Builder

    class Issues:
        def add(self, *a, **k):
            pass

    class Model:
        def column(self, cls, prop):
            return prop

    b = Builder.__new__(Builder)
    b.model, b.issues = Model(), Issues()
    for op in ("*/ OR 1=1 --", "*" + chr(0) + "/ UNION SELECT 1", "*∕ x", "/**/ ;DROP TABLE t", "a'b"):
        sql = b.filter_sql("C", {"field": "name", "operator": op, "value": "x"}, "R", [])
        body = sql[len("TRUE /*"):]
        assert sql.startswith("TRUE /* TODO operator ") and sql.endswith(" */"), sql
        assert "*/" not in body[:-2] and "/*" not in body, sql
        assert "'" not in sql and chr(10) not in sql, sql


@pytest.mark.skipif(not shutil.which("node"), reason="needs node")
def test_reports_router_refuses_open_use_and_prototype_keys(tmp_path):
    nm = tmp_path / "node_modules" / "express"
    nm.mkdir(parents=True)
    (nm / "package.json").write_text('{"name":"express","version":"0.0.0","main":"index.js"}', encoding="utf-8")
    (nm / "index.js").write_text(
        "function Router(){const r={routes:{},uses:[],get(p,h){r.routes[p]=h;return r},use(f){r.uses.push(f);return r}};return r}\n"
        "const e=()=>({});e.Router=Router;module.exports=e;\n", encoding="utf-8")
    src = Path(__file__).resolve().parents[3] / ".claude" / "skills" / "pega-ui-foundation" / "scripts" / "ui_migration" / "reports" / "assets" / "server" / "reportsRouter.mjs"
    shutil.copy(src, tmp_path / "reportsRouter.mjs")
    (tmp_path / "reports.sql.json").write_text(json.dumps({"reports": {"R1": {"sql": "select 1", "params": []}}, "data_pages": {}}), encoding="utf-8")
    (tmp_path / "check.mjs").write_text(r"""
import { reportsRouter } from './reportsRouter.mjs';
const out = {};
try { reportsRouter({ pool: {}, sqlFile: './reports.sql.json' }); out.open = 'created'; } catch (e) { out.open = 'refused'; }
const guard = () => {};
const r = reportsRouter({ pool: { query: async () => ({ rows: [{ a: 1 }] }) }, sqlFile: './reports.sql.json', authorize: guard });
out.authorizeUsed = r.uses.includes(guard);
const call = async (id) => { let code = 200, body; await r.routes['/reports/:id']({ params: { id }, query: {} }, { status(c) { code = c; return this; }, json(b) { body = b; return this; } }); return { code, body }; };
out.known = (await call('R1')).code;
out.proto = {}; for (const k of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) out.proto['k_' + k] = (await call(k)).code;
console.log(JSON.stringify(out));
""", encoding="utf-8")
    r = subprocess.run(["node", "check.mjs"], cwd=tmp_path, capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout.strip().splitlines()[-1])
    assert out["open"] == "refused" and out["authorizeUsed"] is True and out["known"] == 200
    assert set(out["proto"].values()) == {404} and len(out["proto"]) == 4, out
