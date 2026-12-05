"""Write the rule model next to the graph: a light index plus one file per rule.

The browser loads ``rules/index.json`` once and fetches a rule's detail file
only when it is opened, so a 15,000-record export never has to be embedded.
"""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path


def _write(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def write_rule_files(model: dict, graph_directory: str | Path) -> None:
    rules = model.get("rules", [])
    edges = model.get("rule_edges", [])
    folder = Path(graph_directory) / "rules"
    folder.mkdir(parents=True, exist_ok=True)
    for stale in folder.glob("*.json"):
        stale.unlink()
    by_id = {r["id"]: r for r in rules}

    def brief(rule_id: str) -> dict:
        r = by_id.get(rule_id, {})
        return {"id": rule_id, "name": r.get("name", ""), "kind": r.get("kind", ""), "class_name": r.get("class_name", "")}

    used_by: dict[str, list[dict]] = defaultdict(list)
    uses: dict[str, list[dict]] = defaultdict(list)
    for edge in edges:
        entry = {"edge_id": edge["id"], "type": edge["type"], "status": edge["status"], "evidence": edge["evidence"]}
        uses[edge["from"]].append({**entry, "to": edge["to"], "candidates": [brief(c) for c in edge["candidates"]],
                                   "target": brief(edge["to"]) if edge["to"] else None})
        targets = [edge["to"]] if edge["to"] else edge["candidates"]
        for target in targets:
            used_by[target].append({**brief(edge["from"]), **entry})

    # Keep the index small: no structure, no row data.
    index_rules = [{k: v for k, v in r.items() if k != "structure"} for r in rules]
    for rule in rules:
        _write(folder / rule["detail_file"], {**rule, "used_by": used_by.get(rule["id"], []), "uses": uses.get(rule["id"], [])})
    _write(folder / "index.json", {
        "rule_schema_version": model.get("rule_schema_version"),
        "rules": index_rules,
        "rule_edges": edges,
    })
