"""The Pega version skills, their profiles and docs/pega-versions.md all come from services/pega-to-camunda/versions and never drift from it."""
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[5]
SERVICE = ROOT / "services" / "pega-to-camunda"
sys.path.insert(0, str(SERVICE))

from versions import registry, render  # noqa: E402


def test_generated_profiles_and_the_doc_are_up_to_date():
    result = subprocess.run([sys.executable, "-m", "versions.render", "--check"], cwd=SERVICE, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr or "run: python -m versions.render (in services/pega-to-camunda)"


@pytest.mark.parametrize("line", registry.lines())
def test_each_line_has_a_skill_that_states_only_what_its_profile_states(line):
    skill = ROOT / ".claude" / "skills" / render.skill_name(line)
    text = (skill / "SKILL.md").read_text(encoding="utf-8")
    assert f"`{line}`" in text and "references/profile.md" in text
    profile = (skill / "references" / "profile.md").read_text(encoding="utf-8")
    info = registry.describe(line)
    assert render.evidence_sentence(info) in profile
    assert all(d["source"] in profile for d in info["differences"])


def test_every_skill_names_the_other_lines_so_they_stay_separate():
    for line in registry.lines():
        text = (ROOT / ".claude" / "skills" / render.skill_name(line) / "SKILL.md").read_text(encoding="utf-8")
        assert all(f"`{render.skill_name(other)}`" in text for other in registry.lines() if other != line)
