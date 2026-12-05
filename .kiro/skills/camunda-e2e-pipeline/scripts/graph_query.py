"""
graph_query.py  --  Stage-specific read-only query API for the BRD Knowledge Graph (schema v1.2)

All queries that join req-graph + design-bindings require --bindings <path>.

Usage examples:
    # Staleness check: re-hashes all recorded source files
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --check-staleness

    # Open blocking questions
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json open-questions --filter severity=blocking

    # Phase 1 completion check (Stage 2)
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json phase1-pending

    # Effective capability flags (Stage 2, after Phase 1)
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json effective-capability-flags

    # Worker bindings table (Stage 8)
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json workers --format table

    # Sequence flow coverage gaps (Stage 8)
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json test-coverage --format gaps --include-sequence-flows

    # Unbound steps + blocking-question gate (Stage 2 submission gate)
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json unbound-steps

    # Typed node listings, conflicts, capabilities, ai-hints
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json actors
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json connectors --format ids-only
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json connector-search --keyword rest
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json conflicts
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json capabilities
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json ai-hints
"""
import argparse, json, sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402
import connector_options as co  # noqa: E402
import project_paths as pp  # noqa: E402






def _print_table(rows: list[dict], keys: list[str]) -> None:
    if not rows:
        return
    widths = {k: len(k) for k in keys}
    for row in rows:
        for k in keys:
            widths[k] = max(widths[k], len(str(row.get(k, ""))))
    header = " | ".join(k.ljust(widths[k]) for k in keys)
    sep = "-+-".join("-" * widths[k] for k in keys)
    print(header); print(sep)
    for row in rows:
        print(" | ".join(str(row.get(k,"")).ljust(widths[k]) for k in keys))


# ------------------------------------------------------------------ check-staleness
def cmd_check_staleness(graph: dict) -> int:
    """Exit 0 = fresh, Exit 1 = stale or error."""
    stale = gc.check_staleness(graph)
    if stale:
        print("STALE"); [print(f"  {s}") for s in stale]; return 1
    print("FRESH"); return 0


# ------------------------------------------------------------------ open-questions
def cmd_open_questions(graph: dict, filter_severity: str | None = None) -> int:
    nodes = [n for n in graph.get("nodes", []) if n.get("type") == "open-question"]
    if filter_severity:
        nodes = [n for n in nodes if n.get("severity") == filter_severity]
    if not nodes:
        print("No open questions matching filter."); return 0
    rows = [{"id": n["id"], "severity": n.get("severity",""), "status": n.get("resolutionStatus",""), "text": n.get("text","")[:80]} for n in nodes]
    _print_table(rows, ["id","severity","status","text"])
    return 0


# ------------------------------------------------------------------ phase1-pending
def cmd_phase1_pending(graph: dict, bindings: dict, choices_path=None, key_file=None, profile: str = "camunda8", camunda: str | None = None, library=None) -> int:
    """Exit 1 if any connector nodes are not yet in connectorBindings[] or workerBindings[], or when Studio asked the person to choose a connector
    (the choices file exists) and a connector node has no recorded choice yet. The agent must then stop and tell the person to choose in Studio."""
    if profile != "camunda8":
        # Camunda 7, Kogito and Temporal have no connector matrix: Stage 2 has no connector phase and no connectorBindings[] to wait for.
        # The person's signed choices are enforced by that engine's own graph_check (check [3b]), not here.
        print(f"PHASE1-NOT-APPLICABLE: the {profile} engine has no Camunda 8 connector matrix; bind each integration step with its own engine's skill.")
        return 0
    connector_nodes = [n["id"] for n in graph.get("nodes", []) if n.get("type") == "connector"]
    skipped: set = set()  # alternatives the person did not pick for a decision step: nothing is bound for them
    if choices_path is not None:
        data, status = gc.load_connector_choices(choices_path, key_file)
        if status in ("forged", "unverified", "unreadable"):
            print(f"CHOICES-INVALID: the connector choices file is {status}; only Studio may write it. Do not edit it. Tell the person to choose again in Studio (Connectors on the project page).")
            return 1
        if status == "ok":
            skipped = {cid for cid, c in data["choices"].items() if isinstance(c, dict) and c.get("decision") == "skip"}
            stale = co.recorded_choice_problems(data["choices"], camunda, library) if camunda and library is not None else []
            if stale:
                print(f"CHOICE-NOT-FOR-THIS-VERSION: {len(stale)} recorded choice(s) cannot be used for Camunda {camunda}. Bind nothing for them. Stop now, tell the person to choose again in Studio (Connectors on the project page), then continue when they say so:")
                for line in stale: print(f"  - {line}")
                return 1
        if status == "ok" and data.get("required"):
            awaiting = [cid for cid in connector_nodes if cid not in data["choices"]]
            if awaiting:
                print(f"AWAITING-CHOICE: the person has not chosen a connector for {len(awaiting)} step(s). Stop now and tell them to choose in Studio (Connectors on the project page), then continue when they say so:")
                for cid in awaiting: print(f"  - {cid}")
                return 1
    resolved_connector = {b["connectorNodeId"] for b in bindings.get("connectorBindings", [])}
    # connectorNodeId is optional on workerBindings[] (only set when the worker also
    # handles an external-integration connector node; stepNodeId is the mandatory key).
    resolved_worker = {b["connectorNodeId"] for b in bindings.get("workerBindings", []) if b.get("connectorNodeId")}
    resolved = resolved_connector | resolved_worker
    pending = [cid for cid in connector_nodes if cid not in resolved and cid not in skipped]
    if pending:
        print(f"PHASE1-INCOMPLETE: {len(pending)} connector node(s) unresolved:")
        for cid in pending: print(f"  - {cid}")
        return 1
    print(f"PHASE1-COMPLETE: all {len(connector_nodes)} connector node(s) resolved.")
    return 0


# ------------------------------------------------------------------ effective-capability-flags
def cmd_effective_capability_flags(graph: dict, bindings: dict) -> int:
    """Three-layer merge: req-graph.capabilityFlags -> capabilityOverrides -> output."""
    base = dict(graph.get("capabilityFlags", {}))
    overrides = dict(bindings.get("capabilityOverrides", {}))
    merged = {**base, **overrides}
    result = {"layer1_req_graph": graph.get("capabilityFlags", {}), "layer2_overrides": overrides, "effective": merged}
    print(json.dumps(result, indent=2))
    return 0


# ------------------------------------------------------------------ workers
def cmd_workers(graph: dict, bindings: dict, fmt: str = "table") -> int:
    """List workerBindings[]. stepNodeId is the mandatory key; connectorNodeId
    is only present when the worker also handles an external-integration connector."""
    rows = []
    connector_nodes = {n["id"]: n for n in graph.get("nodes", []) if n.get("type") == "connector"}
    for binding in bindings.get("workerBindings", []):
        cid = binding.get("connectorNodeId", "")
        cnode = connector_nodes.get(cid, {}) if cid else {}
        rows.append({
            "stepNodeId": binding.get("stepNodeId", ""),
            "connectorNodeId": cid,
            "decision": binding.get("decision",""),
            "workerType": binding.get("workerType",""),
            "owningClass": binding.get("owningClass",""),
            "bpmnElementId": binding.get("bpmnElementId",""),
            "targetSystem": cnode.get("targetSystem",""),
        })
    if not rows:
        print("No worker bindings found."); return 0
    if fmt == "table":
        _print_table(rows, ["stepNodeId","connectorNodeId","decision","workerType","owningClass","bpmnElementId","targetSystem"])
    else:
        print(json.dumps(rows, indent=2))
    return 0


# ------------------------------------------------------------------ test-coverage
def cmd_test_coverage(graph: dict, bindings: dict, fmt: str = "gaps", include_seq_flows: bool = False) -> int:
    scenarios = bindings.get("testScenarios", [])
    covered_steps: set[str] = set()
    covered_bpmn: set[str] = set()
    covered_flows: set[str] = set()
    for sc in scenarios:
        covered_steps.update(sc.get("coveredStepNodeIds", []))
        covered_bpmn.update(sc.get("coveredBpmnElementIds", []))
        covered_flows.update(sc.get("coveredSequenceFlowIds", []))

    step_nodes = [n for n in graph.get("nodes", []) if n.get("type") == "step"]
    uncovered_steps = [n["id"] for n in step_nodes if n["id"] not in covered_steps]

    if fmt == "gaps":
        if uncovered_steps:
            print(f"UNCOVERED STEPS ({len(uncovered_steps)}): {uncovered_steps}")
        else:
            print("All step nodes covered by test scenarios.")
        if include_seq_flows:
            print(f"Covered sequence flow IDs ({len(covered_flows)}): {sorted(covered_flows)}")
            print("(Validate against BPMN XML to find uncovered flow IDs)")
        return 0 if not uncovered_steps else 1
    else:
        result = {
            "coveredStepNodeIds": sorted(covered_steps),
            "uncoveredStepNodeIds": uncovered_steps,
            "coveredBpmnElementIds": sorted(covered_bpmn),
            "coveredSequenceFlowIds": sorted(covered_flows) if include_seq_flows else [],
        }
        print(json.dumps(result, indent=2))
        return 0


# ------------------------------------------------------------------ unbound-steps
def cmd_unbound_steps(graph: dict, bindings: dict) -> int:
    """Stage 2 BPMN submission gate. Exit 1 if:
      - any step node has no stepBindings[] entry, or
      - any open-question node is severity=blocking and still resolutionStatus=unresolved
        (an unresolved blocking question must stop approval, whether or not it is
        linked to a pending-user-input step)."""
    step_ids = {n["id"] for n in graph.get("nodes", []) if n.get("type") == "step"}
    bound_map = {b["stepNodeId"]: b for b in bindings.get("stepBindings", [])}
    missing = [sid for sid in step_ids if sid not in bound_map]
    if missing:
        print(f"UNBOUND: {len(missing)} step(s) have no stepBinding entry:"); [print(f"  - {s}") for s in missing]
        return 1

    # The req-graph is immutable once Stage 1 is approved, so a blocking
    # question raised there can never have its node-level resolutionStatus
    # flipped in place. The documented resolution path post-approval is a
    # bindings.openQuestionResolutions[] entry (mutable per stage) — honor
    # that here rather than only trusting the frozen graph field.
    resolved_question_ids = {r["questionNodeId"] for r in bindings.get("openQuestionResolutions", [])}
    unresolved_blocking = [n for n in graph.get("nodes", [])
                           if n.get("type") == "open-question"
                           and n.get("severity") == "blocking"
                           and n.get("resolutionStatus") == "unresolved"
                           and n["id"] not in resolved_question_ids]
    if unresolved_blocking:
        print(f"BLOCKED: {len(unresolved_blocking)} unresolved blocking open-question(s) — Stage 2 approval cannot proceed:")
        for n in unresolved_blocking: print(f"  - {n['id']}: {n.get('text','')[:100]}")
        return 1

    pending = [b for b in bound_map.values() if b.get("status") == "pending-user-input"]
    bound = [b for b in bound_map.values() if b.get("status") == "bound"]
    print(f"SUBMISSION-READY: {len(bound)} bound, {len(pending)} pending-user-input (WARNING, not ERROR — all blocking questions resolved).")
    if pending:
        for b in pending: print(f"  PENDING: {b['stepNodeId']} — {b.get('notes','')}")
    return 0


# ------------------------------------------------------------------ typed node listings (actors/steps/connectors/decisions)
_NODE_TYPE_BY_COMMAND = {
    "actors": "actor", "steps": "step", "connectors": "connector", "decisions": "decision",
}
_TABLE_KEYS_BY_TYPE = {
    "actor": ["id", "label", "relationship", "resolutionStatus"],
    "step": ["id", "seq", "summary", "aiTier", "resolutionStatus"],
    "connector": ["id", "protocol", "direction", "targetSystem", "pathHint"],
    "decision": ["id", "label", "classification", "resolutionStatus"],
}

def cmd_nodes_by_type(graph: dict, node_type: str, fmt: str = "table", filters: dict | None = None) -> int:
    nodes = [n for n in graph.get("nodes", []) if n.get("type") == node_type]
    for k, v in (filters or {}).items():
        nodes = [n for n in nodes if str(n.get(k, "")) == v]
    if fmt == "ids-only":
        for n in nodes: print(n["id"])
        return 0
    if fmt == "json":
        print(json.dumps(nodes, indent=2)); return 0
    if not nodes:
        print(f"No {node_type} nodes found."); return 0
    keys = _TABLE_KEYS_BY_TYPE.get(node_type, ["id"])
    rows = [{k: str(n.get(k, ""))[:80] for k in keys} for n in nodes]
    _print_table(rows, keys)
    return 0


# ------------------------------------------------------------------ conflicts
def cmd_conflicts(graph: dict, fmt: str = "table") -> int:
    nodes = [n for n in graph.get("nodes", []) if n.get("relationship") == "conflicting"]
    if fmt == "ids-only":
        for n in nodes: print(n["id"])
        return 0
    if fmt == "json":
        print(json.dumps(nodes, indent=2)); return 0
    if not nodes:
        print("No conflicting nodes."); return 0
    rows = [{"id": n["id"], "type": n.get("type",""), "relatedNodes": ",".join(n.get("relatedNodes",[]))} for n in nodes]
    _print_table(rows, ["id","type","relatedNodes"])
    return 0


# ------------------------------------------------------------------ capabilities / ai-hints
def cmd_capabilities(graph: dict) -> int:
    print(json.dumps(graph.get("capabilityFlags", {}), indent=2)); return 0

def cmd_ai_hints(graph: dict) -> int:
    print(json.dumps(graph.get("aiHints", {}), indent=2)); return 0


# ------------------------------------------------------------------ connector search (by keyword against protocol/targetSystem/ootbTemplateHint)
def cmd_connector_search(graph: dict, keyword: str, fmt: str = "table") -> int:
    kw = (keyword or "").lower()
    nodes = [n for n in graph.get("nodes", []) if n.get("type") == "connector" and (
        kw in n.get("protocol","").lower() or kw in n.get("targetSystem","").lower()
        or kw in n.get("ootbTemplateHint","").lower() or kw in n.get("pathHint","").lower()
    )]
    if fmt == "ids-only":
        for n in nodes: print(n["id"])
        return 0
    if fmt == "json":
        print(json.dumps(nodes, indent=2)); return 0
    if not nodes:
        print(f"No connectors matching keyword '{keyword}'."); return 0
    rows = [{"id": n["id"], "protocol": n.get("protocol",""), "targetSystem": n.get("targetSystem",""), "pathHint": n.get("pathHint","")} for n in nodes]
    _print_table(rows, ["id","protocol","targetSystem","pathHint"])
    return 0


# ------------------------------------------------------------------ summary
def cmd_summary(graph: dict, bindings: dict | None = None) -> int:
    meta = graph.get("meta", {})
    flags = graph.get("capabilityFlags", {})
    nodes = graph.get("nodes", [])
    by_type: dict[str, int] = {}
    for n in nodes: by_type[n.get("type","?")] = by_type.get(n.get("type","?"),0)+1
    print(f"Schema    : {meta.get('schemaVersion')}")
    print(f"Slug      : {meta.get('slug')}")
    print(f"Version   : {meta.get('graphVersion')}")
    print(f"Modified  : {meta.get('lastModified')}")
    print(f"Sources   : {len(meta.get('sources',[]))}")
    print(f"Nodes     : {by_type}")
    print(f"Edges     : {len(graph.get('edges',[]))}")
    print(f"AI tier   : {graph.get('aiHints',{}).get('tier')}")
    print("\nCapability flags:")
    for k,v in flags.items(): print(f"  {k:<32} {v}")
    if bindings:
        print("\nBindings:")
        print(f"  stepBindings      : {len(bindings.get('stepBindings',[]))}")
        print(f"  connectorBindings : {len(bindings.get('connectorBindings',[]))}")
        print(f"  workerBindings    : {len(bindings.get('workerBindings',[]))}")
        print(f"  decisionBindings  : {len(bindings.get('decisionBindings',[]))}")
        print(f"  testScenarios     : {len(bindings.get('testScenarios',[]))}")
    return 0


# ------------------------------------------------------------------ CLI
def main():
    ap = argparse.ArgumentParser(description="Read-only query API for BRD Knowledge Graph (v1.2).")
    ap.add_argument("--graph", required=True, help="Path to <slug>-req-graph.json")
    ap.add_argument("--bindings", help="Path to <slug>-design-bindings.json (required for cross-file queries)")
    ap.add_argument("--check-staleness", action="store_true", help="Check if graph source SHA-256s are still fresh")
    ap.add_argument("command", nargs="?", choices=[
        "open-questions","phase1-pending","effective-capability-flags","workers","test-coverage",
        "unbound-steps","summary","actors","steps","connectors","decisions","conflicts",
        "capabilities","ai-hints","connector-search",
    ], help="Query command")
    ap.add_argument("--filter", help="Filter expression e.g. severity=blocking or field=value")
    ap.add_argument("--keyword", help="Keyword for connector-search")
    ap.add_argument("--format", default="table", choices=["table","json","gaps","ids-only"], help="Output format")
    ap.add_argument("--include-sequence-flows", action="store_true", help="Include sequence flow coverage in test-coverage output")
    args = ap.parse_args()

    graph = gc.load_json(args.graph, "req-graph")

    if args.check_staleness:
        sys.exit(cmd_check_staleness(graph))

    bindings = None
    if args.bindings:
        bindings = gc.load_json(args.bindings, "design-bindings")

    cmd = args.command
    if cmd is None:
        ap.print_help(); sys.exit(0)

    BINDINGS_REQUIRED = {"phase1-pending","effective-capability-flags","workers","test-coverage","unbound-steps"}
    if cmd in BINDINGS_REQUIRED and bindings is None:
        print(f"ERROR: '{cmd}' requires --bindings <path>", file=sys.stderr); sys.exit(1)

    if cmd == "open-questions":
        f = None
        if args.filter and args.filter.startswith("severity="):
            f = args.filter.split("=",1)[1]
        sys.exit(cmd_open_questions(graph, f))
    elif cmd == "phase1-pending":
        project = Path(args.graph).resolve().parent.parent
        try:
            camunda = json.loads((project / pp.STATE_DIR / "generation-state.json").read_text(encoding="utf-8")).get("engineVersion")
        except (OSError, ValueError, AttributeError):
            camunda = None
        sys.exit(cmd_phase1_pending(graph, bindings, gc.choices_path_for(args.graph), profile=gc.connector_profile_for(args.graph),
                                    camunda=camunda, library=gc.BRD_DIR / project.name / "organization" / "connectors"))
    elif cmd == "effective-capability-flags":
        sys.exit(cmd_effective_capability_flags(graph, bindings))
    elif cmd == "workers":
        sys.exit(cmd_workers(graph, bindings, args.format))
    elif cmd == "test-coverage":
        sys.exit(cmd_test_coverage(graph, bindings, args.format, args.include_sequence_flows))
    elif cmd == "unbound-steps":
        sys.exit(cmd_unbound_steps(graph, bindings))
    elif cmd == "summary":
        sys.exit(cmd_summary(graph, bindings))
    elif cmd in _NODE_TYPE_BY_COMMAND:
        filters = {}
        if args.filter and "=" in args.filter:
            k, v = args.filter.split("=", 1); filters[k] = v
        sys.exit(cmd_nodes_by_type(graph, _NODE_TYPE_BY_COMMAND[cmd], args.format, filters))
    elif cmd == "conflicts":
        sys.exit(cmd_conflicts(graph, args.format))
    elif cmd == "capabilities":
        sys.exit(cmd_capabilities(graph))
    elif cmd == "ai-hints":
        sys.exit(cmd_ai_hints(graph))
    elif cmd == "connector-search":
        if not args.keyword:
            print("ERROR: connector-search requires --keyword", file=sys.stderr); sys.exit(1)
        sys.exit(cmd_connector_search(graph, args.keyword, args.format))

if __name__ == "__main__":
    main()
