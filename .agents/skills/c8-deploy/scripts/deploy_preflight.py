#!/usr/bin/env python3
"""
deploy_preflight.py -- deployment and timer preflight on projects/<slug>/resources (offline; nothing is sent anywhere).

    python .claude/skills/c8-deploy/scripts/deploy_preflight.py --project projects/<slug> [--json]

Checks (each a row; exit 1 on any ERROR):
  duplicate-id     two resources define the same process id, decision id or form id (the later deployment would replace the earlier)
  timer-start      a timer start event: deploying a NEW version of the process cancels the previous version's timer
                   (recurring cycles are WARNING until a bounded test on a disposable cluster is recorded)
  message-start    two processes start on the same message name
  c7-residue       a resource still contains the camunda: namespace or ${...} outside a task header (not deployable as converted)
  c7-trace         WARNING: a task header keeps an old ${...} as a trace; headers are never evaluated, so it does not block
  empty            resources/ holds nothing deployable
Writes migration/<slug>-deploy-preflight.json, read by the deployment tool and the outcome report.
"""
from __future__ import annotations

import argparse
import re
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

from c7c8.common import NS, Project, configure_stdio, now_iso, q, write_json  # noqa: E402

DEPLOYABLE = (".bpmn", ".dmn", ".form")


def _ids(path: Path) -> list[tuple[str, str]]:
    """(kind, id) defined by one resource."""
    if path.suffix == ".form":
        import json
        try:
            return [("form", json.loads(path.read_text(encoding="utf-8")).get("id") or path.stem)]
        except ValueError:
            return [("form", path.stem)]
    tree = parse_safe(path)
    root = tree.getroot()
    if path.suffix == ".bpmn":
        return [("process", p.get("id")) for p in root.iter(q("bpmn", "process"))]
    return [("decision", d.get("id")) for d in root.iter() if isinstance(d.tag, str) and d.tag.endswith("}decision")]


def run(project: Project) -> dict:
    rows: list[dict] = []
    files = sorted(p for p in project.resources.glob("*") if p.suffix in DEPLOYABLE) if project.resources.is_dir() else []
    if not files:
        rows.append({"check": "empty", "level": "ERROR", "detail": "resources/ has no .bpmn, .dmn or .form file"})
    seen: dict[tuple[str, str], str] = {}
    msg_start: dict[str, str] = {}
    for f in files:
        try:
            ids = _ids(f)
        except (OSError, etree.XMLSyntaxError) as e:
            rows.append({"check": "parse", "level": "ERROR", "file": f.name, "detail": f"not well-formed: {e}"})
            continue
        for key in ids:
            if key in seen:
                rows.append({"check": "duplicate-id", "level": "ERROR", "file": f.name,
                             "detail": f"{key[0]} id '{key[1]}' is also defined in {seen[key]}"})
            seen[key] = f.name
        text = f.read_text(encoding="utf-8", errors="replace")
        # A zeebe:header value is a plain string for the worker, never evaluated: the converter keeps the old delegateExpression or class there as a trace.
        executable = re.sub(r"<zeebe:header\b[^>]*/>", "<zeebe:header/>", text)
        if "http://camunda.org/schema/1.0/bpmn" in executable or re.search(r"\$\{|#\{", executable):
            rows.append({"check": "c7-residue", "level": "ERROR", "file": f.name, "detail": "camunda: namespace or ${...} expression left"})
        traces = len(re.findall(r"<zeebe:header\b[^>]*(?:\$\{|#\{)[^>]*/>", text))
        if traces:
            rows.append({"check": "c7-trace", "level": "WARNING", "file": f.name,
                         "detail": f"{traces} task header(s) keep an old Camunda 7 expression as a trace; it is never evaluated on Camunda 8 and does not block deployment"})
        if f.suffix == ".dmn":
            # a DMNDI Bounds in the BPMN diagram-common namespace makes the broker reject the whole DMN ("Unable to parse model"),
            # found on a real 8.9 cluster; the converter now writes the DMN 1.3 one
            if re.search(r'xmlns:\w+="http://www\.omg\.org/spec/DD/20100524/DC"', text) and "DMNDI" in text:
                rows.append({"check": "dmn-di-namespace", "level": "ERROR", "file": f.name,
                             "detail": "DMNDI uses the BPMN diagram namespace (http://www.omg.org/spec/DD/20100524/DC); DMN 1.3 needs http://www.omg.org/spec/DMN/20180521/DC/"})
        if f.suffix == ".bpmn":
            root = parse_safe(f).getroot()
            msgs = {m.get("id"): m.get("name") for m in root.iter(q("bpmn", "message"))}
            for proc in root.iter(q("bpmn", "process")):
                for se in proc.findall(q("bpmn", "startEvent")):
                    for td in se.findall(q("bpmn", "timerEventDefinition")):
                        cyc = td.find(q("bpmn", "timeCycle"))
                        kind = "cycle" if cyc is not None else "date/duration"
                        rows.append({"check": "timer-start", "level": "WARNING" if cyc is not None else "INFO", "file": f.name,
                                     "process": proc.get("id"),
                                     "detail": f"timer start event ({kind}) on '{proc.get('id')}': deploying a new version cancels the "
                                               "previous version's timer; a recurring cycle needs a bounded test on a disposable cluster "
                                               "and an explicit approval before deployment"})
                    for md in se.findall(q("bpmn", "messageEventDefinition")):
                        name = msgs.get(md.get("messageRef"))
                        if name:
                            if name in msg_start and msg_start[name] != proc.get("id"):
                                rows.append({"check": "message-start", "level": "ERROR", "file": f.name,
                                             "detail": f"message '{name}' starts both '{msg_start[name]}' and '{proc.get('id')}'"})
                            msg_start[name] = proc.get("id")
    errors = [r for r in rows if r["level"] == "ERROR"]
    return {"generatedAt": now_iso(), "files": [f.name for f in files], "rows": rows, "status": "FAILED" if errors else "PASSED",
            "timerApprovalNeeded": any(r["check"] == "timer-start" and r["level"] == "WARNING" for r in rows)}


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    args = ap.parse_args()
    project = Project(Path(args.project).resolve())
    rep = run(project)
    write_json(project.migration / f"{project.slug}-deploy-preflight.json", rep)
    for r in rep["rows"]:
        print(f"{r['level']:7} {r['check']:13} {r.get('file', '')} {r['detail']}")
    print(f"deploy preflight: {rep['status']} ({len(rep['files'])} resource(s))")
    return 1 if rep["status"] == "FAILED" else 0


if __name__ == "__main__":
    sys.exit(main())
