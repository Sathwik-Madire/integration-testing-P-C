"""Convert every decision table and decision tree of an extracted Pega export to DMN.

    from dmn_migration import run
    result = run(xml_dir, out_dir, camunda="both")

``xml_dir`` is the pipeline's ``<output>/xml`` folder (``decision_tables/``, ``decision_trees/`` and ``other/``).
Output layout under ``out_dir``::

    camunda7/<rule>.dmn          camunda8/<rule>.dmn
    reports/<rule>.camunda7.json reports/<rule>.camunda8.json     (the converter's report for that rule and version)
    dmn_report.json                                              (the dict returned)

Scope: when the export holds a ``Rule-Application`` record, only rules of that application's rulesets
(``pyRuleSetList``) are converted; platform rules are counted as ``skipped_scope``. Without such a record every rule is converted.
Within the scope every record file is converted (no version selection): history rows live under ``other/History-Rule`` and are never read.
A rule that fails never stops the run: it becomes an entry in ``issues``.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import xml.etree.ElementTree as ET
from pathlib import Path

from . import table, tree

KINDS = (("decision_tables", "table", table), ("decision_trees", "tree", tree))
TARGETS = {"7": "camunda7", "8": "camunda8", "camunda7": "camunda7", "camunda8": "camunda8"}


def _long(path: Path) -> str:
    """Windows long-path form: extracted rule file names can exceed 260 characters."""
    text = str(path.resolve())
    return "\\\\?\\" + text if os.name == "nt" and text[1:2] == ":" else text


def _head(path: Path) -> str:
    with open(_long(path), encoding="utf-8-sig", errors="replace") as handle:
        return handle.read(1500)


def application_rulesets(xml_dir: Path) -> set[str] | None:
    """Ruleset names of the application (``pyRuleSetList`` of its Rule-Application record); None when there is no such record."""
    folder = xml_dir / "other" / "Rule-Application"
    if not folder.is_dir():
        return None
    names: set[str] = set()
    for file in sorted(folder.glob("*.xml")):
        try:
            root = ET.parse(_long(file)).getroot()
        except (ET.ParseError, OSError):
            continue
        for lst in root.iter("pyRuleSetList"):
            for item in lst.iter("item"):
                if item.text and item.text.strip():
                    names.add(item.text.split(":")[0].strip())
    return names or None


def _slug(key: str, kind: str) -> str:
    text = re.sub(r"\s#\d{8}T\d{6}.*$", "", key)                       # drop the save timestamp
    text = re.sub(r"^RULE-DECLARE-DECISION(TABLE|TREE)\s+", "", text, flags=re.I)
    text = re.sub(r"[^A-Za-z0-9]+", "_", text).strip("_")[:80] or kind
    return text


def _rules(xml_dir: Path, scope: set[str] | None):
    """(kind, file, instance_key, ruleset, in_scope) for every record file under decision_tables/ and decision_trees/."""
    for folder, kind, _ in KINDS:
        directory = xml_dir / folder
        if not directory.is_dir():
            continue
        for file in sorted(directory.glob("*.xml")):
            head = _head(file)
            key = re.search(r'instanceKey="([^"]*)"', head)
            ruleset = re.search(r'ruleSet="([^"]*)"', head)
            key = key.group(1) if key else file.stem
            ruleset = ruleset.group(1) if ruleset else ""
            yield kind, file, key, ruleset, scope is None or ruleset in scope


def run(xml_dir, out_dir, *, camunda: str = "both", allow_review: bool = True) -> dict:
    """Write DMN for every in-scope decision table and tree. ``allow_review=False`` writes nothing for rules that need review."""
    xml_dir, out_dir = Path(xml_dir), Path(out_dir)
    targets = ["camunda7", "camunda8"] if str(camunda) == "both" else [TARGETS[str(camunda)]] if str(camunda) in TARGETS else None
    if targets is None:
        raise ValueError(f"camunda must be '7', '8' or 'both', not {camunda!r}")
    scope = application_rulesets(xml_dir)
    summary = {"tables": 0, "trees": 0, "converted": 0, "needs_review": 0, "errors": 0, "empty": 0, "skipped_scope": 0,
               "targets": targets, "scope_rulesets": sorted(scope) if scope else "all"}
    issues: list[dict] = []
    rules: list[dict] = []
    files: list[str] = []
    used: set[str] = set()

    for kind, file, key, ruleset, in_scope in _rules(xml_dir, scope):
        if not in_scope:
            summary["skipped_scope"] += 1
            continue
        summary["tables" if kind == "table" else "trees"] += 1
        slug = _slug(key, kind)
        if slug in used:
            slug = f"{slug}_{hashlib.sha1(key.encode()).hexdigest()[:6]}"
        used.add(slug)
        module = table if kind == "table" else tree
        entry = {"rule": key, "kind": kind, "ruleset": ruleset, "id": slug, "results": {}}
        for target in targets:
            (out_dir / target).mkdir(parents=True, exist_ok=True)
            (out_dir / "reports").mkdir(parents=True, exist_ok=True)
            dmn_rel = f"{target}/{slug}.dmn"
            args = module.default_args(target, rule_xml=_long(file), output=str(out_dir / dmn_rel), allow_review=allow_review)
            try:
                report, code = module.convert(args, target)
            except Exception as error:  # a rule must never stop the run
                report, code = {"status": "error", "error": f"unexpected {type(error).__name__}: {error}"}, 1
            report["input"] = f"{'decision_tables' if kind == 'table' else 'decision_trees'}/{file.name}"
            if report.get("output"):
                report["output"] = dmn_rel
                files.append(dmn_rel)
            report_rel = f"reports/{slug}.{target}.json"
            (out_dir / report_rel).write_text(json.dumps(report, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
            files.append(report_rel)
            entry["results"][target] = {"status": report["status"], "exit_code": code, "dmn": report.get("output"), "report": report_rel}
            if code == 1:
                summary["errors"] += 1
                issues.append({"severity": "error", "rule": key, "target": target, "message": report.get("error") or "conversion failed"})
            elif code == 2:
                summary["needs_review"] += 1
                issues.append({"severity": "review", "rule": key, "target": target, "message": "needs manual review", "review": report.get("review")})
            elif code == 3:
                summary["empty"] += 1
                issues.append({"severity": "info", "rule": key, "target": target, "message": "nothing to convert (blank or stub rule)"})
            else:
                summary["converted"] += 1
        rules.append(entry)

    found = summary["tables"] + summary["trees"]
    if not found:
        status, code = "empty", 3
    elif summary["errors"]:
        status, code = "error", 1
    elif summary["needs_review"]:
        status, code = "review", 2
    elif summary["converted"]:
        status, code = "ok", 0
    else:
        status, code = "empty", 3
    result = {"status": status, "exit_code": code, "files": files + ["dmn_report.json"], "summary": summary, "issues": issues, "rules": rules}
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "dmn_report.json").write_text(json.dumps(result, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return result
