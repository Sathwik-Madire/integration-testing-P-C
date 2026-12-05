"""
Workflow analysis utilities.
"""

FLOW_RULE = (
    "RULE-OBJ-FLOW"
)

FLOW_ACTION_RULE = (
    "RULE-OBJ-FLOWACTION"
)

ACTIVITY_RULE = (
    "RULE-OBJ-ACTIVITY"
)

WHEN_RULE = (
    "RULE-OBJ-WHEN"
)

SECTION_RULES = {
    "RULE-OBJ-SECTION",
    "RULE-HTML-SECTION",
}

HARNESS_RULES = {
    "RULE-OBJ-HARNESS",
    "RULE-HTML-HARNESS",
}


def _collect_rules(
    parsed_data: list[dict],
) -> list[dict]:

    rules = []

    for item in parsed_data:

        rules.extend(
            item.get(
                "rule_index",
                [],
            )
        )

    return rules


def _collect_flow_records(
    parsed_data: list[dict],
) -> list[dict]:

    records = []

    for item in parsed_data:

        for record in item.get(
            "instance_records",
            [],
        ):

            if record.get(
                "flow_graph"
            ):

                records.append(
                    record
                )

    return records


def _graph_quality(graph: dict) -> tuple:
    """Prefer the graph with the strongest decoded topology."""

    status_value = graph.get("topology_status") or ""
    if isinstance(status_value, dict):
        status = str(status_value.get("status") or "")
    else:
        status = str(status_value)

    status_rank = {
        "decoded_from_evidence": 4,
        "inferred_from_process_model": 3,
        "partially_decoded": 2,
        "topology_incomplete": 1,
        "discovered_only": 0,
        "system_flow_discovered": 0,
    }.get(status, 0)

    return (
        status_rank,
        len(graph.get("edges", []) or []),
        len(graph.get("nodes", []) or []),
    )


def _dedupe_graphs(
    records: list[dict],
) -> list[dict]:

    selected: dict[tuple, dict] = {}

    for record in records:
        graph = record["flow_graph"]

        key = (
            graph.get("flow_name"),
            graph.get("class_name"),
            graph.get("rule_version"),
            graph.get("ruleset"),
            graph.get("instance_key") or graph.get("record_offset"),
        )

        existing = selected.get(key)

        if (
            existing is None
            or _graph_quality(graph)
            > _graph_quality(existing)
        ):
            selected[key] = graph

    return list(selected.values())


def _project_nodes(
    graphs: list[dict],
) -> list[dict]:

    result = []
    seen = set()

    for graph in graphs:

        flow = graph.get(
            "flow_name"
        )

        for node in graph.get(
            "nodes",
            [],
        ):

            key = (
                flow,
                node.get(
                    "id"
                ),
            )

            if key in seen:
                continue

            seen.add(key)

            result.append(
                {
                    "flow": flow,
                    **node,
                }
            )

    return result


def _hashable_condition(
    condition,
):
    """
    Return a hashable representation of an edge condition.

    Conditions may be a plain string or a dict of
    type/when/status evidence, so they cannot be used directly
    inside a tuple that is placed into a set.
    """

    if isinstance(condition, dict):
        return tuple(
            sorted(
                (str(key), str(value))
                for key, value in condition.items()
            )
        )

    return condition


def _project_edges(
    graphs: list[dict],
) -> list[dict]:

    result = []
    seen = set()

    for graph in graphs:

        flow = graph.get(
            "flow_name"
        )

        for edge in graph.get(
            "edges",
            [],
        ):

            key = (
                flow,
                edge.get(
                    "id"
                ),
                edge.get(
                    "from"
                ),
                edge.get(
                    "to"
                ),
                _hashable_condition(
                    edge.get(
                        "condition"
                    )
                ),
                edge.get(
                    "evidence_type"
                ),
            )

            if key in seen:
                continue

            seen.add(key)

            result.append(
                {
                    "flow": flow,
                    **edge,
                }
            )

    return result


def _workflow_status(
    graph: dict,
) -> str:
    """
    Return the status of visible workflow topology.

    Compact binary ambiguity is deliberately kept separate.
    """

    if not graph:
        return "not_parsed"

    status = graph.get(
        "topology_status",
        {},
    )

    explicit_status = status.get(
        "status"
    )

    if explicit_status:
        return explicit_status

    unresolved = status.get(
        "topology_unresolved_count",
        0,
    )

    if unresolved == 0:
        return "decoded"

    if status.get(
        "resolved_edge_count",
        0,
    ) > 0:

        return "partially_decoded"

    return "discovered_only"


def analyze_workflows(
    parsed_data: list[dict],
) -> dict:
    """
    Create the project-level workflow inventory.
    """

    rules = _collect_rules(
        parsed_data
    )

    flow_rules = [
        rule
        for rule in rules
        if rule.get(
            "rule_type"
        )
        == FLOW_RULE
    ]

    flow_actions = [
        rule
        for rule in rules
        if rule.get(
            "rule_type"
        )
        == FLOW_ACTION_RULE
    ]

    activities = [
        rule
        for rule in rules
        if rule.get(
            "rule_type"
        )
        == ACTIVITY_RULE
    ]

    when_rules = [
        rule
        for rule in rules
        if rule.get(
            "rule_type"
        )
        == WHEN_RULE
    ]

    sections = [
        rule
        for rule in rules
        if rule.get(
            "rule_type"
        )
        in SECTION_RULES
    ]

    harnesses = [
        rule
        for rule in rules
        if rule.get(
            "rule_type"
        )
        in HARNESS_RULES
    ]

    graphs = _dedupe_graphs(
        _collect_flow_records(
            parsed_data
        )
    )

    workflow_inventory = []

    for rule in flow_rules:

        name = rule.get(
            "rule_name"
        )

        # Match by the strongest identity available. Flow names are not
        # globally unique across classes/rulesets/versions.
        candidates = [
            item for item in graphs
            if item.get("flow_name") == name
        ]
        graph = next((
            item for item in candidates
            if (not rule.get("class_name") or item.get("class_name") == rule.get("class_name"))
            and (not rule.get("ruleset") or item.get("ruleset") == rule.get("ruleset"))
        ), None)
        if graph is None and len(candidates) == 1:
            graph = candidates[0]

        status = (
            graph.get(
                "topology_status",
                {},
            )
            if graph
            else {}
        )

        is_system_flow = bool(
            name
            and name.upper().startswith(
                "PY"
            )
        )

        workflow_inventory.append(
            {
                "rule_name":
                    name,

                "display_name":
                    (
                        graph.get(
                            "display_name"
                        )
                        if graph
                        else name
                    ),

                "display_name_source":
                    (
                        graph.get(
                            "display_name_source",
                            "unknown",
                        )
                        if graph
                        else "unknown"
                    ),

                "class_name":
                    rule.get(
                        "class_name"
                    ),

                "ruleset":
                    rule.get(
                        "ruleset"
                    ),

                "last_updated":
                    rule.get(
                        "last_updated"
                    ),

                "is_system_flow":
                    is_system_flow,

                "parser_status":
                    (
                        _workflow_status(
                            graph
                        )
                        if graph
                        else "not_parsed"
                    ),

                "node_count":
                    (
                        len(
                            graph.get(
                                "nodes",
                                [],
                            )
                        )
                        if graph
                        else 0
                    ),

                "edge_count":
                    (
                        len(
                            graph.get(
                                "edges",
                                [],
                            )
                        )
                        if graph
                        else 0
                    ),

                "unresolved_count":
                    status.get(
                        "topology_unresolved_count",
                        0,
                    ),

                "binary_compact_discovered_count":
                    status.get(
                        "binary_compact_discovered_count",
                        0,
                    ),

                "binary_compact_resolved_count":
                    status.get(
                        "binary_compact_resolved_count",
                        0,
                    ),

                "binary_compact_unresolved_count":
                    status.get(
                        "binary_compact_unresolved_count",
                        0,
                    ),

                "topology_source":
                    status.get(
                        "topology_source",
                        "unknown",
                    ),

                "topology_expected":
                    status.get(
                        "topology_expected",
                        not is_system_flow,
                    ),
            }
        )

    # The inventory comes from contents.txt and is authoritative for what the
    # project contains.  A record can fail binary resolution without ceasing to
    # be a workflow, so expose an empty placeholder graph rather than silently
    # dropping it from the UI selector.
    graph_keys = {
        (item.get("flow_name"), item.get("class_name"), item.get("ruleset"), item.get("rule_version"))
        for item in graphs
    }
    for item in workflow_inventory:
        key = (item.get("rule_name"), item.get("class_name"), item.get("ruleset"), None)
        if any(existing[0] == key[0] and existing[1] == key[1] and existing[2] == key[2] for existing in graph_keys):
            continue
        graphs.append({
            "flow_name": item.get("rule_name"),
            "display_name": item.get("display_name") or item.get("rule_name"),
            "display_name_source": item.get("display_name_source", "contents_inventory"),
            "class_name": item.get("class_name"),
            "ruleset": item.get("ruleset"),
            "rule_version": None,
            "is_system_flow": item.get("is_system_flow", False),
            "nodes": [], "edges": [],
            "topology_status": {"status": "not_parsed", "topology_source": "workflow_inventory",
                                "topology_unresolved_count": 0},
            "connectivity": {},
        })

    business_workflows = [
        item
        for item in workflow_inventory
        if not item[
            "is_system_flow"
        ]
    ]

    system_workflows = [
        item
        for item in workflow_inventory
        if item[
            "is_system_flow"
        ]
    ]

    return {
        # Full contents.txt-backed rule inventory. Keep this alongside the
        # workflow-specific catalogs so rule-level modifications (for example
        # RULE-OBJ-PROPERTY creation) can use the same canonical project model.
        "all_rules": rules,

        "workflow_rules":
            flow_rules,

        "workflow_inventory":
            workflow_inventory,

        "business_workflows":
            business_workflows,

        "system_workflows":
            system_workflows,

        "flow_actions":
            flow_actions,

        "activities":
            activities,

        "when_rules":
            when_rules,

        "sections":
            sections,

        "harnesses":
            harnesses,

        "flow_graphs":
            graphs,

        "nodes":
            _project_nodes(
                graphs
            ),

        "transitions":
            _project_edges(
                graphs
            ),

        "workflow_summary": {
            "rule_count":
                len(flow_rules),

            "business_workflow_count":
                len(
                    business_workflows
                ),

            "system_workflow_count":
                len(
                    system_workflows
                ),

            "decoded_count":
                sum(
                    1
                    for item
                    in workflow_inventory
                    if item[
                        "parser_status"
                    ]
                    == "decoded_from_evidence"
                ),

            "partially_decoded_count":
                sum(
                    1
                    for item
                    in workflow_inventory
                    if item[
                        "parser_status"
                    ]
                    == "partially_decoded"
                ),

            "discovered_only_count":
                sum(
                    1
                    for item
                    in workflow_inventory
                    if item[
                        "parser_status"
                    ]
                    == "discovered_only"
                ),

            "system_flow_discovered_count":
                sum(
                    1
                    for item
                    in workflow_inventory
                    if item[
                        "parser_status"
                    ]
                    == "system_flow_discovered"
                ),

            "topology_unresolved_count":
                sum(
                    item.get(
                        "unresolved_count",
                        0,
                    )
                    for item
                    in workflow_inventory
                ),

            "binary_compact_discovered_count":
                sum(
                    item.get(
                        "binary_compact_discovered_count",
                        0,
                    )
                    for item
                    in workflow_inventory
                ),

            "binary_compact_resolved_count":
                sum(
                    item.get(
                        "binary_compact_resolved_count",
                        0,
                    )
                    for item
                    in workflow_inventory
                ),

            "binary_compact_unresolved_count":
                sum(
                    item.get(
                        "binary_compact_unresolved_count",
                        0,
                    )
                    for item
                    in workflow_inventory
                ),
        },
    }