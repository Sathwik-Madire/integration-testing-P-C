"""Assessment detectors: HTTP topology, incident handler, engine plugin, start listener, eventual consistency,
test classification, call-activity business-key intent, timer deployment preflight, docs/CI inventory."""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))

from c7c8.inventory import ALL_FLAGS, InventoryBuilder  # noqa: E402

FIX = Path(__file__).resolve().parent / "fixtures" / "inventory"


def build(case: str, tmp_path: Path, target: str = "8.9") -> InventoryBuilder:
    proj = FIX / case  # scanned in place: only parts below the snapshot root decide test vs production
    return InventoryBuilder(proj, proj, target).scan()


def test_project_under_tests_dir_keeps_production_classification(tmp_path):
    proj = tmp_path / "tests" / "proj"
    shutil.copytree(FIX / "java-detectors", proj)
    b = InventoryBuilder(proj, proj, "8.9").scan()
    assert any(n["id"] == "java:com.acme.Caller" for n in b.nodes)
    assert b.flags["has.eventualConsistencyQueries"] is True
    assert {n["fqcn"].rsplit(".", 1)[-1] for n in b.nodes if n["type"] == "test"} >= {"EngineFlowTest"}


def findings(b: InventoryBuilder, category: str) -> list[dict]:
    return [f for f in b.findings.items if f["category"] == category]


@pytest.fixture
def java(tmp_path):
    return build("java-detectors", tmp_path)


@pytest.fixture
def bpmn(tmp_path):
    return build("bpmn-detectors", tmp_path)


def test_new_flags_registered():
    for f in ("has.httpTopology", "has.incidentHandler", "has.processEnginePlugin",
              "has.startEventStartListener", "has.eventualConsistencyQueries"):
        assert f in ALL_FLAGS


# --- existing detectors: characterization (findings already existed) ---------------------------
def test_incident_handler_finding_exists(java):
    assert [f["file"] for f in findings(java, "incident-handler")] == ["src/main/java/com/acme/MyIncidentHandler.java"]


def test_engine_plugin_finding_exists(java):
    assert len(findings(java, "engine-plugin")) == 1


def test_start_listener_finding_exists(bpmn):
    fs = findings(bpmn, "execution-listener-unsupported")
    assert len(fs) == 1 and fs[0]["elementId"] == "Start_1"


# --- flags for the existing detectors ------------------------------------------------------------
def test_incident_handler_flag(java):
    assert java.flags["has.incidentHandler"] is True


def test_engine_plugin_flag(java):
    assert java.flags["has.processEnginePlugin"] is True


def test_start_event_start_listener_flag(bpmn):
    assert bpmn.flags["has.startEventStartListener"] is True


def test_flags_false_when_absent(tmp_path):
    b = build("docs-ci", tmp_path)
    for f in ("has.httpTopology", "has.incidentHandler", "has.processEnginePlugin",
              "has.startEventStartListener", "has.eventualConsistencyQueries"):
        assert b.flags[f] is False


# --- eventual consistency ------------------------------------------------------------------------
def test_eventual_consistency_one_review_per_call_site(java):
    fs = findings(java, "eventual-consistency")
    assert java.flags["has.eventualConsistencyQueries"] is True
    assert [(f["severity"], f["line"]) for f in fs] == [("REVIEW", 14), ("REVIEW", 15)]
    assert "createProcessInstanceQuery" in fs[0]["message"] and "createTaskQuery" in fs[1]["message"]


# --- HTTP topology -------------------------------------------------------------------------------
def test_http_topology_excludes_tests_and_lists_usages(java):
    nodes = [n for n in java.nodes if n["type"] == "httpUsage"]
    assert java.flags["has.httpTopology"] is True
    assert all("src/test" not in n["file"] for n in nodes)
    kinds = sorted((n["file"].rsplit("/", 1)[-1], n["kind"]) for n in nodes)
    assert kinds == [("Caller.java", "engine-rest"), ("Caller.java", "rest-template"), ("OrderController.java", "endpoint")]
    assert [f["severity"] for f in findings(java, "http-topology") if "engine-rest" in f["message"]] == ["REVIEW"]


# --- test classification -------------------------------------------------------------------------
def test_test_rows_classified(java):
    cls = {n["fqcn"].rsplit(".", 1)[-1]: n["migrationClass"] for n in java.nodes if n["type"] == "test"}
    assert cls == {"PlainDelegateTest": "Migrate", "EngineFlowTest": "Migrate to CPT",
                   "CukeSteps": "Report only", "CaseFlowTest": "Report only"}


# --- call-activity business-key intent -----------------------------------------------------------
def test_call_activity_business_key_intent(bpmn):
    node = next(n for n in bpmn.nodes if n["id"] == "el:caller/Call_1")
    assert node["businessKeyIntent"] == "inherit-parent"


# --- timer deployment preflight ------------------------------------------------------------------
def test_timer_start_deployment_preflight(bpmn):
    fs = findings(bpmn, "timer-deployment")
    assert [(f["severity"], f["elementId"]) for f in fs] == [("INFO", "TimerStart_1")]
    assert "new version" in fs[0]["message"]


# --- docs and CI inventory -----------------------------------------------------------------------
def test_docs_and_ci_inventory(tmp_path):
    b = build("docs-ci", tmp_path)
    docs = next(n for n in b.nodes if n["id"] == "docs:inventory")
    ci = next(n for n in b.nodes if n["id"] == "ci:inventory")
    assert docs["files"] == ["README.md", "docs/guide.md"]
    assert ci["files"] == [".github/workflows/ci.yml", "Jenkinsfile"]
    assert [f["severity"] for f in findings(b, "docs-inventory")] == ["INFO"]
    assert [f["severity"] for f in findings(b, "ci-inventory")] == ["INFO"]


def test_cli_inventories_docs_and_ci(tmp_path):
    from mfixtures import run_tool
    src = tmp_path / "src" / "docs-ci-demo"
    shutil.copytree(FIX / "docs-ci", src)
    (src / "demo.bpmn").write_text((FIX / "bpmn-detectors/src/main/resources/starter.bpmn").read_text(encoding="utf-8"),
                                   encoding="utf-8")
    ws = tmp_path / "ws"
    ws.mkdir()
    done = run_tool("c7_inventory.py", "--source", str(src), "--workspace", str(ws), "--name", "Docs CI Demo")
    assert done.returncode == 0, done.stdout + done.stderr
    import json
    inv = json.loads(next(ws.rglob("*-c7-inventory.json")).read_text(encoding="utf-8"))
    ids = {n["id"]: n for n in inv["nodes"]}
    assert ids["docs:inventory"]["files"] == ["README.md", "docs/guide.md"]
    assert ids["ci:inventory"]["files"] == [".github/workflows/ci.yml", "Jenkinsfile"]


# ---- capability flags that decide which migration skills are required (see .claude/skill-manifest.json) ----

def scan_files(tmp_path: Path, files: dict[str, str]) -> InventoryBuilder:
    for rel, body in files.items():
        f = tmp_path / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(body, encoding="utf-8")
    return InventoryBuilder(tmp_path, tmp_path, "8.9").scan()


def test_loose_camunda_form_file_sets_the_forms_flag(tmp_path):
    b = scan_files(tmp_path, {"forms/review.form": '{"id": "review", "type": "default", "components": []}'})
    assert b.flags["has.forms"] and b.flags["has.camundaForms"]


def test_loose_html_form_sets_the_forms_flag(tmp_path):
    b = scan_files(tmp_path, {"forms/start.html": '<form role="form"><input cam-variable-name="amount" /></form>'})
    assert b.flags["has.forms"] and b.flags["has.embeddedForms"]


def test_no_forms_means_no_forms_flag(tmp_path):
    assert not scan_files(tmp_path, {"README.md": "# none"}).flags["has.forms"]


def test_decision_service_call_in_java_sets_the_dmn_flag(tmp_path):
    b = scan_files(tmp_path, {"src/main/java/a/Rules.java": "package a;\nclass Rules { void go(org.camunda.bpm.engine.DecisionService s) { s.evaluateDecisionByKey(\"d\"); } }"})
    assert b.flags["has.dmn"]


def test_outbound_http_in_java_sets_the_connector_flag_but_a_controller_alone_does_not(tmp_path):
    caller = scan_files(tmp_path / "a", {"src/main/java/a/C.java": "package a;\nclass C { org.springframework.web.client.RestTemplate t; }"})
    assert caller.flags["has.connectors"]
    endpoint = scan_files(tmp_path / "b", {"src/main/java/a/E.java": "package a;\n@RestController\nclass E { @GetMapping(\"/x\") String x() { return \"\"; } }"})
    assert not endpoint.flags["has.connectors"]


def test_camunda_connect_dependency_sets_the_connector_flag(tmp_path):
    pom = "<project><artifactId>demo</artifactId><version>1</version><dependencies><dependency><artifactId>camunda-connect-http-client</artifactId></dependency></dependencies></project>"
    assert scan_files(tmp_path, {"pom.xml": pom}).flags["has.connectors"]


# --- Camunda Connect tasks get a recorded disposition ---------------------------------------------
def _connector_bpmn(cid: str) -> str:
    return ('<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" '
            'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"><bpmn:process id="P" isExecutable="true"><bpmn:serviceTask id="T">'
            '<bpmn:extensionElements><camunda:connector><camunda:connectorId>' + cid + '</camunda:connectorId></camunda:connector>'
            '</bpmn:extensionElements></bpmn:serviceTask></bpmn:process></bpmn:definitions>')


@pytest.mark.parametrize("cid,kind,template,severity", [
    ("http-connector", "http", "io.camunda:http-json:1", "REVIEW"),
    ("soap-http-connector", "soap", None, "TASK"),
    ("mail-send", "mail", "io.camunda.connectors.email.v1", "TASK"),
    ("my-own-connector", "unknown", None, "TASK"),
])
def test_connector_task_gets_a_recorded_disposition(tmp_path, cid, kind, template, severity):
    b = scan_files(tmp_path, {"src/main/resources/p.bpmn": _connector_bpmn(cid)})
    node = next(n for n in b.nodes if n.get("connector"))
    assert node["connector"]["kind"] == kind and node["connector"]["templateId"] == template
    found = findings(b, "connector")
    assert len(found) == 1 and found[0]["severity"] == severity
