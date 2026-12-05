"""Implementation report: what the Pega application contains and what a Camunda migration has to cover.

Built only from graph_results.json (no AI, no guessing): every number is counted from the graph.
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

from export_checks import build_checks, context_dirs, render_markdown


def _operational_section(graph: dict) -> list[str]:
    """Service levels, urgency, routing and timers, exactly as the graph states them (nothing estimated)."""
    facts = graph.get("operational_facts")
    if not isinstance(facts, dict):
        return ["## Service levels, routing and timers", "", "This graph predates operational facts: re-run the analysis to read service levels, routing and timers. Nothing can be said about them yet.", ""]
    out = ["## Service levels, routing and timers", "", facts.get("statement", ""), ""]
    for case in facts.get("case_service_levels") or []:
        rule = case.get("rule") or {}
        setting = case.get("caseTypeSetting") or {}
        out += [f"**Case-level service level \"{case.get('ruleName')}\"** (from the export; a person must confirm):", "",
                f"- Goal: {rule.get('goal') or 'not stated'}; deadline: {rule.get('deadline') or 'not stated'}; passed deadline: {rule.get('passedDeadline') or 'not stated'}"
                f" (repeated, at most {rule.get('maxLateEvents') or 'not stated'} time(s))",
                f"- Urgency: starts at {case.get('initialUrgency') or 'not stated'}; raised to {(rule.get('urgencyAfter') or {}).get('goal') or 'not stated'} at the goal and "
                f"{(rule.get('urgencyAfter') or {}).get('deadline') or 'not stated'} at the deadline",
                f"- Clock starts: {rule.get('calculateTimesFrom') or 'not stated'}; the case type setting is {setting.get('pySLAType') or 'not stated'}",
                "- Stages: " + (", ".join(f"{s.get('name')} ({s.get('slaType')})" for s in case.get("stages") or []) or "none stated"), ""]
    out += [f"- Assignment steps: {facts.get('assignment_steps', 0)}; service-level status: {json.dumps(facts.get('sla_status_counts', {}))}; steps inheriting the case-level service level: {facts.get('steps_inheriting_case_level', 0)}",
            f"- Service-level rules in the export: {facts.get('sla_rule_count', 0)}",
            f"- Timer or wait steps: {facts.get('timer_steps', 0)}; steps with routing: {facts.get('routed_steps', 0)}", ""]
    for m in facts.get("name_mentions") or []:
        out.append(f"- Workflow {m.get('workflow')} has a step parameter named {m.get('name')} ({m.get('description')}); it is not a service-level rule reference.")
    rows = []
    for w in graph.get("workflows") or []:
        for n in w.get("nodes") or []:
            sla, routing = n.get("sla"), n.get("routing") or {}
            if isinstance(sla, dict) or routing or n.get("timer"):
                eff = (sla or {}).get("effective") or {}
                rows.append(f"| {w.get('display_name') or w.get('flow_name')} | {n.get('display_name') or n.get('id')} | "
                            f"{(sla or {}).get('status', 'n/a')} ({(sla or {}).get('type') or 'no type'}) | "
                            f"{('goal ' + str(eff.get('goal')) + ', deadline ' + str(eff.get('deadline'))) if eff else 'none of its own'} | "
                            f"{routing.get('route_to') or 'not stated'} | {'yes' if n.get('timer') else 'no'} |")
    if rows:
        out += ["", "| Workflow | Step | Own service-level setting | Effective (inherited) | Routed to | Timer |", "|---|---|---|---|---|---|", *rows, ""]
    out += ["Camunda mapping: a goal sets the user task `followUpDate` (C7) or a timer or follow-up (C8) after the goal interval, the deadline sets `dueDate` "
            "(C7 and C8), a passed deadline becomes a boundary timer event that fires an escalation (repeating as far as the maximum late events), urgency becomes "
            "the task priority, and an escalation after an interval becomes a boundary timer or escalation event. A person decides every duration the export does not state. "
            "What an export cannot hold (business deadlines when no service-level rule is exported, working calendars, Workflow screens) must come from the "
            "service-level rules, the application documents or screenshots.", ""]
    return out


def _read_coverage(output_dir: Path) -> dict | None:
    """The record-coverage file the pipeline writes before this report is built; None when it is missing or unreadable."""
    try:
        data = json.loads((output_dir / "coverage_report.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def build_report(output_dir: Path, docs_dir: Path | None = None) -> str:
    graph = json.loads((output_dir / "graph" / "graph_results.json").read_text(encoding="utf-8"))
    default_docs, screens_dir = context_dirs(output_dir)
    checks = build_checks(graph, _read_coverage(output_dir), docs_dir or default_docs, screens_dir)
    flows = graph.get("workflows") or []
    project = graph.get("project") if isinstance(graph.get("project"), dict) else {}
    name = project.get("application_name") or "Pega application"
    types: Counter[str] = Counter()
    unresolved = 0
    unread: set = set()
    rows = []
    for w in flows:
        nodes, edges = w.get("nodes") or [], w.get("edges") or []
        types.update(n.get("type", "unknown") for n in nodes)
        refs = w.get("rule_refs") or []
        amb = sum(1 for r in refs if r.get("status") == "ambiguous")
        unresolved += amb
        label = w.get("display_name") or w.get("flow_name") or w.get("id")
        if not nodes and not w.get("is_system_flow"):
            unread.add(label)
        rows.append((label, len(nodes), len(edges), amb, bool(w.get("is_system_flow"))))
    rows.sort(key=lambda r: (-r[1], str(r[0])))
    out = [
        f"# Implementation report: {name}",
        "",
        "Counted from the graph built from the Pega export. Nothing here is estimated or inferred.",
        "",
        *render_markdown(checks),
        "## Summary",
        "",
        f"- Workflows: {len(flows)} ({sum(1 for r in rows if r[4])} system flows)",
        f"- Steps: {graph.get('total_nodes', sum(r[1] for r in rows))}",
        f"- Connections: {graph.get('total_edges', sum(r[2] for r in rows))}",
        f"- Rules in the export: {graph.get('rule_count', 'not reported')}",
        f"- Rule references that could not be resolved to one rule: {unresolved}",
        "",
        "## Step types",
        "",
        "| Type | Count |",
        "|---|---|",
        *[f"| {t} | {c} |" for t, c in types.most_common()],
        "",
        "## Workflows to migrate",
        "",
        "| Workflow | Steps | Connections | Unresolved rules | System flow |",
        "|---|---|---|---|---|",
        *[f"| {n} | {'unknown: steps could not be read' if n in unread else s} | {e} | {a} | {'yes' if sy else 'no'} |" for n, s, e, a, sy in rows],
        "",
        *_operational_section(graph),
        "## What a person must decide",
        "",
        "- Each unresolved rule reference needs a person to choose the rule it means before it is converted." if unresolved else "- No unresolved rule references.",
        "- System flows are usually left to the platform; confirm which ones the business relies on.",
        *[f"- {c['title']}: {c['statement']}" for c in (checks['version'], checks['records'], checks['sources']) if c["needsDecision"]],
        *(["- A workflow whose steps could not be read from the export is unknown, not empty: ask the person or read it from the application."]
          if unread else []),
    ]
    return "\n".join(out) + "\n"


def write_report(output_dir: Path, docs_dir: Path | None = None) -> Path:
    target = output_dir / "implementation-report.md"
    target.write_text(build_report(output_dir, docs_dir), encoding="utf-8")
    return target
