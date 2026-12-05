"""
graph_check.py  --  Stage 8: 10-direction bidirectional traceability validator (schema v1.2)

Usage:
    python .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py \
      --req-graph  projects/<slug>/requirements/<slug>-req-graph.json \
      --bindings   projects/<slug>/requirements/<slug>-design-bindings.json \
      --project    <slug>

Checks:
  [1]  STALENESS CHECK         — SHA-256 re-hash of every source file
  [2]  STEP COVERAGE           — Graph steps -> BPMN elements
  [3]  CONNECTOR COVERAGE      — connectorBindings -> BPMN (exact template metadata)
  [3c] CONNECTOR STEPS         — a connector step has its job type and template icon; no bare service task holds a connector job type
  [3e] CONNECTOR VERSIONS      — every element template used declares that it works with the project's Camunda version
  [3d] CONNECTOR SECRETS       — every {{secrets.NAME}} in the BPMN is declared in <slug>-required-env.json
  [4]  WORKER COVERAGE         — workerBindings -> BPMN + backend source
  [5]  REVERSE BPMN CHECK      — BPMN -> bindings completeness
  [6]  DMN COVERAGE            — decisionBindings -> .dmn files
  [7]  FORM COVERAGE           — .form files <-> bpmn:userTask formIds
  [8]  TEST COVERAGE           — testScenarios coveredSequenceFlowIds + endEvents
  [9]  GOVERNANCE RULES (50)   — the 50 rules recomputed from the BPMN for every process, compared with <slug>-governance-report.json (written by governance_audit.py); zero Critical/High
  [9b] LLM FALLBACK            — one agent sub-process per provider, FAILED_MODEL_CALL boundaries, distinct secrets, alert + wait loop, never an end event
  [9c] AGENT TEMPLATE          — the AI Agent host/template generation must be the one the project's Camunda version uses (agentTemplate in camunda-versions.json)
  [9d] AGENT TOOLS             — an AI Agent sub-process needs at least two tools (activities with no incoming flow); one tool or none is an AI Agent task
  [10] OPEN QUESTIONS          — blocking open questions = ERROR; informational = WARNING

Output:
    projects/<slug>/<slug>-graph-check-report.jsonl

Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
import argparse, json, re, subprocess, sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

import graph_common as gc  # noqa: E402
import connector_options as co  # noqa: E402
import project_paths as pp  # noqa: E402
import pega_coverage_check as pega_check  # noqa: E402
import required_env as renv  # noqa: E402
from xml.etree import ElementTree as ET

sys.path.insert(0, str(_SKILLS / "camunda-forms" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))
import governance_lint as gov  # noqa: E402  (runs the bpmnlint plugin that holds the 50 governance rules)

# The 50 rules defined in .claude/skills/camunda-agentic-ai-governance/references/governance-rules.md
# (10 Agentic AI + 5 Advanced Architecture + 5 Operational Integrity + 5 Architectural Standards
#  + 3 Clean Modeling + 2 AI & Agentic + 9 Architecture + 9 Operational Resilience + 2 Provider Fallback = 50), assigned
# GOV-001..GOV-050 in that fixed document order — the same convention governance reports already use.
GOVERNANCE_RULE_IDS = {f"GOV-{i:03d}" for i in range(1, 51)}

# BPMN namespace map
NS = {
    "bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL",
    "zeebe": "http://camunda.org/schema/zeebe/1.0",
    "camunda": "http://camunda.org/schema/1.0/bpmn",
}
# Register namespaces so ET serialises them back correctly
for prefix, uri in NS.items():
    ET.register_namespace(prefix, uri)


# ------------------------------------------------------------------ helpers


def _find_bpmn(project: str) -> list[Path]:
    base = Path(project) / pp.RESOURCES_DIR
    return list(base.rglob("*.bpmn")) if base.exists() else []

def _find_dmn(project: str) -> list[Path]:
    base = Path(project) / pp.RESOURCES_DIR
    return list(base.rglob("*.dmn")) if base.exists() else []

def _find_forms(project: str) -> list[Path]:
    base = Path(project) / pp.RESOURCES_DIR
    files = list(base.rglob("*.form")) if base.exists() else []
    return list(set(files))

def _find_java(project: str) -> list[Path]:
    base = Path(project)
    return list(base.rglob("*.java")) if base.exists() else []

def _parse_bpmn(bpmn_files: list[Path]) -> dict:
    """Return dict of elementId -> element tag (local name)."""
    elements: dict[str, str] = {}
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf))
            for elem in tree.iter():
                eid = elem.get("id")
                if eid:
                    tag = elem.tag.split("}")[-1] if "}" in elem.tag else elem.tag
                    elements[eid] = tag
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return elements

def _bpmn_service_tasks(bpmn_files: list[Path]) -> list[dict]:
    """Return list of {id, modelerTemplate, taskDefType, modelerTemplateVersion}."""
    tasks = []
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf))
            root = tree.getroot()
            for st in root.iter(f"{{{NS['bpmn']}}}serviceTask"):
                eid = st.get("id")
                modeler_tmpl = st.get(f"{{{NS['zeebe']}}}modelerTemplate") or st.get("zeebe:modelerTemplate")
                task_type = None
                for td in st.iter(f"{{{NS['zeebe']}}}taskDefinition"):
                    task_type = td.get("type")
                icon = st.get(f"{{{NS['zeebe']}}}modelerTemplateIcon") or st.get("zeebe:modelerTemplateIcon")
                tmpl_ver_str = st.get(f"{{{NS['zeebe']}}}modelerTemplateVersion") or st.get("zeebe:modelerTemplateVersion")
                tmpl_ver = int(tmpl_ver_str) if tmpl_ver_str and tmpl_ver_str.isdigit() else tmpl_ver_str
                tasks.append({"id": eid, "modelerTemplate": modeler_tmpl, "taskDefType": task_type, "modelerTemplateVersion": tmpl_ver, "modelerTemplateIcon": icon})
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return tasks

def _bpmn_connector_elements(bpmn_files: list[Path]) -> list[dict]:
    """Service tasks plus the events and receive tasks that carry a connector template (an inbound connector sits on a
    start, intermediate catch or boundary event, or a receive task). Same shape as _bpmn_service_tasks."""
    found = list(_bpmn_service_tasks(bpmn_files))
    for bf in bpmn_files:
        try:
            root = ET.parse(str(bf)).getroot()
        except ET.ParseError:
            continue
        for tag in ("startEvent", "intermediateCatchEvent", "boundaryEvent", "receiveTask"):
            for el in root.iter(f"{{{NS['bpmn']}}}{tag}"):
                tmpl = el.get(f"{{{NS['zeebe']}}}modelerTemplate")
                if not tmpl:
                    continue
                ver = el.get(f"{{{NS['zeebe']}}}modelerTemplateVersion")
                found.append({"id": el.get("id"), "modelerTemplate": tmpl, "taskDefType": None,
                              "modelerTemplateVersion": int(ver) if ver and ver.isdigit() else ver,
                              "modelerTemplateIcon": el.get(f"{{{NS['zeebe']}}}modelerTemplateIcon")})
    return found


def _bpmn_start_event_form_ids(bpmn_files: list[Path]) -> list[str]:
    """Form ids of start events (a form that starts a case); the user-task list does not see them."""
    ids = []
    for bf in bpmn_files:
        try:
            root = ET.parse(str(bf)).getroot()
        except ET.ParseError:
            continue
        for se in root.iter(f"{{{NS['bpmn']}}}startEvent"):
            for fd in se.iter(f"{{{NS['zeebe']}}}formDefinition"):
                if fd.get("formId"):
                    ids.append(fd.get("formId"))
    return ids


def _bpmn_business_rule_tasks(bpmn_files: list[Path]) -> list[dict]:
    """Return list of {id, calledDecision}."""
    tasks = []
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf))
            root = tree.getroot()
            for brt in root.iter(f"{{{NS['bpmn']}}}businessRuleTask"):
                called = brt.get(f"{{{NS['zeebe']}}}calledDecision") or brt.get("zeebe:calledDecision")
                tasks.append({"id": brt.get("id"), "calledDecision": called})
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return tasks

def _bpmn_user_tasks(bpmn_files: list[Path]) -> list[dict]:
    """Return list of {id, formId}."""
    tasks = []
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf))
            root = tree.getroot()
            for ut in root.iter(f"{{{NS['bpmn']}}}userTask"):
                form_id = ut.get(f"{{{NS['zeebe']}}}formKey") or ut.get("zeebe:formKey") or ut.get("camunda:formKey")
                if not form_id:
                    for fd in ut.iter():
                        if fd.tag.endswith("formDefinition"):
                            form_id = fd.get("formId") or fd.get(f"{{{NS['zeebe']}}}formId") or fd.get("zeebe:formId")
                tasks.append({"id": ut.get("id"), "formId": form_id})
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return tasks

def _bpmn_end_events(bpmn_files: list[Path]) -> list[str]:
    ids = []
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf)); root = tree.getroot()
            for ee in root.iter(f"{{{NS['bpmn']}}}endEvent"):
                if ee.get("id"): ids.append(ee.get("id"))
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return ids

def _bpmn_sequence_flows(bpmn_files: list[Path]) -> list[str]:
    ids = []
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf)); root = tree.getroot()
            for sf in root.iter(f"{{{NS['bpmn']}}}sequenceFlow"):
                if sf.get("id"): ids.append(sf.get("id"))
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return ids

def _bpmn_exclusive_gateways(bpmn_files: list[Path]) -> list[dict]:
    """Return list of {id, outgoingFlows: [flowId, ...]}."""
    gateways = []
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf)); root = tree.getroot()
            sequence_flows = list(root.iter(f"{{{NS['bpmn']}}}sequenceFlow"))
            for gw in root.iter(f"{{{NS['bpmn']}}}exclusiveGateway"):
                gid = gw.get("id")
                outgoing_ids = [o.text.strip() for o in gw.iter(f"{{{NS['bpmn']}}}outgoing") if o.text]
                outgoing_flows = list(outgoing_ids)
                for sf in sequence_flows:
                    if sf.get("sourceRef") == gid and sf.get("id") not in outgoing_flows:
                        outgoing_flows.append(sf.get("id"))
                gateways.append({"id": gid, "outgoingFlows": outgoing_flows})
        except ET.ParseError as e:
            print(f"  WARN: Cannot parse BPMN {bf}: {e}")
    return gateways

def _find_job_worker_types(java_files: list[Path]) -> list[str]:
    types = []
    pattern = re.compile(r'@JobWorker\s*\(\s*type\s*=\s*"([^"]+)"')
    for jf in java_files:
        try:
            text = jf.read_text(encoding="utf-8", errors="replace")
            types.extend(pattern.findall(text))
        except Exception:
            pass
    return types

def _dmn_decision_id(dmn_file: Path) -> str | None:
    try:
        tree = ET.parse(str(dmn_file))
        for elem in tree.iter():
            if elem.tag.endswith("decision"): return elem.get("id")
    except ET.ParseError: pass
    return None

def _dmn_variables(dmn_file: Path) -> tuple[set[str], set[str]]:
    """Parse a DMN decision table's actual input/output variable names.
    Input variable name = the FEEL text inside <input><inputExpression><text>.
    Output variable name = the <output name="..."> attribute (the DMN spec's
    binding for what gets written back into process variables)."""
    inputs: set[str] = set(); outputs: set[str] = set()
    try:
        tree = ET.parse(str(dmn_file))
    except ET.ParseError:
        return inputs, outputs
    for elem in tree.iter():
        tag = elem.tag.split("}")[-1]
        if tag == "input":
            for child in elem:
                if child.tag.split("}")[-1] == "inputExpression":
                    for grandchild in child:
                        if grandchild.tag.split("}")[-1] == "text" and grandchild.text:
                            inputs.add(grandchild.text.strip())
        elif tag == "output":
            name = elem.get("name")
            if name: outputs.add(name.strip())
    return inputs, outputs


# ------------------------------------------------------------------ issue tracking
class Report:
    def __init__(self, slug: str):
        self.slug = slug; self.errors: list[dict] = []; self.warnings: list[dict] = []
        self.phase = gc.PHASE_CODE
        self.ledger = gc.Ledger()
    def error(self, check: str, msg: str, detail: str = ""):
        self.errors.append({"level":"ERROR","check":check,"message":msg,"detail":detail,"phase":self.phase})
        print(f"  ERROR [{check}] {msg}" + (f" | {detail}" if detail else ""))
    def warn(self, check: str, msg: str, detail: str = ""):
        self.warnings.append({"level":"WARNING","check":check,"message":msg,"detail":detail,"phase":self.phase})
        print(f"  WARN  [{check}] {msg}" + (f" | {detail}" if detail else ""))
    def ok(self, check: str, msg: str):
        print(f"  OK    [{check}] {msg}")
    def summary(self):
        print(f"\n{'='*60}")
        print(f"ERRORS   : {len(self.errors)}")
        print(f"WARNINGS : {len(self.warnings)}")
        if self.errors:
            print("\nAll errors:")
            for e in self.errors:
                print(f"  [{e['check']}] {e['message']}")
        self.ledger.print_summary()
        return 1 if self.errors else 0
    def write_report(self, project: str, phases=(gc.PHASE_CODE,)):
        """The code phase (or the complete check) goes to `<slug>-graph-check-report.jsonl` (the Code row), the tests phase to
        `<slug>-graph-check-tests-report.jsonl`. A run that rewrites the code report removes an older tests report: it described code that has changed."""
        out_path = Path(project) / gc.report_name(self.slug)
        if gc.PHASE_CODE in phases:
            (Path(project) / gc.tests_report_name(self.slug)).unlink(missing_ok=True)
            gc.checks_sidecar(Path(project) / gc.tests_report_name(self.slug)).unlink(missing_ok=True)
        for phase, name in ((gc.PHASE_CODE, gc.report_name(self.slug)), (gc.PHASE_TESTS, gc.tests_report_name(self.slug))):
            if phase not in phases:
                continue
            out_path = Path(project) / name
            rows = [e for e in self.errors + self.warnings if e.get("phase", gc.PHASE_CODE) == phase]
            out_path.parent.mkdir(parents=True, exist_ok=True)
            with open(out_path, "w", encoding="utf-8") as f:
                for e in rows:
                    f.write(json.dumps({k: v for k, v in e.items() if k != "phase"}) + "\n")
            gc.checks_sidecar(out_path).write_text(json.dumps(self.ledger.record("graph_check", phase), indent=2) + "\n", encoding="utf-8")
            print(f"\nReport: {out_path} (checks that ran and were skipped: {gc.checks_sidecar(out_path).name})")
        return out_path


# ------------------------------------------------------------------ Check 1: Staleness
def check_1_staleness(graph: dict, report: Report):
    print("[1] STALENESS CHECK")
    for src in graph.get("meta", {}).get("sources", []):
        file_path = Path(src.get("file", ""))
        stored_sha = src.get("sha256", "")
        if not file_path.exists():
            report.error("1", f"Source file missing: {file_path}")
            continue
        actual_sha = gc.source_sha256(file_path)
        if actual_sha != stored_sha:
            report.error("1", f"Source file hash changed: {file_path}", f"stored={stored_sha[:12]}... actual={actual_sha[:12]}...")
        else:
            report.ok("1", f"{file_path}: hash OK")


# ------------------------------------------------------------------ Check 2: Step coverage
def check_2_step_coverage(graph: dict, bindings: dict, bpmn_elements: dict, report: Report):
    print("\n[2] STEP COVERAGE (Graph -> BPMN)")
    step_ids = {n["id"] for n in graph.get("nodes", []) if n.get("type") == "step"}
    bound_map = {b["stepNodeId"]: b for b in bindings.get("stepBindings", [])}
    for sid in step_ids:
        if sid not in bound_map:
            report.error("2", f"Step node {sid} has no stepBindings entry (fully missing)")
            continue
        binding = bound_map[sid]
        if binding.get("status") == "bound":
            for eid in binding.get("bpmnElementIds",[]):
                if eid not in bpmn_elements:
                    report.error("2",f"BPMN element {eid} (step {sid}) not found in BPMN XML")
                else:
                    report.ok("2",f"{sid} -> {eid}")
        elif binding.get("status") == "pending-user-input":
            report.warn("2",f"Step {sid} is pending-user-input (no BPMN element)", binding.get("notes",""))
            # Assert linked unresolved open question
            q_nodes = [n for n in graph.get("nodes",[]) if n.get("type")=="open-question" and n.get("resolutionStatus")=="unresolved"]
            if not q_nodes:
                report.warn("2",f"Step {sid} is pending-user-input but no unresolved open-question node exists")


# ------------------------------------------------------------------ Check 3: Connector coverage
def check_3_connector_coverage(bindings: dict, bpmn_files: list[Path], report: Report):
    print("\n[3] CONNECTOR COVERAGE (connectorBindings -> BPMN exact metadata)")
    service_tasks = _bpmn_connector_elements(bpmn_files)
    st_by_id = {t["id"]: t for t in service_tasks}
    for binding in bindings.get("connectorBindings",[]):
        eid = binding.get("bpmnElementId",""); template_id = binding.get("templateId","")
        elem_ver = binding.get("modelerTemplateVersion")
        if eid not in st_by_id:
            report.error("3",f"BPMN element {eid} not found for connector {binding.get('connectorNodeId','')}"); continue
        st = st_by_id[eid]
        if st.get("modelerTemplate") != template_id:
            report.error("3",f"zeebe:modelerTemplate mismatch for {eid}",f"expected={template_id} actual={st.get('modelerTemplate')}")
        else:
            report.ok("3",f"{eid}: templateId OK")
        if elem_ver is not None and st.get("modelerTemplateVersion") != elem_ver:
            report.error("3",f"zeebe:modelerTemplateVersion mismatch for {eid}",f"expected={elem_ver} actual={st.get('modelerTemplateVersion')}")
        else:
            report.ok("3",f"{eid}: modelerTemplateVersion OK")


# ------------------------------------------------------------------ Check 3b: the person's connector choices
USER_CHOICE_SOURCES = ("orkest", "hub", "builtin", "marketplace")


def _builtin_candidates(library: Path) -> dict[str, list[int]] | None:
    """The built-in connectors Studio listed for the project (template id -> versions that work), or None when Studio listed none."""
    try:
        listed = json.loads((library / "_candidates.json").read_text(encoding="utf-8")).get("builtin")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(listed, list) or not listed:
        return None
    return {e["templateId"]: [v for v in e.get("versions", []) if isinstance(v, int)] for e in listed if isinstance(e, dict) and isinstance(e.get("templateId"), str)}


def check_3c_connector_steps(bindings: dict, bpmn_files: list[Path], report: Report):
    """A connector step must be drawn as that connector: it carries a job type and the element template's icon (zeebe:modelerTemplateIcon, which Studio and
    the Modeler draw), and no service task may hold a connector job type (io.camunda:..., the AI Agent's) without its zeebe:modelerTemplate."""
    print("\n[3c] CONNECTOR STEPS DRAWN AS CONNECTORS (template, job type, icon)")
    tasks = {t["id"]: t for t in _bpmn_service_tasks(bpmn_files)}
    for b in bindings.get("connectorBindings", []):
        t = tasks.get(b.get("bpmnElementId", ""))
        if t is None:
            continue  # [3] reports a missing element
        if not t.get("taskDefType"):
            report.error("3c", f"{t['id']}: a connector step needs its zeebe:taskDefinition type from the template {b.get('templateId')}")
        if not t.get("modelerTemplateIcon"):
            report.warn("3c", f"{t['id']}: no zeebe:modelerTemplateIcon, so the connector shows no icon; apply the template with c8ctl element-template apply (it writes the icon)")
    prefixes = co.connector_task_prefixes("camunda8")
    for t in tasks.values():
        if t.get("taskDefType") and t["taskDefType"].startswith(prefixes) and not t.get("modelerTemplate"):
            report.error("3c", f"{t['id']}: job type {t['taskDefType']} belongs to a connector but the task has no zeebe:modelerTemplate; apply the element template instead of typing the job type by hand")
    if not any(e["check"] == "3c" for e in report.errors):
        report.ok("3c", "connector steps carry their template and job type")


# ------------------------------------------------------------------ Check 3e: connectors fit the project's Camunda version
def check_3e_connector_versions(project: str, slug: str, bindings: dict, bpmn_files: list[Path], report: Report, library_dir: Path | None = None):
    """Every element template the model or the bindings use must declare that it works with the project's Camunda version (engines.camunda)."""
    print("\n[3e] CONNECTOR VERSIONS (every connector works with the project's Camunda version)")
    try:
        camunda = json.loads((Path(project) / pp.STATE_DIR / "generation-state.json").read_text(encoding="utf-8")).get("engineVersion")
    except (OSError, ValueError, AttributeError):
        camunda = None
    if not camunda:
        report.ledger.skip("3e", "connectors fit the Camunda version", "the project's Camunda version is not in its generation state"); return
    used = []
    for bf in bpmn_files:
        try:
            root = ET.parse(str(bf)).getroot()
        except ET.ParseError:
            continue  # [2] and the lint report an unreadable model
        for e in root.iter():
            template = e.get(f"{{{NS['zeebe']}}}modelerTemplate")
            if template:
                used.append((f"{bf.name}: {e.get('id')}", template, e.get(f"{{{NS['zeebe']}}}modelerTemplateVersion")))
    for b in bindings.get("connectorBindings", []):
        version = b.get("modelerTemplateVersion") or b.get("templateVersion")
        if b.get("templateId") and version is not None:
            used.append((f"connectorBindings {b.get('connectorNodeId') or b.get('bpmnElementId')}", b["templateId"], version))
    library = library_dir if library_dir is not None else gc.BRD_DIR / slug / "organization" / "connectors"
    errors, warnings = co.connector_version_findings(Path(project).resolve(), used, camunda, library)
    for msg in errors:
        report.error("3e", msg)
    for msg in warnings:
        report.warn("3e", msg)
    if not errors:
        report.ok("3e", f"{len(used)} connector template use(s), none for another Camunda version than {camunda}" if used else f"No connector template (Camunda {camunda})")


# ------------------------------------------------------------------ Check 3d: connector secrets
_SECRET_REFERENCE = re.compile(r"\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}")  # the same pattern Studio reads (openbao/required-env.ts)


def check_3d_connector_secrets(project: str, bpmn_files: list[Path], report: Report):
    """A secret a connector names must be declared by name in the project's required settings: only then does Studio ask the person for its value and give
    it to Camunda 8 Run (as SECRET_<NAME>). Comments and documentation are text, not configuration."""
    print("\n[3d] CONNECTOR SECRETS (each {{secrets.NAME}} is declared in the required settings)")
    root = Path(project).resolve()
    declared = {v["name"] for v in renv.declared(root)}
    used: dict[str, str] = {}
    for bf in bpmn_files:
        try:
            tree = ET.parse(str(bf))
        except ET.ParseError:
            continue  # [2] and the lint report an unreadable model
        for element in tree.getroot().iter():
            if _local(element.tag) == "documentation":
                continue
            for value in [*element.attrib.values(), element.text or ""]:
                for name in _SECRET_REFERENCE.findall(value):
                    used.setdefault(name, bf.name)
    missing = sorted(set(used) - declared)
    for name in missing:
        report.error("3d", f"{used[name]}: the process uses {{{{secrets.{name}}}}}, but {name} is not declared in {pp.REQUIREMENTS_DIR}/{root.name}-required-env.json "
                     "(or that file is invalid); declare it by name so the person can type its value")
    if not missing:
        report.ok("3d", f"{len(used)} connector secret(s), all declared by name" if used else "The process uses no connector secret")


def _compare_with_studio_choices(all_bindings: list, recorded: dict, report: Report):
    """Studio's own record of what the person chose (signed, written only by Studio) against what the agent bound. The record wins: a pick the person
    made must be bound exactly, 'let the agent decide' must be bound as the agent's own, and the agent may not claim a person's choice Studio never recorded."""
    by_node = {}
    for b in all_bindings:
        by_node.setdefault(b.get("connectorNodeId", ""), []).append(b)
    for node, entry in recorded.items():
        found = by_node.get(node, [])
        if entry.get("decision") == "skip":
            # "Do not build this step", or an alternative the person did not pick for the same decision step: nothing may be bound for it.
            why = "chose another connector for this decision step in Studio, so nothing may be bound for this alternative" if entry.get("alternativeTo") else "chose in Studio not to build this step, so nothing may be bound for it"
            for b in found:
                report.error("3b", f"{node}: the person {why} (found {b.get('templateId') or b.get('workerType')})")
            continue
        if not found:
            report.error("3b", f"{node}: the person's choice in Studio is not in connectorBindings (no binding for this connector step)")
            continue
        if entry.get("decision") == "user":
            want = (entry.get("templateId"), entry.get("templateVersion"), entry.get("source"))
            if not any((b.get("templateId"), b.get("templateVersion"), b.get("source")) == want and b.get("chosenBy") == "user" for b in found):
                got = ", ".join(f"{b.get('templateId')} v{b.get('templateVersion')} (chosenBy {b.get('chosenBy')})" for b in found)
                report.error("3b", f"{node}: the person chose {want[0]} v{want[1]} ({want[2]}) in Studio, but connectorBindings holds {got}")
        else:
            for b in found:
                if b.get("chosenBy") == "user":
                    report.error("3b", f"{node}: chosenBy is user, but in Studio the person left this step to the agent")
                elif not str(b.get("decisionReason", "")).strip():
                    report.error("3b", f"{node}: the person left this step to the agent, so decisionReason must say why this connector fits the requirement")
    # The agent may not claim a person's choice that Studio never recorded.
    for b in all_bindings:
        if b.get("chosenBy") == "user" and recorded.get(b.get("connectorNodeId", ""), {}).get("decision") != "user":
            report.error("3b", f"{b.get('connectorNodeId', '')}: chosenBy is user, but Studio recorded no such choice by the person")


def check_3b_user_choices(bindings: dict, slug: str, report: Report, library_dir: Path | None = None, choices_path: Path | None = None, key_file: Path | None = None):
    """A connector the person chose (chosenBy "user") always wins. It must say what was chosen and where it came from, nothing else may
    be bound for the same step or element, and a template from Studio's library or the Hub catalog must really be in Studio's copy of
    the library at that version, so a choice cannot be invented. Bindings the agent chose on its own are not touched."""
    print("\n[3b] USER CHOICES (a connector the person chose is kept, as chosen)")
    all_bindings = bindings.get("connectorBindings", [])
    chosen = [b for b in all_bindings if b.get("chosenBy") == "user"]
    # A worker that implements a connector step names it (workerBindings[].connectorNodeId, graph_schema.json), so that step is bound.
    recorded_bindings = all_bindings + [w for w in bindings.get("workerBindings", []) if w.get("connectorNodeId")]
    if choices_path is not None:
        data, status = gc.load_connector_choices(choices_path, key_file)
        if status in ("forged", "unverified", "unreadable"):
            report.error("3b", f"The connector choices file is {status}: only Studio may write it, so it cannot be trusted", str(choices_path))
        elif status == "ok":
            _compare_with_studio_choices(recorded_bindings, data["choices"], report)
    if not chosen:
        report.ok("3b", "No connector was chosen by the person; nothing to enforce")
        return
    library = library_dir if library_dir is not None else gc.BRD_DIR / slug / "organization" / "connectors"
    for b in chosen:
        node = b.get("connectorNodeId", "") or b.get("bpmnElementId", "")
        template_id = b.get("templateId", "")
        if not str(b.get("userChoice", "")).strip():
            report.error("3b", f"{node}: chosenBy is user but userChoice does not say what the person chose")
        source = b.get("source")
        if source not in USER_CHOICE_SOURCES:
            report.error("3b", f"{node}: a user choice needs a source, one of {', '.join(USER_CHOICE_SOURCES)}", f"source={source!r}")
        # Nothing else may be bound for the same connector node or BPMN element: the person's choice is not replaced.
        for other in all_bindings:
            if other is b:
                continue
            same_node = b.get("connectorNodeId") and other.get("connectorNodeId") == b.get("connectorNodeId")
            same_element = b.get("bpmnElementId") and other.get("bpmnElementId") == b.get("bpmnElementId")
            if (same_node or same_element) and other.get("templateId") != template_id:
                report.error("3b", f"{node}: also bound to {other.get('templateId')}, which conflicts with the person's choice of {template_id}")
        # A template from Studio's library or the Hub catalog must be in Studio's copy at that version.
        if source in ("orkest", "hub", "marketplace"):
            if not library.is_dir():
                report.warn("3b", f"{node}: Studio's copy of the template library ({library}) was not found, so the choice of {template_id} was not verified")
                continue
            copy = library / f"{template_id}.json"
            if not copy.is_file():
                report.error("3b", f"{node}: the chosen template {template_id} is not in Studio's library",
                             "A template from the Hub catalog has to be added in Settings > Connectors first.")
                continue
            try:
                version = json.loads(copy.read_text(encoding="utf-8")).get("version")
            except (OSError, ValueError):
                report.error("3b", f"{node}: Studio's copy of {template_id} could not be read")
                continue
            for field in ("templateVersion", "modelerTemplateVersion"):
                if b.get(field) != version:
                    report.error("3b", f"{node}: {field} is {b.get(field)} but the chosen template {template_id} is version {version} in Studio's library")
        # A built-in connector must be one Studio listed for this project's Camunda version, at a version that works with it (when Studio listed any).
        if source == "builtin":
            listed = _builtin_candidates(library)
            if listed is not None:
                versions = listed.get(template_id)
                if versions is None:
                    report.error("3b", f"{node}: {template_id} is not among the built-in connectors Studio listed for this project's Camunda version")
                else:
                    for field in ("templateVersion", "modelerTemplateVersion"):
                        if b.get(field) not in versions:
                            report.error("3b", f"{node}: {field} is {b.get(field)} but the versions of {template_id} that work with this Camunda version are {', '.join(str(v) for v in versions)}")
        if not any(e["check"] == "3b" and e["message"].startswith(f"{node}:") for e in report.errors):
            report.ok("3b", f"{node}: the person's choice of {template_id} ({source}) is kept")


# ------------------------------------------------------------------ Check 4: Worker coverage
def check_4_worker_coverage(bindings: dict, bpmn_files: list[Path], java_files: list[Path], report: Report):
    print("\n[4] WORKER COVERAGE (workerBindings -> BPMN + backend)")
    service_tasks = _bpmn_service_tasks(bpmn_files)
    st_by_id = {t["id"]: t for t in service_tasks}
    java_worker_types = set(_find_job_worker_types(java_files))
    connector_bpmn_ids = {b.get("bpmnElementId","") for b in bindings.get("connectorBindings",[])}
    for binding in bindings.get("workerBindings",[]):
        eid = binding.get("bpmnElementId",""); wt = binding.get("workerType","")
        dec = binding.get("decision","")
        if not binding.get("stepNodeId"):
            report.error("4",f"workerBindings entry for {eid or wt} is missing mandatory stepNodeId")
        if eid not in st_by_id:
            report.error("4",f"BPMN element {eid} not found for worker (step {binding.get('stepNodeId','?')})"); continue
        st = st_by_id[eid]
        if st.get("taskDefType") != wt:
            report.error("4",f"zeebe:taskDefinition type mismatch for {eid}",f"expected={wt} actual={st.get('taskDefType')}")
        else:
            report.ok("4",f"{eid}: workerType={wt} OK")
        if dec == "app-local-worker" and not binding.get("owningClass",""):
            report.warn("4",f"app-local-worker {eid} has no owningClass (should cite the service class)")
        if eid in connector_bpmn_ids:
            report.error("4",f"connector-mandate violation: {eid} is in both connectorBindings and workerBindings")
    # Reverse: every @JobWorker in backend must have a workerBinding
    worker_types_in_bindings = {b.get("workerType","") for b in bindings.get("workerBindings",[])}
    for jt in java_worker_types:
        if jt not in worker_types_in_bindings:
            report.error("4",f"@JobWorker(type=\"{jt}\") in backend has no workerBindings entry")


# ------------------------------------------------------------------ Check 5: Reverse BPMN check
def check_5_reverse_bpmn(bindings: dict, bpmn_files: list[Path], report: Report):
    print("\n[5] REVERSE BPMN CHECK (BPMN -> bindings)")
    service_tasks = _bpmn_service_tasks(bpmn_files)
    connector_tmpl_ids = {b.get("templateId","") for b in bindings.get("connectorBindings",[])}
    worker_types_in_bindings = {b.get("workerType","") for b in bindings.get("workerBindings",[])}
    decision_bpmn_ids = {b.get("bpmnElementId","") for b in bindings.get("decisionBindings",[])}
    brt_list = _bpmn_business_rule_tasks(bpmn_files)
    for st in service_tasks:
        if st.get("modelerTemplate"):
            if st["modelerTemplate"] not in connector_tmpl_ids:
                report.error("5",f"BPMN serviceTask {st['id']} has zeebe:modelerTemplate={st['modelerTemplate']} but no matching connectorBindings entry")
        else:
            if st.get("taskDefType") and st["taskDefType"] not in worker_types_in_bindings:
                report.error("5",f"BPMN serviceTask {st['id']} (no template) has taskDef type={st.get('taskDefType')} not in workerBindings")
    for brt in brt_list:
        if brt["id"] not in decision_bpmn_ids:
            report.error("5",f"BPMN businessRuleTask {brt['id']} has no decisionBindings entry with classification=required")


# ------------------------------------------------------------------ Check 6: DMN coverage
def check_6_dmn_coverage(bindings: dict, graph: dict, bpmn_files: list[Path], report: Report):
    print("\n[6] DMN COVERAGE")
    decision_nodes = {n["id"]:n for n in graph.get("nodes",[]) if n.get("type")=="decision"}
    brt_list = _bpmn_business_rule_tasks(bpmn_files)
    brt_by_id = {b["id"]:b for b in brt_list}
    for binding in bindings.get("decisionBindings",[]):
        if binding.get("classification") != "required": continue
        dmn_file = Path(binding.get("dmnFile",""))
        did = binding.get("decisionNodeId",""); eid = binding.get("bpmnElementId","")
        if not dmn_file.exists():
            report.error("6",f"DMN file not found: {dmn_file} (decision {did})"); continue
        actual_dmn_id = _dmn_decision_id(dmn_file)
        # Check bpmn:businessRuleTask references correct decision
        if eid in brt_by_id:
            called = brt_by_id[eid].get("calledDecision","")
            if called and actual_dmn_id and called != actual_dmn_id:
                report.error("6",f"businessRuleTask {eid} references decisionId={called} but DMN has id={actual_dmn_id}")
            else:
                report.ok("6",f"DMN {dmn_file.name}: decision id match OK")
        # Run dmnlint. Unavailable or failing MUST block approval — a required decision
        # is not considered validated if it was never actually linted.
        try:
            result = subprocess.run(["node",str(_SKILLS / "camunda-bpmn" / "scripts" / "lint" / "node_modules" / "dmnlint" / "bin" / "dmnlint.js"),str(dmn_file)],capture_output=True,text=True,timeout=30)
            if result.returncode != 0:
                report.error("6",f"dmnlint failed for {dmn_file}",result.stdout+result.stderr)
            else:
                report.ok("6",f"dmnlint: {dmn_file.name} OK")
        except FileNotFoundError:
            report.error("6",f"dmnlint not available (npx/node not found) — cannot validate {dmn_file.name}; install Node.js/npm before Stage 8 can pass")
        except subprocess.TimeoutExpired:
            report.error("6",f"dmnlint timed out for {dmn_file.name} — treat as a lint failure, not a pass")
        # Validate actual DMN XML input/output variable names against the graph decision node.
        dn = decision_nodes.get(did,{})
        if dn:
            expected_inputs = set(dn.get("inputs",[])); expected_outputs = set(dn.get("outputs",[]))
            actual_inputs, actual_outputs = _dmn_variables(dmn_file)
            # The graph states names as people write them ("user role", "approved (Y/N)"); a variable name is one word. Compare the letters and digits only.
            def words(names): return {re.sub(r"[^a-z0-9]", "", n.lower()) for n in names}
            missing_inputs = {n for n in expected_inputs if words([n]) - words(actual_inputs)}
            missing_outputs = {n for n in expected_outputs if words([n]) - words(actual_outputs)}
            if missing_inputs:
                report.error("6",f"Decision {did} ({dmn_file.name}): DMN table is missing required input variable(s) {sorted(missing_inputs)}",f"DMN inputs found: {sorted(actual_inputs)}")
            if missing_outputs:
                report.error("6",f"Decision {did} ({dmn_file.name}): DMN table is missing required output variable(s) {sorted(missing_outputs)}",f"DMN outputs found: {sorted(actual_outputs)}")
            if not missing_inputs and not missing_outputs and (expected_inputs or expected_outputs):
                report.ok("6",f"Decision {did}: DMN input/output variables match graph node (inputs={sorted(actual_inputs)}, outputs={sorted(actual_outputs)})")


# ------------------------------------------------------------------ Check 7: Form coverage
def check_7_form_coverage(bindings: dict, bpmn_files: list[Path], form_files: list[Path], report: Report):
    print("\n[7] FORM COVERAGE")
    user_tasks = _bpmn_user_tasks(bpmn_files)
    form_ids_from_files = set()
    for ff in form_files:
        try:
            fd = json.loads(ff.read_text(encoding="utf-8"))
            fid = fd.get("id","") or fd.get("formId","") or ff.stem
            form_ids_from_files.add(fid)
        except Exception: form_ids_from_files.add(ff.stem)
    form_ids_in_bpmn = {ut.get("formId","") for ut in user_tasks if ut.get("formId")} | set(_bpmn_start_event_form_ids(bpmn_files))
    for fid in form_ids_from_files:
        if fid not in form_ids_in_bpmn:
            report.error("7",f".form file id={fid} not referenced by any bpmn:userTask formId")
    for ut in user_tasks:
        fid = ut.get("formId","")
        if fid and fid not in form_ids_from_files:
            report.error("7",f"bpmn:userTask {ut['id']} references formId={fid} but no .form file found")
        elif not fid:
            report.warn("7",f"bpmn:userTask {ut['id']} has no formId")
    # Every editable field needs a validation rule or a recorded reason (form_field_check.py; camunda-forms skill, "Field validation").
    import form_field_check as ffc
    for ff in sorted(form_files):
        for msg in ffc.check_file(ff):
            report.error("7", f"{ff.name}: {msg}")


# ------------------------------------------------------------------ Check 8: Test coverage
def _load_executed_test_results(project: str, slug: str) -> dict | None:
    """Look for a machine-produced test-execution results file (written by
    `mvn test` / camunda-process-test, or any CI step, for this project) that
    records which testScenarios[] actually ran and passed. Returns None if no
    such file exists — the manifest alone is then unverifiable evidence, not proof."""
    candidates = [
        Path(project) / f"{slug}-test-results.json",
        Path(project) / "target" / "camunda-process-test-results.json",
        Path(project) / "test-results.json",
    ]
    for p in candidates:
        if p.exists():
            try:
                return json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                continue
    return None

def check_8_test_coverage(bindings: dict, bpmn_files: list[Path], graph: dict, report: Report, project: str = "", phase: str = "all"):
    """`code` checks the declared coverage; `tests` checks the executed results; `all` does both."""
    if phase == gc.PHASE_TESTS:
        print("\n[8] TEST EXECUTION")
        report.phase = gc.PHASE_TESTS
        try:
            _check_8_executed(bindings, bpmn_files, graph, report, project)
        finally:
            report.phase = gc.PHASE_CODE
        return
    print("\n[8] TEST COVERAGE")
    _check_8_declared(bindings, bpmn_files, graph, report)
    if phase == "all":
        _check_8_executed(bindings, bpmn_files, graph, report, project)

def _check_8_declared(bindings: dict, bpmn_files: list[Path], graph: dict, report: Report):
    scenarios = bindings.get("testScenarios",[])
    covered_bpmn: set[str] = set()
    covered_steps: set[str] = set()
    covered_flows: set[str] = set()
    for sc in scenarios:
        covered_bpmn.update(sc.get("coveredBpmnElementIds",[]))
        covered_steps.update(sc.get("coveredStepNodeIds",[]))
        covered_flows.update(sc.get("coveredSequenceFlowIds",[]))
    # End events
    end_events = _bpmn_end_events(bpmn_files)
    for eid in end_events:
        if eid not in covered_bpmn:
            report.error("8",f"bpmn:endEvent {eid} not covered by any test scenario")
    # Sequence flows
    seq_flows = _bpmn_sequence_flows(bpmn_files)
    for fid in seq_flows:
        if fid not in covered_flows:
            report.error("8",f"bpmn:sequenceFlow {fid} not in any testScenarios coveredSequenceFlowIds")
    # Gateway branches
    gateways = _bpmn_exclusive_gateways(bpmn_files)
    for gw in gateways:
        for of in gw.get("outgoingFlows",[]):
            if of not in covered_flows:
                report.error("8",f"exclusiveGateway {gw['id']} outgoing flow {of} not covered by any scenario")
    # Step nodes: a requirement no scenario proves is a gap in the suite, not a note.
    step_ids = {n["id"] for n in graph.get("nodes",[]) if n.get("type")=="step"}
    for sid in sorted(step_ids):
        if sid not in covered_steps:
            report.error("8",f"Step node {sid} not in any testScenarios coveredStepNodeIds — no test proves this requirement")
    if not scenarios:
        report.warn("8","No testScenarios defined in design-bindings")

def _check_8_executed(bindings: dict, bpmn_files: list[Path], graph: dict, report: Report, project: str):
    scenarios = bindings.get("testScenarios",[])
    # Cross-check scenario claims against actual executed test results.
    # The manifest alone (coveredXIds[]) is a claim, not proof it ran: the results file
    # must exist, come from an executed run, and every scenario must have passed in it.
    slug = graph.get("meta",{}).get("slug", project)
    results = _load_executed_test_results(project, slug)
    if results is None:
        report.error("8",f"{slug}-test-results.json not found or not readable — no test is proven to have run; run `mvn test`")
        return
    problem = _results_not_executed(results, bpmn_files)
    if problem:
        report.error("8",problem)
        return
    outcomes = _scenario_outcomes(results)
    for sc in scenarios:
        sid = sc.get("scenarioId","")
        outcome = outcomes.get(sid)
        if outcome is None:
            report.error("8",f"testScenario {sid} has no entry in executed test results — it was declared but never actually run")
            continue
        status = outcome.get("status")
        if str(status).lower() not in ("passed","pass","ok","success"):
            report.error("8",f"testScenario {sid} did not pass in executed test results (status={status})")
            continue
        report.ok("8",f"testScenario {sid}: executed and passed")
        _compare_measured_coverage(sid, sc, outcome, report)


RESULTS_RUNNER = "camunda-process-test"

def _results_not_executed(results: dict, bpmn_files: list[Path]) -> str | None:
    """A results file counts only when a Camunda Process Test run wrote it for the process files as they are now.
    Returns the error message, or None when the file is acceptable."""
    run = results.get("run") if isinstance(results, dict) else None
    if not isinstance(run, dict) or run.get("runner") != RESULTS_RUNNER or not run.get("executedAt") or not run.get("resources"):
        return (f"Test results were not produced by an executed run (need run.runner={RESULTS_RUNNER}, run.executedAt and "
                "run.resources with the SHA-256 of each process file) — run `mvn test`, do not write the file by hand")
    recorded = run["resources"]
    for bf in bpmn_files:
        if recorded.get(bf.name) != gc.sha256_file(bf):
            return f"Test results are stale: {bf.name} changed since the recorded run — re-run `mvn test`"
    return None

def _scenario_outcomes(results) -> dict[str, dict]:
    """scenarioId -> {status, elementsVisited, flowsTaken, ...}. An entry is a bare status string or an object."""
    entries = results.get("results", results) if isinstance(results, dict) else results
    pairs = []
    if isinstance(entries, dict):
        pairs = list(entries.items())
    elif isinstance(entries, list):
        pairs = [(e["scenarioId"], e) for e in entries if isinstance(e, dict) and e.get("scenarioId")]
    outcomes = {}
    for sid, entry in pairs:
        if isinstance(entry, dict):
            status = entry.get("status") or entry.get("outcome") or ("passed" if entry.get("passed") else "failed")
            outcomes[sid] = {**entry, "status": status}
        else:
            outcomes[sid] = {"status": entry}
    return outcomes

def _compare_measured_coverage(sid: str, scenario: dict, outcome: dict, report: Report):
    """Declared coverage must be real: everything a scenario claims was completed or taken in its CPT run.
    Measured coverage the bindings leave out is only a warning (the claim is understated, not false).
    The same holds for declared assertions (sentences the run recorded as passed) and requirement ids (the tags)."""
    proved = outcome.get("assertions")
    if isinstance(proved, list):
        for sentence in scenario.get("assertions", []):
            if sentence not in proved:
                report.error("8",f"testScenario {sid} declares the assertion \"{sentence}\" but the executed run never recorded it as passed")
    tagged = outcome.get("requirementIds")
    declared_requirements = scenario.get("requirementIds")
    if isinstance(tagged, list) and declared_requirements is not None and set(tagged) != set(declared_requirements):
        report.error("8",f"testScenario {sid} declares requirement ids {sorted(declared_requirements)} but the test is tagged {sorted(tagged)}")
    for label, declared_key, measured_key in (("element","coveredBpmnElementIds","elementsVisited"),
                                              ("sequence flow","coveredSequenceFlowIds","flowsTaken")):
        measured = outcome.get(measured_key)
        if measured is None:
            continue
        declared = set(scenario.get(declared_key,[])); actual = set(measured)
        for eid in sorted(declared - actual):
            report.error("8",f"testScenario {sid} declares {label} {eid} but the executed run never reached it (measured coverage differs from declared)")
        for eid in sorted(actual - declared):
            report.warn("8",f"testScenario {sid} reached {label} {eid} in the run but the bindings do not declare it")


# ------------------------------------------------------------------ Check 9: governance rules (every Camunda process)
def check_9_governance_report(bindings: dict, project: str, graph: dict, report: Report, bpmn_files: list[Path] | None = None):
    """The 50 governance rules are recomputed here from the BPMN by the bpmnlint plugin (lint/run-lint.mjs) and compared with <slug>-governance-report.json,
    which governance_audit.py writes. A report that is missing, was not written by the script, is stale (hash) or differs from the
    recomputed findings is an error: a hand-written 'zero violations' report cannot pass."""
    print("\n[9] GOVERNANCE RULES (50)")
    slug = graph.get("meta",{}).get("slug", project)
    if not bpmn_files:
        report.error("9","No BPMN file found: the governance rules have nothing to audit"); return
    report_path = Path(project) / f"{slug}-governance-report.json"
    if not report_path.exists():
        report.error("9",f"Governance report not found: {report_path} — run `python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py --project {project}`"); return
    try:
        gr = json.loads(report_path.read_text(encoding="utf-8"))
    except Exception as e:
        report.error("9",f"Governance report invalid JSON: {e}"); return
    if not isinstance(gr, dict):
        report.error("9","Governance report is not a JSON object"); return
    before = len(report.errors)
    if gr.get("generatedBy") != gov.GENERATED_BY:
        report.error("9",f"Governance report was not generated by {gov.GENERATED_BY} (generatedBy={gr.get('generatedBy')!r}) — run the script, do not write the report by hand")
    if not gr.get("schemaVersion"):
        report.error("9","Governance report missing schemaVersion")
    rule_ids = [r.get("ruleId","") for r in gr.get("auditRules",[])]
    missing_ids, unexpected_ids = GOVERNANCE_RULE_IDS - set(rule_ids), set(rule_ids) - GOVERNANCE_RULE_IDS
    if missing_ids:
        report.error("9",f"Governance report is missing {len(missing_ids)} required rule ID(s): {sorted(missing_ids)}")
    if unexpected_ids:
        report.error("9",f"Governance report has {len(unexpected_ids)} unexpected/unknown rule ID(s): {sorted(unexpected_ids)}")
    if len(rule_ids) != len(set(rule_ids)):
        report.error("9","Governance report has duplicate rule IDs")
    current = gov.files_sha256(bpmn_files)
    audited_hash = gr.get("auditedBpmnSha256") or gr.get("bpmnSha256")
    if not audited_hash:
        report.error("9","Governance report missing audited BPMN SHA-256 (auditedBpmnSha256)")
    elif audited_hash != current:
        report.error("9",f"Governance report audited BPMN hash ({audited_hash[:12]}...) does not match the current BPMN ({current[:12]}...) — stale report, re-run governance_audit.py")
    try:
        fresh = gov.build_report(bpmn_files)
    except gov.LintUnavailable as exc:
        report.error("9",f"The governance rules could not run: {exc}"); return
    if gov.canonical_violations(gr) != gov.canonical_violations(fresh):
        report.error("9",f"Governance report violations differ from the recomputed findings ({len(gr.get('violations',[]))} recorded, {len(fresh['violations'])} recomputed) — re-run governance_audit.py")
    for key in ("criticalCount","highCount","mediumCount","lowCount"):
        if gr.get("summary",{}).get(key) != fresh["summary"][key]:
            report.error("9",f"Governance report summary.{key} is {gr.get('summary',{}).get(key)} but the recomputed value is {fresh['summary'][key]}")
    # What the BPMN really fails counts, whatever the report says.
    for v in fresh["violations"]:
        if v["severity"] == "Critical" or v["severity"] == "High":
            report.error("9",f"{v['ruleId']} {v['name']} ({v['severity']}) [{v['file']}] {v['elementId']}: {v['message']}", v["fix"])
        else:
            report.warn("9",f"{v['ruleId']} {v['name']} ({v['severity']}) [{v['file']}] {v['elementId']}: {v['message']}", v["fix"])
    if len(report.errors) == before:
        report.ok("9",f"Governance report OK: {fresh['summary']['passedCount']} of 50 rules pass, recomputed findings match the report")


# ------------------------------------------------------------------ Check 9b: LLM provider fallback
# One list of AI Agent host job types (v1 and v2), shared with the bpmnlint plugin.
_AGENT_HOST_TYPES = tuple(json.loads((_SKILLS / "camunda-bpmn" / "scripts" / "lint" / "bpmnlint-plugin-orkest" / "lib" / "agent-job-types.json").read_text(encoding="utf-8"))["hostJobTypes"])
_FAILED_CALL = "FAILED_MODEL_CALL"
# Legacy {{secrets.NAME}} (8.8/8.9) or the 8.10 centralized FEEL form =camunda.secrets.NAME (backticks around a name with dashes).
_SECRET = re.compile(r"^(?:\{\{secrets\.([A-Za-z_][A-Za-z0-9_]*)\}\}|=camunda\.secrets\.(?:([A-Za-z_][A-Za-z0-9_]*)|`([A-Za-z0-9_-]+)`))$")
_LOCAL_PROVIDERS = {p["id"] for p in json.loads((_SKILLS / "orkest-core" / "scripts" / "llm-providers.json").read_text(encoding="utf-8"))["providers"] if p.get("local")}


def _local(tag: str) -> str:
    return tag.split("}")[-1]


def _bpmn_model(bpmn_files: list[Path]) -> dict:
    """What check 9b needs from the process, flattened across files: agents, flows, nodes, boundaries, error codes, texts."""
    model = {"agents": {}, "flows": [], "defaults": {}, "nodes": {}, "boundaries": {}, "errors": {}, "texts": []}
    for bf in bpmn_files:
        try:
            root = ET.parse(str(bf)).getroot()
        except ET.ParseError:
            continue
        for e in root.iter():
            name, eid = _local(e.tag), e.get("id")
            if name == "error" and eid:
                model["errors"][eid] = e.get("errorCode")
            elif name == "sequenceFlow":
                model["flows"].append((e.get("sourceRef"), e.get("targetRef"), eid))
            elif name in ("script", "output", "input"):
                model["texts"].append(e.get("expression") or e.get("source") or "")
            elif name == "timeDuration":
                model["texts"].append(e.text or "")
            if not eid or name in ("error", "sequenceFlow", "definitions", "process", "documentation", "extensionElements"):
                continue
            model["nodes"][eid] = {"type": name, "el": e}
            if e.get("default"):
                model["defaults"][eid] = e.get("default")
            if name == "boundaryEvent":
                model["boundaries"].setdefault(e.get("attachedToRef"), []).append(e)
            task = e.find("bpmn:extensionElements/zeebe:taskDefinition", NS)
            if name == "adHocSubProcess" and task is not None and (task.get("type") or "").startswith(_AGENT_HOST_TYPES):
                model["agents"][eid] = e
    return model


def _agent_facts(agent) -> dict:
    inputs = {i.get("target"): i.get("source") or "" for i in agent.findall("bpmn:extensionElements/zeebe:ioMapping/zeebe:input", NS)}
    headers = {h.get("key"): h.get("value") or "" for h in agent.findall("bpmn:extensionElements/zeebe:taskHeaders/zeebe:header", NS)}
    return {
        "key": next((v for k, v in inputs.items() if k.endswith("authentication.apiKey") or re.search(r"\.backend\.[^.]+\.apiKey$", k)), None),
        "model": next((v for k, v in inputs.items() if k.endswith(".model.model")), None),
        "endpoint": inputs.get("provider.openaiCompatible.endpoint"),
        "errorExpression": headers.get("errorExpression", ""),
    }


def _reach(start: list[str], model: dict, stop_at_timer: bool = False) -> tuple[list[str], set[str]]:
    """Nodes reachable from `start`, in visit order, and the agents met on the way. An agent is never walked through; with
    stop_at_timer the walk ends at a timer catch event."""
    out: dict[str, list[str]] = {}
    for src, dst, _ in model["flows"]:
        out.setdefault(src, []).append(dst)
    seen, order, agents, todo = set(), [], set(), list(start)
    while todo:
        n = todo.pop(0)
        if n in seen:
            continue
        seen.add(n)
        if n in model["agents"]:
            agents.add(n)
            continue
        order.append(n)
        if stop_at_timer and _is_timer(model, n):
            continue
        todo.extend(out.get(n, []))
    return order, agents


def _is_timer(model: dict, node_id: str) -> bool:
    info = model["nodes"].get(node_id)
    return bool(info) and info["type"] == "intermediateCatchEvent" and info["el"].find("bpmn:timerEventDefinition", NS) is not None


def _catches_failed_call(boundary, model: dict) -> bool:
    definition = boundary.find("bpmn:errorEventDefinition", NS)
    if definition is None:
        return False
    ref = definition.get("errorRef")
    return ref is None or model["errors"].get(ref) == _FAILED_CALL


def _targets(model: dict, node_id: str) -> list[str]:
    return [dst for src, dst, _ in model["flows"] if src == node_id]


def _exhausted_start(model: dict) -> str | None:
    """Where the gateway that picks the next provider sends 'no provider left': the target of its default flow."""
    for nid, info in model["nodes"].items():
        if info["type"] == "exclusiveGateway" and nid in model["defaults"] and any(t in model["agents"] for t in _targets(model, nid)):
            return next((dst for _, dst, fid in model["flows"] if fid == model["defaults"][nid]), None)
    return None


def check_9b_llm_fallback(bindings: dict, bpmn_files: list[Path], graph: dict, report: Report):
    print("\n[9b] LLM FALLBACK")
    eff = {**graph.get("capabilityFlags", {}), **bindings.get("capabilityOverrides", {})}
    if not eff.get("has.aiAgentSubprocess", False):
        report.ok("9b", "Effective has.aiAgentSubprocess=false — no provider chain required"); return
    llm = bindings.get("llm")
    if not llm or not llm.get("providers"):
        report.warn("9b", "bindings llm block is missing: the providers are not listed (no agentic choice in the generation state), so the provider chain cannot be checked"); return
    providers = llm["providers"]
    model = _bpmn_model(bpmn_files)
    agents = model["agents"]
    before = len(report.errors)

    def err(msg: str):
        report.error("9b", msg)

    if len(agents) != len(providers):
        err(f"BPMN has {len(agents)} AI agent sub-process(es) but bindings llm.providers lists {len(providers)}: one agent per provider, each with its own secret")
    keyless_ok = all(p["provider"] in _LOCAL_PROVIDERS for p in providers)  # only a local provider (Ollama) may run without a key
    by_secret: dict[str, list[str]] = {}
    for aid, el in agents.items():
        facts = _agent_facts(el)
        secret = _SECRET.match(facts["key"]) if facts["key"] is not None else None
        if secret:
            by_secret.setdefault(next(g for g in secret.groups() if g), []).append(aid)
        elif facts["key"] is not None or not keyless_ok:
            err(f"{aid} does not read its key from {{{{secrets.<NAME>}}}} or =camunda.secrets.<NAME>: a key must never be written in the BPMN")
        if not any(_catches_failed_call(b, model) for b in model["boundaries"].get(aid, [])):
            err(f"{aid} has no {_FAILED_CALL} error boundary: without it a quota error stops the instance with an incident")
        if _FAILED_CALL not in facts["errorExpression"]:
            err(f"{aid} does not map {_FAILED_CALL} in its error expression, so its boundary never fires")
    for secret, owners in by_secret.items():
        if len(owners) > 1:
            err(f"secret {secret} is used by more than one agent ({', '.join(owners)}): each provider needs its own environment variable")
    for p in providers:
        owners = by_secret.get(p["secretName"])
        if not owners:
            if p["provider"] not in _LOCAL_PROVIDERS:
                err(f"bindings llm.providers secret {p['secretName']} ({p['provider']}) is used by no agent in the BPMN")
            continue
        facts = _agent_facts(agents[owners[0]])
        if facts["model"] is not None and facts["model"] != p["model"]:
            err(f"{owners[0]} uses model {facts['model']}, bindings say {p['model']}")
        if p.get("baseUrl") and facts["endpoint"] is not None and facts["endpoint"] != p["baseUrl"]:
            err(f"{owners[0]} calls {facts['endpoint']}, bindings say {p['baseUrl']}")

    for aid in agents:
        for b in model["boundaries"].get(aid, []):
            if not _catches_failed_call(b, model):
                continue
            reached, _ = _reach(_targets(model, b.get("id")), model)
            end = next((n for n in reached if model["nodes"].get(n, {}).get("type") == "endEvent"), None)
            if end:
                err(f"the error path of {aid} reaches an end event ({end}) without trying another provider: a model failure must never end the instance")

    exhausted = _exhausted_start(model)
    if exhausted is None:
        err("no gateway sends the case 'no provider left' down a default flow, so the chain has no wait")
    else:
        before_timer, _ = _reach([exhausted], model, stop_at_timer=True)
        timers = [n for n in before_timer if _is_timer(model, n)]
        alerts = [n for n in before_timer if model["nodes"][n]["type"] in ("serviceTask", "sendTask", "userTask")]
        if not timers:
            err("no timer catch event on the exhausted path: with every provider out of quota the workflow must wait, then try again")
        if not alerts:
            err("no alert step before the wait on the exhausted path: the team must hear that every provider is out of quota")
        for a in alerts:
            if model["nodes"][a]["type"] != "userTask" and not any(b.find("bpmn:errorEventDefinition", NS) is not None for b in model["boundaries"].get(a, [])):
                err(f"alert step {a} has no error boundary: if the alert target is down the instance gets an incident and stops")
        if timers:
            after, reentered = _reach(_targets(model, timers[0]), model)
            if not reentered:
                err("after the wait the process never reaches an agent again: it must reset to the first provider and try again")
            wait = llm.get("exhaustedWait")
            if wait and not any(wait in text for text in model["texts"]):
                err(f"the default exhaustedWait {wait} from bindings is not written in the process: the wait must be editable in one place")
            if llm.get("maxWaitCycles", 0) > 0 and not any(model["nodes"].get(n, {}).get("type") == "userTask" for n in after):
                err(f"maxWaitCycles is {llm['maxWaitCycles']} but there is no user task (operator action) after the wait")
    if len(report.errors) == before:
        report.ok("9b", f"{len(agents)} provider(s) chained: failover on {_FAILED_CALL}, alert and timed wait on exhaustion, no end event on a model failure")


# ------------------------------------------------------------------ Check 10: Open questions
def check_10_open_questions(graph: dict, report: Report, bindings: dict | None = None):
    print("\n[10] OPEN QUESTIONS")
    # The graph is immutable after Stage 1: an answer lives in bindings openQuestionResolutions[] (graph_query unbound-steps reads it the same way).
    resolved = {r.get("questionNodeId") for r in (bindings or {}).get("openQuestionResolutions", [])}
    for n in graph.get("nodes",[]):
        if n.get("type") != "open-question": continue
        if n.get("resolutionStatus") != "unresolved" or n.get("id") in resolved: continue
        if n.get("severity") == "blocking":
            report.error("10",f"Blocking open question {n['id']} is unresolved — blocks Stage 9", n.get("text","")[:80])
        else:
            report.warn("10",f"Informational open question {n['id']} is unresolved", n.get("text","")[:80])


def check_10b_database_stages(graph: dict, project: str, report: Report):
    print("\n[10b] DATABASE STAGES")
    problem = gc.database_stages_skipped(graph, project)
    if problem:
        report.error("10b", problem)
    else:
        report.ok("10b", "The database stages were not skipped against the requirements")


# ------------------------------------------------------------------ main
# ------------------------------------------------------------------ Check 9c: AI Agent template generation matches the Camunda version
_VERSIONS_FILE = Path(__file__).resolve().parent / "camunda-versions.json"
_TEMPLATE_V1 = "io.camunda.connectors.agenticai.aiagent."      # legacy generation: ...aiagent.jobworker.v1, ...aiagent.v1
_TEMPLATE_V2 = "io.camunda.connectors.agenticai.ai-agent-"     # native generation: ...ai-agent-subprocess.v2, ...ai-agent-task.v2 (+ -hybrid)
_JOB_V2 = re.compile(r"^io\.camunda\.agenticai:aiagent:[a-z]+:2")


def _agent_generation(job_type: str, template: str) -> str | None:
    if _JOB_V2.match(job_type) or template.startswith(_TEMPLATE_V2):
        return "v2"
    if job_type.startswith(_AGENT_HOST_TYPES) or template.startswith(_TEMPLATE_V1):
        return "v1"
    return None


def check_9c_agent_template(project: str, bpmn_files: list[Path], report: Report):
    print("\n[9c] AGENT TEMPLATE")
    try:
        version = json.loads((Path(project) / pp.STATE_DIR / "generation-state.json").read_text(encoding="utf-8")).get("engineVersion")
        rows = json.loads(_VERSIONS_FILE.read_text(encoding="utf-8"))["versions"]
    except (OSError, ValueError, AttributeError, KeyError):
        report.ledger.skip("9c", "agent template", "the project's Camunda version is not in its generation state"); return
    row = next((r for r in rows if r.get("id") == version), None)
    if row is None:
        report.ledger.skip("9c", "agent template", f"Camunda version {version} has no row in camunda-versions.json"); return
    allowed = row.get("agentTemplate")
    # The versions that mark each agent generation come from the table (first row with an agentTemplate, first row of generation v2), not from this file.
    first_agentic = next((r["id"] for r in rows if r.get("agentTemplate")), None)
    first_v2 = next((r["id"] for r in rows if (r.get("agentTemplate") or {}).get("generation") == "v2"), None)
    found = []
    for bf in bpmn_files:
        try:
            root = ET.parse(str(bf)).getroot()
        except ET.ParseError:
            continue
        for e in root.iter():
            task = e.find("bpmn:extensionElements/zeebe:taskDefinition", NS)
            job = (task.get("type") or "") if task is not None else ""
            template = e.get("{http://camunda.org/schema/zeebe/1.0}modelerTemplate") or ""
            gen = _agent_generation(job, template)
            if gen:
                found.append((bf.name, e.get("id"), gen, job or template))
    before = len(report.errors)
    for fname, eid, gen, what in found:
        if not allowed:
            report.error("9c", f"{fname}: {eid} is an AI Agent ({what}) but Camunda {version} has no agentic workflow (agentic needs {first_agentic} or later)")
        elif gen != allowed["generation"]:
            why = f"no worker activates a v2 job type before {first_v2}" if gen == "v2" else f"the v1 generation is deprecated from {first_v2}"
            report.error("9c", f"{fname}: {eid} uses the {gen} AI Agent template ({what}) but Camunda {version} uses {allowed['generation']} (job type {allowed['jobType']}, template {allowed['templateId']}); {why}")
    if len(report.errors) == before:
        report.ok("9c", f"{len(found)} AI Agent element(s), all matching Camunda {version}" if found else f"No AI Agent element (Camunda {version})")


# ------------------------------------------------------------------ Check 9d: an AI Agent sub-process is only worth it with more than one tool
_TOOL_ACTIVITIES = {"task", "serviceTask", "scriptTask", "userTask", "sendTask", "receiveTask", "manualTask", "businessRuleTask", "subProcess", "callActivity", "transaction"}
MIN_SUBPROCESS_TOOLS = 2


def _tool_roots(agent) -> list[str]:
    """The tools of an agent sub-process: its own activities that no sequence flow enters (a node with an incoming flow is a step, not a tool the LLM can pick)."""
    entered = {f.get("targetRef") for f in agent.findall("bpmn:sequenceFlow", NS)}
    return [c.get("id") for c in agent if _local(c.tag) in _TOOL_ACTIVITIES and c.get("id") not in entered]


def check_9d_agent_tools(bpmn_files: list[Path], report: Report):
    print("\n[9d] AGENT TOOLS")
    agents = _bpmn_model(bpmn_files)["agents"]
    before = len(report.errors)
    for eid, agent in agents.items():
        tools = _tool_roots(agent)
        if len(tools) < MIN_SUBPROCESS_TOOLS:
            report.error("9d", f"{eid} is an AI Agent sub-process with {len(tools)} tool(s); a sub-process earns its place with at least {MIN_SUBPROCESS_TOOLS}. With one tool or none, use the AI Agent task (service task) instead",
                         "Replace it with the AI Agent task template and keep the single tool as an ordinary step, or add the second tool the requirement needs.")
    if len(report.errors) == before:
        report.ok("9d", f"{len(agents)} AI Agent sub-process(es), each with at least {MIN_SUBPROCESS_TOOLS} tools" if agents else "No AI Agent sub-process")


def check_11_pega_coverage(project: str, pega_graph: Path, report: Report, phase: str):
    """A Pega migration: every Pega workflow, step and condition has a matrix row that is in the BPMN and, in the tests phase, proven by an executed test."""
    print("\n[11] PEGA MAPPING COVERAGE" + (" (executed tests)" if phase == gc.PHASE_TESTS else ""))
    if phase == gc.PHASE_TESTS:
        report.phase = gc.PHASE_TESTS
    try:
        errors, warnings = pega_check.run(project, "camunda8", phase, pega_graph)
        for msg in errors:
            report.error("11", msg)
        for msg in warnings:
            report.warn("11", msg)
        if not errors:
            report.ok("11", "Every Pega item has a matrix row that the process names")
    finally:
        report.phase = gc.PHASE_CODE


def main():
    ap = argparse.ArgumentParser(description="Stage 8: 10-direction traceability check (schema v1.2).")
    ap.add_argument("--req-graph", required=True, help="projects/<slug>/requirements/<slug>-req-graph.json")
    ap.add_argument("--bindings", required=True, help="projects/<slug>/requirements/<slug>-design-bindings.json")
    ap.add_argument("--project", required=True, help="Project directory (projects/<slug>)")
    ap.add_argument("--phase", choices=gc.PHASES, default="all",
                    help="code: every direction except test execution (before the security review); tests: only test execution (after it); all: the complete check in one report (default)")
    args = ap.parse_args()

    project_root = Path(args.project).resolve()
    for label, supplied in (("req-graph", args.req_graph), ("design-bindings", args.bindings)):
        try:
            Path(supplied).resolve().relative_to(project_root)
        except ValueError:
            print(f"ERROR: {label} must be stored inside project directory {project_root}: {supplied}", file=sys.stderr)
            sys.exit(1)

    graph = gc.load_json(args.req_graph, "req-graph")
    bindings = gc.load_json(args.bindings, "design-bindings")
    for label, data in (("req-graph", graph), ("design-bindings", bindings)):
        errs = gc.validate_schema(data, Path(__file__).parent / "graph_schema.json")
        if errs:
            print(f"ERROR: {label} does not match the Camunda schema (or could not be validated):", file=sys.stderr)
            for e in errs[:10]:
                print(f"  - {e}", file=sys.stderr)
            sys.exit(1)
    slug = graph.get("meta",{}).get("slug", args.project)
    report = Report(slug)

    bpmn_files = _find_bpmn(args.project)
    dmn_files = _find_dmn(args.project)
    form_files = _find_forms(args.project)
    java_files = _find_java(args.project)
    bpmn_elements = _parse_bpmn(bpmn_files)

    print(f"Project  : {args.project}")
    print(f"BPMN     : {len(bpmn_files)} file(s)")
    print(f"DMN      : {len(dmn_files)} file(s)")
    print(f"Forms    : {len(form_files)} file(s)")
    print(f"Java src : {len(java_files)} file(s)")

    pega_graph = pega_check.applies(args.project)  # only a project handed over from Pega has one; every other project is checked as before
    phases = gc.phases_to_run(args.phase)
    def ran(check_id, name, phase=gc.PHASE_CODE):
        report.ledger.did_run(check_id, name, phase)
    if gc.PHASE_CODE in phases:
        ran("1", "staleness"); check_1_staleness(graph, report)
        ran("2", "step coverage"); check_2_step_coverage(graph, bindings, bpmn_elements, report)
        ran("3", "connector coverage"); check_3_connector_coverage(bindings, bpmn_files, report)
        ran("3b", "user connector choices"); check_3b_user_choices(bindings, slug, report, choices_path=gc.choices_path_for(args.req_graph))
        ran("3c", "connector steps"); check_3c_connector_steps(bindings, bpmn_files, report)
        ran("3d", "connector secrets declared"); check_3d_connector_secrets(args.project, bpmn_files, report)
        ran("3e", "connectors fit the Camunda version"); check_3e_connector_versions(args.project, slug, bindings, bpmn_files, report)
        ran("4", "worker coverage"); check_4_worker_coverage(bindings, bpmn_files, java_files, report)
        ran("5", "reverse BPMN"); check_5_reverse_bpmn(bindings, bpmn_files, report)
        ran("6", "DMN coverage (dmnlint)"); check_6_dmn_coverage(bindings, graph, bpmn_files, report)
        ran("7", "form coverage"); check_7_form_coverage(bindings, bpmn_files, form_files, report)
        ran("8", "test coverage (declared)" if args.phase == "code" else "test coverage and execution"); check_8_test_coverage(bindings, bpmn_files, graph, report, args.project, phase="code" if args.phase == "code" else "all")
        ran("9", "governance report"); check_9_governance_report(bindings, args.project, graph, report, bpmn_files)
        ran("9b", "LLM fallback"); check_9b_llm_fallback(bindings, bpmn_files, graph, report)
        ran("9c", "agent template"); check_9c_agent_template(args.project, bpmn_files, report)
        ran("9d", "agent tools"); check_9d_agent_tools(bpmn_files, report)
        ran("10", "open questions"); check_10_open_questions(graph, report, bindings)
        ran("10b", "database stages not skipped"); check_10b_database_stages(graph, args.project, report)
        if pega_graph is not None:
            ran("11", "Pega mapping coverage"); check_11_pega_coverage(args.project, pega_graph, report, "code" if args.phase == "code" else "all")
    if args.phase == gc.PHASE_TESTS:
        ran("8", "test execution", gc.PHASE_TESTS); check_8_test_coverage(bindings, bpmn_files, graph, report, args.project, phase=gc.PHASE_TESTS)
        if pega_graph is not None:
            ran("11", "Pega mapping coverage (executed tests)", gc.PHASE_TESTS); check_11_pega_coverage(args.project, pega_graph, report, gc.PHASE_TESTS)
    report.ledger.note_phase(args.phase, "8")

    exit_code = report.summary()
    report.write_report(args.project, phases)
    sys.exit(exit_code)

if __name__ == "__main__":
    main()
