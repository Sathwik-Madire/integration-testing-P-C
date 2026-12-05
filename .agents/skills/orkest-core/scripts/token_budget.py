#!/usr/bin/env python3
"""Static instruction-size budget per engine and stage (an ESTIMATE, not billed tokens).

For each engine in .claude/skill-manifest.json and each of its stages it adds up the instruction text a stage loads:
  always   CLAUDE.md + the name and description of every skill and command (what the agent lists up front)
  pipeline the engine's pipeline SKILL.md and the reference files that belong to the stage
  skills   SKILL.md of the stage's required skills ("min") and of required + capability-conditional skills ("max")
  standards the standards files the stage names
Engines without a manifest block (kogito, temporal) get one row: pipeline SKILL.md and all its references, skills not resolved.

Estimate = characters / 4. It ignores what the agent reads on demand (a skill's own references/, graph query output,
project files, conversation history and tool output), so it shows how big the instructions are, never what a build bills.
Billed usage comes from Studio's usage tracking on real builds (docs/token-budget.md).

  python .claude/skills/orkest-core/scripts/token_budget.py                    table
  python .claude/skills/orkest-core/scripts/token_budget.py --json             machine-readable
  python .claude/skills/orkest-core/scripts/token_budget.py --root <dir>       measure another checkout (for example a git worktree of HEAD)
  python .claude/skills/orkest-core/scripts/token_budget.py --context 65536    which stages fit a model window (instructions + headroom; also with --json)
  python .claude/skills/orkest-core/scripts/token_budget.py --update-baseline  rewrite .claude/skills/orkest-core/scripts/tests/token-budget-baseline.json (by hand, only after a number went DOWN)
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
BASELINE = Path(__file__).resolve().parent / "tests" / "token-budget-baseline.json"
CHARS_PER_TOKEN = 4
DEFAULT_HEADROOM = 16000  # tokens kept free for graph query output, project files, conversation and the model's replies (a stated assumption, not a measurement)
NOTE = "estimate (characters / 4), not billed tokens; excludes on-demand reads, tool output and conversation history"

# engine -> pipeline skill (engines that appear in the manifest and those that do not)
PIPELINE_SKILL = {
    "camunda": "camunda-e2e-pipeline",
    "pega-camunda8": "pega-camunda8-e2e-pipeline",
    "camunda7": "camunda7-e2e-pipeline",
    "pega-camunda7": "pega-camunda7-e2e-pipeline",
    "migration": "migrate-pipeline",
    "kogito": "kogito-e2e-pipeline",
    "temporal": "temporal-e2e-pipeline",
}
# Reference files with a name that is not stage-<a>[-<b>]-...: engine -> {stage key: [file stems]}; "*" = every stage.
REFERENCE_OVERRIDES = {
    "pega-camunda7": {"stage-1": ["stage-mapping"], "stage-8": ["stage-tests-pega-coverage"]},
    "pega-camunda8": {"stage-1": ["stage-mapping"], "stage-8": ["stage-tests-pega-coverage"]},
    "migration": {"*": ["stage-details"]},
}


def tokens(chars: int) -> int:
    return (chars + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN


def _read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def _front(text: str) -> dict:
    block = re.match(r"---\r?\n(.*?)\r?\n---", text, re.S)
    out = {}
    if block:
        for m in re.finditer(r"^(name|description):[ \t]*(.*)$", block.group(1), re.M):
            out[m.group(1)] = m.group(2).strip()
    return out


def always_chars(root: Path) -> dict:
    """CLAUDE.md plus the listed name and description of every skill and command."""
    claude_md = len(_read(root / "CLAUDE.md"))
    listing = 0
    for f in sorted((root / ".claude" / "skills").glob("*/SKILL.md")):
        fm = _front(_read(f))
        listing += len(fm.get("name", f.parent.name)) + len(fm.get("description", "")) + 4
    for f in sorted((root / ".claude" / "commands").glob("*.md")):
        listing += len(f.stem) + len(_front(_read(f)).get("description", "")) + 4
    return {"claude_md": claude_md, "skill_listing": listing}


def skill_chars(root: Path, name: str) -> int:
    return len(_read(root / ".claude" / "skills" / name / "SKILL.md"))


def standard_chars(root: Path, name: str) -> int:
    return len(_read(root / ".claude" / "standards" / f"{name}.md"))


def stage_reference_files(skill_dir: Path, engine: str, stage_key: str) -> list[Path]:
    """Reference files of the pipeline skill that belong to a stage key such as stage-3 or security."""
    refs = sorted((skill_dir / "references").glob("*.md")) if (skill_dir / "references").is_dir() else []
    wanted = set(REFERENCE_OVERRIDES.get(engine, {}).get("*", [])) | set(REFERENCE_OVERRIDES.get(engine, {}).get(stage_key, []))
    n = int(stage_key.split("-")[1]) if re.fullmatch(r"stage-\d+", stage_key) else (7 if stage_key == "security" else None)
    out = []
    for f in refs:
        if f.stem in wanted:
            out.append(f)
            continue
        m = re.match(r"stage-(\d+)(?:-(\d+))?-", f.name)
        if m and n is not None:
            lo, hi = int(m.group(1)), int(m.group(2) or m.group(1))
            if lo <= n <= hi:
                out.append(f)
    return out


def _skill_names(entries) -> list[str]:
    return [e["skill"] if isinstance(e, dict) else e for e in entries or []]


def stage_row(root: Path, engine: str, key: str, stage: dict, always: dict) -> dict:
    pipe = PIPELINE_SKILL.get(engine, "")
    pipe_dir = root / ".claude" / "skills" / pipe
    required = _skill_names(stage.get("required"))
    conditional = []
    for field in ("conditional", "phase1-conditional", "phase2-conditional"):
        conditional += _skill_names(stage.get(field))
    conditional = [c for c in dict.fromkeys(conditional) if c not in required]
    refs = stage_reference_files(pipe_dir, engine, key)
    parts = {
        "always": sum(always.values()),
        "pipeline_skill": len(_read(pipe_dir / "SKILL.md")),
        "references": sum(len(_read(f)) for f in refs),
        "required_skills": sum(skill_chars(root, s) for s in required),
        "conditional_skills": sum(skill_chars(root, s) for s in conditional),
        "standards": sum(standard_chars(root, s) for s in stage.get("standards", [])),
    }
    base = sum(v for k, v in parts.items() if k != "conditional_skills")
    return {"engine": engine, "stage": key, "chars_min": base, "chars_max": base + parts["conditional_skills"],
            "tokens_min": tokens(base), "tokens_max": tokens(base + parts["conditional_skills"]), "parts": parts,
            "required": required, "conditional": conditional}


def whole_pipeline_row(root: Path, engine: str, always: dict) -> dict:
    pipe_dir = root / ".claude" / "skills" / PIPELINE_SKILL[engine]
    refs = sorted((pipe_dir / "references").glob("*.md")) if (pipe_dir / "references").is_dir() else []
    parts = {"always": sum(always.values()), "pipeline_skill": len(_read(pipe_dir / "SKILL.md")),
             "references": sum(len(_read(f)) for f in refs), "required_skills": 0, "conditional_skills": 0, "standards": 0}
    total = sum(parts.values())
    return {"engine": engine, "stage": "(all, no manifest)", "chars_min": total, "chars_max": total, "tokens_min": tokens(total),
            "tokens_max": tokens(total), "parts": parts, "required": [], "conditional": []}


def compute(root: Path = REPO) -> dict:
    root = Path(root)
    manifest = json.loads(_read(root / ".claude" / "skill-manifest.json") or "{}")
    engines = manifest.get("engines", {})
    always = always_chars(root)
    rows = []
    for engine in PIPELINE_SKILL:
        block = engines.get(engine)
        if block and block.get("stages"):
            rows += [stage_row(root, engine, k, v, always) for k, v in block["stages"].items()]
        elif (root / ".claude" / "skills" / PIPELINE_SKILL[engine] / "SKILL.md").exists():
            rows.append(whole_pipeline_row(root, engine, always))
    return {"note": NOTE, "chars_per_token": CHARS_PER_TOKEN, "always": always, "always_tokens": tokens(sum(always.values())), "rows": rows}


def render(result: dict) -> str:
    lines = ["Static instruction budget: " + result["note"],
             "always loaded: CLAUDE.md %d + skill/command listing %d chars = ~%d tokens" % (
                 result["always"]["claude_md"], result["always"]["skill_listing"], result["always_tokens"]), "",
             "%-14s %-18s %10s %10s" % ("engine", "stage", "tokens min", "tokens max")]
    for r in result["rows"]:
        lines.append("%-14s %-18s %10d %10d" % (r["engine"], r["stage"], r["tokens_min"], r["tokens_max"]))
    return "\n".join(lines)


def fit_status(row: dict, context: int, headroom: int) -> str:
    """fits: even the largest load plus headroom is inside the window; fits-core-only: only the load without the
    capability-conditional skills fits; does-not-fit: not even that."""
    if row["tokens_max"] + headroom <= context:
        return "fits"
    if row["tokens_min"] + headroom <= context:
        return "fits-core-only"
    return "does-not-fit"


def fit_report(result: dict, context: int, headroom: int = DEFAULT_HEADROOM) -> dict:
    """Per engine and stage: does the static instruction load plus `headroom` tokens fit a `context` window? An estimate."""
    rows = [{"engine": r["engine"], "stage": r["stage"], "tokens_min": r["tokens_min"], "tokens_max": r["tokens_max"],
             "status": fit_status(r, context, headroom)} for r in result["rows"]]
    counts = {k: sum(1 for r in rows if r["status"] == k) for k in ("fits", "fits-core-only", "does-not-fit")}
    return {"note": NOTE + "; headroom is an assumption you can change with --headroom", "context_tokens": context,
            "headroom_tokens": headroom, "counts": counts, "rows": rows}


def render_fit(rep: dict) -> str:
    words = {"fits": "fits", "fits-core-only": "fits without optional skills", "does-not-fit": "does NOT fit"}
    lines = ["Fit for a %d-token window (instructions + %d tokens headroom): %s" % (rep["context_tokens"], rep["headroom_tokens"], rep["note"]), "",
             "%-14s %-18s %10s %10s  %s" % ("engine", "stage", "tokens min", "tokens max", "result")]
    for r in rep["rows"]:
        lines.append("%-14s %-18s %10d %10d  %s" % (r["engine"], r["stage"], r["tokens_min"], r["tokens_max"], words[r["status"]]))
    c = rep["counts"]
    lines += ["", "%d fit, %d fit without optional skills, %d do not fit" % (c["fits"], c["fits-core-only"], c["does-not-fit"])]
    return "\n".join(lines)


def baseline_of(result: dict) -> dict:
    return {f"{r['engine']}/{r['stage']}": r["chars_max"] for r in result["rows"]}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--root", default=str(REPO))
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--context", type=int, default=0, help="model context window in tokens: list which stages fit it")
    ap.add_argument("--headroom", type=int, default=DEFAULT_HEADROOM, help="tokens kept free besides the instructions (default %d)" % DEFAULT_HEADROOM)
    ap.add_argument("--update-baseline", action="store_true")
    a = ap.parse_args(argv)
    result = compute(Path(a.root))
    if a.update_baseline:
        BASELINE.write_text(json.dumps(baseline_of(result), indent=1, sort_keys=True) + "\n", encoding="utf-8")
        print("baseline rewritten:", BASELINE)
        return 0
    if a.context:
        if a.context < 1 or a.headroom < 0:
            ap.error("--context must be positive and --headroom not negative")
        rep = fit_report(result, a.context, a.headroom)
        print(json.dumps(rep, indent=1) if a.json else render_fit(rep))
        return 0
    print(json.dumps(result, indent=1) if a.json else render(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
