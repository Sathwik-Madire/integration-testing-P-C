#!/usr/bin/env python3
"""
skill_lookup.py -- look a skill up by the project's engine, like a word in a dictionary.

    python .claude/skills/orkest-core/scripts/skill_lookup.py (--project projects/<slug> | --engine <id>) <command> [arg]

The engine is the one the person chose when the project was created (generation state `engine`), so no stage has to
work out which skills belong to it. The data is .claude/skill-manifest.json; this only indexes it by skill.

    list                  every skill the engine uses (the index)
    skill <name>          one entry: where it is used (stages), required or gated by which capability, standards, file
    capability <flag>     the skills the engine gates on a capability, e.g. has.dmn
    stage <stage>         the skills of one stage (the same data, read the other way round)

Exit 0 found, 1 not found (with the nearest names, or the engines that do use the skill), 2 bad input.
Read-only: it never writes. Engines without a manifest block (kogito, temporal) are reported as such.
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import project_paths  # noqa: E402

ROOT = Path(__file__).resolve().parents[4]
MANIFEST = ROOT / ".claude" / "skill-manifest.json"
SKILLS = ROOT / ".claude" / "skills"
INDEX_FILE = ROOT / ".claude" / "skills-index.json"

ALL_ENGINES = ("camunda", "camunda7", "pega-camunda8", "pega-camunda7", "migration", "kogito", "temporal")
_SHARED_APP_SKILLS = {"new-database", "new-react-app", "tdd", "vercel-react-best-practices", "view-process"}
_JAVA_TEST_SKILLS = {"spring-boot-testing"}
_C8_APP_SKILLS = {"new-springboot-app", "new-api", "fix-error", "start"}
_PEGA_SHARED_SKILLS = {
    "pega-23", "pega-24", "pega-25", "pega-26", "pega-8-8",
    "pega-access-to-camunda-authorizations", "pega-connector-to-camunda",
    "pega-correspondence-to-react-email", "pega-job-scheduler-to-camunda",
    "pega-portals-to-react", "pega-questionnaire-to-surveyjs",
    "pega-reports-to-react-charts", "pega-service-to-camunda",
    "pega-to-camunda-integration-migration", "pega-ui-foundation",
}


def _entries(spec: dict):
    """(skill, capability or None) for every skill a stage block names, however its keys are spelled."""
    for key, val in spec.items():
        if key == "required":
            yield from ((s, None) for s in val)
        elif key.endswith("conditional"):
            yield from ((c["skill"], c["capability"]) for c in val)


def build_index(stages: dict) -> dict:
    index: dict[str, dict] = {}
    for stage, spec in stages.items():
        for skill, cap in _entries(spec):
            e = index.setdefault(skill, {"required": [], "gated": {}, "standards": set()})
            (e["required"].append(stage) if cap is None else e["gated"].setdefault(cap, []).append(stage))
            e["standards"].update(spec.get("standards", []))
    return index


def engine_of_project(project: Path) -> str:
    f = project / project_paths.STATE_DIR / "generation-state.json"
    if not f.is_file():
        raise SystemExit(f"ERROR: no generation state at {f}; run engine.js init first or pass --engine")
    engine = json.loads(f.read_text(encoding="utf-8")).get("engine")
    if not engine:
        raise SystemExit(f"ERROR: {f} names no engine")
    return engine


def skill_file(name: str) -> str:
    p = SKILLS / name / "SKILL.md"
    return str(p.relative_to(ROOT)).replace("\\", "/") if p.is_file() else "(no SKILL.md on disk)"


def _parse_frontmatter(text: str) -> tuple[str, str]:
    """Extract (name, description) from SKILL.md YAML frontmatter without external YAML dependencies."""
    m = re.match(r"^---\r?\n(.*?)\r?\n---", text, re.S)
    if not m:
        return "", ""
    name = ""
    desc = ""
    lines = m.group(1).splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("name:"):
            name = line.split(":", 1)[1].strip().strip("'\"")
        elif line.startswith("description:"):
            raw = line.split(":", 1)[1].strip()
            if raw in ("|", ">", "|-", ">-"):
                buf = []
                i += 1
                while i < len(lines) and (lines[i].startswith("  ") or not lines[i].strip()):
                    if lines[i].strip():
                        buf.append(lines[i].strip())
                    i += 1
                desc = " ".join(buf)
                continue
            desc = raw.strip("'\"")
        i += 1
    return name, desc


def engines_for_skill(name: str, manifest_engines: dict) -> list[str]:
    """Return the sorted list of target engines for which `name` is relevant."""
    matched: set[str] = set()
    for eng, spec in manifest_engines.items():
        if name in build_index(spec.get("stages", {})):
            matched.add(eng)
    if name in _SHARED_APP_SKILLS:
        matched.update(("camunda", "camunda7", "pega-camunda8", "pega-camunda7", "kogito", "temporal"))
    if name in _JAVA_TEST_SKILLS:
        matched.update(("camunda", "camunda7", "pega-camunda8", "pega-camunda7", "migration"))
    if name in _C8_APP_SKILLS:
        matched.update(("camunda", "pega-camunda8"))
    if name in _PEGA_SHARED_SKILLS:
        matched.update(("pega-camunda8", "pega-camunda7"))
    if name.startswith("camunda-") and name != "camunda-e2e-pipeline":
        matched.update(("camunda", "pega-camunda8"))
        if name != "camunda-ai-agents" and name != "camunda-agentic-ai-governance":
            matched.add("migration")
    if name == "camunda-e2e-pipeline" or name == "build-e2e":
        matched.add("camunda")
    if name == "camunda-security-review":
        matched.update(("camunda7", "pega-camunda7"))
    if name.startswith("camunda7-"):
        matched.add("camunda7")
        if name != "camunda7-e2e-pipeline":
            matched.add("pega-camunda7")
    if name.endswith("-camunda8") or name == "pega-camunda8-e2e-pipeline":
        matched.add("pega-camunda8")
    if name.endswith("-camunda7") or name == "pega-camunda7-e2e-pipeline":
        matched.add("pega-camunda7")
    if name.startswith(("c7-", "c8-", "migrate-")) or name == "juel-to-feel":
        matched.add("migration")
    if name.startswith("kogito-") or name == "new-kogito-app":
        matched.add("kogito")
    if name.startswith("temporal-") or name == "new-temporal-app":
        matched.add("temporal")
    return [e for e in ALL_ENGINES if e in matched]


def build_skills_index() -> dict:
    """Scan `.claude/skills/*/SKILL.md` and build the engine-keyed skill directory index."""
    manifest_engines = json.loads(MANIFEST.read_text(encoding="utf-8")).get("engines", {})
    skills: list[dict] = []
    by_engine: dict[str, list[str]] = {e: [] for e in ALL_ENGINES}
    for skill_dir in sorted(SKILLS.iterdir(), key=lambda p: p.name):
        skill_md = skill_dir / "SKILL.md"
        if not skill_dir.is_dir() or not skill_md.is_file():
            continue
        parsed_name, desc = _parse_frontmatter(skill_md.read_text(encoding="utf-8"))
        name = parsed_name or skill_dir.name
        engines = engines_for_skill(name, manifest_engines)
        refs_dir = skill_dir / "references"
        refs = sorted(
            str(p.relative_to(ROOT)).replace("\\", "/")
            for p in refs_dir.glob("*.md")
        ) if refs_dir.is_dir() else []
        skills.append({
            "name": name,
            "engines": engines,
            "path": str(skill_md.relative_to(ROOT)).replace("\\", "/"),
            "description": desc,
            **({"references": refs} if refs else {}),
        })
        for eng in engines:
            by_engine[eng].append(name)
    return {"schema": 1, "byEngine": by_engine, "skills": skills}


def write_skills_index(target: Path = INDEX_FILE) -> dict:
    data = build_skills_index()
    target.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return data


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--project")
    g.add_argument("--engine")
    ap.add_argument("--write-index", action="store_true", help="Write .claude/skills-index.json from .claude/skills/")
    ap.add_argument("command", nargs="?", choices=["list", "skill", "capability", "stage", "discover"])
    ap.add_argument("arg", nargs="?")
    a = ap.parse_args()
    if a.write_index:
        data = write_skills_index()
        print(f"Wrote {INDEX_FILE.relative_to(ROOT).as_posix()} ({len(data['skills'])} skills indexed)")
        if not a.command:
            return 0
    if not a.command:
        ap.error("a command is required unless --write-index is passed")
    if not (a.project or a.engine):
        ap.error("one of --project or --engine is required")
    if a.command not in ("list", "discover") and not a.arg:
        ap.error(f"'{a.command}' needs an argument")

    engine = a.engine or engine_of_project(Path(a.project))
    if a.command == "discover":
        data = json.loads(INDEX_FILE.read_text(encoding="utf-8")) if INDEX_FILE.is_file() else build_skills_index()
        q = (a.arg or "").lower()
        hits = [
            s for s in data["skills"]
            if engine in s["engines"] and (not q or q in s["name"].lower() or q in s["description"].lower())
        ]
        print(f"Engine {engine}: {len(hits)} matching skill(s)")
        for s in hits:
            print(f"  {s['name']} -> {s['path']}: {s['description']}")
        return 0
    engines = json.loads(MANIFEST.read_text(encoding="utf-8"))["engines"]
    if engine not in engines:
        print(f"Engine '{engine}' has no block in the skill manifest (its pipeline skill and references name its skills). "
              f"Engines with a block: {', '.join(engines)}", file=sys.stderr)
        return 1
    stages = engines[engine]["stages"]
    index = build_index(stages)

    if a.command == "list":
        print(f"Engine {engine}: {len(index)} skills")
        for s in sorted(index):
            e = index[s]
            print(f"  {s}  required in {len(e['required'])} stage(s); gated by {', '.join(sorted(e['gated'])) or 'nothing'}")
        return 0

    if a.command == "skill":
        e = index.get(a.arg)
        if e is None:
            others = [k for k, v in engines.items() if k != engine and a.arg in build_index(v["stages"])]
            print(f"'{a.arg}' is not a skill of engine {engine}.")
            if others:
                print(f"  It is used by: {', '.join(others)}")
            near = difflib.get_close_matches(a.arg, index, n=3, cutoff=0.5)
            if near:
                print(f"  Did you mean: {', '.join(near)}")
            return 1
        print(f"{a.arg}  (engine {engine})")
        print(f"  file: {skill_file(a.arg)}")
        print(f"  required in: {', '.join(e['required']) or 'no stage'}")
        for cap, st in sorted(e["gated"].items()):
            print(f"  when {cap} = true: {', '.join(st)}")
        print(f"  standards: {', '.join(sorted(e['standards'])) or 'none'}")
        return 0

    if a.command == "capability":
        hits = sorted((s, e["gated"][a.arg]) for s, e in index.items() if a.arg in e["gated"])
        if not hits:
            print(f"No skill of engine {engine} is gated on '{a.arg}'.")
            caps = sorted({c for e in index.values() for c in e["gated"]})
            near = difflib.get_close_matches(a.arg, caps, n=3, cutoff=0.5)
            if near:
                print(f"  Did you mean: {', '.join(near)}")
            return 1
        for s, st in hits:
            print(f"  {s}  ({', '.join(st)})")
        return 0

    spec = stages.get(a.arg)  # stage
    if spec is None:
        print(f"Engine {engine} has no stage '{a.arg}'. Stages: {', '.join(stages)}", file=sys.stderr)
        return 1
    for s, cap in dict.fromkeys(_entries(spec)):
        print(f"  {s}  ({'required' if cap is None else cap + ' = true'})")
    print(f"  standards: {', '.join(spec.get('standards', [])) or 'none'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
