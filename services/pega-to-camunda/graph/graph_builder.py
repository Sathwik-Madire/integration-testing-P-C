"""Generic graph document builder.

The graph builder is deliberately dumb: it transforms normalized analyzer
facts into graph entities. It does not infer missing workflow relationships.

It is also the boundary where the project-independent normalization layer
(``normalization.NameNormalizer``) is applied, so every node/workflow
display name and its evidence tier (verified / inferred / unknown) come
from one shared, generic resolver rather than being re-derived ad hoc.
"""

from __future__ import annotations

from typing import Any

from parsers.operations import FACTS_VERSION

from .rule_model import build_rule_model

from normalization import NameNormalizer
from normalization.name_normalizer import NameResult


GRAPH_VERSION = "2.3"

_name_normalizer = NameNormalizer()

# Confidence assigned to a workflow's own display name, keyed by the
# evidence tier `workflow_topology._extract_workflow_display_name`
# already tracked. This does not re-guess evidence quality -- it just
# assigns a numeric weight to a distinction the parser already makes.
_WORKFLOW_NAME_CONFIDENCE = {
    "explicit_evidence": 1.0,
    "deterministic": 0.75,
}

# Confidence assigned to an edge, keyed by how it was decoded. Explicit
# `pyFromTaskName`/`pyToTasks` properties are the strongest evidence;
# compact binary transitions are conservative reconstructions of an
# ambiguous format; boundary edges are a deterministic inference applied
# only when exactly one root/sink exists (see `_ensure_boundary_nodes`).
_EDGE_EVIDENCE_CONFIDENCE = {
    # A connector read from the record's page structure names its own endpoints.
    "decoded_flow_page": 1.0,
    "explicit_task_properties": 1.0,
    "compact_from_to_task": 0.75,
    "explicit_start_boundary": 0.85,
    "explicit_end_boundary": 0.85,
    "process_model": 0.9,
}


def _confidence_tier(confidence: float) -> str:
    """Map a numeric confidence into a verified/inferred/unknown tier."""

    if confidence >= 0.9:
        return "verified"
    if confidence >= 0.5:
        return "inferred"
    return "unknown"


def _resolve_node_name(raw_name: str, existing_display_name: str | None) -> Any:
    """
    Resolve a node's display name/confidence through the canonical
    normalization layer.

    Topology reconstruction may have already matched the raw identifier
    to a genuine Pega label (`resolve_action_label`'s exact/token/
    similarity evidence tiers) -- when it has, that already-resolved
    label is treated as explicit evidence rather than re-derived. When
    it has not (the display name is just the raw identifier, unchanged),
    the shared normalizer is applied fresh so CamelCase/snake_case/
    delimited identifiers still get a readable name with an honest
    (lower) confidence.
    """

    if existing_display_name and existing_display_name != raw_name:
        return NameResult(
            raw_name=raw_name,
            display_name=existing_display_name,
            source="explicit_evidence",
            confidence=1.0,
        )

    return _name_normalizer.normalize(raw_name)


def _add_operational_facts(node: dict[str, Any], raw: dict[str, Any], record: str) -> None:
    """Structured service level, routing and timer of a step, as read from its flow shape.

    Only a step whose shape was decoded can state a service level. An assignment whose flow page was not decoded says
    ``not_parsed``: that is "unknown", never "no service level".
    """
    ops = raw.get("operations") if isinstance(raw.get("operations"), dict) else None
    for key in ("sla", "routing", "timer"):
        fact = (ops or {}).get(key)
        if isinstance(fact, dict):
            fact = {**fact, "evidence": {**(fact.get("evidence") or {}), "record": record}}
            node[key] = fact
    if "sla" not in node and node["type"] == "assignment":
        node["sla"] = {
            "status": "not_parsed", "type": None, "goal": None, "deadline": None, "passedDeadline": None, "urgency": None,
            "source": "export", "provenance": "export", "confidence": 0.0,
            "note": "The flow page of this step was not decoded, so its service level is unknown (not 'none').",
            "evidence": {"record": record},
        }


def _workflow_graph(workflow: dict[str, Any], index: int) -> dict[str, Any]:
    raw_name = str(
        workflow.get("rule_name")
        or workflow.get("flow_name")
        or workflow.get("name")
        or f"workflow_{index}"
    )

    existing_workflow_display = workflow.get("display_name")
    display_name_source = str(workflow.get("display_name_source") or "")

    if existing_workflow_display and str(existing_workflow_display) != raw_name:
        display_name = str(existing_workflow_display)
        name_confidence = _WORKFLOW_NAME_CONFIDENCE.get(
            "explicit_evidence" if display_name_source.startswith("pega_") else "deterministic",
            0.75,
        )
    else:
        name_result = _name_normalizer.normalize(raw_name)
        display_name = name_result.display_name
        name_confidence = name_result.confidence

    raw_nodes = workflow.get("nodes", []) or []
    raw_edges = workflow.get("edges", workflow.get("transitions", [])) or []

    nodes: list[dict[str, Any]] = []
    node_ids: set[str] = set()

    for position, raw in enumerate(raw_nodes):
        if not isinstance(raw, dict):
            continue
        node_id = str(
            raw.get("id")
            or raw.get("node_id")
            or raw.get("name")
            or f"node_{position}"
        )
        if node_id in node_ids:
            continue
        node_ids.add(node_id)

        name = str(raw.get("name") or node_id)

        name_result = _resolve_node_name(name, raw.get("display_name"))
        confidence = float(name_result.confidence)

        node = {
            "id": node_id,
            "name": name,
            "display_name": str(name_result.display_name or name),
            "type": str(raw.get("type") or "unknown"),
            "confidence": confidence,
            "confidence_source": name_result.source,
            "status": _confidence_tier(confidence),
            "verified": bool(raw.get("verified", True)),
            "evidence_type": raw.get("evidence_type", "unknown"),
            "evidence": raw.get("evidence", []),
            "original": raw,
        }
        _add_operational_facts(node, raw, f"RULE-OBJ-FLOW {workflow.get('class_name') or ''} {raw_name}".replace("  ", " "))
        nodes.append(node)

    edges: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []

    for position, raw in enumerate(raw_edges):
        if not isinstance(raw, dict):
            continue

        source = raw.get("from", raw.get("source"))
        target = raw.get("to", raw.get("target"))

        if source is None or target is None:
            unresolved.append(raw)
            continue

        evidence_type = str(raw.get("evidence_type") or "unknown")
        edge_confidence = float(
            raw.get(
                "confidence",
                _EDGE_EVIDENCE_CONFIDENCE.get(evidence_type, 0.5),
            )
        )

        edge = {
            "id": str(raw.get("id") or f"edge_{position}"),
            "from": str(source),
            "to": str(target),
            "condition": raw.get("condition"),
            "relationship": raw.get("relationship", "transition"),
            "confidence": edge_confidence,
            "status": _confidence_tier(edge_confidence),
            "verified": bool(raw.get("verified", True)),
            "evidence_type": evidence_type,
            "original": raw,
        }
        edges.append(edge)

    verified_edges = [edge for edge in edges if edge["verified"]]

    topology = workflow.get("topology_status", {})
    if isinstance(topology, str):
        # Canonical model v2 stores the status as a string. Preserve it
        # instead of silently dropping it at the graph boundary.
        topology = {"status": topology}
    elif not isinstance(topology, dict):
        topology = {}

    topology_source = workflow.get("topology_source")
    if topology_source and "topology_source" not in topology:
        topology["topology_source"] = topology_source

    connectivity = workflow.get("connectivity", {})
    if not isinstance(connectivity, dict):
        connectivity = {}

    return {
        "graph_version": GRAPH_VERSION,
        "graph_type": "workflow",
        "id": f"workflow:{index}:{raw_name}",
        "flow_name": raw_name,
        "display_name": display_name,
        "name_confidence": name_confidence,
        "name_status": _confidence_tier(name_confidence),
        "class_name": workflow.get("class_name"),
        "ruleset": workflow.get("ruleset"),
        "is_system_flow": bool(workflow.get("is_system_flow", False)),
        # Render any discovered business workflow that has nodes. Edge
        # confidence is shown visually (solid/dashed) rather than being used
        # to hide the workflow. A partially decoded workflow should remain
        # inspectable instead of disappearing because every recovered edge is
        # inferred/assistant-proposed.
        "visualizable": bool(nodes),
        "topology": {
            "source": topology.get("topology_source", "unknown"),
            "status": topology.get("status", "discovered_only"),
            "unresolved_count": topology.get("topology_unresolved_count", 0),
        },
        "nodes": nodes,
        "edges": edges,
        "diagnostics": {
            "node_count": len(nodes),
            "edge_count": len(edges),
            "verified_edge_count": len(verified_edges),
            "unverified_edge_count": len(edges) - len(verified_edges),
            "unresolved_edge_count": len(unresolved),
            "connected_components": connectivity.get("connected_components", 0),
            "isolated_node_count": connectivity.get("isolated_node_count", 0),
            "root_count": connectivity.get("root_count", 0),
            "sink_count": connectivity.get("sink_count", 0),
            "has_start_edge": connectivity.get("has_start_edge", False),
            "has_end_edge": connectivity.get("has_end_edge", False),
            "binary_compact_discovered_count": topology.get(
                "binary_compact_discovered_count", 0
            ),
            "binary_compact_resolved_count": topology.get(
                "binary_compact_resolved_count", 0
            ),
            "binary_compact_unresolved_count": topology.get(
                "binary_compact_unresolved_count", 0
            ),
        },
        "workflow_evidence": workflow.get("workflow_evidence", {}),
    }


def _disambiguate_display_names(
    graphs: list[dict[str, Any]],
) -> None:
    """
    Keep UI labels readable while guaranteeing uniqueness.

    Raw workflow identifiers remain unchanged. Context is appended only
    when two distinct workflow graphs expose the same display name.
    """

    groups: dict[str, list[dict[str, Any]]] = {}

    for graph in graphs:
        key = str(
            graph.get("display_name")
            or graph.get("flow_name")
            or ""
        ).strip().lower()

        groups.setdefault(
            key,
            [],
        ).append(graph)

    for group in groups.values():
        if len(group) <= 1:
            continue

        for graph in group:
            base_name = str(
                graph.get("display_name")
                or graph.get("flow_name")
                or "Workflow"
            )

            class_name = str(
                graph.get("class_name")
                or ""
            ).strip()

            ruleset = str(
                graph.get("ruleset")
                or ""
            ).strip()

            # The last part of a Pega class name is the record type
            # ("...-WORK-GRP1-APPEAL" -> "Appeal"), far shorter to read.
            context = (
                class_name.rsplit("-", 1)[-1].title()
                if class_name
                else ruleset
            )

            if context:
                graph["display_name"] = (
                    f"{base_name} ({context})"
                )

        seen: dict[str, int] = {}

        for graph in group:
            name = str(
                graph.get("display_name")
                or graph.get("flow_name")
                or "Workflow"
            )

            count = seen.get(name, 0) + 1
            seen[name] = count

            if count > 1:
                graph["display_name"] = (
                    f"{name} ({count})"
                )



def _rule_summary(rule: dict[str, Any]) -> dict[str, Any]:
    sla = rule["sla"]
    return {"id": rule["id"], "name": rule["name"], "goal": sla.get("goal"), "deadline": sla.get("deadline"),
            "passedDeadline": sla.get("passedDeadline"), "urgency": sla.get("urgency"), "urgencyAfter": sla.get("urgencyAfter"),
            "maxLateEvents": sla.get("maxLateEvents"), "intervalSources": sla.get("intervalSources"),
            "intervalKinds": sla.get("intervalKinds"), "intervalProperties": sla.get("intervalProperties"),
            "escalations": sla.get("escalations"), "calculateTimesFrom": sla.get("calculateTimesFrom"), "confidence": sla.get("confidence")}


def _words(rule: dict[str, Any]) -> str:
    s = rule
    labels = (("goal", "goal"), ("deadline", "deadline"), ("passed deadline", "passedDeadline"))
    parts = [f"{label} {s[key]}" for label, key in labels if s.get(key)]
    props = s.get("intervalProperties") or {}
    parts += [f"{label} read from the property {props[key]} when a case runs" for label, key in labels if props.get(key) and not s.get(key)]
    urg = s.get("urgencyAfter") or {}
    parts += [f"urgency {urg[k]} at the {label}" for label, k in (("goal", "goal"), ("deadline", "deadline")) if urg.get(k)]
    return ", ".join(parts) or "no interval stated"


def _resolve_rule(name: str, sla_rules: dict[str, list[dict]]) -> dict[str, Any]:
    """Find the service-level rule a name points at. Exactly one rule of that name is linked. Several rules of one name (other classes or
    rulesets) are NOT resolved here: which one Pega picks depends on the class the work belongs to and on the ruleset versions in force,
    which the export does not state, so the candidates are listed and a person must confirm which applies (how Pega resolves it is UNVERIFIED:
    the Pega help pages read do not state it). A name with no rule in the export is unknown, not none."""
    found = sla_rules.get(str(name).strip().strip('"').upper(), [])
    if len(found) == 1:
        return {"rule": _rule_summary(found[0]), "ruleStatus": "linked", "candidates": []}
    candidates = [{"id": r["id"], "class": r.get("class_name") or "", "ruleset": r.get("ruleset") or ""} for r in found]
    return {"rule": None, "ruleStatus": "ambiguous" if found else "referenced_not_in_export", "candidates": candidates}


def _case_level(rule_model: dict[str, Any], sla_rules: dict[str, list[dict]]) -> list[dict[str, Any]]:
    """The service level of the whole case: the case type's setting, its stages' settings, the urgency it starts with and the
    service-level name a default model sets (``.pySLAName``, the property Pega's help names for a case's service level). A rule is linked
    only when exactly one of that name exists. A case type that states a setting but names no rule in the export still gets an entry
    (``ruleStatus`` ``not_named``, or ``never`` for an explicit Never): the setting is a fact even when the rule is not."""
    scopes = [(r, r["sla_scope"]) for r in rule_model["rules"] if r.get("sla_scope")]
    names = []
    for rule, scope in scopes:
        for item in scope.get("modelDefaults") or []:
            if str(item.get("property") or "").lower().lstrip(".") == "pyslaname" and item.get("value"):
                names.append((str(item["value"]).strip().strip('"'), rule, item))
    case_types = [(r, sc["caseType"]) for r, sc in scopes if sc.get("caseType")]
    settings = [{"record": r["id"], "name": r["name"], **ct} for r, ct in case_types]
    # Several case types: the export does not tie a default model to one of them, so none is picked.
    case = case_types[0][1] if len(case_types) == 1 else None
    stages = [st for _r, sc in scopes for st in sc.get("stages") or []]
    base = {"caseTypeSetting": case, "caseTypeSettings": settings if len(settings) > 1 else None,
            "initialUrgency": (case or {}).get("pyInitialCaseUrgency"), "stages": stages,
            "source": "export", "provenance": "export", "confidence": 0.9, "needsReview": True}
    which = (" The export holds more than one case type and does not tie a default model to one of them: a person must confirm which case type this belongs to."
             if len(settings) > 1 else "")
    out = []
    named_for: set[str] = set()
    for name, model_rule, item in names:
        resolved = _resolve_rule(name, sla_rules)
        # A default model belongs to the case type of its own class (or of a class below it): with exactly one such case type it is tied.
        model_class = str(model_rule.get("class_name") or "").upper()
        owners = [(r, ct) for r, ct in case_types if model_class and str(r.get("class_name") or "").upper().startswith(model_class)]
        tied = {}
        if len(owners) == 1:
            owner, owner_setting = owners[0]
            named_for.add(owner["id"])
            tied = {"caseTypeSetting": owner_setting, "initialUrgency": owner_setting.get("pyInitialCaseUrgency"), "caseTypeClass": owner.get("class_name")}
        out.append({**base, **tied, "level": "case", "ruleName": name, **resolved,
                    "setBy": {"record": model_rule["id"], "property": item.get("property"), "value": item.get("value")},
                    "note": ("A default model sets the service-level name for the case. A step whose own setting is Never starts none of its own; "
                             "the case-level service level is stated separately. Confirm in the application." + ("" if tied else which))})
    if not names or named_for:
        for rec, ct in case_types:
            if rec["id"] in named_for:
                continue
            setting = str(ct.get("pySLAType") or "").strip()
            if not setting:
                continue
            never = setting.lower() in {"never", "none"}
            out.append({**base, "level": "case", "ruleName": None, "rule": None, "candidates": [],
                        "ruleStatus": "never" if never else "not_named",
                        "caseTypeSetting": ct, "initialUrgency": ct.get("pyInitialCaseUrgency"),
                        "setBy": {"record": rec["id"], "property": "pySLAType", "value": setting},
                        "note": ("The case type's own setting is Never: no case-level service level is stated by the export." if never else
                                 f"The case type's service-level setting is {setting!r} but no default model in the export names the service-level rule, "
                                 "so the rule, goal and deadline are unknown (not none). A person must confirm them.") + which})
    return out


def _named_level(level: str, label: str, setting: str | None, rule_name: str | None, record: dict, sla_rules: dict[str, list[dict]],
                 properties: dict | None = None) -> dict[str, Any]:
    never = (setting or "").strip().lower() in {"never", "none"} and not rule_name
    resolved = _resolve_rule(rule_name, sla_rules) if rule_name else {"rule": None, "candidates": [], "ruleStatus": "never" if never else "not_named"}
    return {"level": level, "name": label, "setting": setting, "ruleName": rule_name, **resolved, "properties": properties or None,
            "setBy": {"record": record["id"], "recordName": record["name"]}, "source": "export", "provenance": "export", "confidence": 0.9, "needsReview": True}


LEVEL_WORDS = {"case": "the whole case", "stage": "a stage", "process": "a process (flow)", "assignment": "assignment steps"}
# Pega's own training pages (https://academy.pega.com/topic/service-level-agreements/v6, fetched and read) say a service level can be set on
# case types, stages, processes and collect-information or approval steps, and Pega's help (servicelevel2.htm, fetched and read) says the case,
# stage and assignment service levels run independently of one another. Neither page states a precedence between levels.
PRECEDENCE = ("Pega runs the case, stage and assignment service levels independently of one another; the export does not say which of them a person "
              "should rely on, so a person must confirm which applies.")


def _service_levels(rule_model: dict[str, Any], sla_rules: dict[str, list[dict]], case_levels: list[dict], assignment_counts: dict, assignments: int) -> dict[str, Any]:
    """Every level of this export that carries a service level (case, stage, process, assignment) with its value and source.
    Nothing is assumed: a level with no statement is not listed, and the levels found are said plainly, with no precedence invented."""
    levels: list[dict[str, Any]] = list(case_levels)
    for rule in rule_model["rules"]:
        scope = rule.get("sla_scope") or {}
        for stage in scope.get("stages") or []:
            levels.append(_named_level("stage", stage.get("name") or "a stage", stage.get("slaType"), stage.get("serviceLevelRule"), rule, sla_rules, stage.get("properties")))
        flow = scope.get("flow")
        if flow:
            levels.append(_named_level("process", flow.get("name") or rule["name"], flow.get("slaType"), flow.get("serviceLevelRule"), rule, sla_rules, flow.get("properties")))
    if assignments:
        levels.append({"level": "assignment", "name": "assignment steps", "counts": {k: v for k, v in assignment_counts.items() if v},
                       "source": "export", "provenance": "export", "confidence": 1.0, "needsReview": False})
    found = []
    for item in levels:
        states = bool(assignment_counts.get("configured")) if item["level"] == "assignment" else item.get("ruleStatus") != "never"
        if states and item["level"] not in found:
            found.append(item["level"])
    return {"levels": levels, "levelsFound": found, "precedence": PRECEDENCE if len(found) > 1 else None, "needsReview": bool(found)}


def _levels_sentence(sl: dict[str, Any]) -> str:
    found = sl["levelsFound"]
    if not found:
        return ""
    text = "Levels that state a service level in this export: " + ", ".join(LEVEL_WORDS[k] for k in found) + "."
    return text + (" " + sl["precedence"] if sl["precedence"] else "")


def _attach_operational_facts(graphs: list[dict[str, Any]], rule_model: dict[str, Any]) -> dict[str, Any]:
    """Link each step's named service level to the service-level rule of the export, find the service level of every level (case, stage,
    process, assignment), and count what the export states. Absence is claimed only for what was decoded; a step whose page was not decoded says so."""
    sla_rules: dict[str, list[dict]] = {}
    for rule in rule_model["rules"]:
        if rule["kind"] == "sla":
            sla_rules.setdefault(rule["name"].upper(), []).append(rule)
    case_levels = _case_level(rule_model, sla_rules)
    linked = [c for c in case_levels if c["rule"]]
    effective = linked[0] if len(linked) == 1 else None
    counts = {"configured": 0, "not_set_on_step": 0, "not_in_export": 0, "not_parsed": 0}
    assignments = timers = routed = inherit = 0
    unresolved_rule_refs = 0
    for graph in graphs:
        for node in graph["nodes"]:
            sla = node.get("sla")
            if isinstance(sla, dict):
                assignments += 1
                status = sla.get("status", "not_parsed")
                counts[status] = counts.get(status, 0) + 1
                ref = (sla.get("serviceLevelRule") or "").strip()
                if ref:
                    resolved = _resolve_rule(ref, sla_rules)
                    sla["rule"] = resolved["rule"]
                    if resolved["rule"] is None:
                        unresolved_rule_refs += 1
                        sla["ruleStatus"] = resolved["ruleStatus"]
                        sla["ruleCandidates"] = resolved["candidates"]
                if effective and status in {"not_set_on_step", "not_in_export"}:
                    inherit += 1
                    sla["effective"] = {"source": "case-level service level", "rule": effective["rule"]["name"], "goal": effective["rule"]["goal"],
                                        "deadline": effective["rule"]["deadline"], "passedDeadline": effective["rule"]["passedDeadline"],
                                        "urgency": effective["initialUrgency"], "urgencyAfter": effective["rule"]["urgencyAfter"],
                                        "confidence": 0.8, "provenance": "export", "needsReview": True,
                                        "note": "Inherited: the step sets none itself and the case type uses the default service level named here."}
            timers += 1 if node.get("timer") else 0
            routed += 1 if node.get("routing") else 0
    mentions = [{"record": r["id"], "workflow": r["name"], **param, "note": "A parameter of a step that mentions SLA in its name or description; it is not a service-level rule reference."}
                for r in rule_model["rules"] for param in (r.get("sla_scope") or {}).get("parameters") or []]
    sla_rule_list = [r for rules in sla_rules.values() for r in rules]
    rules_stated = [r for r in sla_rule_list if r["sla"]["status"] == "configured"]
    service_levels = _service_levels(rule_model, sla_rules, case_levels, counts, assignments)
    other_levels = [lv for lv in service_levels["levels"] if lv["level"] in ("stage", "process") and lv.get("ruleStatus") != "never"]
    stating_cases = [c for c in case_levels if c["ruleStatus"] != "never"]
    stated = bool(counts["configured"] or rules_stated)
    if effective:
        statement = (f"A case-level service level named {effective['ruleName']!r} applies ({_words(effective['rule'])}); it is set by a default model and the case type "
                     f"setting is {(effective['caseTypeSetting'] or {}).get('pySLAType')!r}. {inherit} of {assignments} assignment step(s) add none of their own (Never) and inherit it. "
                     "A person must confirm this reading.")
    elif stating_cases:
        names = ", ".join(sorted({repr(c["ruleName"]) if c["ruleName"] else "an unnamed rule" for c in stating_cases}))
        statement = (f"The case states a service level ({names}) but its rule is ambiguous, not in the export or not named, so its times are unknown, "
                     "not none. A person must confirm them.")
    elif counts["configured"]:
        statement = "Assignment steps state a service level; see each step's sla and the service-level rules."
    elif rules_stated:
        statement = (f"The export holds {len(rules_stated)} service-level rule(s) with stated intervals, but no step, stage, case type or default model of the decoded "
                     "records names one. Whether the application relies on them is for a person to confirm.")
    elif other_levels:
        statement = "A stage or process states a service level; see operational_facts.service_levels. A person must confirm which applies."
    elif counts["not_parsed"]:
        statement = (f"The service level of {counts['not_parsed']} assignment step(s) is unknown: their flow pages were not decoded. "
                     "Nothing can be said about them from this export.")
    elif assignments or sla_rule_list:
        statement = ("No service level was found at case, stage or step level in the decoded export, and no service-level rule states an interval. "
                     "Supply the service-level rules, documentation or screenshots to add them.")
    else:
        statement = "The export has no assignment steps and no service-level rules."
    sentence = _levels_sentence(service_levels)
    if sentence:
        statement = f"{statement} {sentence}"
    return {
        "version": FACTS_VERSION,
        "assignment_steps": assignments,
        "sla_status_counts": counts,
        "sla_rule_count": len(sla_rule_list),
        "service_level_references_unresolved": unresolved_rule_refs,
        "timer_steps": timers,
        "routed_steps": routed,
        "sla_stated_in_export": stated or bool(stating_cases) or bool(other_levels),
        "sla_used_by_steps": bool(counts["configured"] or effective),
        "case_service_levels": case_levels,
        "service_levels": service_levels,
        "service_level_rules": [_rule_summary(r) for r in sla_rule_list],
        "steps_inheriting_case_level": inherit,
        "name_mentions": mentions,
        "statement": statement,
    }


def _attach_rule_refs(graphs: list[dict[str, Any]], rule_model: dict[str, Any]) -> None:
    """Give each workflow the rule it is (when the export has that record) and what that record uses.

    Only flow-level links are provable: the export does not tie a rule to an
    individual shape, so nodes are not given references here.
    """
    flows: dict[tuple[str, str], list[str]] = {}
    for r in rule_model["rules"]:
        if r["kind"] == "flow":
            flows.setdefault((r["name"].upper(), (r["class_name"] or "").upper()), []).append(r["id"])
    outgoing: dict[str, list[dict[str, Any]]] = {}
    for edge in rule_model["rule_edges"]:
        outgoing.setdefault(edge["from"], []).append(
            {"edge_id": edge["id"], "rule_id": edge["to"], "type": edge["type"], "status": edge["status"],
             "candidates": edge["candidates"], "evidence": edge["evidence"]}
        )
    for graph in graphs:
        matches = flows.get((str(graph.get("flow_name") or "").upper(), str(graph.get("class_name") or "").upper()), [])
        if len(matches) == 1:
            graph["rule_status"] = "found"
            graph["rule_id"] = matches[0]
            graph["rule_refs"] = outgoing.get(matches[0], [])
        elif matches:
            graph["rule_status"] = "ambiguous"
            graph["rule_candidates"] = matches
        else:
            graph["rule_status"] = "not_found"


def build_graph_document(analysis: dict[str, Any]) -> dict[str, Any]:
    workflow_section = analysis.get("workflows", {})
    # Never append inventory placeholders into canonical analysis. Graph
    # rebuilding happens after every AI change; mutating the source list here
    # caused repeated Apply/reload cycles to drift the workflow inventory.
    workflow_data = [dict(item) for item in (workflow_section.get("flow_graphs", []) or []) if isinstance(item, dict)]

    # flow_graphs already contains placeholders for unresolved rules. Keep this
    # defensive merge for older analyzer documents so the selector is always an
    # inventory view rather than a topology-quality filter.
    existing = {
        (item.get("flow_name"), item.get("class_name"), item.get("ruleset"))
        for item in workflow_data if isinstance(item, dict)
    }
    for item in workflow_section.get("workflow_inventory", []) or []:
        if not isinstance(item, dict):
            continue
        key = (item.get("rule_name"), item.get("class_name"), item.get("ruleset"))
        if key in existing:
            continue
        workflow_data.append({
            "flow_name": item.get("rule_name"), "display_name": item.get("display_name") or item.get("rule_name"),
            "class_name": item.get("class_name"), "ruleset": item.get("ruleset"),
            "is_system_flow": item.get("is_system_flow", False), "nodes": [], "edges": [],
            "topology_status": {"status": "not_parsed", "topology_source": "workflow_inventory"},
        })
        existing.add(key)

    graphs = [
        _workflow_graph(workflow, index)
        for index, workflow in enumerate(workflow_data)
        if isinstance(workflow, dict)
    ]

    _disambiguate_display_names(graphs)

    business = [graph for graph in graphs if not graph["is_system_flow"]]
    system = [graph for graph in graphs if graph["is_system_flow"]]
    visual = [graph for graph in graphs if graph["visualizable"]]

    # `entities.rules` is meant to represent the project's full discovered
    # rule inventory, not just its flow rules -- analyzers.workflow_analyzer
    # separately discovers flow actions, activities, when-rules, sections,
    # and harnesses, but only `workflow_rules` (flows) was ever folded in
    # here, silently undercounting every non-flow rule type.
    # Prefer the full contents.txt-backed rule inventory when available.
    # Older analysis files only expose the workflow-focused typed catalogs.
    all_rules = workflow_section.get("all_rules") or []
    if all_rules:
        combined_rules = list(all_rules)
    else:
        typed_rule_lists = [
            workflow_section.get("workflow_rules") or [],
            workflow_section.get("flow_actions") or [],
            workflow_section.get("activities") or [],
            workflow_section.get("when_rules") or [],
            workflow_section.get("sections") or [],
            workflow_section.get("harnesses") or [],
        ]
        combined_rules = [rule for rules in typed_rule_lists for rule in rules]
    if not combined_rules:
        # Older/hand-authored analysis documents may only have the legacy
        # flat "rules" key -- fall back to it rather than reporting zero.
        combined_rules = workflow_section.get("rules") or []

    rule_entities = []
    seen_rule_ids: set[str] = set()
    for rule in combined_rules:
        if not isinstance(rule, dict):
            continue
        rule_id = f"rule:{rule.get('instance_key') or rule.get('rule_name')}"
        if rule_id in seen_rule_ids:
            continue
        seen_rule_ids.add(rule_id)
        rule_entities.append(
            {
                "id": rule_id,
                "type": "rule",
                "name": rule.get("rule_name"),
                "display_name": rule.get("display_name") or rule.get("rule_name"),
                "rule_type": rule.get("rule_type"),
                "class_name": rule.get("class_name"),
                "ruleset": rule.get("ruleset"),
            }
        )

    # AI-added/removed/modified nodes belong to the existing RULE-OBJ-FLOW.
    # Expose that fact in the graph/rule inventory instead of pretending every
    # added step is a brand-new Pega rule record.
    modified_flow_names = {
        str(workflow.get("flow_name") or "").lower()
        for workflow in workflow_data
        if any(
            str(item.get("evidence_type") or "") == "assistant_proposed"
            for item in (workflow.get("nodes", []) or []) + (workflow.get("edges", []) or [])
            if isinstance(item, dict)
        )
    }
    for entity in rule_entities:
        if str(entity.get("name") or "").lower() in modified_flow_names:
            entity["modified"] = True
            entity["modification_source"] = "assistant_working_model"

    dependency_entities = []
    for index, dependency in enumerate(
        (analysis.get("dependencies", {}) or {}).get("dependencies", []) or []
    ):
        dependency_entities.append(
            {
                "id": f"dependency:{index}",
                "type": "dependency",
                **dependency,
            }
        )

    rule_model = build_rule_model((analysis.get("inventory", {}) or {}).get("records", []) or [])
    _attach_rule_refs(graphs, rule_model)
    operational_facts = _attach_operational_facts(graphs, rule_model)
    document = {
        "graph_version": GRAPH_VERSION,
        "graph_type": "pega_application_graph",
        "project": analysis.get("pega_application", {}),
        "pega_version": analysis.get("pega_version", {}),
        "workflow_count": len(graphs),
        "business_workflow_count": len(business),
        "system_workflow_count": len(system),
        "visual_workflow_count": len(visual),
        # Inventory count is authoritative: graph entities intentionally contain
        # only rule categories used by the graph, while the parser discovers all
        # Pega rules.
        "rule_count": int((analysis.get("inventory", {}) or {}).get("total_rule_count", len(rule_entities))),
        "archive_instance_count": (analysis.get("inventory", {}) or {}).get("archive_instance_count"),
        "indexed_instance_count": int((analysis.get("inventory", {}) or {}).get("indexed_instance_count", 0)),
        "instance_count_reconciled": (analysis.get("inventory", {}) or {}).get("instance_count_reconciled"),
        "instance_count_delta": (analysis.get("inventory", {}) or {}).get("instance_count_delta"),
        "instance_category_counts": (analysis.get("inventory", {}) or {}).get("instance_category_counts", {}),
        "instance_class_counts": (analysis.get("inventory", {}) or {}).get("instance_class_counts", {}),
        "instance_inventory": (analysis.get("inventory", {}) or {}).get("instances", []),
        "schema_object_count": int((analysis.get("inventory", {}) or {}).get("schema_object_count", 0)),
        "schema_objects": (analysis.get("inventory", {}) or {}).get("schema_objects", []),
        "total_pega_records": int((analysis.get("inventory", {}) or {}).get("total_pega_records", 0)),
        "decoded_record_count": int((analysis.get("inventory", {}) or {}).get("decoded_record_count", 0)),
        "business_rule_count": int((analysis.get("inventory", {}) or {}).get("business_rule_count", 0)),
        "business_rule_kind_counts": (analysis.get("inventory", {}) or {}).get("business_rule_kind_counts", {}),
        "record_catalog": [
            {k: v for k, v in record.items() if k != "properties"}
            for record in ((analysis.get("inventory", {}) or {}).get("records", []) or [])
        ],
        "graph_rule_entity_count": len(rule_entities),
        "total_nodes": sum(len(graph["nodes"]) for graph in graphs),
        "total_edges": sum(len(graph["edges"]) for graph in graphs),
        "verified_edges": sum(
            graph["diagnostics"]["verified_edge_count"] for graph in graphs
        ),
        "unverified_edges": sum(
            graph["diagnostics"]["unverified_edge_count"] for graph in graphs
        ),
        "workflows": graphs,
        "business_workflows": business,
        "system_workflows": system,
        "visual_workflows": visual,
        "entities": {
            "rules": rule_entities,
            "dependencies": dependency_entities,
        },
        "diagnostics": {
            "inference": analysis.get("inference", {}),
            "analysis": analysis.get("diagnostics", {}),
        },
        "rule_schema_version": rule_model["rule_schema_version"],
        "rule_modeled_count": len(rule_model["rules"]),
        "rule_relationship_count": len(rule_model["rule_edges"]),
        "operational_facts": operational_facts,
    }
    # Private: written to rules/*.json by write_graphs, never into graph_results.json.
    document["_rule_model"] = rule_model
    return document
