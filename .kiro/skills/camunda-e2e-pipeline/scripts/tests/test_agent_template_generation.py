"""Check [9c]: the AI Agent template generation in a project's BPMN must be the one its Camunda version uses (camunda-versions.json agentTemplate)."""
import json
import subprocess
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

CAMUNDA = Path(__file__).resolve().parents[1]
ENGINE = _SKILLS / "orkest-core" / "scripts" / "generation-state" / "engine.js"
ROWS = json.loads((CAMUNDA / "camunda-versions.json").read_text(encoding="utf-8"))["versions"]

V1 = "io.camunda.agenticai:aiagent-job-worker:1"
V2 = "io.camunda.agenticai:aiagent:subprocess:2"


def bpmn(job_type: str) -> str:
    return ('<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" '
            'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D" targetNamespace="x"><bpmn:process id="p" isExecutable="true">'
            f'<bpmn:adHocSubProcess id="Agent_0"><bpmn:extensionElements><zeebe:taskDefinition type="{job_type}" /></bpmn:extensionElements>'
            '</bpmn:adHocSubProcess></bpmn:process></bpmn:definitions>')


def run(gcheck, tmp_path, version, job_type):
    root = tmp_path / "demo"
    (root / ".agents").mkdir(parents=True)
    if version is not None:
        (root / ".agents" / "generation-state.json").write_text(json.dumps({"engineVersion": version}), encoding="utf-8")
    f = root / "a.bpmn"
    f.write_text(bpmn(job_type), encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_9c_agent_template(str(root), [f], report)
    return [e["message"] for e in report.errors]


@pytest.mark.parametrize("version,job", [("8.8", V1), ("8.9", V1), ("8.10", V2)])
def test_matching_generation_passes(gcheck, tmp_path, version, job):
    assert run(gcheck, tmp_path, version, job) == []


@pytest.mark.parametrize("version", ["8.8", "8.9"])
def test_v2_host_before_8_10_fails(gcheck, tmp_path, version):
    errors = run(gcheck, tmp_path, version, V2)
    assert len(errors) == 1 and "uses the v2 AI Agent template" in errors[0] and "no worker activates" in errors[0]


def test_v1_host_on_8_10_fails(gcheck, tmp_path):
    errors = run(gcheck, tmp_path, "8.10", V1)
    assert len(errors) == 1 and "uses the v1 AI Agent template" in errors[0] and "deprecated" in errors[0]


@pytest.mark.parametrize("version", ["8.6", "8.7"])
@pytest.mark.parametrize("job", [V1, V2])
def test_agent_host_below_8_8_fails(gcheck, tmp_path, version, job):
    errors = run(gcheck, tmp_path, version, job)
    assert len(errors) == 1 and "no agentic workflow" in errors[0]


@pytest.mark.parametrize("version", [None, "9.9"])
def test_unknown_version_is_skipped(gcheck, tmp_path, version):
    assert run(gcheck, tmp_path, version, V2) == []


def agentic_min() -> str:
    code = f"console.log(require({json.dumps(str(ENGINE))}).ENGINES.camunda.options.agentic.minVersion)"
    return subprocess.run(["node", "-e", code], capture_output=True, text=True, check=True).stdout.strip()


def test_agent_template_exists_exactly_from_the_agentic_minimum():
    minimum = tuple(int(x) for x in agentic_min().split("."))
    for row in ROWS:
        agentic = tuple(int(x) for x in row["id"].split(".")) >= minimum
        assert (row["agentTemplate"] is not None) == agentic, row["id"]
        if agentic:
            assert {"generation", "templateId", "jobType"} <= set(row["agentTemplate"])
    assert {r["id"]: r["agentTemplate"]["generation"] for r in ROWS if r["agentTemplate"]} == {"8.8": "v1", "8.9": "v1", "8.10": "v2"}
