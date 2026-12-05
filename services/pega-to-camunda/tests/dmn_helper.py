"""Decisions for the target and package tests, produced the way a run produces them: a rule XML through ``dmn_migration``
(``migration/dmn_source.py``). ``decision(...)`` returns the model entry ``{"id", "name", "file", "dmn", "dmn_camunda7", "review", ...}``."""
from __future__ import annotations

import re
import tempfile
from pathlib import Path

import dmn_fixtures as F
from migration.dmn_source import convert_decisions

_cache: dict[tuple, dict] = {}


def write_rule(xml_dir: Path, rule: dict, name: str, cls: str = "ORG-APP-WORK") -> str:
    """Write ``rule`` (a dmn_fixtures dict) as ``<xml_dir>/decision_tables|decision_trees/<name>.xml``; returns its instance key."""
    tree = rule.get("pxObjClass") == F.TREE
    kind = "DECISIONTREE" if tree else "DECISIONTABLE"
    key = f"RULE-DECLARE-{kind} {cls} {name.upper()} #20260101T000000.000 GMT"
    rule = {**rule, "pyRuleName": name, "pzInsKey": key}
    folder = xml_dir / ("decision_trees" if tree else "decision_tables")
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{re.sub(r'[^A-Za-z0-9]+', '_', name)}.xml").write_text(F.pega_rule(rule, key), encoding="utf-8")
    return key


def decision(identifier: str, name: str, rule: dict) -> dict:
    """One converted decision whose id is ``identifier`` (file ``<identifier>.dmn``); a rule that needs review comes back with ``review`` set."""
    token = (identifier, name, repr(sorted(rule.items(), key=lambda kv: kv[0])))
    if token not in _cache:
        with tempfile.TemporaryDirectory() as scratch:
            xml = Path(scratch) / "xml"
            write_rule(xml, rule, name)
            (found,) = convert_decisions(xml)["decisions"]
        _cache[token] = {**found, "id": identifier, "file": f"{identifier}.dmn"}
    return dict(_cache[token])


def amount_table(low: str = "low", default: str | None = "high") -> dict:
    """Amount < 100 -> ``low``, otherwise ``default`` (no such row when None): every cell a plain FEEL literal (a table Kogito can compile)."""
    rule = F.table(pyColumns=[{"pyProperty": ".Amount", "pyPropertyLabel": "Amount", "pyColumnDataType": "Decimal",
                               "pyDefaultOperator": "<", "pyCondition": ["100"]}],
                   pyResults=[low], pyAllowedResultsProperty=".Risk")
    if default is not None:
        rule["pyDefaultResult"] = default
    return rule
