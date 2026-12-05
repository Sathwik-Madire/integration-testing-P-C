"""The person's agentic choice for a project, read from its generation state (written by engine.js init --agentic).

The Camunda graph tool seeds `has.aiAgentSubprocess` in the design bindings from it, so the choice
(not an LLM tag on a requirement) decides whether the AI agent skills and the governance audit run.
"""
import json
from pathlib import Path

import graph_common as gc
import project_paths as pp  # noqa: E402

FLAG = "has.aiAgentSubprocess"


def agentic_choice(slug: str) -> dict | None:
    """The `agentic` record of the project's generation state, or None when no choice was recorded."""
    state_file = gc.project_dir(slug) / pp.STATE_DIR / "generation-state.json"
    try:
        record = json.loads(Path(state_file).read_text(encoding="utf-8")).get("agentic")
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) and isinstance(record.get("enabled"), bool) else None


def agentic_overrides(slug: str) -> dict:
    """{FLAG: True|False} when the person chose, else {} (the graph's own flag then stands)."""
    choice = agentic_choice(slug)
    return {} if choice is None else {FLAG: choice["enabled"]}


DEFAULT_EXHAUSTED_WAIT = "PT15M"
_PROVIDER_FIELDS = ("provider", "model", "secretName", "baseUrl")


def llm_binding(slug: str) -> dict | None:
    """The `llm` block of the design bindings: the providers in order (entry 0 is the primary), how long the workflow waits
    when every provider is out of quota, and how many such waits before an operator is asked (0: never ask, keep waiting).

    Names only. A state written before backups existed holds one provider in the flat fields, which read as a chain of one.
    Returns None when the workflow is not agentic."""
    choice = agentic_choice(slug)
    if choice is None or not choice["enabled"]:
        return None
    listed = choice.get("providers")
    entries = listed if isinstance(listed, list) and listed else [choice]
    providers = [{k: e[k] for k in _PROVIDER_FIELDS if k in e} for e in entries if isinstance(e, dict)]
    return {"providers": providers, "exhaustedWait": DEFAULT_EXHAUSTED_WAIT, "maxWaitCycles": 0}
