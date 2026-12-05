"""The connector profile of each engine: graph_common's table equals the registry in engine.js, only Camunda 8 has a connector-matrix phase,
and the Kogito and Temporal tools never ask for a Camunda 8 connector."""
import json
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
import graph_common as gc  # noqa: E402
import graph_query  # noqa: E402


def test_python_table_equals_the_engine_registry():
    out = subprocess.run(["node", "-e", "const {ENGINES}=require('./.claude/skills/orkest-core/scripts/generation-state/engine.js');console.log(JSON.stringify(Object.fromEntries(Object.entries(ENGINES).map(([k,v])=>[k,v.connectorProfile]))))"],
                         cwd=Path(__file__).resolve().parents[5], capture_output=True, text=True, check=True).stdout
    assert json.loads(out) == gc.CONNECTOR_PROFILES


def project(tmp_path, engine):
    req = tmp_path / "projects" / "demo" / "requirements"
    req.mkdir(parents=True)
    state = req.parent / ".agents"
    state.mkdir()
    (state / "generation-state.json").write_text(json.dumps({"engine": engine}), encoding="utf-8")
    return req / "demo-req-graph.json"


@pytest.mark.parametrize("engine,profile", [("camunda", "camunda8"), ("pega-camunda8", "camunda8"), ("camunda7", "camunda7"), ("pega-camunda7", "camunda7"), ("kogito", "kogito"), ("temporal", "temporal")])
def test_profile_is_read_from_the_project_state(tmp_path, engine, profile):
    assert gc.connector_profile_for(project(tmp_path, engine)) == profile


def test_no_state_means_camunda8(tmp_path):
    assert gc.connector_profile_for(tmp_path / "projects" / "x" / "requirements" / "x-req-graph.json") == "camunda8"


GRAPH = {"nodes": [{"id": "C1", "type": "connector"}]}


def test_phase1_waits_for_a_connector_only_on_camunda8(capsys):
    assert graph_query.cmd_phase1_pending(GRAPH, {}, profile="camunda8") == 1
    for profile in ("camunda7", "kogito", "temporal"):
        assert graph_query.cmd_phase1_pending(GRAPH, {}, profile=profile) == 0
    assert "PHASE1-NOT-APPLICABLE" in capsys.readouterr().out


@pytest.mark.parametrize("engine", ["kogito", "temporal"])
def test_kogito_and_temporal_tools_never_ask_for_camunda8_connectors(engine):
    for f in (TOOLS / engine).glob("*.py"):
        text = f.read_text(encoding="utf-8")
        assert "connectorBindings" not in text and "io.camunda" not in text and "ootbTemplateHint" not in text, f.name
