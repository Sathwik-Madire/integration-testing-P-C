"""Kogito and Temporal honour the person's signed choices: choices_pending.py reads them, graph_check check [3b] enforces them (a required choice that is
missing included), and an id from another engine is never accepted. The option ids come from configuration/connector-options.json."""
import hashlib
import hmac
import importlib.util
import json
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import connector_options as co  # noqa: E402
import graph_common as gc  # noqa: E402
from engine_tools import engine_dirs, tool as engine_tool  # noqa: E402

KEY = "ef" * 32
ENGINES = ["kogito", "temporal"]


def load(engine, name):
    for _d in reversed(engine_dirs(engine)):
        sys.path.insert(0, str(_d))
    spec = importlib.util.spec_from_file_location(f"{engine}_{name}_under_test", engine_tool(engine, f"{name}.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write(tmp_path, engine, choices, required=True):
    graph = tmp_path / "demo-req-graph.json"
    graph.write_text(json.dumps({"nodes": [{"id": "N1", "type": co.node_type(engine)}]}), encoding="utf-8")
    body = {"schemaVersion": 1, "required": required, "choices": choices}
    sig = hmac.new(bytes.fromhex(KEY), gc.canonical(body).encode("ascii"), hashlib.sha256).hexdigest()
    (tmp_path / "demo-connector-choices.json").write_text(json.dumps({**body, "signature": sig}), encoding="utf-8")
    key = tmp_path / "choice-key"
    key.write_text(KEY, encoding="utf-8")
    return graph, key


def pick(option):
    return {"decision": "user", "source": "engine", "templateId": option}


def bindings(engine, mechanism):
    """The design bindings that carry `mechanism` for node N1."""
    if engine == "kogito":
        return {"integrationBindings": [{"integrationNodeId": "N1", "mechanism": mechanism}]}
    if mechanism == "signal":
        return {"interactionBindings": [{"interactionNodeId": "N1", "kind": "signal"}]}
    return {"activityBindings": [{"activityNodeId": "N1", "isLocalActivity": mechanism == "local-activity"}]}


class Report:
    def __init__(self):
        self.errors = []
        self.begun = None

    def begin(self, n, name):
        self.begun = n

    def error(self, m):
        self.errors.append(m)

    def ok(self, m):
        pass


def cases():
    for engine in ENGINES:
        for option, mechanism in co.mechanisms(engine).items():
            yield pytest.param(engine, option, mechanism, id=option)


@pytest.mark.parametrize("engine,option,mechanism", cases())
def test_the_persons_pick_is_read_and_enforced(tmp_path, capsys, engine, option, mechanism):
    graph, key = write(tmp_path, engine, {"N1": pick(option)})
    assert load(engine, "choices_pending").run(graph, key) == 0 and f"USER N1 {option}" in capsys.readouterr().out
    check = load(engine, "graph_check")
    r = Report()
    check.check_3b(bindings(engine, mechanism), graph, r, key)
    assert r.errors == [] and r.begun == "3b"
    other = next(m for m in co.mechanisms(engine).values() if m != mechanism)
    r = Report()
    check.check_3b(bindings(engine, other), graph, r, key)
    assert any(f"the person chose {option}" in m for m in r.errors)


@pytest.mark.parametrize("engine", ENGINES)
def test_a_choice_still_to_make_waits_in_the_read_and_fails_the_check(tmp_path, capsys, engine):
    """Studio writes the signed required file for Kogito and Temporal too: empty means the person has not chosen yet."""
    graph, key = write(tmp_path, engine, {})
    assert load(engine, "choices_pending").run(graph, key) == 1 and "AWAITING-CHOICE" in capsys.readouterr().out
    r = Report()
    load(engine, "graph_check").check_3b({}, graph, r, key)
    assert any("has not chosen" in m for m in r.errors)


@pytest.mark.parametrize("engine", ENGINES)
def test_agent_foreign_skip_and_no_file(tmp_path, capsys, engine):
    mod, check = load(engine, "choices_pending"), load(engine, "graph_check")
    mechanisms = list(co.mechanisms(engine).values())
    graph, key = write(tmp_path, engine, {"N1": {"decision": "agent"}})
    assert mod.run(graph, key) == 0 and "AGENT N1" in capsys.readouterr().out
    r = Report()
    check.check_3b(bindings(engine, mechanisms[0]), graph, r, key)
    assert r.errors == []
    r = Report()
    check.check_3b({}, graph, r, key)
    assert any("nothing is bound" in m for m in r.errors)
    foreign = "c7-http-connect" if engine == "kogito" else "kogito-bean"
    graph, key = write(tmp_path, engine, {"N1": pick(foreign)})
    r = Report()
    check.check_3b(bindings(engine, mechanisms[0]), graph, r, key)
    assert any(f"{foreign!r} is not one of the {engine} options (" in m for m in r.errors)
    assert mod.run(graph, key) == 1
    out = capsys.readouterr().out
    assert "CHOICES-INVALID" in out and foreign in out and "CHOICES-READ" not in out
    graph, key = write(tmp_path, engine, {"N1": {"decision": "skip"}})
    r = Report()
    check.check_3b(bindings(engine, mechanisms[0]), graph, r, key)
    assert any("nothing may be bound" in m for m in r.errors)
    r = Report()
    check.check_3b(bindings(engine, mechanisms[0]), tmp_path / "none-req-graph.json", r, key)
    assert r.errors == []


@pytest.mark.parametrize("engine", ENGINES)
def test_without_a_file_nothing_blocks(tmp_path, engine):
    graph = tmp_path / "demo-req-graph.json"
    graph.write_text(json.dumps({"nodes": [{"id": "N1", "type": co.node_type(engine)}]}), encoding="utf-8")
    assert load(engine, "choices_pending").run(graph, None) == 0


def test_temporal_update_counts_as_a_signal_binding(tmp_path):
    graph, key = write(tmp_path, "temporal", {"N1": pick("temporal-signal")})
    r = Report()
    load("temporal", "graph_check").check_3b({"interactionBindings": [{"interactionNodeId": "N1", "kind": "update"}]}, graph, r, key)
    assert r.errors == []


def test_a_forged_file_is_refused_by_the_check(tmp_path):
    graph, key = write(tmp_path, "kogito", {"N1": {"decision": "agent"}})
    path = tmp_path / "demo-connector-choices.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["choices"]["N1"] = pick("kogito-bean")
    path.write_text(json.dumps(data), encoding="utf-8")
    r = Report()
    load("kogito", "graph_check").check_3b({}, graph, r, key)
    assert any("forged" in m for m in r.errors)


@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("bad", ["kogito-bean", 7, None, ["agent"]])
def test_a_malformed_entry_makes_the_file_invalid_in_the_read_and_the_check(tmp_path, capsys, engine, bad):
    graph, key = write(tmp_path, engine, {"N1": bad})
    assert load(engine, "choices_pending").run(graph, key) == 1
    out = capsys.readouterr().out
    assert "CHOICES-INVALID" in out and "CHOICES-READ" not in out
    r = Report()
    load(engine, "graph_check").check_3b({}, graph, r, key)
    assert any("unreadable entry" in m for m in r.errors)
