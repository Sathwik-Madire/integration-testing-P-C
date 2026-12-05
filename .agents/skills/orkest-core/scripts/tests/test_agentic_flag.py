"""The agentic choice (engine.js init --agentic yes|no) decides has.aiAgentSubprocess in Camunda."""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import graph_common as gc  # noqa: E402
import agentic  # noqa: E402
from engine_tools import engine_dirs, tool as engine_tool  # noqa: E402

FLAG = "has.aiAgentSubprocess"


def load(engine, name):
    spec = importlib.util.spec_from_file_location(f"{engine}_{name}_agentic", engine_tool(engine, f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    for _d in reversed(engine_dirs(engine)):
        sys.path.insert(0, str(_d))
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def projects(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "PROJECTS_DIR", tmp_path / "projects")
    return tmp_path / "projects"


def record(projects, slug, agentic_value):
    state = projects / slug / ".agents"
    state.mkdir(parents=True)
    body = {"engine": "camunda", "stages": {}}
    if agentic_value is not None:
        body["agentic"] = agentic_value
    (state / "generation-state.json").write_text(json.dumps(body), encoding="utf-8")


def test_choice_is_read_from_state_and_absent_when_not_chosen(projects):
    assert agentic.agentic_overrides("none") == {}
    record(projects, "yes", {"enabled": True, "provider": "openai", "model": "m", "secretName": "K"})
    record(projects, "no", {"enabled": False})
    record(projects, "unset", None)
    assert agentic.agentic_overrides("yes") == {FLAG: True}
    assert agentic.agentic_overrides("no") == {FLAG: False}
    assert agentic.agentic_overrides("unset") == {}


@pytest.mark.parametrize("engine", ["camunda"])
@pytest.mark.parametrize("choice,expected", [(True, True), (False, False)])
def test_bindings_are_seeded_with_the_choice(engine, choice, expected, projects):
    record(projects, "demo", {"enabled": choice, **({"provider": "openai", "model": "m", "secretName": "K"} if choice else {})})
    bindings = load(engine, "doc_to_graph").build_empty_bindings("demo")
    assert bindings["capabilityOverrides"][FLAG] is expected


@pytest.mark.parametrize("engine", ["camunda"])
def test_bindings_without_a_choice_have_no_agent_override(engine, projects):
    bindings = load(engine, "doc_to_graph").build_empty_bindings("demo")
    assert FLAG not in bindings["capabilityOverrides"]


def test_camunda_schema_allows_the_override():
    schema = json.loads((_SKILLS / "camunda-e2e-pipeline" / "scripts" / "graph_schema.json").read_text(encoding="utf-8"))
    found = []
    def walk(node):
        if isinstance(node, dict):
            if "capabilityOverrides" in node and isinstance(node["capabilityOverrides"], dict):
                found.append(node["capabilityOverrides"])
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
    walk(schema)
    assert any(FLAG in o.get("properties", {}) for o in found)


@pytest.mark.parametrize("engine", ["camunda"])
@pytest.mark.parametrize("override", [True, False])
def test_effective_flag_follows_the_override_both_ways(engine, override, tmp_path):
    graph = {"meta": {"slug": "g"}, "nodes": [], "edges": [], "capabilityFlags": {FLAG: not override}}
    bindings = {"capabilityOverrides": {FLAG: override}}
    g, b = tmp_path / "g-req-graph.json", tmp_path / "g-design-bindings.json"
    g.write_text(json.dumps(graph), encoding="utf-8")
    b.write_text(json.dumps(bindings), encoding="utf-8")
    res = subprocess.run([sys.executable, str(engine_tool(engine, "graph_query.py")), "--graph", str(g), "--bindings", str(b), "effective-capability-flags"], capture_output=True, text=True, encoding="utf-8")
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout)["effective"][FLAG] is override


def test_camunda_check9_runs_for_every_process_whatever_the_agentic_flag_says(tmp_path):
    # The 50 governance rules apply to every Camunda process: the agentic flag no longer switches check [9] off.
    check = load("camunda", "graph_check")
    for graph_flag, override in ((False, True), (True, False), (False, False)):
        report = check.Report("demo")
        graph = {"meta": {"slug": "demo"}, "capabilityFlags": {FLAG: graph_flag}}
        check.check_9_governance_report({"capabilityOverrides": {FLAG: override}}, str(tmp_path), graph, report)
        assert any("No BPMN file found" in e["message"] for e in report.errors)
