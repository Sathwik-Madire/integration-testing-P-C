"""Write the Camunda-ready package next to the graph: BPMN per flow, DMN per decision table, one manifest.

``manifest.json`` is the single normalized model for whoever consumes the package
(for example orkest-ai): every exported file with its report, every skipped item
with the reason, and every rule's conversion rating. Nothing is guessed: what
could not be exported is listed, not omitted.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from pathlib import Path
from typing import Any

from .bpmn_export import workflow_to_bpmn
from .dmn_source import convert_decisions

SCHEMA_VERSION = "1.0"


def _class_of(instance_key: str) -> str | None:
    """The class of a rule from its instance key (``RULE-DECLARE-DECISIONTREE <CLASS> <NAME> #<time>``)."""
    parts = instance_key.split(" ")
    return parts[1] if len(parts) > 2 else None


def _file_name(label: str, key: str, extension: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9]+", "-", label).strip("-").lower()[:40] or "item"
    return f"{slug}-{hashlib.sha1(key.encode('utf-8')).hexdigest()[:8]}.{extension}"


def write_migration_package(workflows: list[dict[str, Any]], rule_model: dict[str, Any], graph_directory: str | Path) -> dict[str, Any]:
    root = Path(graph_directory) / "migration"
    shutil.rmtree(root, ignore_errors=True)  # files of an earlier build must not linger
    (root / "bpmn").mkdir(parents=True)
    (root / "dmn").mkdir()

    flows, decisions, skipped = [], [], []

    for workflow in workflows:
        name = str(workflow.get("flow_name") or "flow")
        key = f"{workflow.get('id') or ''}|{name}|{workflow.get('class_name') or ''}|{workflow.get('ruleset') or ''}"
        try:
            xml, report = workflow_to_bpmn(workflow)
        except ValueError as error:
            skipped.append({"kind": "flow", "name": name, "reason": str(error)})
            continue
        file = f"bpmn/{_file_name(name, key, 'bpmn')}"
        (root / file).write_text(xml, encoding="utf-8")
        flows.append({
            "name": name, "display_name": workflow.get("display_name") or name, "class_name": workflow.get("class_name"),
            "ruleset": workflow.get("ruleset"), "rule_id": workflow.get("rule_id"), "bpmn": file, "report": report,
        })

    # DMN comes from the run's rule XML (<output>/xml, beside the graph folder) through dmn_migration.
    by_id = {r["id"]: r for r in rule_model.get("rules", []) if r["kind"] == "decision_table"}
    try:
        converted = convert_decisions(Path(graph_directory).resolve().parent / "xml")
    except Exception as error:  # noqa: BLE001 - flows are still exported
        converted = {"decisions": [], "skipped": [{"rule": "", "name": "Decisions", "reason": f"the decision conversion failed ({type(error).__name__})"}]}
    seen: set[str] = set()
    for decision in converted["decisions"]:
        rule_id = f"rule:{decision['rule']}"
        rule = by_id.get(rule_id) or {}
        file = f"dmn/{_file_name(decision['name'], decision['rule'], 'dmn')}"
        (root / file).write_text(decision["dmn"], encoding="utf-8")
        seen.add(rule_id)
        decisions.append({
            "rule_id": rule_id, "name": decision["name"], "class_name": rule.get("class_name") or _class_of(decision["rule"]), "dmn": file,
            "ready": not decision["review"], "review": decision["review"],
        })
    for item in converted["skipped"]:
        seen.add(f"rule:{item['rule']}")
        skipped.append({"kind": "decision_table", "name": item["name"], "rule_id": f"rule:{item['rule']}" if item["rule"] else None, "reason": item["reason"]})
    for rule_id, rule in by_id.items():
        if rule_id not in seen:  # in the graph but not converted: outside the application's rulesets, or no rule XML to convert from
            skipped.append({"kind": "decision_table", "name": rule["name"], "rule_id": rule_id,
                            "reason": "no converted DMN for this table (it is not in the application's rulesets, or the run's xml folder is missing)"})

    rules = [
        {"id": r["id"], "kind": r["kind"], "name": r["name"], "class_name": r["class_name"], "ruleset": r["ruleset"],
         **{k: r["readiness"][k] for k in ("complexity", "band", "reasons")}}
        for r in rule_model.get("rules", [])
    ]
    manifest = {
        "schema_version": SCHEMA_VERSION,
        "target": "camunda",
        "notes": [
            "BPMN 2.0 is neutral (no engine-specific attributes). DMN 1.3 is converted from the rule XML (dmn_migration, Camunda 8 variant): "
            "decision tables and trees of the application's rulesets; `review` lists what a person must resolve before a decision is used.",
            "Elements in the http://parser-graphify/migration namespace (pg:) say where something came from and what is unresolved, unverified or needs translation.",
            "Conditions are FEEL where they translate exactly; otherwise they hold a TODO marker and are listed under needs_translation / review.",
        ],
        "flows": flows, "decisions": decisions, "skipped": skipped, "rules": rules,
        "summary": {"flows": len(flows), "decisions": len(decisions), "skipped": len(skipped), "rules": len(rules)},
    }
    (root / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest
