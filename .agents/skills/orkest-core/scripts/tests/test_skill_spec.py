"""Every skill in .claude/skills follows the Agent Skills specification (https://agentskills.io/specification)."""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[5]
SOURCE = ROOT / ".claude" / "skills"
SKILLS = sorted(d.name for d in SOURCE.iterdir() if d.is_dir())

SPEC_KEYS = {"name", "description", "license", "compatibility", "metadata", "allowed-tools"}
# Claude Code reads these only as top-level keys (docs: code.claude.com/docs/en/skills); nested under
# `metadata` it ignores them, losing the argument hint and the hidden-from-menu behaviour.
CLAUDE_CODE_KEYS = {"argument-hint", "user-invocable"}
WHEN_CUE = re.compile(r"\b(use (this )?(skill )?(when|for|first|it when)|loaded by|trigger)", re.I)
# The budget was 5000 tokens. Every script now has its real path inside its skill (.claude/skills/<skill>/scripts/<file>, longer than the old tools/<folder>/<file>), which
# adds text to the long pipeline skills; the budget keeps its purpose (a skill stays small) with a little room for that.
MAX_LINES, MAX_TOKENS = 500, 5300
# Our skills are Proprietary; vercel-react-best-practices is third-party and keeps its own MIT license.
EXPECTED_LICENSE = {"vercel-react-best-practices": "MIT"}
DEFAULT_LICENSE = "Proprietary"


def parse(name):
    text = (SOURCE / name / "SKILL.md").read_text(encoding="utf-8")
    m = re.match(r"---\r?\n(.*?)\r?\n---\r?\n(.*)", text, re.S)
    assert m, f"{name}: no frontmatter"
    keys, current = {}, None
    for line in m.group(1).splitlines():
        km = re.match(r"([A-Za-z][\w-]*):\s*(.*)", line)
        if km and not line.startswith(" "):
            current = km.group(1)
            keys[current] = km.group(2).strip().strip("\"'").lstrip("|>").strip()
        elif current and line.strip():
            keys[current] += " " + line.strip()
    return keys, m.group(2)


@pytest.mark.parametrize("name", SKILLS)
def test_name_and_description(name):
    fm, _ = parse(name)
    assert fm.get("name") == name
    assert re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name) and len(name) <= 64
    assert 1 <= len(fm.get("description", "")) <= 1024
    assert WHEN_CUE.search(fm["description"]), f"{name}: description lacks a 'Use when ...' cue"


@pytest.mark.parametrize("name", SKILLS)
def test_frontmatter_keys(name):
    fm, _ = parse(name)
    extra = set(fm) - SPEC_KEYS - CLAUDE_CODE_KEYS
    assert not extra, f"{name}: non-spec keys {sorted(extra)}"


@pytest.mark.parametrize("name", SKILLS)
def test_license_and_compatibility(name):
    fm, _ = parse(name)
    assert fm.get("license") == EXPECTED_LICENSE.get(name, DEFAULT_LICENSE)
    if "compatibility" in fm:
        assert 1 <= len(fm["compatibility"]) <= 500


@pytest.mark.parametrize("name", SKILLS)
def test_body_size(name):
    _, body = parse(name)
    assert len(body.splitlines()) < MAX_LINES
    assert len(body) / 4 < MAX_TOKENS, f"{name}: about {len(body) // 4} tokens"


@pytest.mark.parametrize("name", SKILLS)
def test_files_one_level_and_referenced_files_exist(name):
    folder = SOURCE / name
    # The rule protects what an agent READS: a document under references/ sits directly in it (nested ones get skipped). A skill's scripts/ and assets/
    # hold code and data that are run or copied, not read, and they have structure (a package, a lint plugin, test folders), so only the top level is fixed.
    for p in folder.rglob("*"):
        if p.is_file() and p.name != "SKILL.md":
            parts = p.relative_to(folder).parts
            assert len(parts) <= 2 or parts[0] in ("scripts", "assets"), f"{p} deeper than one level"
    text = (folder / "SKILL.md").read_text(encoding="utf-8")
    for ref in set(re.findall(r"\((?:\./)?((?:references|scripts|assets)/[^)#\s]+)", text)):
        assert (folder / ref).is_file(), f"{name}: missing {ref}"


def test_governance_reference_split():
    for p in (SOURCE / "camunda-agentic-ai-governance" / "references").glob("*.md"):
        assert p.stat().st_size < 8000, f"{p.name} is {p.stat().st_size} bytes"


# ---- one canonical skill per name: no duplicate, no pack or copy lying next to the original ----

COPY_SUFFIX = re.compile(r"(-pack|-copy|-old|-backup|-bak|-orig|-v\d+|\.\d+)$|\s")


def test_no_loose_file_next_to_the_skill_folders():
    # Skills are found one folder level deep, and the agent sync copies folders: a stray file (a NOTICE, a licence) is lost.
    assert not [p.name for p in SOURCE.iterdir() if p.is_file()], "put third-party notices under docs/third-party/"


def test_folder_names_are_unique_ignoring_case_and_are_not_copies():
    folded = {}
    for name in SKILLS:
        folded.setdefault(name.lower(), []).append(name)
    assert not {k: v for k, v in folded.items() if len(v) > 1}, "two skills whose names differ only in case"
    copies = [n for n in SKILLS if COPY_SUFFIX.search(n)]
    assert not copies, f"copies of skills must not live in .claude/skills: {copies}"


def test_a_pack_copy_of_a_skill_never_sits_in_the_skills_folder():
    # The same name twice makes the agent list both and pick one at random: the migration pack's copies of our skills
    # (camunda-bpmn, tdd, start ...) are reconciled into the originals, never added next to them.
    pack = ROOT / "Orkest-Migrate-camunda-clean"
    nested = [p for p in SOURCE.rglob("SKILL.md") if p.parent.parent != SOURCE]
    assert not nested, f"a SKILL.md deeper than one level is invisible to Claude Code: {nested}"
    assert not (SOURCE / pack.name).exists()


def test_every_skill_name_is_declared_once():
    declared = {}
    for name in SKILLS:
        declared.setdefault(parse(name)[0].get("name"), []).append(name)
    assert not {k: v for k, v in declared.items() if len(v) > 1}


@pytest.mark.parametrize("name", SKILLS)
def test_name_and_description_carry_no_xml_tags(name):
    # Skill uploads refuse them (Claude API: name and description must not contain XML tags).
    fm, _ = parse(name)
    assert not re.search(r"<[^>]*>", fm["name"] + fm["description"]), f"{name}: write SLUG, not a placeholder in angle brackets"


@pytest.mark.parametrize("name", SKILLS)
def test_a_migration_mode_reference_is_pointed_to_by_its_skill(name):
    # Migration-only knowledge of a shared skill sits in references/migration-mode.md behind one pointer line.
    folder = SOURCE / name
    if (folder / "references" / "migration-mode.md").is_file():
        assert "references/migration-mode.md" in (folder / "SKILL.md").read_text(encoding="utf-8"), f"{name}: no pointer line"


@pytest.mark.parametrize("copy", ["camunda-bpmn-pack", "tdd-copy", "start-old", "fix-error-backup", "camunda-dmn-v2", "view-process 2"])
def test_the_copy_detector_catches_the_usual_names(copy):
    assert COPY_SUFFIX.search(copy)


@pytest.mark.parametrize("original", SKILLS)
def test_the_copy_detector_leaves_every_real_skill_alone(original):
    assert not COPY_SUFFIX.search(original)
