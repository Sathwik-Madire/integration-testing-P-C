"""--model-id replaces the placeholder extraction provenance in every engine; without it nothing changes."""
import json
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402
from engine_tools import engine_dirs, tool as engine_tool  # noqa: E402

KEYS = {
    "camunda": ["actors", "steps", "decisions", "connectors", "openQuestions"],
}
BRD = "A clerk reviews each request and records the outcome."


def run(engine, tmp_path, *extra):
    brd = tmp_path / "brd.md"
    brd.write_text(BRD, encoding="utf-8")
    ext = tmp_path / "projects" / "request-review" / "requirements" / "ext.json"
    ext.parent.mkdir(parents=True)
    ext.write_text(json.dumps({
        "extractionModel": "claude-code", "extractionModelVersion": "current-session",
        "sources": {"S1": {"sourceSha256": gc.sha256_file(brd), "extraction": {k: [] for k in KEYS[engine]}}},
    }), encoding="utf-8")
    name = "Request Review"
    proc = subprocess.run(
        [sys.executable, str(engine_tool(engine, "doc_to_graph.py")), "--sources", str(brd), "--project-name", name,
         "--semantic-extraction", str(ext), "--force-refresh", *extra],
        cwd=tmp_path, capture_output=True, text=True)
    graph = next(tmp_path.glob("projects/*/requirements/*-req-graph.json"), None)
    return proc, (json.loads(graph.read_text(encoding="utf-8")) if graph else None)


@pytest.mark.parametrize("engine", sorted(KEYS))
def test_model_id_replaces_the_placeholder_provenance(engine, tmp_path):
    proc, graph = run(engine, tmp_path, "--model-id", "claude-sonnet-5-5")
    assert proc.returncode == 0, proc.stderr[-800:]
    source = graph["meta"]["sources"][0]
    assert (source["extractionModel"], source["extractionModelVersion"]) == ("claude-sonnet-5-5", "claude-sonnet-5-5")


@pytest.mark.parametrize("engine", sorted(KEYS))
def test_default_provenance_is_unchanged_without_model_id(engine, tmp_path):
    proc, graph = run(engine, tmp_path)
    assert proc.returncode == 0, proc.stderr[-800:]
    source = graph["meta"]["sources"][0]
    assert (source["extractionModel"], source["extractionModelVersion"]) == ("claude-code", "current-session")


def test_apply_model_id_only_touches_placeholders():
    assert gc.apply_model_id("claude-code", "current-session", "m-1") == ("m-1", "m-1")
    assert gc.apply_model_id("claude-code", "current-session", None) == ("claude-code", "current-session")
    assert gc.apply_model_id("heuristic", "n/a", "m-1") == ("heuristic", "n/a")
    assert gc.apply_model_id("claude-code", "test", "m-1") == ("m-1", "test")
