"""The pipelines tell the agent that a model stage saves every model file per version (versions/<stage>/vN/), so it never
copies files by hand or registers only the main process."""
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[5]

MUST_MENTION = [
    ".claude/skills/camunda-e2e-pipeline/references/stage-2-bpmn.md",
    ".claude/skills/camunda7-e2e-pipeline/references/stage-2-bpmn.md",
    ".claude/skills/kogito-e2e-pipeline/references/stage-2-bpmn.md",
    ".claude/standards/camunda-artifacts.md",
    ".claude/standards/kogito-artifacts.md",
    "CLAUDE.md",
]


def test_model_stage_docs_name_the_per_version_folder_and_show():
    for rel in MUST_MENTION:
        text = (ROOT / rel).read_text(encoding="utf-8")
        assert "versions/" in text and "bpmn" in text, f"{rel} does not describe versions/<stage>/vN/"
        assert "show" in text, f"{rel} does not say how to see an earlier version"


def test_the_engine_declares_a_models_folder_for_every_bpmn_engine():
    engine = (_SKILLS / "orkest-core" / "scripts" / "generation-state" / "engine.js").read_text(encoding="utf-8")
    for name in ("CAMUNDA_MODELS", "CAMUNDA7_MODELS", "KOGITO_MODELS"):
        assert name in engine
