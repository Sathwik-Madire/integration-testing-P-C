"""Validation of inventory and bindings documents against .claude/skills/c7-assessment/scripts/inventory_schema.json."""
from __future__ import annotations

import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

SCHEMA_PATH = _SKILLS / "c7-assessment" / "scripts" / "inventory_schema.json"


def validate(doc: dict, definition: str) -> list[str]:
    """Return a list of error strings (empty = valid). Fails closed if jsonschema is missing."""
    try:
        import jsonschema
    except ImportError:
        print("WARN: jsonschema not installed; install .claude/skills/migrate-pipeline/scripts/requirements.txt for schema validation", file=sys.stderr)
        required = {"inventory": ["meta", "nodes", "edges", "findings", "capabilityFlags"],
                    "bindings": ["meta", "elementMappings", "findingResolutions"]}[definition]
        return [f"missing key '{k}'" for k in required if k not in doc]
    schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    wrapper = {"$schema": schema["$schema"], "definitions": schema["definitions"], "$ref": f"#/definitions/{definition}"}
    validator = jsonschema.Draft7Validator(wrapper)
    return [f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message[:200]}"
            for e in sorted(validator.iter_errors(doc), key=lambda e: list(e.absolute_path))]
