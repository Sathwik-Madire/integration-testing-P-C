"""Skills folders are generated copies of .claude/skills (one shared .agents/skills, one .kiro/skills) and the sync tool agrees."""
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[5]
SOURCE = ROOT / ".claude" / "skills"
AGENT_SKILLS = {
    "codex": ".agents/skills",
    "cursor": ".agents/skills",
    "devin": ".agents/skills",
    "antigravity": ".agents/skills",
    "kiro": ".kiro/skills",
}
# Skills folders no agent reads any more: generation stopped, so none may be left behind.
RETIRED = [".codex/skills", ".cursor/skills", ".devin/skills"]
# Frontmatter keys the sync adds to the command-skills beyond the Agent Skills spec (agent extensions).
GENERATED_EXTRA_KEYS = {"disable-model-invocation", "triggers"}
COMMAND_SKILLS = sorted(p.stem for p in (ROOT / ".claude" / "commands").glob("*.md"))
SKILL_NAMES = sorted(d.name for d in SOURCE.iterdir() if d.is_dir())


def test_sync_check_passes():
    result = subprocess.run(
        ["node", str(SOURCE / "orkest-core" / "scripts" / "agent-sync" / "sync.js"), "--agent", "all", "--check", "--repo", str(ROOT)],
        capture_output=True, text=True, timeout=120,
    )
    assert result.returncode == 0, result.stdout[-2000:] + result.stderr[-500:]


@pytest.mark.parametrize("agent", sorted(AGENT_SKILLS))
def test_agent_folder_has_every_skill(agent):
    folder = ROOT / AGENT_SKILLS[agent]
    missing = [name for name in SKILL_NAMES if not (folder / name / "SKILL.md").is_file()]
    assert SKILL_NAMES, "no skills found in .claude/skills"
    assert missing == [], f"{AGENT_SKILLS[agent]} lacks {missing}"


@pytest.mark.parametrize("folder", RETIRED)
def test_retired_skills_folder_is_gone(folder):
    assert not (ROOT / folder).exists(), f"{folder} is no longer generated; sync removes it through its manifest"


@pytest.mark.parametrize("name", COMMAND_SKILLS)
def test_command_skill_only_runs_when_asked_and_is_agent_neutral(name):
    folder = ROOT / ".agents" / "skills" / name
    text = (folder / "SKILL.md").read_text(encoding="utf-8")
    front = text.split("\n---\n", 1)[0].splitlines()[1:]
    keys = {line.split(":", 1)[0] for line in front if line and not line.startswith(" ")}
    assert keys == {"name", "description"} | GENERATED_EXTRA_KEYS
    assert "disable-model-invocation: true" in front and "triggers: [user]" in front
    assert "$ARGUMENTS" not in text and not any(line.startswith("@") for line in text.splitlines())
    assert (folder / "agents" / "openai.yaml").read_text(encoding="utf-8") == "policy:\n  allow_implicit_invocation: false\n"
