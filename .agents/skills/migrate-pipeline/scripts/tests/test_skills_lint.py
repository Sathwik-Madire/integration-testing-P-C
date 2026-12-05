"""Lint the migration skills against .claude/standards/migration-skill-authoring.md (links, size, Done when, manifest)."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[5]
SKILLS = ROOT / ".claude" / "skills"
MIGRATION_PREFIXES = ("c7-", "c8-", "migrate-")
MIGRATION_SKILLS = {"juel-to-feel"}
MAX_LINES = 160  # one screen of steps, detail in references/
LINK = re.compile(r"\]\(([^)\s]+)\)|`(references/[^`\s]+)`")


def is_migration_skill(name: str) -> bool:
    return name.startswith(MIGRATION_PREFIXES) or name in MIGRATION_SKILLS


def skill_dirs() -> list[Path]:
    return sorted(p for p in SKILLS.iterdir() if (p / "SKILL.md").is_file() and is_migration_skill(p.name))


def test_the_seventeen_migration_skills_are_present():
    # the 13 imported skills plus c7-intake, c7-outcome-report, c7-remediation and c8-deploy (CHANGELOG.md, 2026-11-10)
    assert [p.name for p in skill_dirs()] == sorted([
        "c7-api-to-camundaclient", "c7-assessment", "c7-bpmn-conversion", "c7-data-migration", "c7-delegate-to-worker",
        "c7-dmn-conversion", "c7-forms-migration", "c7-intake", "c7-outcome-report", "c7-remediation", "c7-test-to-cpt", "c8-deploy", "c8-optimize",
        "c8-worker-app", "juel-to-feel", "migrate-pipeline", "migrate-status"])


@pytest.mark.parametrize("skill", skill_dirs(), ids=lambda p: p.name)
def test_links_resolve(skill: Path):
    text = (skill / "SKILL.md").read_text(encoding="utf8")
    missing = []
    for m in LINK.finditer(text):
        target = m.group(1) or m.group(2)
        if target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        if not (skill / target.split("#")[0]).exists():
            missing.append(target)
    assert not missing, f"dead links in SKILL.md: {missing}"


@pytest.mark.parametrize("skill", skill_dirs(), ids=lambda p: p.name)
def test_size(skill: Path):
    n = len((skill / "SKILL.md").read_text(encoding="utf8").splitlines())
    assert n <= MAX_LINES, f"SKILL.md has {n} lines (max {MAX_LINES}); move detail to references/"


@pytest.mark.parametrize("skill", skill_dirs(), ids=lambda p: p.name)
def test_has_done_when(skill: Path):
    text = (skill / "SKILL.md").read_text(encoding="utf8")
    assert re.search(r"^#{1,3}\s*Done when", text, re.M | re.I), "migration skills need a 'Done when' section"


def test_manifest_skills_exist():
    stages = json.loads((ROOT / ".claude" / "skill-manifest.json").read_text(encoding="utf8"))["engines"]["migration"]["stages"]
    names = {c["skill"] for st in stages.values() for c in st.get("conditional", [])}
    names |= {s for st in stages.values() for s in st.get("required", [])}
    missing = sorted(n for n in names if not (SKILLS / n / "SKILL.md").is_file())
    assert not missing, f"the migration manifest references skills that do not exist: {missing}"
