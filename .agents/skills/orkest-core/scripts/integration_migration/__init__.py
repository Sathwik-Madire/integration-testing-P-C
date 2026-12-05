"""Pega integrations -> Camunda: job schedulers, connectors, services, access groups (Camunda 8.9 / 8.10 and 7.24).

    from integration_migration import run
    result = run("<output>/xml", "<output>/integrations")

``run`` reads the pipeline's rule XML (it never opens the export zip and bundles no decoder), writes everything under
``out_dir`` and returns a JSON-serializable dict. Layout of ``out_dir`` (see ``README.md``)::

    parsed/            integration-extract.json, details.json, parse-report.json, specs/{schedulers,connectors,services,access}.json
    mapped/c8-8.10/    connectors.bpmn + connector-mapping.json        (Camunda 8.10, connectors 8.10.x)
    mapped/c8-8.9/     the same for Camunda 8.9
    mapped/c7/         connectors-c7.bpmn + c7-connector-mapping.json + mail-config/   (Camunda 7.24)
    mapped/jobs-c8/    one BPMN per job scheduler + jobscheduler-mapping.json          (Camunda 8.9)
    converted/         per-domain generator output: connectors-/services-/access-{c8,c7}.json, schedulers-c8.json
    inventory.json     class/ruleset index of the export
    plan/c8, plan/c7   migration-plan.json, MIGRATION_PLAN.md, details-needed.json
    run-summary.json   the dict ``run`` returns
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import threading
from pathlib import Path

import importlib.util
import sys

from . import parser_integration
from .contents import read_contents
from .inventory import build_inventory
from .xml_reader import load_rows

__all__ = ["run"]

EXIT = {"ok": 0, "error": 1, "review": 2, "empty": 3}
_LINE = re.compile(r"^(unresolved|missing|supplement ignored): (.*)$")
_ALIASES = {"c8": ("c8-8.10", "c8-8.9"), "8.10": ("c8-8.10",), "8.9": ("c8-8.9",), "c7": ("c7",), "7": ("c7",), "7.24": ("c7",)}


SKILLS = Path(__file__).resolve().parents[3]  # .claude/skills (this package lives in orkest-core/scripts)


def _skill_module(skill, name):
    """Loads ``<skill>/scripts/<name>.py`` under a private name. The Camunda 7 and 8 skills each hold a script of the same name
    (``service_to_bpmn``, ``plan_camunda_migration``), so they are loaded by path, never by a shared import name."""
    key = "_im_%s_%s" % (skill.replace("-", "_"), name)
    if key in sys.modules:
        return sys.modules[key]
    folder = SKILLS / skill / "scripts"
    spec = importlib.util.spec_from_file_location(key, folder / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[key] = module
    sys.path.insert(0, str(folder))  # a script imports its sibling scripts by plain name
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(key, None)
        raise
    finally:
        sys.path.remove(str(folder))
    return module


_CAPTURE = threading.Lock()  # redirect_stdout is process-wide: one capture at a time


def _call(main, argv):
    """Run a tool's ``main(argv)``: (exit code, stdout, stderr). A tool that calls ``sys.exit`` is an exit code, not a crash."""
    out, err = io.StringIO(), io.StringIO()
    try:
        with _CAPTURE, contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(argv)
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 1
    except Exception as e:  # noqa: BLE001 - a generator bug on one input must not stop the run
        code = 1
        err.write("error: %s: %s\n" % (type(e).__name__, e))
    return code or 0, out.getvalue(), err.getvalue()


def _targets(camunda_targets):
    want = set()
    for t in (camunda_targets or ("c8", "c7")):
        want.update(_ALIASES.get(str(t).lower(), ()))
    return want


def run(xml_dir, out_dir, *, camunda_targets=None, mask_emails=False, source_dir=None) -> dict:
    """Convert the integrations of a decoded export. ``xml_dir`` is the pipeline's ``<output>/xml`` folder.

    ``camunda_targets``: any of ``"c8"`` (8.10 and 8.9), ``"8.10"``, ``"8.9"``, ``"c7"`` (default: ``c8`` and ``c7``).
    ``source_dir``: the pipeline's ``source`` folder (default: ``source`` beside ``xml_dir``), used only for export metadata.
    Returns ``{"status": "ok"|"review"|"error"|"empty", "exit_code", "files", "summary", "issues"}``; it never raises for
    a rule-level problem.
    """
    xml_dir, out = Path(xml_dir), Path(out_dir)
    result = {"status": "error", "exit_code": EXIT["error"], "files": [], "summary": {}, "issues": []}
    issues, files = result["issues"], result["files"]

    def issue(severity, kind, where, reason):
        issues.append({"severity": severity, "kind": kind, "where": where, "reason": reason})

    if not xml_dir.is_dir():
        issue("error", "input", str(xml_dir), "the rule XML folder does not exist")
        return result
    rows = load_rows(xml_dir)
    if not rows:
        issue("error", "input", str(xml_dir), "no rule XML found (run the pipeline's xml stage first)")
        return result
    if source_dir is None and (xml_dir.parent / "source").is_dir():
        source_dir = xml_dir.parent / "source"
    want = _targets(camunda_targets)
    out.mkdir(parents=True, exist_ok=True)

    def write(rel, text):
        p = out / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8", newline="\n")
        files.append(rel.replace("\\", "/"))

    def collect(rel_dir):
        base = out / rel_dir
        if base.is_dir():
            for p in sorted(base.rglob("*")):
                if p.is_file():
                    files.append(p.relative_to(out).as_posix())

    # 1. decode the settings
    contents = read_contents(source_dir)
    scope, own = parser_integration.default_scope(xml_dir, rows)
    try:
        cats, report = parser_integration.run(xml_dir, scope, mask_emails, own=own, rows=rows, contents=contents)
    except Exception as e:  # noqa: BLE001
        issue("error", "parse", str(xml_dir), "%s: %s" % (type(e).__name__, e))
        return result
    for f in report["failures"]:
        issue("error", "decode", f.get("key") or f.get("file"), str(f.get("error")))
    for w in report["warnings"]:
        issue("warning", "decode", "parse-report.json", w)
    files.extend("parsed/" + f for f in parser_integration.write_outputs(str(out / "parsed"), cats, report, scope))
    totals = report["totals"]
    summary = {"records_decoded": totals["records_decoded"], "records_failed": totals["failed"],
               "selected_records": totals["selected_records"], "per_category": totals["per_category"], "mapped": {}}
    result["summary"] = summary
    specs = out / "parsed" / "specs"
    extract = str(out / "parsed" / "integration-extract.json")

    # 2. inventory and plan
    inventory = build_inventory(xml_dir, source_dir=str(source_dir) if source_dir else None, rows=rows, contents=contents)
    write("inventory.json", json.dumps(inventory, indent=2, ensure_ascii=False) + "\n")
    summary["inventory_instances"] = len(inventory["instances"])

    if totals["selected_records"] == 0:
        issue("info", "scope", str(xml_dir), "no job scheduler, connector, service or access rule in the application's rulesets")
        result.update(status="empty", exit_code=EXIT["empty"])
        write("run-summary.json", json.dumps(result, indent=2, ensure_ascii=False) + "\n")
        return result

    seen = {}

    def keep_lines(where, text):
        for line in text.splitlines():
            m = _LINE.match(line)
            if m and (m.group(1), m.group(2)) not in seen:
                seen[(m.group(1), m.group(2))] = None
                issue("warning", "unresolved" if m.group(1) == "unresolved" else m.group(1).replace(" ", "-"), where, m.group(2))

    def step(name, rel_dir, main, argv, where):
        code, _, err = _call(main, argv)
        if code != 0:
            issue("error", "step-failed", where, "%s exited %s: %s" % (name, code, err.strip()[-300:]))
        keep_lines(where, err)
        collect(rel_dir)
        return code

    # 3. connector, job scheduler and plan mapping
    if "c8-8.10" in want:
        step("map_connectors", "mapped/c8-8.10", _skill_module("pega-connector-to-camunda8", "map_connectors").main,
             [extract, "--out-dir", str(out / "mapped" / "c8-8.10"), "--camunda", "8.10"], "mapped/c8-8.10")
    if "c8-8.9" in want:
        step("map_connectors", "mapped/c8-8.9", _skill_module("pega-connector-to-camunda8", "map_connectors").main,
             [extract, "--out-dir", str(out / "mapped" / "c8-8.9"), "--camunda", "8.9"], "mapped/c8-8.9")
    if "c7" in want:
        step("c7_map_connectors", "mapped/c7", _skill_module("pega-connector-to-camunda7", "c7_map_connectors").main, [extract, "--out-dir", str(out / "mapped" / "c7")], "mapped/c7")
    if want & {"c8-8.10", "c8-8.9"}:
        step("jobsched_c8_map", "mapped/jobs-c8", _skill_module("pega-job-scheduler-to-camunda8", "jobsched_c8_map").main,
             [extract, "--out-dir", str(out / "mapped" / "jobs-c8")], "mapped/jobs-c8")
    for t in ("c8", "c7"):
        if (t == "c8" and want & {"c8-8.10", "c8-8.9"}) or (t == "c7" and "c7" in want):
            step("plan_camunda_migration", "plan/" + t, _skill_module("pega-integration-migration-camunda" + t[1], "plan_camunda_migration").main,
                 [str(out / "inventory.json"), "--out-dir", str(out / "plan" / t),
                  "--details", str(out / "parsed" / "details.json")], "plan/" + t)
    for fn in ("mapped/c8-8.10/connector-mapping.json", "mapped/c8-8.9/connector-mapping.json", "mapped/c7/c7-connector-mapping.json",
               "mapped/jobs-c8/jobscheduler-mapping.json"):
        p = out / fn
        if p.is_file():
            s = json.loads(p.read_text(encoding="utf-8")).get("summary", {})
            summary["mapped"][fn.split("/")[1]] = {"items": s.get("items", s.get("schedulers", 0)), "complete": s.get("complete", 0)}
            if s.get("complete", 0) < s.get("items", s.get("schedulers", 0)):
                issue("warning", "incomplete-mapping", fn, "%s of %s item(s) have unresolved fields; see the file's items[].unresolved" % (
                    s.get("items", s.get("schedulers", 0)) - s.get("complete", 0), s.get("items", s.get("schedulers", 0))))

    # 4. per-domain generators, straight from the parser's specs
    conv = out / "converted"
    conv.mkdir(exist_ok=True)
    for t in ("c8", "c7"):
        if not ((t == "c8" and want & {"c8-8.10", "c8-8.9"}) or (t == "c7" and "c7" in want)):
            continue
        v = t[1]  # the skill of the target holds its own converter: -camunda7 or -camunda8
        for name, mod, spec in (("connectors", _skill_module("pega-connector-to-camunda" + v, "connector_to_bpmn"), "connectors.json"),
                                ("services", _skill_module("pega-service-to-camunda" + v, "service_to_bpmn"), "services.json"),
                                ("access", _skill_module("pega-access-to-camunda" + v, "access_to_authorizations"), "access.json")):
            code, stdout, err = _call(mod.main, [str(specs / spec)])
            if code == 0 and stdout.strip():
                write("converted/%s-%s.json" % (name, t), stdout)
            else:
                issue("error", "step-failed", "converted/%s-%s.json" % (name, t), "%s exited %s: %s" % (name, code, err.strip()[-300:]))
    if want & {"c8-8.10", "c8-8.9"} and json.loads((specs / "schedulers.json").read_text(encoding="utf-8")):  # none: nothing to convert
        code, stdout, err = _call(_skill_module("pega-job-scheduler-to-camunda8", "schedule_to_camunda").main, ["--spec", str(specs / "schedulers.json")])
        if code == 0 and stdout.strip():
            write("converted/schedulers-c8.json", stdout)
        else:
            issue("error", "step-failed", "converted/schedulers-c8.json", "schedulers exited %s: %s" % (code, err.strip()[-300:]))

    files[:] = sorted(set(files))
    has_error = any(i["severity"] == "error" for i in issues)
    has_review = any(i["severity"] == "warning" for i in issues)
    status = "error" if has_error else "review" if has_review else "ok"
    result.update(status=status, exit_code=EXIT[status])
    (out / "run-summary.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    result["files"] = sorted(set(files) | {"run-summary.json"})
    return result
