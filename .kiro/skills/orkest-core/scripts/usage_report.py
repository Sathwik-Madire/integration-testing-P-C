#!/usr/bin/env python3
"""What the Claude Code sessions of a build used: tokens and list-price estimate, the helpers' share, and per stage how much
the main conversation carried into each request and how often its cache was written again.

    python .claude/skills/orkest-core/scripts/usage_report.py --project projects/<slug> [--json]
    python .claude/skills/orkest-core/scripts/usage_report.py --session <id> [--session <id>] [--transcripts <folder>] [--json]

Reads only numbers from the transcripts under ~/.claude/projects (never message text). It follows the rules of Studio's cost
page (apps/studio/server/src/cost.ts): one record per message id, helper files counted once. Claude Code only: the other
coding agents are covered, as far as they keep records, by Studio's own page. Prices: .claude/skills/orkest-core/scripts/claude-prices.json.
"""
import argparse
import datetime
import json
import os
import sys
from pathlib import Path

import project_paths as pp
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[4]
PRICES_FILE = _SKILLS / "orkest-core" / "scripts" / "claude-prices.json"
RUN_FILE = ROOT / "configuration" / "agent-run.json"
KEPT_SHARE = 0.6          # a call reading back less than this share of the conversation before it lost its cache
REBUILD_FROM_TOKENS = 20_000
KINDS = ("input", "output", "cacheRead", "cacheWrite")


def seconds(stamp: str) -> float:
    try:
        return datetime.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0.0


def read_transcript(path: Path) -> list[dict]:
    """One record per message id, in order, each marked with its conversation size and whether the cache was rebuilt."""
    by_id: dict = {}
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").split("\n")
    except OSError:
        return []
    for number, line in enumerate(lines):
        if '"usage"' not in line:
            continue
        try:
            record = json.loads(line)
        except ValueError:
            continue
        message = record.get("message") or {}
        usage, model = message.get("usage"), message.get("model")
        if record.get("type") != "assistant" or not usage or not isinstance(model, str) or model.startswith("<"):
            continue
        written = usage.get("cache_creation_input_tokens") or 0
        detail = usage.get("cache_creation") or {}
        hour = detail.get("ephemeral_1h_input_tokens") or 0
        short = detail["ephemeral_5m_input_tokens"] if "ephemeral_5m_input_tokens" in detail else max(written - hour, 0)
        mid = message.get("id") or f"{path}:{number}"
        by_id[mid] = {"id": mid, "model": model, "at": seconds(record.get("timestamp", "")), "write5m": short, "write1h": hour,
                      "input": usage.get("input_tokens") or 0, "output": usage.get("output_tokens") or 0,
                      "cacheRead": usage.get("cache_read_input_tokens") or 0, "cacheWrite": written}
    before = 0
    for r in by_id.values():
        r["context"] = r["input"] + r["cacheRead"] + r["cacheWrite"]
        r["rebuild"] = before > 0 and r["context"] > REBUILD_FROM_TOKENS and r["cacheRead"] < KEPT_SHARE * before and r["context"] >= KEPT_SHARE * before
        before = r["context"]
    return list(by_id.values())


def price(record: dict, rows: list[dict]):
    """List-price dollars of one record, or None when no row names its model."""
    found = max((r for r in rows if record["model"].startswith(r["idPrefix"])), key=lambda r: len(r["idPrefix"]), default=None)
    if found is None:
        return None
    if "longPrompt" in found and record["context"] > 100_000:
        found = found["longPrompt"]
    plain = found["input"]
    return (record["input"] * plain + record["output"] * found["output"] + record["cacheRead"] * found.get("cacheRead", plain)
            + record["write5m"] * found.get("cacheWrite5m", plain) + record["write1h"] * found.get("cacheWrite1h", plain)) / 1e6


def report(sessions: list[str], transcripts: Path, rows: list[dict], stage_ends=()) -> dict:
    main, helpers, missing = [], [], []
    for sid in sessions:
        file = next(iter(sorted(transcripts.glob(f"*/{sid}.jsonl"))), None)
        if file is None:
            missing.append(sid)
            continue
        main += read_transcript(file)
        folder = file.with_suffix("") / "subagents"
        for child in sorted(folder.rglob("*.jsonl")):
            helpers += [{**r, "helper": True} for r in read_transcript(child)]
    records: dict = {}
    for r in main + helpers:  # main first: a forked helper repeats the main conversation's records
        records.setdefault(r["id"], r)

    def bucket():
        return {"tokens": dict.fromkeys(KINDS, 0), "usd": 0.0, "calls": 0}

    total, helper_total, stages, unpriced = bucket(), bucket(), {}, set()
    ordered = sorted(stage_ends, key=lambda s: s[1])
    for r in records.values():
        usd = price(r, rows)
        if usd is None:
            unpriced.add(r["model"])
        stage = next((sid for sid, end in ordered if r["at"] <= end), "after")
        s = stages.setdefault(stage, {**bucket(), "sizes": [], "rebuilds": 0})
        for target in [total, s] + ([helper_total] if r.get("helper") else []):
            target["calls"] += 1
            target["usd"] += usd or 0
            for kind in KINDS:
                target["tokens"][kind] += r[kind]
        if not r.get("helper"):
            s["sizes"].append(r["context"])
        s["rebuilds"] += bool(r["rebuild"])
    rows_out = []
    for stage in [sid for sid, _ in ordered] + ["after"]:
        if stage not in stages:
            continue
        s = stages[stage]
        sizes = s.pop("sizes")
        rebuilds = s.pop("rebuilds")
        if sizes:
            s["conversation"] = {"average": round(sum(sizes) / len(sizes)), "largest": max(sizes), "rebuilds": rebuilds}
        rows_out.append({"id": stage, **s})
    return {"estimate": "list price, not an invoice", **total, "helpers": helper_total, "stages": rows_out,
            "sessionsFound": len(sessions) - len(missing), "sessionsMissing": missing, "unpricedModels": sorted(unpriced)}


def _load(path: Path) -> dict:
    try:
        got = json.loads(path.read_text(encoding="utf-8"))
        return got if isinstance(got, dict) else {}
    except (OSError, ValueError):
        return {}


def project_sessions(project: Path) -> list[str]:
    """The Claude Code sessions Studio saw on a project (a bare id is from the first version of the file, always Claude)."""
    seen = _load(project / pp.STATE_DIR / "cost-sessions.json").get("sessions", [])
    return [s if isinstance(s, str) else s["id"] for s in seen if isinstance(s, str) or s.get("agent", "claude") == "claude"]


def project_stage_ends(project: Path) -> list[tuple]:
    stages = _load(project / pp.STATE_DIR / "generation-state.json").get("stages", {})
    ends = []
    for sid, stage in stages.items():
        times = [t for t in (seconds(v.get("createdAt", "")) for v in stage.get("versions", [])) if t]
        if times:
            ends.append((sid, max(times)))
    return sorted(ends, key=lambda e: e[1])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--project", help="a project folder Studio has worked on")
    parser.add_argument("--session", action="append", default=[], help="a Claude Code session id (repeatable)")
    home = os.environ.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")
    parser.add_argument("--transcripts", default=str(Path(home) / _load(RUN_FILE)["claude"]["transcriptsFolder"]))
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    project = Path(args.project) if args.project else None
    sessions = list(dict.fromkeys(args.session + (project_sessions(project) if project else [])))
    got = report(sessions, Path(args.transcripts), _load(PRICES_FILE).get("rows", []), project_stage_ends(project) if project else ())
    if got["sessionsFound"] == 0:
        print("No Claude Code usage records were found for these sessions.", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(got, indent=1))
        return 0
    t = got["tokens"]
    print(f"{got['sessionsFound']} session(s), {got['calls']} calls, about USD {got['usd']:.2f} at list price (helpers USD {got['helpers']['usd']:.2f})")
    print("tokens: " + ", ".join(f"{k} {t[k]:,}" for k in KINDS))
    print(f"{'stage':<28}{'calls':>7}{'USD':>9}{'avg size':>11}{'largest':>11}{'rebuilds':>10}")
    for s in got["stages"]:
        c = s.get("conversation")
        size = f"{c['average']:>11,}{c['largest']:>11,}{c['rebuilds']:>10}" if c else ""
        print(f"{s['id']:<28}{s['calls']:>7}{s['usd']:>9.2f}{size}")
    for name, missing in (("sessions without records", got["sessionsMissing"]), ("models without a price", got["unpricedModels"])):
        if missing:
            print(f"{name}: {', '.join(missing)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
