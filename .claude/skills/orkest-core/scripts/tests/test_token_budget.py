"""Static token budget: the numbers only fall (baseline: token-budget-baseline.json) and the tool counts what it says.

An ESTIMATE (characters / 4), not billed tokens. When a number went down, lower the baseline by hand:
python .claude/skills/orkest-core/scripts/token_budget.py --update-baseline. This test never rewrites it.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import token_budget as tb  # noqa: E402

BASE = json.loads(tb.BASELINE.read_text(encoding="utf-8"))


def test_no_stage_loads_more_instruction_text_than_the_baseline():
    got = tb.baseline_of(tb.compute())
    worse = [f"{k}: {BASE.get(k)} -> {v} chars" for k, v in got.items() if k not in BASE or v > BASE[k]]
    better = [f"{k}: {BASE[k]} -> {got.get(k)}" for k in BASE if got.get(k, 0) < BASE[k]]
    if better:
        print("\nSmaller than the baseline. Lower it: python .claude/skills/orkest-core/scripts/token_budget.py --update-baseline\n  " + "\n  ".join(better))
    assert not worse, "A stage loads more instruction text (chars_max) than the baseline allows:\n  " + "\n  ".join(worse)


def test_every_engine_has_rows():
    engines = {r["engine"] for r in tb.compute()["rows"]}
    assert engines == set(tb.PIPELINE_SKILL)


def _repo(tmp_path, manifest):
    def put(rel, text):
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    put("CLAUDE.md", "x" * 100)
    put(".claude/skills/pipe/SKILL.md", "---\nname: pipe\ndescription: abcd\n---\n" + "p" * 40)
    put(".claude/skills/pipe/references/stage-1-plan.md", "r" * 8)
    put(".claude/skills/pipe/references/stage-3-6-build.md", "b" * 12)
    put(".claude/skills/req/SKILL.md", "---\nname: req\ndescription: r\n---\n" + "q" * 20)
    put(".claude/skills/opt/SKILL.md", "---\nname: opt\ndescription: o\n---\n" + "o" * 60)
    put(".claude/standards/std.md", "s" * 16)
    put(".claude/skill-manifest.json", json.dumps(manifest))
    return tmp_path


def test_synthetic_manifest_counts_each_part(tmp_path, monkeypatch):
    monkeypatch.setattr(tb, "PIPELINE_SKILL", {"eng": "pipe"})
    monkeypatch.setattr(tb, "REFERENCE_OVERRIDES", {})
    manifest = {"engines": {"eng": {"stages": {
        "stage-1": {"required": [], "conditional": [], "standards": []},
        "stage-4": {"required": ["req"], "conditional": [{"skill": "opt", "capability": "c"}], "standards": ["std"]},
        "security": {"required": [], "conditional": [], "standards": []},
    }}}}
    result = tb.compute(_repo(tmp_path, manifest))
    rows = {r["stage"]: r for r in result["rows"]}
    always = result["always"]
    assert always["claude_md"] == 100
    pipe_chars = len(tb._read(tmp_path / ".claude/skills/pipe/SKILL.md"))
    assert rows["stage-1"]["parts"]["references"] == 8 and rows["stage-1"]["parts"]["pipeline_skill"] == pipe_chars
    assert rows["stage-4"]["parts"]["references"] == 12            # stage-3-6 covers 4
    assert rows["stage-4"]["parts"]["required_skills"] == len(tb._read(tmp_path / ".claude/skills/req/SKILL.md"))
    assert rows["stage-4"]["chars_max"] - rows["stage-4"]["chars_min"] == len(tb._read(tmp_path / ".claude/skills/opt/SKILL.md"))
    assert rows["stage-4"]["parts"]["standards"] == 16
    assert rows["security"]["parts"]["references"] == 0            # stage 7-9 file does not exist here, stage-3-6 does not cover 7
    assert tb.tokens(9) == 3 and tb.tokens(8) == 2
    assert "not billed tokens" in result["note"]


def test_engine_without_a_manifest_block_gets_one_whole_pipeline_row(tmp_path, monkeypatch):
    monkeypatch.setattr(tb, "PIPELINE_SKILL", {"nomanifest": "pipe"})
    result = tb.compute(_repo(tmp_path, {"engines": {}}))
    assert [r["stage"] for r in result["rows"]] == ["(all, no manifest)"]
    assert result["rows"][0]["parts"]["references"] == 20


def test_a_bigger_stage_would_exceed_a_baseline(tmp_path, monkeypatch):
    monkeypatch.setattr(tb, "PIPELINE_SKILL", {"eng": "pipe"})
    root = _repo(tmp_path, {"engines": {"eng": {"stages": {"stage-1": {"required": ["req"], "conditional": [], "standards": []}}}}})
    before = tb.baseline_of(tb.compute(root))
    (root / ".claude/skills/req/SKILL.md").write_text("---\nname: req\ndescription: r\n---\n" + "q" * 500, encoding="utf-8")
    after = tb.baseline_of(tb.compute(root))
    assert after["eng/stage-1"] > before["eng/stage-1"]


def test_cli_json_and_table(tmp_path, capsys):
    assert tb.main(["--json"]) == 0
    assert json.loads(capsys.readouterr().out)["rows"]
    assert tb.main([]) == 0
    assert "not billed tokens" in capsys.readouterr().out


def _row(lo, hi):
    return {"engine": "e", "stage": "s", "tokens_min": lo, "tokens_max": hi}


def test_fit_status_three_outcomes():
    assert tb.fit_status(_row(10, 20), 40, 10) == "fits"
    assert tb.fit_status(_row(10, 40), 30, 10) == "fits-core-only"
    assert tb.fit_status(_row(25, 40), 30, 10) == "does-not-fit"
    assert tb.fit_status(_row(20, 20), 30, 10) == "fits"  # exactly full counts as fitting


def test_fit_report_counts_and_json(capsys):
    rep = tb.fit_report(tb.compute(), 32768)
    assert rep["context_tokens"] == 32768 and rep["headroom_tokens"] == tb.DEFAULT_HEADROOM
    assert sum(rep["counts"].values()) == len(rep["rows"]) == len(tb.compute()["rows"])
    big = tb.fit_report(tb.compute(), 10_000_000)
    assert big["counts"]["fits"] == len(big["rows"])
    assert tb.fit_report(tb.compute(), 1000)["counts"]["does-not-fit"] == len(rep["rows"])
    assert tb.main(["--context", "65536", "--json"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["context_tokens"] == 65536 and "estimate" in out["note"]
    assert tb.main(["--context", "131072", "--headroom", "8000"]) == 0
    assert "131072-token window" in capsys.readouterr().out


def test_context_rejects_negative_headroom():
    import pytest
    with pytest.raises(SystemExit):
        tb.main(["--context", "100", "--headroom", "-1"])
