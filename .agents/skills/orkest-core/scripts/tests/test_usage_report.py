"""usage_report.py: what the Claude Code sessions of a build used, with helpers counted once, per stage."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import usage_report as ur  # noqa: E402

PRICES = [{"idPrefix": "m-", "input": 1, "output": 10, "cacheRead": 0.1, "cacheWrite5m": 2, "cacheWrite1h": 4}]


def call(mid, at="2026-11-11T08:00:00.000Z", inp=0, read=0, write=0, out=10, model="m-1"):
    usage = {"input_tokens": inp, "output_tokens": out, "cache_read_input_tokens": read, "cache_creation_input_tokens": write}
    return json.dumps({"type": "assistant", "timestamp": at, "message": {"id": mid, "model": model, "usage": usage}})


def session(root, sid, main, helpers=None):
    folder = root / "some-project"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{sid}.jsonl").write_text("\n".join(main), encoding="utf-8")
    for name, lines in (helpers or {}).items():
        file = folder / sid / "subagents" / f"{name}.jsonl"
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("\n".join(lines), encoding="utf-8")


def test_helpers_are_counted_once(tmp_path):
    session(tmp_path, "s1", [call("m1", out=100), call("m1", out=100)], {"a": [call("m1", out=100), call("h1", out=40)]})
    got = ur.report(["s1"], tmp_path, PRICES)
    assert got["tokens"]["output"] == 140
    assert got["helpers"]["tokens"]["output"] == 40
    assert got["usd"] == 140 * 10 / 1e6 and got["helpers"]["usd"] == 40 * 10 / 1e6
    assert got["sessionsFound"] == 1 and got["sessionsMissing"] == []


def test_stages_split_by_when_their_work_ended_with_size_and_rebuilds(tmp_path):
    session(tmp_path, "s1", [
        call("m1", at="2026-11-11T08:00:00Z", write=40_000),
        call("m2", at="2026-11-11T08:10:00Z", write=80_000),          # cache lost and written again
        call("m3", at="2026-11-11T09:00:00Z", write=20_000),          # made shorter, not a rebuild
    ])
    got = ur.report(["s1"], tmp_path, PRICES, stage_ends=[("plan", ur.seconds("2026-11-11T08:30:00Z"))])
    stages = {s["id"]: s for s in got["stages"]}
    assert stages["plan"]["conversation"] == {"average": 60_000, "largest": 80_000, "rebuilds": 1}
    assert stages["after"]["conversation"] == {"average": 20_000, "largest": 20_000, "rebuilds": 0}


def test_a_session_or_price_that_is_missing_is_said_not_guessed(tmp_path):
    session(tmp_path, "s1", [call("m1", model="unlisted")])
    got = ur.report(["s1", "nope"], tmp_path, PRICES)
    assert got["sessionsMissing"] == ["nope"]
    assert got["unpricedModels"] == ["unlisted"] and got["usd"] == 0


def test_project_sessions_and_stage_times(tmp_path):
    project = tmp_path / "projects" / "demo"
    (project / ".agents").mkdir(parents=True)
    (project / ".agents" / "cost-sessions.json").write_text(json.dumps({"sessions": [{"id": "a", "agent": "claude"}, {"id": "b", "agent": "codex"}, "c"]}), encoding="utf-8")
    (project / ".agents" / "generation-state.json").write_text(json.dumps({"stages": {
        "bpmn": {"versions": [{"createdAt": "2026-11-11T09:00:00Z"}]}, "plan": {"versions": [{"createdAt": "2026-11-11T07:00:00Z"}, {"createdAt": "2026-11-11T08:00:00Z"}]}}}), encoding="utf-8")
    assert ur.project_sessions(project) == ["a", "c"]
    assert ur.project_stage_ends(project) == [("plan", ur.seconds("2026-11-11T08:00:00Z")), ("bpmn", ur.seconds("2026-11-11T09:00:00Z"))]


def test_cli_prints_json_and_a_table(tmp_path, capsys):
    session(tmp_path, "s1", [call("m1")])
    assert ur.main(["--session", "s1", "--transcripts", str(tmp_path), "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["tokens"]["output"] == 10
    assert ur.main(["--session", "s1", "--transcripts", str(tmp_path)]) == 0
    assert "helpers" in capsys.readouterr().out
    assert ur.main(["--session", "nope", "--transcripts", str(tmp_path)]) == 1
