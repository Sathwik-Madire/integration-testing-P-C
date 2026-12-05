"""Repository integrity: every file the pipelines name must exist, and nothing may point at a missing file."""
import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[5]
CLAUDE = ROOT / ".claude"
SKILLS = CLAUDE / "skills"
MANIFEST = json.loads((CLAUDE / "skill-manifest.json").read_text(encoding="utf-8"))
ENGINES = MANIFEST["engines"]
STAGE_KEYS = ["preflight"] + [f"stage-{i}" for i in range(1, 10)]
# The migration pipeline keeps the nine numbered stages and adds two named steps that are not engine stages.
EXTRA_STAGE_KEYS = {"migration": ["optimize", "remediate", "finish"]}
# The migration also has the `inventory-graph` stage (manifest key `stage-0b`, no skill) before the assessment, which is stage-1.
GRAPH_KEY, BEFORE_GRAPH_KEY = "stage-0b", "stage-1"
# The build pipeline adds the security review as "Stage 7b" (manifest key `security`, state id `security`) right after
# stage-7; Stage 8 and 9 keep their numbers. Exactly stage-1..9 plus `security`, nothing else.
SECURITY_AFTER = "stage-7"
BUILD_ENGINES = ("camunda", "pega-camunda8", "camunda7", "pega-camunda7")


def expected_keys(engine):
    keys = STAGE_KEYS + EXTRA_STAGE_KEYS.get(engine, [])
    if engine == "migration":
        keys.insert(keys.index(BEFORE_GRAPH_KEY), GRAPH_KEY)
    if engine in BUILD_ENGINES:
        keys.insert(keys.index(SECURITY_AFTER) + 1, "security")
    return keys


def stage_skill_refs(stage):
    refs = list(stage.get("required", []))
    for key in ("conditional", "phase1-conditional", "phase2-conditional"):
        refs += [c["skill"] for c in stage.get(key, [])]
    return refs


@pytest.mark.parametrize("engine", sorted(ENGINES))
def test_every_engine_defines_all_stages(engine):
    assert list(ENGINES[engine]["stages"]) == expected_keys(engine)


@pytest.mark.parametrize("engine", sorted(ENGINES))
def test_manifest_skills_exist(engine):
    missing = {s for st in ENGINES[engine]["stages"].values() for s in stage_skill_refs(st) if not (SKILLS / s / "SKILL.md").exists()}
    assert not missing, f"{engine} manifest names skills that do not exist: {sorted(missing)}"


@pytest.mark.parametrize("engine", sorted(ENGINES))
def test_manifest_standards_exist(engine):
    missing = {s for st in ENGINES[engine]["stages"].values() for s in st.get("standards", []) if not (CLAUDE / "standards" / f"{s}.md").exists()}
    assert not missing, f"{engine} manifest names standards that do not exist: {sorted(missing)}"


@pytest.mark.parametrize("engine", sorted(ENGINES))
def test_manifest_capabilities_are_declared(engine):
    model = set(ENGINES[engine]["capabilityModel"])
    used = {c["capability"] for st in ENGINES[engine]["stages"].values()
            for key in ("conditional", "phase1-conditional", "phase2-conditional") for c in st.get(key, [])}
    used |= {st["skipCapability"] for st in ENGINES[engine]["stages"].values() if "skipCapability" in st}
    assert used <= model, f"undeclared capabilities in {engine}: {sorted(used - model)}"


def test_every_skill_is_well_formed():
    problems = []
    for folder in sorted(p for p in SKILLS.iterdir() if p.is_dir()):
        skill = folder / "SKILL.md"
        if not skill.exists():
            problems.append(f"{folder.name}: no SKILL.md (a skill must sit exactly one level below .claude/skills/)")
            continue
        head = re.match(r"^---\r?\n(.*?)\r?\n---", skill.read_text(encoding="utf-8"), re.S)
        fields = dict(re.findall(r"^([A-Za-z-]+):\s*(.+)$", head.group(1), re.M)) if head else {}
        if fields.get("name", "").strip() != folder.name:
            problems.append(f"{folder.name}: front-matter name is {fields.get('name')!r}")
        if not fields.get("description"):
            problems.append(f"{folder.name}: missing description")
    assert not problems, "\n".join(problems)


def test_every_skill_is_reachable_from_a_pipeline_or_a_command_or_by_description():
    """Skills load by description, so reachability here means: named by a manifest, another skill, a command or CLAUDE.md."""
    corpus = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in
                       [ROOT / "CLAUDE.md", ROOT / "README.md", *(CLAUDE / "commands").glob("*.md"), CLAUDE / "skill-manifest.json",
                        *SKILLS.glob("*/SKILL.md")])
    orphans = [s.name for s in SKILLS.iterdir() if s.is_dir()
               and len(re.findall(rf"(?<![\w-]){re.escape(s.name)}(?![\w-])", corpus)) < 2]
    assert not orphans, f"skills mentioned nowhere outside their own file: {orphans}"


PATH_RE = re.compile(r"(?<![\w/.<>-])((?:\.claude|tools)/[\w./-]+\.(?:md|json|py|js|mjs|html|txt))")


def documents():
    yield from [ROOT / "CLAUDE.md", ROOT / "README.md"]
    yield from (CLAUDE / "commands").glob("*.md")
    yield from (CLAUDE / "standards").glob("*.md")
    yield from SKILLS.rglob("*.md")


def test_no_document_points_at_a_missing_file():
    dangling = []
    for doc in documents():
        if "node_modules" in doc.parts:
            continue
        for ref in set(PATH_RE.findall(doc.read_text(encoding="utf-8", errors="replace"))):
            if "*" in ref or "<" in ref:
                continue
            if not (ROOT / ref).exists():
                dangling.append(f"{doc.relative_to(ROOT).as_posix()} -> {ref}")
    assert not dangling, "dangling references:\n" + "\n".join(sorted(dangling))


def test_studio_takes_its_stages_from_the_generation_state_engine():
    # Studio no longer keeps its own copy of the stage ids: it loads the engine registry. A copy coming back would
    # drift, so Studio must read engine.js and must not hold hand-written per-engine stage ids.
    src = ROOT / "apps" / "studio" / "server" / "src"
    registry = (src / "engines.ts").read_text(encoding="utf-8")
    assert "generation-state/engine" in registry, "Studio's engine registry no longer loads engine.js"
    assert "stateId:" not in (src / "stages.ts").read_text(encoding="utf-8"), "Studio holds its own copy of stage ids"


GENERATED_PACKAGE_RE = re.compile(r"\bcom[./](?:orkest|example)\b")


def test_generated_apps_use_the_slug_package_never_com():
    # A generated backend's base package is the project slug without hyphens, directly under src/main/java.
    offenders = []
    for doc in [*(CLAUDE / "standards").glob("*.md"), *SKILLS.rglob("*.md"), CLAUDE / "agents" / "brickwright.md"]:
        if "node_modules" in doc.parts or not doc.exists():
            continue
        for number, line in enumerate(doc.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            if GENERATED_PACKAGE_RE.search(line):
                offenders.append(f"{doc.relative_to(ROOT).as_posix()}:{number}: {line.strip()}")
    assert not offenders, "generated-app base package must be the slug without hyphens:\n" + "\n".join(offenders)


@pytest.mark.parametrize("engine", BUILD_ENGINES)
def test_the_security_stage_names_its_skill_and_the_pipeline_preflight_allows_exactly_it(engine):
    stage = ENGINES[engine]["stages"]["security"]
    assert "camunda-security-review" in stage["required"]
    pipeline = (SKILLS / f"{engine}-e2e-pipeline" / "SKILL.md").read_text(encoding="utf-8")
    assert re.search(r"`stage-1` through `stage-9`[^.\n]*`security`", pipeline), f"{engine} preflight sentence must allow `security`"
    assert "Stage 7b" in pipeline, f"{engine} pipeline does not describe Stage 7b"
    command = (CLAUDE / "commands" / f"build-{engine}-e2e.md").read_text(encoding="utf-8")
    assert "Stage 7b" in command, f"build-{engine}-e2e does not mention Stage 7b"
    assert "Stage 8" in pipeline and "Stage 9" in pipeline, "Stage 8 and 9 keep their numbers"


def test_the_migration_pipeline_has_no_security_stage():
    assert "security" not in ENGINES["migration"]["stages"]
