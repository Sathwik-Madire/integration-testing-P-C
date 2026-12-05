"""The application's decisions as DMN, from the rule XML one pipeline run wrote (``<output>/xml``), through ``dmn_migration``.

One conversion feeds the migrated projects (``generate.py``) and the neutral migration package (``package.py``). Each decision is
``{"id", "name", "file", "dmn" (Camunda 8 variant: generic FEEL), "dmn_camunda7" (when written), "review": [what a person must resolve],
"rule": the Pega instance key, "ruleset"}``. A rule that converted with open review points is kept (its ``review`` is not empty) so the
targets can hold it back; a rule that failed or had nothing to convert is not a decision but a ``skipped`` entry with its reason.
"""

from __future__ import annotations

import json
import re
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from .case_model import safe_id

DMN_NS = "https://www.omg.org/spec/DMN/20191111/MODEL/"
MAX_REVIEW_LINES = 20


def xml_dir_of(output_file: str | Path) -> Path:
    """The run's ``xml`` folder from a file two levels below the output folder (``analysis/analysis_results.json``, ``graph/...``)."""
    return Path(output_file).resolve().parent.parent / "xml"


def _read(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def _name(text: str, fallback: str) -> str:
    try:
        node = ET.fromstring(text.encode("utf-8")).find(f"{{{DMN_NS}}}decision")
    except ET.ParseError:
        return fallback
    return (node.get("name") if node is not None else None) or fallback


def _readable(key: str) -> str:
    """``RULE-DECLARE-DECISIONTABLE <CLASS> <NAME> #<time>`` as ``<CLASS> <NAME>``."""
    return re.sub(r"^RULE-DECLARE-DECISION(?:TABLE|TREE)\s+", "", re.sub(r"\s#\d{8}T.*$", "", key), flags=re.I)


def _review(report_file: Path) -> list[str]:
    try:
        review = json.loads(report_file.read_text(encoding="utf-8")).get("review") or []
    except (OSError, ValueError, AttributeError):
        return []
    lines = []
    for item in review if isinstance(review, list) else []:
        lines.append(f"{item.get('where')}: {item.get('problem')}" if isinstance(item, dict) else str(item))
    return lines


def convert_decisions(xml_dir: str | Path | None) -> dict:
    """``{"decisions": [...], "skipped": [{"rule", "name", "reason"}]}``. No ``xml_dir`` (or none on disk) means no decisions, not an error."""
    found: dict = {"decisions": [], "skipped": []}
    if not xml_dir or not Path(xml_dir).is_dir():
        return found
    from skill_packages import ensure_on_path

    ensure_on_path("dmn_migration")
    from dmn_migration import run  # imported here: the migration package must load without it

    with tempfile.TemporaryDirectory(prefix="dmn-") as scratch:
        out = Path(scratch)
        result = run(Path(xml_dir), out, camunda="both", allow_review=True)
        used: set[str] = set()
        for rule in result.get("rules") or []:
            key = str(rule.get("rule") or rule.get("id"))
            c8, c7 = (rule.get("results") or {}).get("camunda8") or {}, (rule.get("results") or {}).get("camunda7") or {}
            text = _read(out / c8["dmn"]) if c8.get("dmn") else None
            if text is None or c8.get("status") not in ("ok", "needs_review"):
                reason = {"error": "the rule could not be converted", "ok": "no file was written"}.get(str(c8.get("status")), "nothing to convert (a blank or stub rule)")
                found["skipped"].append({"rule": key, "name": _name(text, _readable(key)) if text else _readable(key), "reason": reason})
                continue
            identifier = safe_id(rule["id"], "d")
            while identifier.lower() in used:
                identifier += "_"
            used.add(identifier.lower())
            review = _review(out / c8["report"]) if c8.get("status") == "needs_review" else []
            if c8.get("status") == "needs_review" and not review:
                review = ["the converter flagged this rule for review"]
            if c7.get("status") == "needs_review" and c8.get("status") == "ok":
                review = _review(out / c7["report"]) or ["the converter flagged this rule for review"]
            entry = {"id": identifier, "name": _name(text, key), "file": f"{identifier}.dmn", "dmn": text,
                     "review": review[:MAX_REVIEW_LINES], "rule": key, "ruleset": rule.get("ruleset") or ""}
            c7_text = _read(out / c7["dmn"]) if c7.get("dmn") else None
            if c7_text is not None:
                entry["dmn_camunda7"] = c7_text
            found["decisions"].append(entry)
    found["decisions"].sort(key=lambda d: d["id"])
    return found
