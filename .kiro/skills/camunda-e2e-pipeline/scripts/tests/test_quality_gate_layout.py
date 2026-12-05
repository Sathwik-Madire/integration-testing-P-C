"""bpmn_quality_gate.py runs the layout audit (bpmn-layout-audit.mjs): every audit ERROR fails the gate, a crossing is a warning."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

CAMUNDA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SKILLS / "camunda-bpmn" / "scripts"))
import bpmn_quality_gate as qg  # noqa: E402

pytestmark = pytest.mark.skipif(not shutil.which("node") or not (_SKILLS / "camunda-bpmn" / "scripts" / "lint" / "node_modules" / "bpmnlint").exists(),
                                reason="node and the lint packages are needed")

NS = ('xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" '
      'xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI"')


def model(second_x: int = 390) -> str:
    """Start -> two user tasks -> end, with a clean diagram; second_x=200 draws the second task on top of the first."""
    def node(kind, ident, name, inc, out, ext=""):
        flows = "".join(f"<bpmn:incoming>{f}</bpmn:incoming>" for f in inc) + "".join(f"<bpmn:outgoing>{f}</bpmn:outgoing>" for f in out)
        return f'<bpmn:{kind} id="{ident}" name="{name}">{ext}{flows}</bpmn:{kind}>'
    task = '<bpmn:extensionElements><zeebe:userTask/></bpmn:extensionElements>'
    body = (node("startEvent", "S", "Case started", [], ["f1"]) + node("userTask", "T1", "Review claim", ["f1"], ["f2"], task)
            + node("userTask", "T2", "Approve claim", ["f2"], ["f3"], task) + node("endEvent", "E", "Case closed", ["f3"], [])
            + "".join(f'<bpmn:sequenceFlow id="{f}" sourceRef="{a}" targetRef="{b}"/>' for f, a, b in [("f1", "S", "T1"), ("f2", "T1", "T2"), ("f3", "T2", "E")]))

    def shape(ident, x, y, w, h, label=None):
        text = f'<bpmndi:BPMNLabel><dc:Bounds x="{label}" y="145" width="80" height="18"/></bpmndi:BPMNLabel>' if label is not None else ""
        return f'<bpmndi:BPMNShape id="{ident}_di" bpmnElement="{ident}"><dc:Bounds x="{x}" y="{y}" width="{w}" height="{h}"/>{text}</bpmndi:BPMNShape>'
    di = shape("S", 100, 102, 36, 36, 78) + shape("T1", 200, 80, 100, 80) + shape("T2", second_x, 80, 100, 80) + shape("E", 560, 102, 36, 36, 538)
    di += "".join(f'<bpmndi:BPMNEdge id="{f}_di" bpmnElement="{f}"><di:waypoint x="{a}" y="120"/><di:waypoint x="{b}" y="120"/></bpmndi:BPMNEdge>'
                  for f, a, b in [("f1", 136, 200), ("f2", 300, 390), ("f3", 490, 560)])
    return (f'<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions {NS} xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D" targetNamespace="x">'
            f'<bpmn:process id="p" isExecutable="true">{body}</bpmn:process><bpmndi:BPMNDiagram id="dg"><bpmndi:BPMNPlane id="pl" bpmnElement="p">{di}'
            '</bpmndi:BPMNPlane></bpmndi:BPMNDiagram></bpmn:definitions>')


def gate(tmp_path: Path, xml: str):
    resources = tmp_path / "resources"
    resources.mkdir(exist_ok=True)
    (resources / "p.bpmn").write_text(xml, encoding="utf-8")
    return subprocess.run([sys.executable, str(_SKILLS / "camunda-bpmn" / "scripts" / "bpmn_quality_gate.py"), "--project", str(tmp_path), "--no-governance"],
                          capture_output=True, text=True, encoding="utf-8")


def test_a_clean_diagram_passes_and_the_audit_is_listed_as_run(tmp_path):
    result = gate(tmp_path, model())
    assert result.returncode == 0, result.stdout
    assert "layout audit" in result.stdout.split("Checks that RAN:")[1].split("\n")[0]


@pytest.mark.parametrize("prefix", ["bpmn", "default"])
def test_each_audit_error_is_a_gate_error(tmp_path, prefix):
    xml = model(second_x=200)
    if prefix == "default":
        xml = xml.replace("<bpmn:", "<").replace("</bpmn:", "</").replace("xmlns:bpmn=", "xmlns=")
    result = gate(tmp_path, xml)
    assert result.returncode == 1, result.stdout
    assert "ERROR LAYOUT_SHAPE_OVERLAP [p.bpmn]: T1 overlaps T2." in result.stdout


def test_a_warning_of_the_audit_stays_a_warning_and_is_counted_once_per_file(monkeypatch, tmp_path):
    lines = "\n".join(["WARN EDGE_CROSSING: a and b cross each other.", "WARN EDGE_CROSSING: c and d cross each other.", "Result: 0 error(s), 2 warning(s)"])
    monkeypatch.setattr(qg.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, lines, ""))
    result = qg.Gate()
    qg.validate_layout(tmp_path / "p.bpmn", result)
    assert result.errors == [] and len(result.warnings) == 1 and "2 " in result.warnings[0]


@pytest.mark.parametrize("failure", ["no verdict", "no node"])
def test_an_audit_that_cannot_run_is_an_error_never_a_pass(monkeypatch, tmp_path, failure):
    if failure == "no node":
        monkeypatch.setattr(qg.shutil, "which", lambda name: None)
    else:
        monkeypatch.setattr(qg.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 2, "", "No XML parser"))
    result = qg.Gate()
    qg.validate_layout(tmp_path / "p.bpmn", result)
    assert len(result.errors) == 1 and "LAYOUT_AUDIT_UNAVAILABLE" in result.errors[0]
