"""
Graph construction pipeline.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .graph_builder import (
    build_graph_document,
)

from .graph_exporter import (
    write_graphs,
)

from project_identity import ensure_project_identity


DEFAULT_ANALYSIS_PATH = (
    Path("output")
    / "analysis"
    / "analysis_results.json"
)

DEFAULT_GRAPH_PATH = (
    Path("output")
    / "graph"
)


def _load_analysis(
    path: Path,
) -> dict[str, Any]:
    """Load analyzer output."""

    if not path.exists():

        raise FileNotFoundError(
            f"Analysis output was not found: {path}"
        )

    with path.open(
        "r",
        encoding="utf-8",
    ) as file:

        data = json.load(
            file
        )

    if not isinstance(
        data,
        dict,
    ):

        raise ValueError(
            "analysis_results.json must contain a JSON object."
        )

    return data


async def build_graphs(
    analysis_path: str | Path = DEFAULT_ANALYSIS_PATH,
    output_directory: str | Path = DEFAULT_GRAPH_PATH,
) -> dict[str, Any]:
    """
    Build dynamic workflow graphs and generate the HTML UI.
    """

    analysis_path = Path(
        analysis_path
    )

    output_directory = Path(
        output_directory
    )

    analysis = _load_analysis(
        analysis_path
    )

    # The identity is immutable across workflow modifications. It is derived
    # from the source project path by main.py and reused here on regeneration.
    identity = ensure_project_identity(output_directory.parent)
    graph_document = (
        build_graph_document(
            analysis
        )
    )
    graph_document["project_id"] = identity["project_id"]

    json_files = write_graphs(
        graph_document,
        output_directory,
    )


    print(
        "[GRAPH] "
        f"Workflows: "
        f"{graph_document['workflow_count']}"
    )

    print(
        "[GRAPH] "
        f"Business workflows: "
        f"{graph_document['business_workflow_count']}"
    )

    print(
        "[GRAPH] "
        f"System workflows: "
        f"{graph_document['system_workflow_count']}"
    )

    print(
        "[GRAPH] "
        f"Visual workflows: "
        f"{graph_document['visual_workflow_count']}"
    )

    print(
        "[GRAPH] "
        f"Nodes: "
        f"{graph_document['total_nodes']}"
    )

    print(
        "[GRAPH] "
        f"Edges: "
        f"{graph_document['total_edges']}"
    )

    for workflow in graph_document.get(
        "workflows",
        [],
    ):

        diagnostics = workflow.get(
            "diagnostics",
            {},
        )

        topology = workflow.get(
            "topology",
            {},
        )

        status = topology.get(
            "status",
            "unknown",
        )

        # Be defensive at the pipeline boundary: older/newer analyzer
        # schemas may represent status as either a string or an object.
        if isinstance(status, dict):
            status_value = status.get("status", "unknown")
        else:
            status_value = str(status)

        print(
            "[GRAPH] "
            f"{workflow.get('flow_name')} | "
            f"nodes={diagnostics.get('node_count', 0)} | "
            f"edges={diagnostics.get('edge_count', 0)} | "
            f"visualizable={workflow.get('visualizable', False)} | "
            f"topology={topology.get('source', 'unknown')} | "
            f"status={status_value} | "
            f"binary_unresolved="
            f"{diagnostics.get('binary_compact_unresolved_count', 0)}"
        )

    print(
        "[GRAPH] "
        f"JSON output: {output_directory}"
    )


    return {
        "graph":
            graph_document,

        "json_files": [
            str(path)
            for path in json_files
        ],

    }
