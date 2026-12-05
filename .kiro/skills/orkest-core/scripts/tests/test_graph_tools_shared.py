"""What the Camunda graph tools print (the aligned tables) and the Stage 8 phase helpers they share through graph_common."""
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
from engine_tools import engine_dirs, tool as engine_tool  # noqa: E402

QUESTIONS = [
    {"id": "OQ-1", "type": "open-question", "severity": "blocking", "resolutionStatus": "open", "text": "Who approves a refund?"},
    {"id": "OQ-22", "type": "open-question", "severity": "advisory", "resolutionStatus": "assumed", "text": "x" * 120},
]
STEP = {"id": "S-1", "type": "step", "seq": 1, "summary": "Receive the ticket"}


def reference_table(rows, keys):
    widths = {k: max([len(k)] + [len(str(r.get(k, ""))) for r in rows]) for k in keys}
    lines = [" | ".join(k.ljust(widths[k]) for k in keys), "-+-".join("-" * widths[k] for k in keys)]
    lines += [" | ".join(str(r.get(k, "")).ljust(widths[k]) for k in keys) for r in rows]
    return "\n".join(lines) + "\n"


def query(engine, graph_path, *args):
    return subprocess.run([sys.executable, str(engine_tool(engine, "graph_query.py")), "--graph", str(graph_path), *args],
                          capture_output=True, text=True, encoding="utf-8")


@pytest.fixture
def graph(tmp_path):
    path = tmp_path / "g-req-graph.json"
    path.write_text(json.dumps({"meta": {"slug": "g"}, "nodes": [*QUESTIONS, STEP], "edges": []}), encoding="utf-8")
    return path


# ---------------------------------------------------------------- the printed tables


def test_open_questions_prints_an_aligned_table_with_text_cut_at_80(graph):
    res = query("camunda", graph, "open-questions")
    rows = [{"id": q["id"], "severity": q["severity"], "status": q["resolutionStatus"], "text": q["text"][:80]} for q in QUESTIONS]
    assert res.returncode == 0
    assert res.stdout == reference_table(rows, ["id", "severity", "status", "text"])


def test_open_questions_filter_keeps_only_matching_nodes(graph):
    res = query("camunda", graph, "open-questions", "--filter", "severity=blocking")
    assert res.stdout == reference_table(
        [{"id": "OQ-1", "severity": "blocking", "status": "open", "text": "Who approves a refund?"}], ["id", "severity", "status", "text"])


def test_open_questions_says_so_when_none_match(graph):
    res = query("camunda", graph, "open-questions", "--filter", "severity=nothing")
    assert res.returncode == 0
    assert "No open questions" in res.stdout


def test_steps_table_is_aligned_to_the_widest_cell(graph):
    res = query("camunda", graph, "steps")
    assert res.returncode == 0
    lines = res.stdout.splitlines()
    assert len(lines) == 3
    assert set(lines[1]) <= {"-", "+"}
    assert len({line.index("|") for line in (lines[0], lines[2])}) == 1
    assert "Receive the ticket" in lines[2]


def test_steps_ids_only_lists_just_the_steps(graph):
    assert query("camunda", graph, "steps", "--format", "ids-only").stdout == "S-1\n"


def load_check(engine):
    spec = importlib.util.spec_from_file_location(f"{engine}_graph_check_under_test", engine_tool(engine, "graph_check.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_phases_to_run_names_the_reports_a_run_writes():
    assert gc.phases_to_run("code") == ("code",)
    assert gc.phases_to_run("tests") == ("tests",)
    assert gc.phases_to_run("all") == ("code",)


def test_camunda_report_keeps_its_own_shape(tmp_path, capsys):
    report = load_check("camunda").Report("demo")
    report.error("CHECK-1", "bad", "why")
    report.warn("CHECK-2", "meh")
    report.ok("CHECK-3", "good")
    assert report.summary() == 1
    report.write_report(tmp_path)
    out = capsys.readouterr().out
    assert "  ERROR [CHECK-1] bad | why\n  WARN  [CHECK-2] meh\n  OK    [CHECK-3] good\n" in out
    rows = [json.loads(line) for line in (tmp_path / "demo-graph-check-report.jsonl").read_text(encoding="utf-8").splitlines()]
    assert rows == [{"level": "ERROR", "check": "CHECK-1", "message": "bad", "detail": "why"},
                    {"level": "WARNING", "check": "CHECK-2", "message": "meh", "detail": ""}]
