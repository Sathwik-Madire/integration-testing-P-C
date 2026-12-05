#!/usr/bin/env python3
"""
convert_models.py -- Stage 2 deterministic pass: Camunda 7 BPMN/DMN -> Camunda 8.

    python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project projects/<slug> [--target 8.9]
                                   [--converter auto|official|builtin] [--check] [--force]

* auto (default): official Diagram Converter CLI when Java >= 21 is available (downloaded once, before
  the run, by .claude/skills/c7-data-migration/scripts/fetch_converter.py), otherwise the builtin converter. Both paths finish with the same post-processing
  and Camunda 8 analysis, so results are comparable.
* Writes projects/<slug>/resources/<processId>.bpmn and <decision>.dmn, migration/converter/findings.json,
  migration/converter/manifest.json, and merges element mappings, job types and findings into
  the bindings file.
* Refuses to overwrite a resources/ file that was edited after the last conversion unless --force.
* --check: analyze only, write nothing under resources/.

Exit 0 = converted (findings may still need work), 1 = error.
"""
from __future__ import annotations

import argparse
import copy
import json
import shutil
import sys
import tempfile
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

from c7c8 import official  # noqa: E402
from c7c8.datamig import ensure_migrator_listener  # noqa: E402
from c7c8.analyze_c8 import FLOW_NODES, analyze_bpmn  # noqa: E402
from c7c8.bpmn_convert import Converter, rewrite_namespaces, strip_conversion_annotations  # noqa: E402
from c7c8.common import (BPMN_SUFFIXES, DMN_SUFFIXES, NS, Findings, Project, iter_files, local_name,  # noqa: E402
                         normalize_target, now_iso, ns_of, q, read_json, sha256_file, write_json)
from c7c8.dmn_convert import DmnConverter, output_name  # noqa: E402

SEV_RANK = {"INFO": 0, "REVIEW": 1, "WARNING": 2, "TASK": 3, "BLOCKER": 4}
_PARSER = etree.XMLParser(remove_blank_text=True, resolve_entities=False, no_network=True, huge_tree=False)


def parse(path: Path):
    return etree.parse(str(path), _PARSER)


def serialize(tree, path: Path):
    etree.indent(tree, space="  ")
    path.parent.mkdir(parents=True, exist_ok=True)
    tree.write(str(path), xml_declaration=True, encoding="UTF-8", pretty_print=True)


def bpmn_output_name(tree, src: Path) -> str:
    executable = [p.get("id") for p in tree.getroot().iter(q("bpmn", "process")) if p.get("isExecutable") == "true"]
    if len(executable) == 1:
        return executable[0]
    stem = src.name
    for suf in BPMN_SUFFIXES:
        if stem.lower().endswith(suf):
            return stem[: -len(suf)]
    return src.stem


def model_files(project: Project) -> list[Path]:
    return [f for f in iter_files(project.snapshot)
            if f.name.lower().endswith(BPMN_SUFFIXES + DMN_SUFFIXES) and not f.name.startswith("converted-c8-")]


def _carry_field_injections(out_tree, src_by_id: dict, extra: list):
    """For each job-based element in the output tree, copy camunda:field from the C7 source
    into zeebe:ioMapping inputs when the official converter did not already produce them.
    Standard §5.3: camunda:field → zeebe:input target=<fieldName> source=<FEEL string literal>.
    """
    from c7c8 import juel as _juel
    C_NS = NS["camunda"]
    Z_NS = NS["zeebe"]
    JOB_ELEMENTS = {q("bpmn", t) for t in ("serviceTask", "sendTask", "businessRuleTask", "scriptTask", "manualTask")}

    def _feel_literal(value: str) -> str:
        """Return a FEEL expression: if value is JUEL translate it; otherwise wrap as a FEEL string literal."""
        if _juel.is_juel(value):
            res = _juel.translate(value)
            if res.feel is not None:
                return "=" + res.feel
            return None  # untranslatable; caller records open item
        return "=" + _juel._feel_string(value)

    for out_el in out_tree.getroot().iter():
        if not isinstance(out_el.tag, str):
            continue
        eid = out_el.get("id")
        if not eid:
            continue
        # Only apply to elements that become job-based (have zeebe:taskDefinition)
        out_ext = out_el.find(q("bpmn", "extensionElements"))
        if out_ext is None or out_ext.find(f"{{{Z_NS}}}taskDefinition") is None:
            continue
        src_el = src_by_id.get(eid)
        if src_el is None:
            continue
        src_ext = src_el.find(q("bpmn", "extensionElements"))
        if src_ext is None:
            continue
        fields = src_ext.findall(f"{{{C_NS}}}field")
        if not fields:
            continue
        # Build the existing ioMapping inputs so we don't duplicate
        io = out_ext.find(f"{{{Z_NS}}}ioMapping")
        existing_targets = set()
        if io is not None:
            existing_targets = {inp.get("target") for inp in io.findall(f"{{{Z_NS}}}input") if inp.get("target")}
        for fld in fields:
            name = fld.get("name")
            if not name or name in existing_targets:
                continue
            # Resolve value: attribute stringValue/expression, or child camunda:string/camunda:expression text
            value = fld.get("stringValue") or fld.get("expression")
            child = next((c for c in fld if isinstance(c.tag, str)), None)
            if child is not None:
                value = "".join(child.itertext()).strip()
            if not value:
                continue
            source = _feel_literal(value)
            if source is None:
                extra.append({"severity": "TASK", "category": "field-injection",
                              "message": f"field '{name}' on {eid}: value '{value}' cannot be translated to FEEL; set source manually",
                              "elementId": eid})
                continue
            if io is None:
                io = etree.SubElement(out_ext, f"{{{Z_NS}}}ioMapping")
            inp = etree.SubElement(io, f"{{{Z_NS}}}input")
            inp.set("source", source)
            inp.set("target", name)
            # Insert inputs before outputs
            outs = io.findall(f"{{{Z_NS}}}output")
            if outs:
                outs[0].addprevious(inp)
                io.remove(inp)  # addprevious moved it; remove the append
            existing_targets.add(name)
            extra.append({"severity": "REVIEW", "category": "field-injection",
                          "message": f"field injection '{name}' -> input variable '{name}' (worker reads it as a variable)",
                          "elementId": eid, "autoFix": True})


def finish_after_official(out_tree, src_tree, target: str, file: str) -> list[dict]:
    """Our rules on top of the official output (standard §5.7 call-activity scope, residue cleanup)."""
    extra = []
    src_by_id = {el.get("id"): el for el in src_tree.getroot().iter() if isinstance(el.tag, str) and el.get("id")}
    # --- field injection (standard §5.3): official converter drops camunda:field; carry each into zeebe:ioMapping input
    _carry_field_injections(out_tree, src_by_id, extra)
    for ca in out_tree.getroot().iter(q("bpmn", "callActivity")):
        src = src_by_id.get(ca.get("id"))
        ext = ca.find(q("bpmn", "extensionElements"))
        ce = ext.find(f"{{{NS['zeebe']}}}calledElement") if ext is not None else None
        if ce is None or src is None:
            continue
        sext = src.find(q("bpmn", "extensionElements"))
        ins = sext.findall(f"{{{NS['camunda']}}}in") if sext is not None else []
        outs = sext.findall(f"{{{NS['camunda']}}}out") if sext is not None else []
        if ce.get("propagateAllChildVariables") is None:
            ce.set("propagateAllChildVariables", "true" if any(o.get("variables") == "all" for o in outs) else "false")
        if ce.get("propagateAllParentVariables") is None:
            ce.set("propagateAllParentVariables", "true" if any(i.get("variables") == "all" for i in ins) else "false")
    # job-based script tasks: the script text lives in task headers; drop bpmn:script / scriptFormat
    for st in out_tree.getroot().iter(q("bpmn", "scriptTask")):
        ext = st.find(q("bpmn", "extensionElements"))
        if ext is not None and ext.find(f"{{{NS['zeebe']}}}taskDefinition") is not None:
            sc = st.find(q("bpmn", "script"))
            if sc is not None:
                hdrs = ext.find(f"{{{NS['zeebe']}}}taskHeaders")
                if hdrs is None or not any(h.get("key") in ("script", "c7Script") for h in hdrs):
                    hdrs = hdrs if hdrs is not None else etree.SubElement(ext, f"{{{NS['zeebe']}}}taskHeaders")
                    h = etree.SubElement(hdrs, f"{{{NS['zeebe']}}}header")
                    h.set("key", "c7Script")
                    h.set("value", "".join(sc.itertext()).strip())
                st.remove(sc)
            st.attrib.pop("scriptFormat", None)
    normalize_job_types(out_tree)
    # official CLI bug: literal URLs become '=https://...' (invalid FEEL) – quote them as FEEL strings
    import re as _re
    for io in out_tree.getroot().iter(f"{{{NS['zeebe']}}}input", f"{{{NS['zeebe']}}}output"):
        src = io.get("source") or ""
        if _re.fullmatch(r"=\s*[a-zA-Z][a-zA-Z0-9+.-]*://\S+", src):
            io.set("source", '="' + src[1:].strip().replace('"', '\\"') + '"')
    root = out_tree.getroot()
    root.set(f"{{{NS['modeler']}}}executionPlatform", "Camunda Cloud")
    root.set(f"{{{NS['modeler']}}}executionPlatformVersion", f"{target}.0")
    return extra


def normalize_job_types(tree):
    """Apply standard §3 job-type naming to whatever the official converter produced."""
    import re
    from c7c8.inventory import default_bean_name, job_type_for
    Z = NS["zeebe"]
    for el in tree.getroot().iter(f"{{{Z}}}taskDefinition", f"{{{Z}}}executionListener", f"{{{Z}}}taskListener"):
        jt = (el.get("type") or "").strip()
        owner = el
        while owner is not None and not owner.get("id"):
            owner = owner.getparent()
        new, header = jt, None
        if "${" in jt or "#{" in jt:
            derived, kind = job_type_for({"expression": jt}) if "(" in jt else job_type_for({"delegateExpression": jt})
            new, header = derived or jt, jt if "(" in jt else None
        elif re.fullmatch(r"[a-z][\w]*(\.[\w]+)+", jt) and jt.rsplit(".", 1)[-1][:1].isupper():
            new, header = default_bean_name(jt.rsplit(".", 1)[-1]), None
        elif jt == "script" and owner is not None:
            proc = owner
            while proc is not None and local_name(proc.tag) != "process":
                proc = proc.getparent()
            new = f"script-{proc.get('id') if proc is not None else 'p'}-{owner.get('id')}"
        elif "-" in jt and not jt.startswith("script-") and owner is not None and local_name(el.tag) == "taskDefinition":
            ext = owner.find(q("bpmn", "extensionElements"))
            hdrs = ext.find(f"{{{Z}}}taskHeaders") if ext is not None else None
            if hdrs is not None and any(h.get("key") in ("connectorId",) for h in hdrs):
                new = default_bean_name(re.sub(r"[^A-Za-z0-9]+", " ", jt).title().replace(" ", ""))
        if new != jt:
            el.set("type", new)
        if header and owner is not None and local_name(el.tag) == "taskDefinition":
            ext = owner.find(q("bpmn", "extensionElements"))
            hdrs = ext.find(f"{{{Z}}}taskHeaders")
            if hdrs is None:
                hdrs = etree.SubElement(ext, f"{{{Z}}}taskHeaders")
            if not any(h.get("key") == "c7Expression" for h in hdrs):
                h = etree.SubElement(hdrs, f"{{{Z}}}header")
                h.set("key", "c7Expression")
                h.set("value", header)


def build_mappings(src_tree, out_tree, findings: list[dict]) -> list[dict]:
    """One mapping per C7 flow node / conditional flow, status from the worst finding on it."""
    out_by_id = {el.get("id"): el for el in out_tree.getroot().iter() if isinstance(el.tag, str) and el.get("id")}
    worst: dict[tuple, int] = {}
    for f in findings:
        key = (f.get("processId"), f.get("elementId"))
        worst[key] = max(worst.get(key, 0), SEV_RANK[f["severity"]])
    mappings = []
    for proc in src_tree.getroot().iter(q("bpmn", "process")):
        pid = proc.get("id")
        for el in proc.iter():
            if not isinstance(el.tag, str) or ns_of(el.tag) != NS["bpmn"] or not el.get("id"):
                continue
            t = local_name(el.tag)
            if t not in FLOW_NODES and not (t == "sequenceFlow" and el.find(q("bpmn", "conditionExpression")) is not None):
                continue
            eid = el.get("id")
            out = out_by_id.get(eid)
            rank = max(worst.get((pid, eid), 0), worst.get((None, eid), 0))
            status = "removed" if out is None else {0: "converted", 1: "converted-review", 2: "manual", 3: "manual", 4: "blocked"}[rank]
            job_type = None
            if out is not None:
                td = out.find(f"{q('bpmn', 'extensionElements')}/{{{NS['zeebe']}}}taskDefinition")
                job_type = td.get("type") if td is not None else None
            mappings.append({"c7NodeId": f"el:{pid}/{eid}", "processId": pid, "elementId": eid, "c7Type": t,
                             "c8Type": local_name(out.tag) if out is not None else None, "status": status,
                             "jobType": job_type, "origin": "converter", "notes": ""})
    return mappings


def job_types_in(tree) -> list[dict]:
    out = []
    for el in tree.getroot().iter():
        if not isinstance(el.tag, str):
            continue
        ln = local_name(el.tag)
        if ns_of(el.tag) == NS["zeebe"] and ln in ("taskDefinition", "executionListener", "taskListener") and el.get("type"):
            owner = el
            while owner is not None and not owner.get("id"):
                owner = owner.getparent()
            out.append({"jobType": el.get("type"), "kind": ln, "elementId": owner.get("id") if owner is not None else None})
    return out


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser(description="Convert Camunda 7 BPMN/DMN to Camunda 8.")
    ap.add_argument("--project", required=True)
    ap.add_argument("--target")
    ap.add_argument("--converter", choices=["auto", "official", "builtin"], default="auto")
    ap.add_argument("--check", action="store_true", help="analyze only; do not write resources/")
    ap.add_argument("--force", action="store_true", help="overwrite resources/ files edited after the last conversion")
    ap.add_argument("--migrator-listener", action="store_true",
                    help="also write resources-data-migration/: copies of the BPMN with the `migrator` execution listener on every "
                         "process-level None Start Event (prerequisite of the runtime Data Migrator; deploy them only for the migration window, "
                         "then redeploy resources/). Ask in c7-intake whether data will be migrated.")
    ap.add_argument("--require-official", action="store_true",
                    help="fail instead of falling back to the builtin converter when the official one is unavailable")
    args = ap.parse_args()
    if args.require_official:
        args.converter = "official"

    project = Project(Path(args.project).resolve())
    inv = read_json(project.inventory, "inventory")
    bindings = read_json(project.bindings, "bindings")
    target = normalize_target(args.target or bindings["meta"].get("target") or inv["meta"].get("target"))
    connector_decisions = {r["c7Class"]: r for r in bindings.get("delegateDecisions", []) if isinstance(r, dict) and r.get("kind") == "connector-task"}
    files = model_files(project)
    if not files:
        print("No BPMN/DMN models found in the snapshot; nothing to convert.")
        return 0

    use_official = False
    if args.converter in ("auto", "official"):
        major = official.java_major()
        if major and major >= 21:
            use_official = True
        elif args.converter == "official":
            print(f"ERROR: the official converter needs Java 21+ (found {major}). Use --converter builtin.", file=sys.stderr)
            return 1
        else:
            print(f"INFO: Java 21+ not available (found {major}); using the builtin converter.")
    cli_version = official.converter_version(target)
    source_label = "official-converter" if use_official else "builtin-converter"
    fell_back = args.converter == "auto" and not use_official
    listener_report = {"added": [], "already": [], "no_none_start": []}
    variants: list = []

    manifest_path = project.converter_dir / "manifest.json"
    previous = read_json(manifest_path, "manifest") if manifest_path.is_file() else {"outputs": {}}
    findings = Findings(prefix="C")
    outputs: dict[str, dict] = {}
    official_skipped: list[str] = []
    raw_outputs: list[tuple[Path, Path, object, str, list[dict]]] = []  # (src, outPath, tree, kind, converter findings)

    with tempfile.TemporaryDirectory(prefix="orkest-migrate-") as tmp:
        work = Path(tmp)
        rel_of = {}
        for f in files:
            rel = f.relative_to(project.snapshot)
            dst = work / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, dst)
            rel_of[dst] = f
        official_results = []
        if use_official:
            try:
                jar = official.ensure_jar(cli_version)
            except OSError as e:
                if args.converter == "official":
                    print(f"ERROR: the official converter is not available: {e}", file=sys.stderr)
                    return 1
                print(f"WARN: the official converter is not available ({e}); falling back to builtin.")
                use_official, source_label, fell_back = False, "builtin-converter", True
        if use_official:
            # the converter's own --add-data-migration-execution-listener flag is NOT passed: the listener must stay out of resources/
            # (it would block every new instance); ensure_migrator_listener writes it into resources-data-migration/ only
            official_results, proc = official.run(jar, work, target, check=args.check)
            (project.converter_dir).mkdir(parents=True, exist_ok=True)
            (project.converter_dir / "official-cli.log").write_text(
                f"$ java -jar {jar.name} local . --platform-version={target}.0 --json -o\nexit={proc.returncode}\n"
                f"--- stdout ---\n{proc.stdout}\n--- stderr ---\n{proc.stderr}", encoding="utf-8")
            if proc.returncode != 0:
                # the official CLI exits 1 when ANY file fails (old DMN 1.1 files, non-BPMN XML, placeholders in ids), although it
                # still converts the rest: a batch is only lost when it wrote no analysis at all; files without output are skipped
                # and listed below (found on a 320-BPMN corpus), never silently accepted
                if not (work / "analysis-results.json").is_file():
                    print(f"ERROR: official converter exited {proc.returncode}; see {project.converter_dir / 'official-cli.log'}", file=sys.stderr)
                    return 1
                print(f"WARN: official converter exited {proc.returncode} for some files; continuing with the files it converted "
                      f"(see {project.converter_dir / 'official-cli.log'})")
            if (work / "analysis-results.json").is_file():
                shutil.copy2(work / "analysis-results.json", project.converter_dir / "official-analysis-results.json")

        for dst, src in rel_of.items():
            src_tree = parse(src)
            kind = "dmn" if src.name.lower().endswith(DMN_SUFFIXES) else "bpmn"
            label = src.relative_to(project.root).as_posix()
            conv_findings: list[dict] = []
            if use_official and kind == "dmn":
                # the builtin DMN converter is more complete (DMN 1.1/1.2 upgrade, JUEL entries, inputVariable)
                out_tree = parse(src)
                conv_findings = DmnConverter(out_tree, target, label).run().findings
            elif use_official:
                converted = dst.with_name("converted-c8-" + dst.name)
                if not converted.is_file():
                    if args.check:
                        out_tree = src_tree
                    else:
                        official_skipped.append(label)
                        continue
                else:
                    out_tree = parse(converted)
                    strip_conversion_annotations(out_tree)
                for r in official_results:
                    if r.get("filename") == dst.name:
                        cat = official.CATEGORY_MAP.get(r.get("messageId"), f"official-{r.get('messageId')}")
                        conv_findings.append({"severity": r["severity"], "category": cat, "message": r["message"],
                                              "processId": None, "elementId": r.get("elementId"), "file": label,
                                              "line": None, "autoFix": r["severity"] in ("INFO", "REVIEW"),
                                              "officialMessageId": r.get("messageId")})
                if kind == "bpmn":
                    finish_after_official(out_tree, src_tree, target, label)
                    rewrite_namespaces(out_tree)
            else:
                out_tree = parse(src)
                if kind == "bpmn":
                    conv = Converter(out_tree, target, label, connector_decisions).run()
                    rewrite_namespaces(out_tree)
                else:
                    conv = DmnConverter(out_tree, target, label).run()
                conv_findings = conv.findings
            if kind == "bpmn" and args.migrator_listener:
                variant = copy.deepcopy(out_tree)  # resources/ stays clean: a start-event listener job blocks EVERY new instance
                lr = ensure_migrator_listener(variant)
                for k in listener_report:
                    listener_report[k] += lr[k]
                variants.append((bpmn_output_name(out_tree, src) + ".bpmn", variant))
            name = (bpmn_output_name(out_tree, src) + ".bpmn") if kind == "bpmn" else (output_name(out_tree) + ".dmn")
            raw_outputs.append((src, project.resources / name, out_tree, kind, conv_findings))

    if official_skipped:
        print(f"WARNING: the official converter produced NO output for {len(official_skipped)} file(s); they are NOT converted "
              f"(listed in migration/converter/official-skipped.json; convert them by hand or with --converter builtin).")
        project.converter_dir.mkdir(parents=True, exist_ok=True)
        (project.converter_dir / "official-skipped.json").write_text(json.dumps(official_skipped, indent=2), encoding="utf-8")

    # ---- duplicate output names
    seen = {}
    for src, out_path, *_ in raw_outputs:
        if out_path.name in seen:
            print(f"ERROR: {seen[out_path.name]} and {src} both convert to resources/{out_path.name}", file=sys.stderr)
            return 1
        seen[out_path.name] = src

    # ---- analysis + findings
    all_mappings, job_types = [], []
    if source_label == "builtin-converter":
        findings.add("WARNING", "converter-builtin",
                     "converted with the BUILTIN converter, not the official Camunda Diagram Converter; its output was never "
                     "compared with the official one. Fetch the official converter (fetch_converter.py --confirm-download) and "
                     "re-run for an authoritative result" + (" (fell back: official converter unavailable)" if fell_back else ""),
                     target=target, source=source_label)
    for pid in listener_report["no_none_start"]:
        findings.add("WARNING", "data-migration-start-event",
                     f"process '{pid}' has no process-level None Start Event: the runtime Data Migrator cannot migrate its "
                     "instances until a (temporary) None Start Event with the `migrator` listener is added", target=target,
                     source=source_label, process_id=pid)
    pid_by_element = {}
    for src, out_path, out_tree, kind, conv_findings in raw_outputs:
        label = src.relative_to(project.root).as_posix()
        for proc in out_tree.getroot().iter(q("bpmn", "process")):
            for el in proc.iter():
                if isinstance(el.tag, str) and el.get("id"):
                    pid_by_element[(label, el.get("id"))] = proc.get("id")
        for f in conv_findings:
            if not f.get("processId"):
                f["processId"] = pid_by_element.get((label, f.get("elementId")))
            findings.add(f["severity"], f["category"], f["message"], node_id=(f"el:{f['processId']}/{f['elementId']}"
                         if f.get("processId") and f.get("elementId") else (f"dmn:{f['elementId']}" if kind == "dmn" and f.get("elementId") else None)),
                         file=f["file"], line=f.get("line"), auto_fix=f.get("autoFix", False), target=target,
                         source=source_label, element_id=f.get("elementId"), process_id=f.get("processId"))
        if kind == "bpmn":
            covered = {(f.get("elementId"), f["category"]) for f in findings.items if SEV_RANK[f["severity"]] >= 2}
            for issue in analyze_bpmn(out_tree, target, out_path.relative_to(project.root).as_posix()):
                if (issue["elementId"], issue["category"]) in covered:
                    continue
                sev = "TASK" if issue["level"] == "ERROR" else "WARNING"
                findings.add(sev, issue["category"], f"[{issue['code']}] {issue['message']}",
                             node_id=f"el:{issue['processId']}/{issue['elementId']}" if issue["processId"] else None,
                             file=issue["file"], line=issue["line"], target=target, source=source_label,
                             element_id=issue["elementId"], process_id=issue["processId"])
            all_mappings += build_mappings(parse(src), out_tree, [f for f in findings.items if f["file"] in (label, out_path.relative_to(project.root).as_posix())])
            job_types += job_types_in(out_tree)

    # ---- write outputs
    if not args.check:
        for src, out_path, out_tree, kind, _ in raw_outputs:
            rel = out_path.relative_to(project.root).as_posix()
            prev = previous["outputs"].get(rel)
            if out_path.is_file() and prev and sha256_file(out_path) != prev.get("sha256") and not args.force:
                print(f"ERROR: {rel} was edited after the last conversion; re-run with --force to overwrite "
                      "(Stage 2 fixes would be lost).", file=sys.stderr)
                return 1
        current = {p.relative_to(project.root).as_posix() for _, p, *_ in raw_outputs}
        for rel, prev in previous["outputs"].items():
            old = project.root / rel
            if rel not in current and old.is_file() and sha256_file(old) == prev.get("sha256"):
                old.unlink()  # an output of an earlier conversion that is no longer produced
        for src, out_path, out_tree, kind, _ in raw_outputs:
            serialize(out_tree, out_path)
            outputs[out_path.relative_to(project.root).as_posix()] = {
                "source": src.relative_to(project.root).as_posix(), "kind": kind, "sha256": sha256_file(out_path)}
        for vname, vtree in variants:
            serialize(vtree, project.root / "resources-data-migration" / vname)
        write_json(manifest_path, {"convertedAt": now_iso(), "target": target, "converter": source_label,
                                   "officialCliVersion": cli_version if source_label == "official-converter" else None,
                                   "outputs": outputs})
    write_json(project.converter_dir / ("findings-check.json" if args.check else "findings.json"),
               {"generatedAt": now_iso(), "target": target, "converter": source_label, "findings": findings.items})

    if not args.check:
        merge_bindings(project, bindings, inv, findings.items, all_mappings, job_types, raw_outputs, target)
        bindings["converter"] = {"used": source_label, "officialCliVersion": cli_version if source_label == "official-converter" else None,
                                 "fellBackFromAuto": fell_back, "at": now_iso()}
        if args.migrator_listener:
            bindings["dataMigration"] = {**bindings.get("dataMigration", {}), "listenerRequested": True, **{
                "listenerAddedTo": sorted(set(listener_report["added"] + listener_report["already"])),
                "noNoneStartEvent": sorted(set(listener_report["no_none_start"]))}}
        if fell_back and not any(o.get("id") == "OI-converter" for o in bindings.get("openItems", [])):
            bindings.setdefault("openItems", []).append({
                "id": "OI-converter", "callSite": ".claude/skills/c7-bpmn-conversion/scripts/convert_models.py",
                "question": "The official Diagram Converter was not available, so the builtin converter ran. Fetch the official "
                            "one and re-run Stage 2, or accept the builtin output (record accepted-risk).", "status": "open"})
        write_json(project.bindings, bindings)

    by_sev = {}
    for f in findings.items:
        by_sev[f["severity"]] = by_sev.get(f["severity"], 0) + 1
    print(f"{'Analyzed' if args.check else 'Converted'} {len(raw_outputs)} model(s) with the {source_label} "
          f"(target {target}{', CLI ' + cli_version if source_label == 'official-converter' else ''}).")
    for src, out_path, *_ in raw_outputs:
        print(f"  {src.relative_to(project.root).as_posix()} -> {out_path.relative_to(project.root).as_posix()}")
    print(f"  findings: {by_sev}")
    print(f"  job types: {sorted({j['jobType'] for j in job_types})}")
    blockers = [f for f in findings.items if f["severity"] in ("BLOCKER", "TASK")]
    if blockers:
        print(f"  {len(blockers)} TASK/BLOCKER finding(s) need resolution in Stage 2: "
              f"python .claude/skills/c7-assessment/scripts/migration_query.py --inventory {project.inventory} --bindings {project.bindings} unresolved")
    return 0


def merge_bindings(project, bindings, inv, findings, mappings, job_types, raw_outputs, target):
    bindings["meta"]["target"] = target
    bindings["meta"]["lastModified"] = now_iso()
    keep = {m["c7NodeId"]: m for m in bindings.get("elementMappings", []) if m.get("origin") == "claude"}
    bindings["elementMappings"] = [keep.get(m["c7NodeId"], m) for m in mappings] + \
        [m for k, m in keep.items() if k not in {x["c7NodeId"] for x in mappings}]
    existing = {j["jobType"]: j for j in bindings.get("jobTypeBindings", [])}
    impl_by_element = {n.get("elementId"): n for n in inv["nodes"] if n["type"] == "element"}
    for j in job_types:
        if j["jobType"] in existing:
            continue
        el = impl_by_element.get(j["elementId"], {})
        kind = {"executionListener": "listener", "taskListener": "listener"}.get(j["kind"])
        if j["jobType"].startswith("script-"):
            kind = "script"
        existing[j["jobType"]] = {"jobType": j["jobType"], "c7Implementation": kind or el.get("implementation") or "unknown",
                                  "c7Reference": el.get("implementationRef"), "elements": [j["elementId"]],
                                  "workerClass": None, "workerMethod": None, "status": "planned"}
    for j in job_types:
        b = existing[j["jobType"]]
        b.setdefault("elements", [])
        if j["elementId"] not in b["elements"]:
            b["elements"].append(j["elementId"])
    bindings["jobTypeBindings"] = sorted(existing.values(), key=lambda x: x["jobType"])
    decisions = {d.get("decisionId"): d for d in bindings.get("decisionBindings", [])}
    for src, out_path, out_tree, kind, _ in raw_outputs:
        if kind != "dmn":
            continue
        for dec in out_tree.getroot().iter("{https://www.omg.org/spec/DMN/20191111/MODEL/}decision"):
            decisions.setdefault(dec.get("id"), {"decisionId": dec.get("id"),
                                                 "file": out_path.relative_to(project.root).as_posix(), "status": "converted"})
    bindings["decisionBindings"] = list(decisions.values())
    # inventory findings about models are superseded by the converter's findings for the same element
    conv_keys = {(f.get("elementId"), f["category"]) for f in findings}
    conv_elements = {f.get("elementId") for f in findings}
    resolved = {r["findingId"] for r in bindings.get("findingResolutions", [])}
    model_categories = {"juel-method-call", "juel-execution-access", "job-type-derived", "job-type-collision", "script-to-worker",
                        "script-feel", "execution-listener", "execution-listener-unsupported", "task-listener", "field-injection",
                        "input-output-complex", "multi-instance", "loop-cardinality", "timer", "timer-unsupported",
                        "conditional-flow", "conditional-event", "error-code-variable", "dmn-namespace", "dmn-expression-language",
                        "dmn-input-variable", "dmn-type", "decision-result-mapping", "attribute-removed", "call-activity-mapping",
                        "user-task", "connector", "initiator", "message-correlation", "call-activity-unsupported"}
    for f in inv["findings"]:
        if f["id"] in resolved or f["category"] not in model_categories:
            continue
        if (f.get("elementId"), f["category"]) in conv_keys or (f.get("elementId") in conv_elements and f["severity"] in ("INFO", "REVIEW")) \
                or f["severity"] == "INFO":
            match = next((c["id"] for c in findings if c.get("elementId") == f.get("elementId") and c["category"] == f["category"]), None)
            bindings.setdefault("findingResolutions", []).append({
                "findingId": f["id"], "verdict": "superseded",
                "resolution": f"tracked by converter finding {match}" if match else "handled by the deterministic conversion",
                "resolvedBy": "convert_models.py", "at": now_iso()})


if __name__ == "__main__":
    sys.exit(main())
