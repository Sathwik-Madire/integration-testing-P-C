"""Camunda 7 Modeler element templates (.claude/skills/camunda7-bpmn/assets/element-templates): shape, ids, connector ids, index, no Camunda 8 strings,
optional official-schema validation and the BPMN validate step of camunda-tool.mjs on a service task built from each template."""
import json
import os
import shutil
import subprocess
from pathlib import Path
from xml.sax.saxutils import escape

import pytest

from c7fixtures import C7_BPMN, C7_BPMN_ASSETS, cp

DIR = C7_BPMN_ASSETS / "element-templates"
CONNECTOR_IDS = {"http-connector", "soap-http-connector", "mail-send", "mail-poll", "mail-delete"}
OPTIONS = {"c7-http-connect", "c7-soap-connect", "c7-mail"}
FILES = sorted(p for p in DIR.glob("*.json") if p.name != "index.json")
TEMPLATES = {p.name: json.loads(p.read_text(encoding="utf-8")) for p in FILES}


def connector_id(t):
    scope = t["scopes"][0]
    return next(p["value"] for p in scope["properties"] if p["binding"] == {"type": "property", "name": "connectorId"})


def test_expected_templates_exist():
    assert {connector_id(t) for t in TEMPLATES.values()} == CONNECTOR_IDS


@pytest.mark.parametrize("name", sorted(TEMPLATES))
def test_template_shape(name):
    t = TEMPLATES[name]
    for key in ("name", "id", "description", "appliesTo", "properties", "scopes", "version"):
        assert key in t, key
    assert t["id"].startswith("orkest.c7.") and t["version"] == 1
    assert "bpmn:ServiceTask" in t["appliesTo"]
    assert ("bpmn:SendTask" in t["appliesTo"]) is (connector_id(t) == cp.MAIL_SEND_ID)
    assert [s["type"] for s in t["scopes"]] == ["camunda:Connector"]
    props = t["scopes"][0]["properties"]
    assert all(p["binding"]["type"] in ("property", "camunda:inputParameter", "camunda:outputParameter") for p in props)
    outs = [p for p in props if p["binding"]["type"] == "camunda:outputParameter"]
    assert all(p["binding"]["source"].startswith("${") for p in outs)
    if connector_id(t).startswith("mail-"):
        assert "community extension" in t["name"] and "Java 17" in t["description"] and "7.20" in t["description"]
        assert "camunda-bpm-mail-core" in t["description"]
    text = json.dumps(t).lower()
    assert "zeebe" not in text and "io.camunda" not in text and "camunda 8" not in text


def test_ids_unique():
    ids = [t["id"] for t in TEMPLATES.values()]
    assert len(ids) == len(set(ids))


def test_index_matches_files():
    idx = json.loads((DIR / "index.json").read_text(encoding="utf-8"))
    entries = idx["templates"]
    assert {e["file"] for e in entries} == {p.name for p in FILES}
    for e in entries:
        t = TEMPLATES[e["file"]]
        assert e["id"] == t["id"] and e["optionId"] in OPTIONS
        assert e["community"] is connector_id(t).startswith("mail-")
        assert e["label"] and e["plainDescription"] and e["requirement"]
    assert {e["optionId"] for e in entries} == OPTIONS


def test_matches_official_schema_when_available():
    path = os.environ.get("ORKEST_C7_TEMPLATE_SCHEMA")
    if not path or not Path(path).is_file():
        pytest.skip("set ORKEST_C7_TEMPLATE_SCHEMA to a downloaded @camunda/element-templates-json-schema schema.json (no network in tests)")
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads(Path(path).read_text(encoding="utf-8"))
    for t in TEMPLATES.values():
        jsonschema.validate(t, schema)


def bpmn_for(t):
    scope = t["scopes"][0]["properties"]
    ins = "".join(f'<camunda:inputParameter name="{p["binding"]["name"]}">{escape(str(p["value"]))}</camunda:inputParameter>'
                  for p in scope if p["binding"]["type"] == "camunda:inputParameter" and p["value"] != "")
    outs = "".join(f'<camunda:outputParameter name="{p["value"]}">{escape(p["binding"]["source"])}</camunda:outputParameter>'
                   for p in scope if p["binding"]["type"] == "camunda:outputParameter")
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:startEvent id="s"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="t" name="Call"><bpmn:extensionElements><camunda:connector><camunda:connectorId>{connector_id(t)}</camunda:connectorId><camunda:inputOutput>{ins}{outs}</camunda:inputOutput></camunda:connector></bpmn:extensionElements><bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:endEvent id="e"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="t"/>
    <bpmn:sequenceFlow id="f2" sourceRef="t" targetRef="e"/>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="g"><bpmndi:BPMNPlane id="pl" bpmnElement="p">
    <bpmndi:BPMNShape id="ss" bpmnElement="s"><dc:Bounds x="100" y="100" width="36" height="36"/></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="st" bpmnElement="t"><dc:Bounds x="200" y="78" width="100" height="80"/></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="se" bpmnElement="e"><dc:Bounds x="360" y="100" width="36" height="36"/></bpmndi:BPMNShape>
    <bpmndi:BPMNEdge id="e1" bpmnElement="f1"><di:waypoint x="136" y="118"/><di:waypoint x="200" y="118"/></bpmndi:BPMNEdge>
    <bpmndi:BPMNEdge id="e2" bpmnElement="f2"><di:waypoint x="300" y="118"/><di:waypoint x="360" y="118"/></bpmndi:BPMNEdge>
  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>
</bpmn:definitions>
"""


@pytest.mark.parametrize("name", sorted(TEMPLATES))
def test_bpmn_with_template_bindings_validates(name, tmp_path):
    tool = C7_BPMN / "camunda-tool.mjs"
    if not shutil.which("node") or not (C7_BPMN / "node_modules" / "bpmn-moddle").is_dir():
        pytest.skip("node or tools/camunda7 node_modules not installed")
    f = tmp_path / "sample.bpmn"
    f.write_text(bpmn_for(TEMPLATES[name]), encoding="utf-8")
    r = subprocess.run(["node", str(tool), "validate", str(f)], capture_output=True, text=True, cwd=str(C7_BPMN))
    assert r.returncode == 0, r.stdout + r.stderr
    assert "VALID" in r.stdout


def test_text_shown_to_a_person_names_no_library_files():
    idx = json.loads((DIR / "index.json").read_text(encoding="utf-8"))
    # the mail templates keep the Maven coordinates in their Modeler description for developers (pinned by test_template_shape)
    shown = [e["requirement"] for e in idx["templates"]] + [t["description"] for k, t in TEMPLATES.items() if not k.startswith("mail-")]
    for text in shown:
        for artifact in ("camunda-connect-connectors-all", "camunda-engine-plugin-connect", "camunda-bpm-mail-core", "org.camunda.bpm.extension", "mail-config.properties"):
            assert artifact not in text, (artifact, text)


@pytest.mark.parametrize("name", sorted(TEMPLATES))
def test_every_template_carries_its_own_icon(name):
    icon = TEMPLATES[name].get("icon", {}).get("contents", "")
    assert icon.startswith("data:image/svg+xml") and "<svg" in icon
    assert [n for n, o in TEMPLATES.items() if o.get("icon", {}).get("contents") == icon] == [name], "each template needs a distinct icon"
