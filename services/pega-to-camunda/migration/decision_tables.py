"""What a decision table needs before it can become a DMN decision table."""

from __future__ import annotations

from .expressions import classify_value


def analyze_table(structure: dict | None) -> dict:
    """Classify every expression and cell of a decoded decision table.

    ``ready`` is true only when the rows are provable and every input expression,
    condition cell, result and default translate exactly to FEEL. Each thing that
    does not is listed in ``review`` with where it is, so a person knows what to fix.
    """
    structure = structure or {}
    review: list[dict] = []
    if structure.get("alignment") != "exact":
        return {"ready": False, "inputs": [], "review": [{"part": "rows", "row": None, "source": structure.get("reason") or "rows not provable"}]}

    inputs = []
    for index, column in enumerate(structure.get("columns") or [{"expression": None}], start=1):
        c = classify_value(column.get("expression"))
        inputs.append({"expression": column.get("expression"), "label": column.get("label"), "kind": c["kind"], "feel": c["feel"]})
        if c["kind"] in {"needs_review", "empty"}:
            review.append({"part": f"input {index} expression", "row": None, "source": c["source"] or "(missing)"})

    for row in structure.get("rows") or []:
        if not isinstance(row, dict):
            review.append({"part": "row", "row": None, "source": "malformed row in the decoded table"})
            continue
        for index, cell in enumerate(row.get("conditions") or [], start=1):
            for text in cell:
                if classify_value(text)["kind"] == "needs_review":
                    review.append({"part": f"input {index}", "row": row.get("row"), "source": text})
        if classify_value(row.get("result"))["kind"] in {"needs_review", "empty"}:
            review.append({"part": "result", "row": row.get("row"), "source": row.get("result") or "(empty)"})

    default = structure.get("default_result")
    if default is not None and classify_value(default)["kind"] == "needs_review":
        review.append({"part": "default result", "row": None, "source": default})

    return {"ready": not review, "inputs": inputs, "review": review}
