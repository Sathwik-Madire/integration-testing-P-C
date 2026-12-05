"""What every target shares: file writing, Camunda/KIE form JSON, the cloned-UI preview, the mapping report, the SLA timings."""

from __future__ import annotations

import json
import os
import re
import xml.etree.ElementTree as ET
from pathlib import Path

from ..builtins import CONCEPTS, FAMILY, TITLES

PREVIEW_TEMPLATE = Path(__file__).with_name("preview.html")

# The DMN files dmn_migration writes carry diagram and modeler namespaces; re-written by a target they keep their usual prefixes.
for _prefix, _uri in (("dmndi", "https://www.omg.org/spec/DMN/20191111/DMNDI/"), ("dc", "http://www.omg.org/spec/DMN/20180521/DC/"),
                      ("di", "http://www.omg.org/spec/DMN/20180521/DI/"), ("modeler", "http://camunda.org/schema/modeler/1.0")):
    ET.register_namespace(_prefix, _uri)


def long_path(path: str | Path) -> str:
    """The long-path form on Windows: generated Java package folders under a deep output folder pass the 260 character limit."""
    full = os.path.abspath(path)
    prefix = "\\\\?\\"
    return prefix + full if os.name == "nt" and not full.startswith("\\\\") else full


def write(root: Path, relative: str, text: str) -> Path:
    path = root / relative
    os.makedirs(long_path(path.parent), exist_ok=True)
    with open(long_path(path), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    return path


def write_json(root: Path, relative: str, data: object) -> Path:
    return write(root, relative, json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def java_string(value: object) -> str:
    """``value`` as a Java string literal, or ``null``."""
    return "null" if value is None else json.dumps(str(value))


def java_name(text: str, capital: bool = True) -> str:
    """``approve-mail`` -> ``ApproveMail`` (or ``approveMail``)."""
    parts = [p for p in re.split(r"[^A-Za-z0-9]+", str(text)) if p] or ["Item"]
    out = "".join(p[0].upper() + p[1:] for p in parts)
    if not out[0].isalpha():
        out = "N" + out
    return out if capital else out[0].lower() + out[1:]


def sla_waits(sla: dict) -> list[tuple[str, str]]:
    """``[(event, ISO duration to wait after the previous event)]`` for goal, deadline and passed deadline. Pega states the goal and
    the deadline from the start of the work and the passed-deadline interval from the deadline, so waits are the differences."""
    def seconds(iso: str) -> int:
        match = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", iso or "")
        if not match:
            return 0
        days, hours, minutes, secs = (int(g or 0) for g in match.groups())
        return days * 86400 + hours * 3600 + minutes * 60 + secs

    waits, elapsed = [], 0
    for total, _order, event in sorted((seconds(sla.get(e)), i, e) for i, e in enumerate(("goal", "deadline"))):
        if total:  # in time order; two events at the same moment are PT0S apart
            waits.append((event, f"PT{total - elapsed}S"))
            elapsed = total
    passed = seconds(sla.get("passed_deadline"))
    if passed:
        due = (seconds(sla.get("deadline")) or elapsed) + passed  # counted from the deadline, even when the goal is later
        waits.append(("passed_deadline", f"PT{max(due - elapsed, 0)}S"))
    return waits


def form_js(form: dict, platform: str, platform_version: str) -> dict:
    """A form-js form (Camunda Forms; ``platform`` is ``Camunda Platform`` for 7 and ``Camunda Cloud`` for 8)."""
    def component(field: dict, index: str) -> dict:
        kind = field["type"]
        base = {"id": f"Field_{index}", "key": field["key"], "label": field["label"]}
        if field["readonly"] or kind == "static":
            base["readonly"] = True
        validate = {"required": True} if field["required"] and not field["readonly"] else {}
        if kind == "textarea":
            base["type"] = "textarea"
        elif kind in ("number", "checkbox"):
            base["type"] = kind
        elif kind in ("radio", "select"):
            base.update(type=kind, values=[{"value": o["value"], "label": o["label"]} for o in field["options"]])
        elif kind in ("date", "datetime"):
            base.update(type="datetime", subtype=kind)
            del base["label"]
            base["dateLabel"] = field["label"]
            if kind == "datetime":
                base["timeLabel"] = f"{field['label']} (time)"
        elif kind == "table":
            return {"id": f"Field_{index}", "type": "dynamiclist", "path": field["key"], "label": field["label"], "allowAddRemove": False,
                    "components": [component({**c, "readonly": True}, f"{index}_{i}") for i, c in enumerate(field["columns"])]}
        else:
            base["type"] = "textfield"
            if kind == "email":
                validate["validationType"] = "email"
        if validate:
            base["validate"] = validate
        return base

    return {"type": "default", "id": form["id"], "schemaVersion": 16, "executionPlatform": platform, "executionPlatformVersion": platform_version,
            "components": [component(f, str(i)) for i, f in enumerate(form["fields"])]
            or [{"id": "Field_none", "type": "text", "text": f"{form['title']}: no fields."}]}


def preview_html(model: dict) -> str:
    """One self-contained page that shows each case's stage chevron, its steps and their screens."""
    # No "<" reaches the page inside the data: it cannot close the script element or open a comment inside it.
    data = json.dumps(model, ensure_ascii=False).replace("<", "\\u003c")
    return PREVIEW_TEMPLATE.read_text(encoding="utf-8").replace("/*MODEL*/null", data)


def mapping_markdown(model: dict, target: str) -> str:
    family = FAMILY[target]
    cell = lambda v: str(v or "").replace("|", "\\|").replace("\n", " ")  # noqa: E731
    lines = [f"# Migration mapping: {model['application']['name']} to {TITLES[target]}", "",
             f"Pega version of the export: {model['application'].get('pega_version') or 'unknown'}", "", "## How each Pega element is carried over", "",
             f"| Pega | {TITLES[target]} | Migration work |", "|---|---|---|"]
    lines += [f"| {name} | {cell(row[family])} | {work} |" for name, (work, row) in CONCEPTS.items()]
    for handled, title in (("manual", "Needs a person"), ("stub", "Generated as a stub to implement"), ("synthesized", "Built without a source in the export"),
                           ("rebuilt", "Pega built-ins rebuilt from their settings"), ("mapped", "Mapped")):
        rows = [r for r in model["mapping"] if r["handled"] == handled]
        lines += ["", f"## {title} ({len(rows)})", ""]
        if rows:
            lines += ["| Case | Element | Name | Note |", "|---|---|---|---|"]
            lines += [f"| {cell(r['case'])} | {cell(r['element'])} | {cell(r['name'])} | {cell(r['note'])} |" for r in rows]
    # What the export states about each integration and activity: the source for implementing the stubs.
    if model.get("connectors"):
        lines += ["", "## Connector settings from the export", ""]
        for connector in model["connectors"]:
            lines += [f"### {cell(connector['name'])} ({cell(connector['type'])})", ""]
            lines += [f"    {line}" for line in json.dumps(connector.get("settings") or {}, indent=2, ensure_ascii=False).splitlines()] + [""]
    if model.get("activities"):
        lines += ["", "## Activity logic from the export", ""]
        for activity in model["activities"]:
            lines += [f"### {cell(activity['name'])} ({cell(activity['class_name'])})", ""]
            lines += [f"    {line}" for line in activity["logic"] or ["(no steps)"]] + [""]
    return "\n".join(lines) + "\n"
