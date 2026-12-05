"""camunda7/bpmn_quality_gate.py: passes on the real backends, fails on each broken model, and never passes without a toolchain."""
import re
import subprocess
import sys

import pytest

from c7fixtures import C7, REAL, copy_backend, real_present, rewrite, cp

GATE = C7 / "bpmn_quality_gate.py"
LEAVE, LOAN, ASSET = REAL
PROCESSES = "backend/src/main/resources/processes"

pytestmark = pytest.mark.skipif(not real_present(), reason="the real projects under projects/ are not in this checkout")


def run_gate(project):
    return subprocess.run([sys.executable, str(GATE), "--project", str(project)], capture_output=True, text=True)


@pytest.fixture
def leave(tmp_path):
    return copy_backend(LEAVE, tmp_path)


@pytest.mark.parametrize("name", [LEAVE, LOAN])
def test_real_backend_passes(name, tmp_path):
    res = run_gate(copy_backend(name, tmp_path))
    assert res.returncode == 0, res.stdout
    assert "RESULT: PASSED" in res.stdout


def test_file_name_must_equal_the_process_id(tmp_path):
    project = copy_backend(ASSET, tmp_path)
    assert run_gate(project).returncode == 0
    folder = project / PROCESSES
    (folder / "itAssetProcurement.bpmn").rename(folder / "it-asset-procurement.bpmn")
    res = run_gate(project)
    assert res.returncode == 1 and "ERROR FILE_NAME" in res.stdout and "itAssetProcurement" in res.stdout
    (folder / "it-asset-procurement.bpmn").rename(folder / "itAssetProcurement.bpmn")
    assert run_gate(project).returncode == 0


BROKEN = {
    "LINT": (f"{PROCESSES}/leave-request.bpmn", 'sourceRef="SubmitLeave" targetRef="NotifySubmitted"', 'sourceRef="SubmitLeave" targetRef="NoSuchTarget"'),
    "HISTORY_TTL": (f"{PROCESSES}/leave-request.bpmn", ' camunda:historyTimeToLive="P30D"', ""),
    "CAMUNDA8_MODEL": (f"{PROCESSES}/leave-request.bpmn", "<bpmn:definitions", '<bpmn:definitions xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"'),
    "LEGACY_NAMESPACE": (f"{PROCESSES}/leave-request.bpmn", "<bpmn:definitions", '<bpmn:definitions xmlns:activiti="http://activiti.org/bpmn"'),
    "STUB_LEFT": (f"{PROCESSES}/leave-request.bpmn", 'camunda:delegateExpression="${sendLeaveNotification}">\n      <bpmn:extensionElements>',
                  'camunda:delegateExpression="${sendLeaveNotification}">\n      <bpmn:extensionElements><camunda:properties><camunda:property name="stub" value="true" /></camunda:properties>'),
}


@pytest.mark.parametrize("code", sorted(BROKEN))
def test_broken_model_fails_with_the_code(code, leave):
    path, old, new = BROKEN[code]
    if code == "HISTORY_TTL":  # the application default would otherwise cover it
        cfg = leave / "backend/src/main/resources/application.yaml"
        cfg.write_text(re.sub(r"(?i).*history-?time-?to-?live.*\n", "", cfg.read_text(encoding="utf-8")), encoding="utf-8")
    rewrite(leave / path, old, new)
    res = run_gate(leave)
    assert res.returncode == 1 and f"ERROR {code}" in res.stdout, res.stdout


def test_model_without_a_diagram_fails_validation(leave):
    path = leave / PROCESSES / "leave-request.bpmn"
    path.write_text(re.sub(r"<bpmndi:BPMNDiagram.*?</bpmndi:BPMNDiagram>", "", path.read_text(encoding="utf-8"), flags=re.S), encoding="utf-8")
    res = run_gate(leave)
    assert res.returncode == 1 and "ERROR MODEL_INVALID" in res.stdout


def test_not_well_formed_xml_fails(leave):
    (leave / PROCESSES / "leave-request.bpmn").write_text("<bpmn:definitions", encoding="utf-8")
    res = run_gate(leave)
    assert res.returncode == 1 and "ERROR NOT_WELL_FORMED" in res.stdout


def test_missing_backend_and_missing_models_fail(tmp_path):
    assert "ERROR MISSING_BACKEND" in run_gate(tmp_path).stdout
    (tmp_path / "backend").mkdir()
    res = run_gate(tmp_path)
    assert res.returncode == 1 and "ERROR NO_BPMN" in res.stdout


def test_a_toolchain_that_cannot_run_fails_even_for_a_clean_project(leave, tmp_path, monkeypatch, capsys):
    sys.path.insert(0, str(C7))
    import bpmn_quality_gate
    monkeypatch.setattr(cp, "TOOL_DIR", tmp_path / "no-node-modules")
    gate = bpmn_quality_gate.Gate(leave)
    assert gate.run_all_checks() == 1
    assert any(e.startswith("ERROR TOOLCHAIN") and "npm install" in e for e in gate.errors)


def test_a_tool_run_without_a_verdict_is_a_toolchain_failure(leave, monkeypatch):
    class Silent:
        returncode, stdout, stderr = 1, "", "Cannot find package 'bpmn-moddle'"
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: Silent())
    for command in ("validate", "lint"):
        errors, warnings, failure = cp.run_camunda_tool(command, leave / PROCESSES / "leave-request.bpmn")
        assert failure and "no verdict" in failure and not errors
