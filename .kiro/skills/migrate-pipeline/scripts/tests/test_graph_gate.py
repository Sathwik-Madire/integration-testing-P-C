"""The graph stage's evidence gate: a trustworthy inventory graph, or a plain reason why not."""
from __future__ import annotations

import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
import graph_gate  # noqa: E402


def project(tmp_path: Path, inventory) -> Path:
    root = tmp_path / "demo"
    (root / "migration").mkdir(parents=True)
    text = inventory if isinstance(inventory, str) else json.dumps(inventory)
    (root / "migration" / "demo-c7-inventory.json").write_text(text, encoding="utf-8")
    return root


GOOD = {
    "nodes": [
        {"id": "proc:P", "type": "process", "processId": "P"},
        {"id": "el:P/a", "type": "element", "processId": "P"},
        {"id": "el:P/b", "type": "element", "processId": "P"},
    ],
    "edges": [{"from": "el:P/a", "to": "el:P/b", "rel": "next"}],
}


def states(root: Path) -> dict[str, str]:
    report = graph_gate.evaluate(graph_gate.Project(root))
    return {r["check"]: r["state"] for r in report["rows"]}


def test_a_consistent_graph_is_ready(tmp_path):
    root = project(tmp_path, GOOD)
    assert graph_gate.main(["--project", str(root)]) == 0
    assert set(states(root).values()) == {"ok"}


def test_a_graph_without_a_process_fails(tmp_path):
    root = project(tmp_path, {"nodes": [{"id": "cfg:1", "type": "config"}], "edges": []})
    assert states(root)["has_process"] == "failed"
    assert graph_gate.main(["--project", str(root)]) == 1


def test_a_dangling_edge_fails_and_names_it(tmp_path):
    bad = {**GOOD, "edges": [{"from": "el:P/a", "to": "el:P/missing", "rel": "next"}]}
    root = project(tmp_path, bad)
    assert states(root)["edges_linked"] == "failed"
    detail = [r["detail"] for r in graph_gate.evaluate(graph_gate.Project(root))["rows"] if r["check"] == "edges_linked"][0]
    assert "el:P/missing" in detail


def test_duplicate_ids_and_a_step_without_a_process_fail(tmp_path):
    bad = {"nodes": [*GOOD["nodes"], {"id": "proc:P", "type": "process", "processId": "P"}, {"id": "el:Q/x", "type": "element", "processId": "Q"}], "edges": []}
    root = project(tmp_path, bad)
    result = states(root)
    assert result["ids_unique"] == "failed" and result["steps_owned"] == "failed"


def test_an_unreadable_inventory_is_a_failed_row_not_a_crash(tmp_path):
    for text in ("not json", "[]", json.dumps({"nodes": "x", "edges": []})):
        root = project(tmp_path / str(abs(hash(text))), text)
        assert states(root) == {"parses": "failed"}
        assert graph_gate.main(["--project", str(root)]) == 1
