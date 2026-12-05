#!/usr/bin/env python3
"""
migration_quality_gate.py -- Camunda 8 compatibility gate for projects/<slug>/resources/.

    python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project projects/<slug> [--target 8.9] [--lint] [--json]

Checks every converted BPMN (analyze_c8 rules: no camunda:/JUEL residue, task definitions,
user tasks, subscriptions, unsupported elements, timers, DI, ...), every DMN (DMN 1.3, FEEL only,
supported hit policies, no camunda: attributes), every .form (Camunda Cloud platform, schemaVersion,
id), cross-file references (called processes, called decisions, linked forms, duplicate ids), and
structure preservation against the C7 snapshot (every C7 flow-node id still exists unless the
bindings mark it removed). --lint also runs bpmnlint (recommended, camunda-compat and the orkest plugin, through .claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs) and dmnlint via npx.

Writes migration/<slug>-quality-gate.json. Exit 1 on any ERROR.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))

from lxml import etree  # noqa: E402
from c7c8.common import parse_safe  # noqa: E402

from c7c8.analyze_c8 import FLOW_NODES, analyze_bpmn  # noqa: E402
from c7c8.common import (BPMN_SUFFIXES, CAMUNDA_DMN_NS, DMN13_NS, NS, Project, iter_files, local_name,  # noqa: E402
                         normalize_target, now_iso, ns_of, q, read_json, write_json)

REPO = Path(__file__).resolve().parent  # holds .bpmnlintrc
DMN_RC_DIR = _SKILLS / "c7-dmn-conversion" / "scripts"  # holds .dmnlintrc: dmnlint reads it from its working folder
sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))
import governance_lint as lint  # noqa: E402  (the node runner of the bpmnlint plugin; needs npm install in .claude/skills/camunda-bpmn/scripts/lint)
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import connector_options as co  # noqa: E402
import graph_common as gc  # noqa: E402


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--target")
    ap.add_argument("--lint", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    bindings = read_json(project.bindings, "bindings") if project.bindings.is_file() else {"meta": {}}
    target = normalize_target(a.target or bindings["meta"].get("target"))
    issues = []

    def add(level, code, msg, file=None, element=None):
        issues.append({"level": level, "code": code, "message": msg, "file": file, "elementId": element})

    if not project.resources.is_dir():
        add("ERROR", "NO_RESOURCES", f"{project.resources} does not exist; run convert_models.py first")
        return report(project, issues, a.json)

    processes, decisions, forms, called, called_dec, linked_forms, all_ids = {}, set(), set(), [], [], [], {}
    templates = []  # (where, template id, template version) of every element template a model uses
    for f in sorted(project.resources.iterdir()):
        rel = f.relative_to(project.root).as_posix()
        if f.name.lower().endswith(BPMN_SUFFIXES):
            try:
                tree = parse_safe(f)
            except etree.XMLSyntaxError as e:
                add("ERROR", "XML_PARSE", str(e), rel)
                continue
            for i in analyze_bpmn(tree, target, rel):
                add(i["level"], i["code"], i["message"], rel, i["elementId"])
            for p in tree.getroot().iter(q("bpmn", "process")):
                if p.get("id") in processes:
                    add("ERROR", "DUPLICATE_PROCESS_ID", f"process id '{p.get('id')}' also in {processes[p.get('id')]}", rel)
                processes[p.get("id")] = rel
            for el in tree.getroot().iter():
                if isinstance(el.tag, str) and el.get("id"):
                    all_ids.setdefault(el.get("id"), rel)
                if isinstance(el.tag, str) and el.get(f"{{{NS['zeebe']}}}modelerTemplate"):
                    templates.append((f"{rel}: {el.get('id')}", el.get(f"{{{NS['zeebe']}}}modelerTemplate"), el.get(f"{{{NS['zeebe']}}}modelerTemplateVersion")))
            Z = NS["zeebe"]
            called += [(c.get("processId"), rel) for c in tree.getroot().iter(f"{{{Z}}}calledElement")]
            called_dec += [(c.get("decisionId"), rel) for c in tree.getroot().iter(f"{{{Z}}}calledDecision")]
            linked_forms += [(c.get("formId"), rel) for c in tree.getroot().iter(f"{{{Z}}}formDefinition") if c.get("formId")]
        elif f.suffix.lower() == ".dmn":
            check_dmn(f, rel, target, decisions, add)
        elif f.suffix.lower() == ".form":
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except json.JSONDecodeError as e:
                add("ERROR", "FORM_JSON", str(e), rel)
                continue
            forms.add(data.get("id"))
            if data.get("executionPlatform") != "Camunda Cloud":
                add("ERROR", "FORM_PLATFORM", "form executionPlatform must be 'Camunda Cloud'", rel)
            if not str(data.get("executionPlatformVersion", "")).startswith(target + "."):
                add("WARN", "FORM_PLATFORM_VERSION", f"form executionPlatformVersion should be {target}.0", rel)
            if not data.get("id") or data.get("type") != "default" or not isinstance(data.get("components"), list):
                add("ERROR", "FORM_SHAPE", "form needs id, type 'default' and components[]", rel)
            if "${" in f.read_text(encoding="utf-8"):
                add("ERROR", "FORM_JUEL", "form contains JUEL '${'", rel)
    for pid, rel in called:
        if pid and not pid.startswith("=") and pid not in processes:
            add("ERROR", "CALLED_PROCESS_MISSING", f"called process '{pid}' is not in resources/", rel)
    for did, rel in called_dec:
        if did and not did.startswith("=") and did not in decisions:
            add("ERROR", "CALLED_DECISION_MISSING", f"called decision '{did}' is not in resources/", rel)
    for fid, rel in linked_forms:
        if fid not in forms:
            add("ERROR", "FORM_MISSING", f"linked form '{fid}' is not in resources/", rel)

    # structure preservation vs the C7 snapshot
    removed = {m["elementId"] for m in bindings.get("elementMappings", []) if m.get("status") == "removed"}
    for f in iter_files(project.snapshot):
        if not f.name.lower().endswith(BPMN_SUFFIXES):
            continue
        try:
            src = parse_safe(f)
        except etree.XMLSyntaxError:
            continue
        for p in src.getroot().iter(q("bpmn", "process")):
            for el in p.iter():
                if isinstance(el.tag, str) and ns_of(el.tag) == NS["bpmn"] and local_name(el.tag) in FLOW_NODES | {"sequenceFlow"}:
                    eid = el.get("id")
                    if eid and eid not in all_ids and eid not in removed:
                        add("ERROR", "ID_NOT_PRESERVED", f"C7 element '{eid}' ({local_name(el.tag)}) is missing in resources/ "
                            "and not marked removed in bindings", f.relative_to(project.root).as_posix(), eid)

    errors, warnings = co.connector_version_findings(project.root, templates, target, gc.BRD_DIR / project.root.name / "organization" / "connectors")
    for msg in errors:
        add("ERROR", "CONNECTOR_VERSION", msg)
    for msg in warnings:
        add("WARN", "CONNECTOR_VERSION_UNCHECKED", msg)

    ran = ["BPMN rules (analyze_c8)", "DMN rules", "form rules", "cross-file references", "connector versions", "structure preservation vs the C7 snapshot"]
    skipped = []
    if a.lint:
        before = len(issues)
        run_lints(project, add)
        if any(i["code"] == "LINT_SKIPPED" for i in issues[before:]):
            skipped.append({"check": "bpmnlint and dmnlint", "reason": "npx not found (LINT_SKIPPED); the models are NOT lint-clean until a person installs Node and re-runs"})
        else:
            ran.append("bpmnlint and dmnlint")
    else:
        skipped.append({"check": "bpmnlint and dmnlint", "reason": "--lint was not given"})
    if not project.snapshot.is_dir():
        ran.remove("structure preservation vs the C7 snapshot")
        skipped.append({"check": "structure preservation vs the C7 snapshot", "reason": "no C7 snapshot folder to compare with"})
    return report(project, issues, a.json, ran, skipped)


def check_dmn(f, rel, target, decisions, add):
    try:
        tree = parse_safe(f)
    except etree.XMLSyntaxError as e:
        add("ERROR", "XML_PARSE", str(e), rel)
        return
    root = tree.getroot()
    if ns_of(root.tag) != DMN13_NS:
        add("ERROR", "DMN_NAMESPACE", f"DMN namespace must be DMN 1.3 ({DMN13_NS})", rel)
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        if any(ns_of(k) == CAMUNDA_DMN_NS for k in el.attrib):
            add("ERROR", "C7_ATTRIBUTE", f"camunda:* attribute on <{local_name(el.tag)}>", rel, el.get("id"))
        lang = (el.get("expressionLanguage") or "").lower()
        if lang and "feel" not in lang:
            add("ERROR", "DMN_LANGUAGE", f"expressionLanguage '{lang}' is not supported", rel, el.get("id"))
        if local_name(el.tag) == "text" and el.text and "${" in el.text:
            add("ERROR", "JUEL_RESIDUE", f"JUEL in DMN text '{el.text.strip()[:60]}'", rel)
        if local_name(el.tag) == "decisionTable" and el.get("hitPolicy") in ("PRIORITY", "OUTPUT ORDER"):
            add("ERROR", "DMN_HIT_POLICY", f"hit policy {el.get('hitPolicy')} is not supported", rel, el.getparent().get("id"))
        if local_name(el.tag) == "decision":
            if el.get("id") in decisions:
                add("ERROR", "DUPLICATE_DECISION_ID", f"decision '{el.get('id')}' defined twice", rel)
            decisions.add(el.get("id"))
        if el.get("typeRef") in ("long", "double", "integer"):
            add("WARN", "DMN_TYPE", f"typeRef '{el.get('typeRef')}' should be 'number'", rel, el.get("id"))


def run_lints(project, add):
    npx = shutil.which("npx")
    if not npx:
        add("WARN", "LINT_SKIPPED", "npx not found; bpmnlint/dmnlint not run")
        return
    bpmns = [Path(p) for p in sorted(project.resources.glob("*.bpmn"))]
    if bpmns:  # the node runner of .claude/skills/camunda-bpmn/scripts/lint reads this folder's .bpmnlintrc (bpmnlint:recommended, camunda-compat 8.9, plugin orkest)
        try:
            result = lint.run_runner(bpmns, REPO / ".bpmnlintrc")
        except lint.LintUnavailable as exc:
            add("ERROR", "BPMNLINT", f"BPMN lint could not run: {exc}")
        else:
            for entry in result["files"]:
                name = Path(entry["file"]).name
                if entry.get("parseError"):
                    add("ERROR", "BPMNLINT", f"{name}: {entry['parseError']}")
                for f in entry["findings"]:
                    add("ERROR" if f["category"] == "error" else "WARN", "BPMNLINT", f"{name}: {f['rule']} {f['elementId']}: {f['message']}")
    dmns = [str(p) for p in project.resources.glob("*.dmn")]
    if dmns:
        r = subprocess.run(["node", str(_SKILLS / "camunda-bpmn" / "scripts" / "lint" / "node_modules" / "dmnlint" / "bin" / "dmnlint.js"), *dmns], capture_output=True, text=True, cwd=DMN_RC_DIR, timeout=600)
        if r.returncode != 0:
            add("ERROR", "DMNLINT", (r.stdout + r.stderr).strip()[-3000:] or "dmnlint failed")


def report(project, issues, as_json, ran=(), skipped=()) -> int:
    errors = [i for i in issues if i["level"] == "ERROR"]
    out = {"checkedAt": now_iso(), "passed": not errors, "errors": len(errors),
           "warnings": len(issues) - len(errors), "checksRan": list(ran), "checksSkipped": list(skipped), "issues": issues}
    if project.migration.is_dir():
        write_json(project.migration / f"{project.slug}-quality-gate.json", out)
    if as_json:
        print(json.dumps(out, indent=2))
    else:
        for i in issues:
            print(f"{i['level']:5} {i['code']:<26} {i.get('file') or '':<38} {i.get('elementId') or '':<28} {i['message']}")
        print("Checks that RAN: " + ("; ".join(ran) or "none"))
        print("Checks SKIPPED : " + ("; ".join(f"{x['check']} ({x['reason']})" for x in skipped) or "none"))
        print(f"\nMigration quality gate: {'PASSED' if not errors else 'FAILED'} ({len(errors)} error(s), {out['warnings']} warning(s))")
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
