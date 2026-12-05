"""The Camunda 7 engines in .claude/skill-manifest.json load Camunda 7 guidance for the backend, never the Camunda 8 scaffold, API or testing skills,
and the Kogito and Temporal commands name no manifest block that does not exist."""
import json
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[5]
MANIFEST = json.loads((REPO / ".claude" / "skill-manifest.json").read_text(encoding="utf-8"))["engines"]
CAMUNDA8_ONLY = {"new-springboot-app", "new-api", "tdd", "spring-boot-testing"}


def skills(stage):
    return set(stage.get("required", [])) | {c["skill"] if isinstance(c, dict) else c for c in stage.get("conditional", [])}


@pytest.mark.parametrize("engine", ["camunda7", "pega-camunda7"])
def test_the_camunda7_backend_stages_load_no_camunda8_only_skill(engine):
    for name in ("stage-3", "stage-4", "stage-6"):  # the frontend stage keeps tdd for its React tests
        stage = MANIFEST[engine]["stages"][name]
        assert not skills(stage) & CAMUNDA8_ONLY, f"{engine}/{name} loads {skills(stage) & CAMUNDA8_ONLY}"
    for name in ("stage-3", "stage-4"):
        assert "camunda7-development" in MANIFEST[engine]["stages"][name]["required"]
    assert (REPO / ".claude" / "skills" / "camunda7-development" / "references" / "boot-api-tests.md").is_file()


@pytest.mark.parametrize("engine", ["kogito", "temporal"])
def test_kogito_and_temporal_have_no_manifest_block_and_say_so(engine):
    assert engine not in MANIFEST
    for path in (REPO / ".claude" / "commands" / f"build-{engine}-e2e.md", REPO / ".claude" / "skills" / f"{engine}-e2e-pipeline" / "SKILL.md"):
        assert f"engines.{engine}" not in path.read_text(encoding="utf-8"), path.name
