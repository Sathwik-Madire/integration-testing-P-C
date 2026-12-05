"""How hard a rule is to review, worked out only from what the parser read.

The score (0-100) comes from the record itself: its size, how many other rules it uses (ambiguous ones count extra), how many embedded
objects it holds and, for a decision table, its row count or whether its rows could not be rebuilt. The same input always gives the same
score. No rule kind has a built-in verdict, and nothing here says whether a rule is converted: the graph shows what the export holds.
"""

from __future__ import annotations

from typing import Any


def _band(score: int) -> str:
    return "low" if score < 35 else "medium" if score < 65 else "high"


def rate_rule(rule: dict[str, Any], metrics: dict[str, Any]) -> dict[str, Any]:
    reasons: list[str] = []
    score = min(30, int(metrics.get("record_size", 0) / 2000))
    score += min(20, 4 * int(metrics.get("refs_out", 0)))
    score += min(10, 5 * int(metrics.get("ambiguous_out", 0)))
    score += min(10, int(metrics.get("embedded_objects", 0)) // 4)

    if rule.get("kind") == "decision_table":
        structure = rule.get("structure") or {}
        if structure.get("alignment") == "exact":
            score += min(20, int(structure.get("row_count", 0)) // 5)
        else:
            score += 20
            reasons.append("Rows could not be reconstructed from the export; review the table before converting.")
        untranslatable = int(metrics.get("untranslatable_cells", 0))
        if untranslatable and structure.get("alignment") == "exact":
            score += min(15, 3 * untranslatable)
            reasons.append(f"{untranslatable} cell(s) or expression(s) are not simple literals and need translation to FEEL by a person or tool.")
    if metrics.get("ambiguous_out"):
        reasons.append(f"{metrics['ambiguous_out']} reference(s) match several rules and need a human decision.")

    score = max(0, min(100, score))
    return {"complexity": score, "band": _band(score), "reasons": reasons}
