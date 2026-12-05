"""
Graph JSON exporter.
"""

from __future__ import annotations

import json
from pathlib import Path
from .rule_writer import write_rule_files
from migration.package import write_migration_package
from typing import Any


def _safe_filename(
    value: str,
) -> str:
    """Create a safe filesystem filename."""

    allowed = (
        "abcdefghijklmnopqrstuvwxyz"
        "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
        "0123456789"
        "_-"
    )

    result = "".join(
        character
        if character in allowed
        else "_"
        for character in value
    )

    return result.strip(
        "_"
    ) or "workflow"


def _write_json(
    path: Path,
    data: dict[str, Any],
) -> None:
    """Write formatted JSON."""

    path.write_text(
        json.dumps(
            data,
            indent=4,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )


def write_graphs(
    graph_document: dict[str, Any],
    output_directory: str | Path,
) -> list[Path]:
    """Write combined and per-workflow graph JSON files."""

    output_path = Path(
        output_directory
    )

    output_path.mkdir(
        parents=True,
        exist_ok=True,
    )

    written = []

    combined_path = (
        output_path
        / "graph_results.json"
    )

    # The rule model is private to the build: it is written to rules/ and removed from the document
    # that callers (and the Apply API response) keep.
    rule_model = graph_document.pop("_rule_model", None)
    public_document = {k: v for k, v in graph_document.items() if not k.startswith("_")}
    _write_json(
        combined_path,
        public_document,
    )
    if rule_model is not None:
        write_rule_files(rule_model, output_path)
        # A migration-export problem must never take the graph down with it, but it must not be silent either.
        try:
            write_migration_package(graph_document.get("workflows", []), rule_model, output_path)
        except Exception as error:  # noqa: BLE001
            folder = output_path / "migration"
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "error.txt").write_text(f"The migration package could not be written: {error}\n", encoding="utf-8")
            print(f"[GRAPH] migration package failed: {error}")

    written.append(
        combined_path
    )

    used_names: set[str] = {"graph_results"}

    for workflow in graph_document.get(
        "workflows",
        [],
    ):

        flow_name = workflow.get(
            "flow_name"
        )

        if not flow_name:
            continue

        # Two workflows can share a name (same flow in two classes, or names that
        # sanitise alike). Each keeps its own file: the first uses the plain name,
        # later ones get -2, -3 ... (compared case-insensitively, as Windows does).
        base = _safe_filename(flow_name)
        stem = base
        number = 1
        while stem.casefold() in used_names:
            number += 1
            stem = f"{base}-{number}"
        used_names.add(stem.casefold())
        path = (
            output_path
            / f"{stem}.json"
        )

        _write_json(
            path,
            workflow,
        )

        written.append(
            path
        )

    return written