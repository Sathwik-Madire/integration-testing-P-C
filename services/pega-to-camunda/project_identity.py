"""Stable identity for one Parser-Graphify project workspace.

The identity is intentionally based on the source project path supplied to the
pipeline, not on mutable workflow contents. That means adding/removing nodes
does not create a new chat, while switching between project directories (or
switching projects sequentially in the same output directory) does.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

IDENTITY_FILE = ".project_identity.json"


def compute_project_id(project_path: str | Path) -> str:
    """Return a deterministic, path-scoped project identifier."""
    resolved = Path(project_path).expanduser().resolve()
    # Windows paths are case-insensitive. casefold keeps the identity stable
    # across different spellings of the same path.
    canonical = str(resolved).casefold()
    return "pg-" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:24]


def ensure_project_identity(
    output_directory: str | Path,
    project_path: str | Path | None = None,
) -> dict[str, Any]:
    """Create/update the output's identity when the source project is known.

    When the assistant is started directly against an existing output folder,
    the stored identity is reused. If no identity exists, the output folder
    itself becomes the safe fallback identity.
    """
    output = Path(output_directory).resolve()
    output.mkdir(parents=True, exist_ok=True)
    path = output / IDENTITY_FILE

    if project_path is not None:
        source = Path(project_path).expanduser().resolve()
        data = {
            "project_id": compute_project_id(source),
            "source_path": str(source),
            "identity_version": 1,
        }
        path.write_text(
            json.dumps(data, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        return data

    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("project_id"):
                return data
        except (OSError, json.JSONDecodeError):
            pass

    fallback = {
        "project_id": "pg-output-" + hashlib.sha256(
            str(output).casefold().encode("utf-8")
        ).hexdigest()[:24],
        "source_path": None,
        "identity_version": 1,
    }
    path.write_text(
        json.dumps(fallback, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    return fallback


def read_project_id(output_directory: str | Path) -> str:
    """Return the stable project ID for an existing output directory."""
    return str(ensure_project_identity(output_directory).get("project_id"))
