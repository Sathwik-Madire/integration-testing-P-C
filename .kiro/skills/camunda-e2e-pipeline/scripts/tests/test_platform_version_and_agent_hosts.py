"""Gate check PLATFORM_VERSION (modeler:executionPlatformVersion = the project's templateEngineVersion) and check [9b] on v2 AI Agent hosts."""
import importlib.util
import json
import re
import sys
from pathlib import Path

import pytest

import llm_chain
from camunda_check_support import messages
from test_check9b_llm_fallback import LLM, PROVIDERS
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

CAMUNDA = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("camunda_bpmn_quality_gate_pv", _SKILLS / "camunda-bpmn" / "scripts" / "bpmn_quality_gate.py")
qg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qg)

MODELER = 'xmlns:modeler="http://camunda.org/schema/modeler/1.0"'


def bpmn(version: str | None) -> str:
    attr = f' modeler:executionPlatformVersion="{version}"' if version else ""
    return (f'<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" {MODELER} id="D" targetNamespace="x"{attr}>'
            '<bpmn:process id="p" isExecutable="true"/></bpmn:definitions>')


def project(tmp_path: Path, engine_version: str | None) -> Path:
    root = tmp_path / "demo"
    (root / ".agents").mkdir(parents=True)
    if engine_version is not None:
        (root / ".agents" / "generation-state.json").write_text(json.dumps({"engineVersion": engine_version}), encoding="utf-8")
    return root


def platform_errors(root: Path, xml: str) -> list[str]:
    from xml.etree import ElementTree as ET
    gate = qg.Gate()
    qg.validate_platform_version(Path("p.bpmn"), ET.fromstring(xml), gate, qg.expected_platform_version(root))
    return gate.errors


@pytest.mark.parametrize("engine,declared", [("8.10", "8.10.0"), ("8.9", "8.9.0")])
def test_a_matching_platform_version_passes(tmp_path, engine, declared):
    assert platform_errors(project(tmp_path, engine), bpmn(declared)) == []


@pytest.mark.parametrize("engine,declared,expected", [("8.10", "8.8.0", "8.10.0"), ("8.9", "8.10.0", "8.9.0"), ("8.10", None, "8.10.0")])
def test_a_mismatching_platform_version_is_an_error(tmp_path, engine, declared, expected):
    errors = platform_errors(project(tmp_path, engine), bpmn(declared))
    assert len(errors) == 1 and errors[0].startswith("ERROR PLATFORM_VERSION [p.bpmn]") and expected in errors[0]


@pytest.mark.parametrize("engine", [None, "9.9"])
def test_an_unknown_project_version_skips_the_check(tmp_path, engine):
    root = project(tmp_path, engine)
    assert qg.expected_platform_version(root) is None
    assert platform_errors(root, bpmn("8.1.0")) == []


# ------------------------------------------------------------------ v2 host and the 8.10 secret form in check [9b]
def v2(xml: str) -> str:
    xml = xml.replace("io.camunda.agenticai:aiagent-job-worker:1", "io.camunda.agenticai:aiagent:subprocess:2")
    return re.sub(r"provider\.(\w+)\.authentication\.apiKey", r"provider.\1.backend.\1.apiKey", xml)


def feel_secrets(xml: str) -> str:
    return re.sub(r"\{\{secrets\.(\w+)\}\}", r"=camunda.secrets.\1", xml)


@pytest.fixture
def run9b(gcheck, tmp_path):
    def _run(xml):
        path = tmp_path / "chain.bpmn"
        path.write_text(xml, encoding="utf-8")
        report = gcheck.Report("demo")
        bindings = {"capabilityOverrides": {"has.aiAgentSubprocess": True}, "llm": LLM}
        gcheck.check_9b_llm_fallback(bindings, [path], {"meta": {"slug": "demo"}, "capabilityFlags": {}}, report)
        return report
    return _run


def chain(**kw):
    return llm_chain.build(PROVIDERS, **kw)


@pytest.mark.parametrize("transform", [v2, feel_secrets, lambda x: feel_secrets(v2(x))], ids=["v2", "feel-secret", "v2+feel-secret"])
def test_v2_hosts_and_feel_secrets_pass(run9b, transform):
    assert run9b(transform(chain())).errors == []


@pytest.mark.parametrize("flaw,expected", [
    ("missing_agent", "1 AI agent sub-process(es) but bindings llm.providers lists 2"),
    ("no_boundary", "Agent_0 has no FAILED_MODEL_CALL error boundary"),
    ("no_error_expression", "Agent_0 does not map FAILED_MODEL_CALL in its error expression"),
    ("literal_key", "Agent_0 does not read its key from"),
])
def test_a_v2_host_is_caught_by_the_same_checks_as_v1(run9b, flaw, expected):
    assert any(expected in m for m in messages(run9b(v2(chain(flaws={flaw}))), "errors"))
