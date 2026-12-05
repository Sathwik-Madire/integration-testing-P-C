"""Where each engine's scripts live now: in its own skills (there is no tools/<engine>/ folder any more).

A shared test asks `tool("camunda", "graph_check.py")` and gets the real path, or `engine_dirs("camunda7")` for the folders to put on sys.path.
"""
from __future__ import annotations

from pathlib import Path

SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

# engine -> the skills whose scripts/ folders make up that engine's tools, the pipeline skill first
ENGINE_SKILLS = {
    "camunda": ["camunda-e2e-pipeline", "camunda-bpmn", "camunda-agentic-ai-governance", "camunda-forms"],
    "camunda7": ["camunda7-e2e-pipeline", "camunda7-bpmn", "pega-camunda7-e2e-pipeline"],
    "kogito": ["kogito-e2e-pipeline"],
    "temporal": ["temporal-e2e-pipeline"],
}


def engine_dirs(engine: str) -> list[Path]:
    """The scripts folders of an engine, pipeline skill first."""
    return [SKILLS / skill / "scripts" for skill in ENGINE_SKILLS[engine]]


def tool(engine: str, name: str) -> Path:
    """The path of one script (or data file) of an engine, found in the first of its skills that has it."""
    for d in engine_dirs(engine):
        if (d / name).exists():
            return d / name
    raise FileNotFoundError(f"{engine}: {name} is in none of {[d.parent.name for d in engine_dirs(engine)]}")
