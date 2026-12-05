"""The folder names inside a generated project, read once from configuration/paths.json (the file Studio's config.ts and graph_common read for the data folders).

The names are never written in a tool: ``projects/<slug>/<REQUIREMENTS_DIR>``, ``<DOCS_DIR>``, ``<STATE_DIR>`` (generation state), ``<RESOURCES_DIR>`` (Camunda 8 BPMN/DMN/forms)
and ``C7_MODEL_ROOT`` (where Camunda 7 and Kogito projects keep their models, as path parts). .claude/skills/orkest-core/scripts/tests/test_no_hardcoded_literals.py keeps the literals from coming back.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

_ROOT = Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]).resolve()
try:
    _FILE = json.loads((_ROOT / "configuration" / "paths.json").read_text(encoding="utf-8"))
except (OSError, ValueError) as error:  # no fallback names: the repository file is the one source
    raise SystemExit(f"Cannot read {_ROOT / 'configuration' / 'paths.json'} ({error}); it names the project folders. Restore it from the repository.")


def _name(key: str) -> str:
    value = _FILE.get(key)
    if not isinstance(value, str) or not value:
        raise SystemExit(f"configuration/paths.json: '{key}' must name a folder.")
    return value


PROJECTS_DIR = _name("projectsDir")
REQUIREMENTS_DIR = _name("requirementsDir")
DOCS_DIR = _name("docsDir")
STATE_DIR = _name("stateDir")
RESOURCES_DIR = _name("resourcesDir")
SCHEMA_DIR = _name("schemaDir")
C7_MODEL_ROOT = tuple(_name("c7ModelRoot").split("/"))
C7_MODEL_ROOT_POSIX = "/".join(C7_MODEL_ROOT)
