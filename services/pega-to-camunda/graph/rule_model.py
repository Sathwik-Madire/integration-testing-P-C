"""Normalized rule model: rules and the relationships between them.

Built only from the parser's record catalog. A relationship exists only when a
rule's own text mentions another rule's name as a whole word; each edge keeps
the property it was found in. A name that matches several rules is reported as
``ambiguous`` with all candidates, never resolved by guessing.
"""

from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from typing import Any, Iterable

from migration.decision_tables import analyze_table

from parsers.operations import rule_sla_facts

from .rule_readiness import rate_rule

SCHEMA_VERSION = "1.0"

CORE_KINDS = {
    "decision_table", "decision_tree", "map_value", "declare_expression", "constraint",
    "declare_on_change", "declare_trigger", "when_rule", "validate", "edit_validate", "activity",
    "data_transform", "sla", "strategy", "function", "decision", "router", "flow", "flow_action",
    "case_type", "report_definition", "access_deny",
}

# Properties that only identify the record itself; a name found there is not a use.
IDENTITY_FIELDS = {
    "pyRuleName", "pxInsName", "pzInsKey", "pxInsId", "pzOriginalInstanceKey", "pxHistoryForReference",
    "pyLabel", "pyDescription", "pyUsage", "pyMemo", "pxObjClass", "pyClassName", "pyRuleSet",
}

EDGE_TYPE_BY_TARGET_KIND = {
    "decision_table": "evaluates", "decision_tree": "evaluates", "map_value": "evaluates",
    "when_rule": "uses_when", "activity": "calls", "function": "calls",
    "data_transform": "applies_transform", "flow": "runs_flow", "flow_action": "uses_flow_action",
}

_MIN_NAME_LENGTH = 3


def _slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-").lower()[:40]


def _detail_file(rule_id: str) -> str:
    return f"{_slug(rule_id)}-{hashlib.sha1(rule_id.encode('utf-8')).hexdigest()[:10]}.json"


def _strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


def _summary(record: dict) -> dict:
    structure = record.get("structure")
    if record.get("rule_kind") == "decision_table" and isinstance(structure, dict):
        return {"rows": structure.get("row_count", 0), "alignment": structure.get("alignment"),
                "columns": len(structure.get("columns") or [])}
    return {}


def _rule(record: dict) -> dict:
    rule_id = f"rule:{record['instance_key']}"
    return {
        "id": rule_id,
        "kind": record["rule_kind"],
        "name": record.get("rule_name") or "",
        "class_name": record.get("class_name") or "",
        "ruleset": record.get("ruleset") or "",
        "summary": _summary(record),
        "structure": record.get("structure"),
        "detail_file": _detail_file(rule_id),
    }


def build_rule_model(record_catalog: list[dict]) -> dict:
    records = sorted(
        (r for r in record_catalog if r.get("is_business_rule") and r.get("rule_kind") in CORE_KINDS and r.get("instance_key")),
        key=lambda r: r["instance_key"],
    )
    rules = [_rule(r) for r in records]
    for record, rule in zip(records, rules):
        if record.get("sla_scope"):
            rule["sla_scope"] = record["sla_scope"]
    for record, rule in zip(records, rules):
        if rule["kind"] == "sla":
            # Service-level facts exactly as the record states them; absent intervals stay None.
            rule["sla"] = rule_sla_facts(record.get("properties") or {}, rule_name=rule["name"], service_level=record.get("service_level"))
            rule["sla"]["evidence"]["record"] = record["instance_key"]
    by_name: dict[str, list[dict]] = defaultdict(list)
    for rule in rules:
        if len(rule["name"]) >= _MIN_NAME_LENGTH:
            by_name[rule["name"].upper()].append(rule)

    # Each text is split into tokens once and looked up by name, so the cost grows with the amount of
    # text, not with rules x names. A token keeps '-' and '.' inside it, so a class path segment
    # ("Org-App-Work-Claim") or a property reference (".Status") is not read as a mention of a rule.
    token_re = re.compile(r"[A-Za-z0-9_.\-]+")
    edges: list[dict] = []
    found: dict[tuple[str, str], dict] = {}
    for record, source in zip(records, rules):
        for prop, raw in sorted((record.get("properties") or {}).items()):
            if prop in IDENTITY_FIELDS:
                continue
            for text in _strings(raw):
                for token in token_re.findall(text):
                    name = token.rstrip(".-").upper()
                    if name not in by_name:
                        continue
                    # Other versions/variants of the source rule (same name and class) are not targets.
                    candidates = [r for r in by_name[name]
                                  if not (r["name"] == source["name"] and r["class_name"] == source["class_name"])]
                    if not candidates:
                        continue
                    key = (source["id"], name)
                    if key in found:
                        continue
                    snippet = text if len(text) <= 160 else text[:157] + "…"
                    base = {"from": source["id"], "evidence": f"{prop}: {snippet}", "match": "name_mention"}
                    if len(candidates) == 1:
                        target = candidates[0]
                        found[key] = {
                            "id": f"edge:{source['id']}|{target['id']}",
                            "type": EDGE_TYPE_BY_TARGET_KIND.get(target["kind"], "references"),
                            "to": target["id"], "status": "resolved", "candidates": [], **base,
                        }
                    else:
                        found[key] = {
                            "id": f"edge:{source['id']}|{name}", "type": "references", "to": None,
                            "status": "ambiguous", "candidates": [c["id"] for c in candidates], **base,
                        }
    edges = list(found.values())
    edges.sort(key=lambda e: e["id"])

    refs_out: dict[str, int] = defaultdict(int)
    ambiguous_out: dict[str, int] = defaultdict(int)
    for edge in edges:
        refs_out[edge["from"]] += 1
        if edge["status"] == "ambiguous":
            ambiguous_out[edge["from"]] += 1
    for record, rule in zip(records, rules):
        rule["metrics"] = {
            "record_size": int(record.get("record_size") or 0),
            "embedded_objects": len(record.get("embedded_objects") or []),
            "refs_out": refs_out[rule["id"]],
            "ambiguous_out": ambiguous_out[rule["id"]],
        }
        if rule["kind"] == "decision_table":
            rule["migration"] = analyze_table(rule["structure"])
            rule["metrics"]["untranslatable_cells"] = len(rule["migration"]["review"])
        rule["readiness"] = rate_rule(rule, rule["metrics"])
    return {"rule_schema_version": SCHEMA_VERSION, "rules": rules, "rule_edges": edges}
