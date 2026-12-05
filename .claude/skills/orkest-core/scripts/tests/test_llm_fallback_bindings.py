"""The model-provider failover choice: engine.js writes agentic.providers[], and both graph tools seed `llm` in the design bindings."""
import importlib.util
import json
import sys
from pathlib import Path

import jsonschema
import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import graph_common as gc  # noqa: E402
import agentic  # noqa: E402
from engine_tools import engine_dirs, tool as engine_tool  # noqa: E402

PRIMARY = {"provider": "openai", "model": "gpt-x", "secretName": "OPENAI_API_KEY"}
BACKUP = {"provider": "groq", "model": "llama", "secretName": "GROQ_API_KEY", "baseUrl": "https://api.groq.com/openai/v1"}


def load(engine, name):
    spec = importlib.util.spec_from_file_location(f"{engine}_{name}_llm", engine_tool(engine, f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    for _d in reversed(engine_dirs(engine)):
        sys.path.insert(0, str(_d))
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def projects(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "PROJECTS_DIR", tmp_path / "projects")
    return tmp_path / "projects"


def record(projects, slug, value):
    state = projects / slug / ".agents"
    state.mkdir(parents=True)
    (state / "generation-state.json").write_text(json.dumps({"engine": "camunda", "stages": {}, "agentic": value}), encoding="utf-8")


def test_the_binding_lists_the_providers_in_order_with_the_defaults(projects):
    record(projects, "demo", {"enabled": True, **PRIMARY, "providers": [PRIMARY, BACKUP]})
    assert agentic.llm_binding("demo") == {"providers": [PRIMARY, BACKUP], "exhaustedWait": "PT15M", "maxWaitCycles": 0}


def test_a_state_written_before_backups_existed_reads_as_one_provider(projects):
    record(projects, "demo", {"enabled": True, **PRIMARY})
    assert agentic.llm_binding("demo")["providers"] == [PRIMARY]


@pytest.mark.parametrize("value", [None, {"enabled": False}])
def test_no_binding_when_the_workflow_is_not_agentic(projects, value):
    record(projects, "demo", value)
    assert agentic.llm_binding("demo") is None


def test_the_binding_keeps_names_only(projects):
    record(projects, "demo", {"enabled": True, **PRIMARY, "apiKey": "sk-should-never-be-copied", "providers": [{**PRIMARY, "apiKey": "sk-nope"}]})
    assert "sk-" not in json.dumps(agentic.llm_binding("demo"))


@pytest.mark.parametrize("engine", ["camunda"])
def test_new_bindings_carry_llm_when_agentic(engine, projects):
    record(projects, "demo", {"enabled": True, **PRIMARY, "providers": [PRIMARY, BACKUP]})
    bindings = load(engine, "doc_to_graph").build_empty_bindings("demo")
    assert bindings["llm"]["providers"] == [PRIMARY, BACKUP]
    assert bindings["llm"]["exhaustedWait"] == "PT15M"


@pytest.mark.parametrize("engine", ["camunda"])
def test_new_bindings_have_no_llm_otherwise(engine, projects):
    record(projects, "demo", {"enabled": False})
    assert "llm" not in load(engine, "doc_to_graph").build_empty_bindings("demo")


def llm_schema(engine):
    schema = json.loads((engine_tool(engine, "graph_schema.json")).read_text(encoding="utf-8"))
    return schema["definitions"]["designBindings"]["properties"]["llm"], schema


def valid(engine, llm):
    sub, schema = llm_schema(engine)
    return not list(jsonschema.Draft7Validator({**sub, "definitions": schema["definitions"]}).iter_errors(llm))


GOOD = {"providers": [PRIMARY, BACKUP], "exhaustedWait": "PT15M", "maxWaitCycles": 0}


@pytest.mark.parametrize("engine", ["camunda"])
class TestSchema:
    def test_a_chain_is_valid(self, engine):
        assert valid(engine, GOOD)

    def test_the_wait_is_an_iso_duration(self, engine):
        assert valid(engine, {**GOOD, "exhaustedWait": "PT5M"})
        assert not valid(engine, {**GOOD, "exhaustedWait": "fifteen minutes"})

    def test_at_most_four_providers_and_at_least_one(self, engine):
        four = [{**PRIMARY, "secretName": f"K{i}"} for i in range(4)]
        assert valid(engine, {**GOOD, "providers": four})
        assert not valid(engine, {**GOOD, "providers": four + [{**PRIMARY, "secretName": "K5"}]})
        assert not valid(engine, {**GOOD, "providers": []})

    def test_a_key_field_or_a_key_shaped_name_is_rejected(self, engine):
        assert not valid(engine, {**GOOD, "providers": [{**PRIMARY, "apiKey": "x"}]})
        assert not valid(engine, {**GOOD, "providers": [{**PRIMARY, "secretName": "sk-proj-abc123"}]})

    def test_max_wait_cycles_is_a_non_negative_integer(self, engine):
        assert not valid(engine, {**GOOD, "maxWaitCycles": -1})
        assert valid(engine, {**GOOD, "maxWaitCycles": 3})
