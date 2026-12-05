"""Deterministic Camunda 7 inventory scanner (Stage 1).

Builds the inventory graph described in docs/migration-architecture.md §4 from a snapshot directory:
BPMN/DMN/CMMN models, C7 forms (generated, embedded HTML, Camunda Forms), Java glue code,
tests, configuration and build files. Findings follow .claude/standards/migration.md §7.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from lxml import etree

from . import juel
from .connect import connector_disposition
from .common import (BPMN_SUFFIXES, CAMUNDA_DMN_NS, DMN_LEGACY_NS, DMN_SUFFIXES, NS, Findings,
                     iter_files, local_name, ns_of, q, sha256_file, since, supports)

C = NS["camunda"]
FLOW_NODE_TYPES = {
    "startEvent", "endEvent", "intermediateCatchEvent", "intermediateThrowEvent", "boundaryEvent",
    "task", "userTask", "serviceTask", "sendTask", "receiveTask", "scriptTask", "businessRuleTask", "manualTask",
    "exclusiveGateway", "parallelGateway", "inclusiveGateway", "eventBasedGateway", "complexGateway",
    "subProcess", "adHocSubProcess", "transaction", "callActivity",
}
JOB_TASKS = {"serviceTask", "sendTask", "businessRuleTask", "scriptTask"}
UNSUPPORTED = {
    "complexGateway": "complex gateway",
    "transaction": "transaction subprocess",
}
_PARSER = etree.XMLParser(remove_blank_text=False, resolve_entities=False, no_network=True, huge_tree=False)


def parse_xml(path: Path):
    return etree.parse(str(path), _PARSER)


def _camunda_attrs(el) -> dict:
    return {local_name(k): v for k, v in el.attrib.items() if ns_of(k) == C}


def _text(el) -> str:
    return "".join(el.itertext()).strip() if el is not None else ""


def default_bean_name(simple_class: str) -> str:
    if len(simple_class) > 1 and simple_class[:2].isupper():
        return simple_class  # Spring keeps e.g. "URLService" unchanged
    return simple_class[:1].lower() + simple_class[1:]


def job_type_for(attrs: dict) -> tuple[str | None, str | None]:
    """Standard §3 job-type derivation. Returns (jobType, implementationKind)."""
    if attrs.get("type") == "external" and attrs.get("topic"):
        return attrs["topic"], "external-topic"
    if attrs.get("class"):
        return default_bean_name(attrs["class"].rsplit(".", 1)[-1]), "class"
    if attrs.get("delegateExpression"):
        m = re.fullmatch(r"\s*[$#]\{\s*([A-Za-z_$][\w$]*)\s*\}\s*", attrs["delegateExpression"])
        return (m.group(1), "delegateExpression") if m else (None, "delegateExpression")
    if attrs.get("expression"):
        m = re.fullmatch(r"\s*[$#]\{\s*([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(.*\)\s*\}\s*", attrs["expression"], re.S)
        if m:
            return m.group(1) + m.group(2)[:1].upper() + m.group(2)[1:], "expression"
        return None, "expression"
    return None, None


class InventoryBuilder:
    def __init__(self, snapshot_root: Path, project_root: Path, target: str, source_root: Path | None = None):
        self.snap = Path(snapshot_root)
        self.source_root = Path(source_root) if source_root else self.snap  # docs/CI live outside the model snapshot
        self.project_root = Path(project_root)
        self.target = target
        self.nodes: list[dict] = []
        self.node_ids: set[str] = set()
        self.edges: list[dict] = []
        self.findings = Findings()
        self.sources: list[dict] = []
        self.expr_count = 0
        self.flags: dict[str, bool] = {}

    # ------------------------------------------------------------------ helpers
    def rel(self, path: Path) -> str:
        return path.relative_to(self.project_root).as_posix()

    def add_node(self, node: dict) -> dict:
        if node["id"] in self.node_ids:
            return next(n for n in self.nodes if n["id"] == node["id"])
        self.node_ids.add(node["id"])
        self.nodes.append(node)
        return node

    def edge(self, frm: str, to: str, rel: str, **extra):
        e = {"from": frm, "to": to, "rel": rel, **extra}
        if e not in self.edges:
            self.edges.append(e)

    def flag(self, name: str, value: bool = True):
        if value:
            self.flags[name] = True

    def finding(self, severity, category, message, **kw):
        return self.findings.add(severity, category, message, target=self.target, **kw)

    def add_expression(self, owner_id: str, location: str, text: str, *, process_id, element_id, file, line,
                       language: str = "juel") -> dict | None:
        if language == "juel" and not juel.is_juel(text):
            return None
        self.expr_count += 1
        res = juel.translate(text) if language == "juel" else None
        if language == "juel":
            classification = res.classification
            self.flag("has.juel")
        else:
            classification = "script"
            self.flag("has.scripts")
        node = self.add_node({
            "id": f"expr:{self.expr_count}", "type": "expression", "language": language, "text": text,
            "location": {"elementId": element_id, "processId": process_id, "attribute": location},
            "classification": classification, "feelCandidate": res.feel if res else None,
            "file": file, "line": line,
        })
        self.edge(owner_id, node["id"], "uses-expression")
        if res is not None and classification in ("method-call", "execution-access", "unparsable"):
            self.flag("has.juelMethodCalls")
            cat = "juel-execution-access" if classification == "execution-access" else "juel-method-call"
            self.finding("TASK", cat, f"{location}: '{text}' cannot be translated to FEEL ({res.reason})",
                         node_id=owner_id, element_id=element_id, process_id=process_id, file=file, line=line)
        return node

    # ------------------------------------------------------------------ scan
    def scan(self):
        for path in iter_files(self.snap):
            name = path.name.lower()
            kind = None
            if name.endswith(BPMN_SUFFIXES):
                kind = "bpmn"
            elif name.endswith(DMN_SUFFIXES):
                kind = "dmn"
            elif name.endswith(".cmmn") or name.endswith(".cmmn11.xml"):
                kind = "cmmn"
            elif name.endswith(".form"):
                kind = "form"
            elif name.endswith((".html", ".htm")) and self._looks_like_c7_form(path):
                kind = "html-form"
            elif name.endswith(".java") or name.endswith(".groovy") or name.endswith(".kt"):
                kind = "test" if self._is_test_path(path) else "java"
                if kind == "java":
                    self._scan_http(path)
            elif name in ("pom.xml", "build.gradle", "build.gradle.kts"):
                kind = "build"
            elif name.endswith((".yaml", ".yml", ".properties")) or name == "processes.xml":
                kind = "config"
            if not kind:
                continue
            self.sources.append({"file": self.rel(path), "sha256": sha256_file(path), "kind": kind})
            try:
                getattr(self, f"scan_{kind.replace('-', '_')}")(path)
            except etree.XMLSyntaxError as e:
                self.finding("BLOCKER", "unsupported-element", f"XML parse error: {e}", file=self.rel(path))
        self._scan_docs_ci()
        self._link_implementations()
        self._derive_flags()
        return self

    def _is_test_path(self, path: Path) -> bool:
        # only parts below the snapshot root count: the project may itself live under a "tests" directory
        try:
            parts = [p.lower() for p in path.relative_to(self.snap).parts]
        except ValueError:
            parts = [p.lower() for p in path.parts]
        return "test" in parts or "tests" in parts or path.stem.endswith(("Test", "Tests", "IT", "Spec"))

    @staticmethod
    def _looks_like_c7_form(path: Path) -> bool:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        return "cam-variable-name" in text or "camForm" in text or "cam-script" in text

    # ------------------------------------------------------------------ BPMN
    def scan_bpmn(self, path: Path):
        self.flag("has.bpmn")
        tree = parse_xml(path)
        root = tree.getroot()
        file = self.rel(path)
        for proc in root.iter(q("bpmn", "process")):
            self._scan_process(proc, file)
        # message names and error codes, for parity checks
        for msg in root.iter(q("bpmn", "message")):
            self.add_node({"id": f"msg:{msg.get('name') or msg.get('id')}", "type": "message",
                           "messageId": msg.get("id"), "name": msg.get("name"), "file": file})
        for err in root.iter(q("bpmn", "error")):
            self.add_node({"id": f"err:{err.get('id')}", "type": "error", "errorId": err.get("id"),
                           "errorCode": err.get("errorCode"), "name": err.get("name"), "file": file})

    def _scan_process(self, proc, file: str):
        pid = proc.get("id")
        pattrs = _camunda_attrs(proc)
        pnode = self.add_node({
            "id": f"proc:{pid}", "type": "process", "processId": pid, "name": proc.get("name"),
            "file": file, "isExecutable": proc.get("isExecutable") == "true",
            "versionTag": pattrs.get("versionTag"), "historyTimeToLive": pattrs.get("historyTimeToLive"),
            "line": proc.sourceline,
        })
        self._scan_element_extensions(proc, pnode["id"], pid, file)
        for attr in ("versionTag", "historyTimeToLive", "isStartableInTasklist", "candidateStarterUsers",
                     "candidateStarterGroups", "jobPriority", "taskPriority"):
            if attr in pattrs:
                ok_version_tag = attr == "versionTag" and supports(self.target, "versionBinding")
                self.finding("INFO", "attribute-removed",
                             f"process attribute camunda:{attr} " + ("maps to zeebe:versionTag" if ok_version_tag else "is removed"),
                             node_id=pnode["id"], process_id=pid, file=file, line=proc.sourceline)
        for el in proc.iter():
            if el is proc or not isinstance(el.tag, str) or ns_of(el.tag) != NS["bpmn"]:
                continue
            t = local_name(el.tag)
            if t == "sequenceFlow":
                self._scan_flow(el, pid, file)
            elif t in FLOW_NODE_TYPES:
                self._scan_flow_node(el, t, pid, file)

    def _scan_flow(self, el, pid, file):
        src, dst, fid = el.get("sourceRef"), el.get("targetRef"), el.get("id")
        self.edge(f"el:{pid}/{src}", f"el:{pid}/{dst}", "next", flowId=fid, name=el.get("name"))
        cond = el.find(q("bpmn", "conditionExpression"))
        if cond is not None:
            owner = f"el:{pid}/{fid}"
            self.add_node({"id": owner, "type": "element", "bpmnType": "sequenceFlow", "processId": pid,
                           "elementId": fid, "name": el.get("name"), "attributes": _camunda_attrs(el),
                           "file": file, "line": el.sourceline, "sourceRef": src, "targetRef": dst})
            lang = cond.get("language")
            if lang:
                self.add_expression(owner, "conditionExpression", _text(cond) or cond.get(q("camunda", "resource"), ""),
                                    process_id=pid, element_id=fid, file=file, line=cond.sourceline, language=lang.lower())
                self.finding("TASK", "script-to-worker", f"sequence flow condition written in {lang}; rewrite as FEEL",
                             node_id=owner, element_id=fid, process_id=pid, file=file, line=cond.sourceline)
            else:
                self.add_expression(owner, "conditionExpression", _text(cond), process_id=pid, element_id=fid,
                                    file=file, line=cond.sourceline)
            src_el = el.getparent().find(f"*[@id='{src}']")
            if src_el is not None and local_name(src_el.tag) not in ("exclusiveGateway", "inclusiveGateway", "complexGateway"):
                self.finding("TASK", "conditional-flow",
                             f"conditional sequence flow '{fid}' leaves '{src}' ({local_name(src_el.tag)}); C8 needs a gateway",
                             node_id=owner, element_id=fid, process_id=pid, file=file, line=el.sourceline, auto_fix=True)

    def _scan_flow_node(self, el, t, pid, file):
        eid = el.get("id")
        attrs = _camunda_attrs(el)
        nid = f"el:{pid}/{eid}"
        node = self.add_node({
            "id": nid, "type": "element", "bpmnType": t, "processId": pid, "elementId": eid,
            "name": el.get("name"), "attributes": attrs, "file": file, "line": el.sourceline,
            "eventDefinitions": [local_name(c.tag) for c in el if isinstance(c.tag, str) and c.tag.endswith("EventDefinition")],
        })
        if t == "boundaryEvent":
            node["attachedToRef"] = el.get("attachedToRef")
            node["cancelActivity"] = el.get("cancelActivity", "true")
        if t == "subProcess" and el.get("triggeredByEvent") == "true":
            node["eventSubProcess"] = True
        self.edge(f"proc:{pid}", nid, "contains")
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)

        if t in UNSUPPORTED:
            self.flag("has.unsupportedElements")
            self.finding("BLOCKER", "unsupported-element", f"{UNSUPPORTED[t]} '{eid}' is not supported in Camunda 8", **kw)
        defs = node["eventDefinitions"]
        if len(defs) > 1:
            self.flag("has.unsupportedElements")
            self.finding("BLOCKER", "unsupported-element", f"multiple/parallel-multiple event '{eid}' is not supported", **kw)
        if "cancelEventDefinition" in defs:
            self.flag("has.unsupportedElements")
            self.finding("BLOCKER", "unsupported-element", f"cancel event '{eid}' is not supported", **kw)
        if "compensateEventDefinition" in defs or el.get("isForCompensation") == "true":
            self.flag("has.compensation")
            if not supports(self.target, "compensation"):
                self.finding("BLOCKER", "unsupported-element", f"compensation needs Camunda {since('compensation')}+", **kw)
            if t == "startEvent" and el.getparent().get("triggeredByEvent") == "true":
                self.finding("BLOCKER", "unsupported-element", "compensation event subprocess is not supported", **kw)
        if "timerEventDefinition" in defs:
            self.flag("has.timers")
            self._scan_timer(el, t, nid, pid, eid, file)
        if "messageEventDefinition" in defs or t == "receiveTask":
            self.flag("has.messages")
            if t in ("intermediateCatchEvent", "boundaryEvent", "receiveTask") or (t == "startEvent" and el.getparent().get("triggeredByEvent") == "true"):
                self.finding("TASK", "message-correlation",
                             f"message catch '{eid}' needs a zeebe:subscription correlationKey; derive it from the C7 correlation code",
                             **kw)
        if "signalEventDefinition" in defs:
            self.flag("has.signals")
        if "conditionalEventDefinition" in defs:
            sev = "REVIEW" if supports(self.target, "conditionalEvent") else "BLOCKER"
            self.finding(sev, "conditional-event" if sev == "REVIEW" else "unsupported-element",
                         "conditional event " + (f"supported from {since('conditionalEvent')}" if sev == "REVIEW" else f"needs target {since('conditionalEvent')}+"), **kw)
            ced = el.find(f".//{q('bpmn', 'conditionalEventDefinition')}")
            if ced is not None:
                cond = ced.find(q("bpmn", "condition"))
                if cond is not None:
                    self.add_expression(nid, "conditionalEventDefinition/condition", _text(cond), process_id=pid,
                                        element_id=eid, file=file, line=cond.sourceline)
        if "errorEventDefinition" in defs:
            ed = el.find(q("bpmn", "errorEventDefinition"))
            if ed is not None and (ed.get(q("camunda", "errorCodeVariable")) or ed.get(q("camunda", "errorMessageVariable"))):
                self.finding("TASK", "error-code-variable", "camunda:errorCodeVariable/errorMessageVariable are not supported", **kw)
        if t == "inclusiveGateway" and not supports(self.target, "inclusiveGatewayJoin"):
            incoming = len(el.findall(q("bpmn", "incoming")))
            if incoming > 1:
                self.finding("BLOCKER", "unsupported-element", f"inclusive gateway join needs Camunda {since('inclusiveGatewayJoin')}+", **kw)

        # implementations
        if t in JOB_TASKS or (t in ("intermediateThrowEvent", "endEvent") and "messageEventDefinition" in defs):
            impl_holder = el if t != "intermediateThrowEvent" and t != "endEvent" else el.find(q("bpmn", "messageEventDefinition"))
            self._scan_implementation(impl_holder if impl_holder is not None else el, t, nid, pid, eid, file)
        if t == "businessRuleTask":
            self._scan_business_rule_task(el, attrs, nid, pid, eid, file)
        if t == "scriptTask":
            self._scan_script_task(el, attrs, nid, pid, eid, file)
        if t == "userTask":
            self._scan_user_task(el, attrs, nid, pid, eid, file)
        if t == "startEvent":
            self._scan_start_event(el, attrs, nid, pid, eid, file)
        if t == "callActivity":
            self._scan_call_activity(el, attrs, nid, pid, eid, file)
        for a in ("asyncBefore", "asyncAfter", "exclusive"):
            if a in attrs:
                self.finding("INFO", "attribute-removed", f"camunda:{a} is removed (each C8 job is its own transaction)", **kw)
        if "failedJobRetryTimeCycle" in str(etree.tostring(el)):
            self.finding("REVIEW", "attribute-removed", "camunda:failedJobRetryTimeCycle becomes a retry count; backoff moves to the worker", **kw)
        mi = el.find(q("bpmn", "multiInstanceLoopCharacteristics"))
        if mi is not None:
            self._scan_multi_instance(mi, nid, pid, eid, file)
        if el.find(q("bpmn", "standardLoopCharacteristics")) is not None:
            self.flag("has.unsupportedElements")
            self.finding("BLOCKER", "unsupported-element", "standard loop characteristics are not supported; redesign as a gateway loop or multi-instance", **kw)
        self._scan_element_extensions(el, nid, pid, file)
        # any remaining camunda:* attribute with JUEL
        for key, value in attrs.items():
            if key in ("class", "delegateExpression", "expression", "topic", "type", "decisionRef", "formKey", "formRef",
                       "assignee", "candidateUsers", "candidateGroups", "dueDate", "followUpDate", "priority",
                       "collection", "elementVariable", "resultVariable", "calledElementBinding"):
                continue
            if juel.is_juel(value):
                self.add_expression(nid, f"camunda:{key}", value, process_id=pid, element_id=eid, file=file, line=el.sourceline)

    def _scan_implementation(self, el, t, nid, pid, eid, file):
        attrs = _camunda_attrs(el)
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        job_type, kind = job_type_for(attrs)
        connector = el.find(f".//{q('camunda', 'connector')}")
        if connector is not None:
            self.flag("has.connectors")
            cid = _text(connector.find(q("camunda", "connectorId")))
            job_type, kind = (job_type or re.sub(r"[^A-Za-z0-9]+", "", cid.title()) or "connector"), "connector"
            job_type = job_type[:1].lower() + job_type[1:]
            disp = connector_disposition(cid)
            self.finding("TASK" if disp["needsDecision"] else "REVIEW", "connector",
                         f"camunda:connector '{cid}' {disp['why']}" + (f"; until then it keeps the job type '{job_type}'" if disp["needsDecision"] else ""), **kw)
        node = next(n for n in self.nodes if n["id"] == nid)
        if connector is not None:
            node["connector"] = disp
        node["implementation"] = kind
        node["jobType"] = job_type
        if kind == "class":
            self.flag("has.javaDelegates")
            node["implementationRef"] = attrs["class"]
        elif kind == "delegateExpression":
            self.flag("has.javaDelegates")
            node["implementationRef"] = attrs["delegateExpression"]
        elif kind == "expression":
            self.flag("has.javaDelegates")
            node["implementationRef"] = attrs["expression"]
            self.add_expression(nid, "camunda:expression", attrs["expression"], process_id=pid, element_id=eid,
                                file=file, line=el.sourceline)
        elif kind == "external-topic":
            self.flag("has.externalTasks")
            node["implementationRef"] = attrs["topic"]
            self.add_node({"id": f"topic:{attrs['topic']}", "type": "externalTopic", "topic": attrs["topic"], "workerClasses": []})
            self.edge(nid, f"topic:{attrs['topic']}", "implemented-by")
        if kind and kind != "connector":
            sev = "REVIEW" if job_type else "TASK"
            self.finding(sev, "job-type-derived" if job_type else "job-type-collision",
                         f"{kind} implementation → job type '{job_type}'" if job_type
                         else f"cannot derive a job type from {kind} '{node.get('implementationRef')}'", **kw)

    def _scan_business_rule_task(self, el, attrs, nid, pid, eid, file):
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        ref = attrs.get("decisionRef")
        if ref:
            self.flag("has.dmn")
            self.edge(nid, f"dmn:{ref}", "uses-decision")
            if juel.is_juel(ref):
                self.add_expression(nid, "camunda:decisionRef", ref, process_id=pid, element_id=eid, file=file, line=el.sourceline)
            self.finding("REVIEW", "decision-result-mapping",
                         f"business rule task → zeebe:calledDecision '{ref}'; mapDecisionResult='{attrs.get('mapDecisionResult', 'resultList')}' "
                         f"must be checked against the C8 result shape", **kw)
            if not attrs.get("resultVariable"):
                self.finding("REVIEW", "decision-result-mapping", "no camunda:resultVariable; C8 requires one", **kw)

    def _scan_script_task(self, el, attrs, nid, pid, eid, file):
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        fmt = (el.get("scriptFormat") or "").lower()
        script = el.find(q("bpmn", "script"))
        text = _text(script) if script is not None else attrs.get("resource", "")
        self.flag("has.scripts")
        self.add_expression(nid, "script", text, process_id=pid, element_id=eid, file=file,
                            line=el.sourceline, language=fmt or "unknown")
        node = next(n for n in self.nodes if n["id"] == nid)
        node["scriptFormat"] = fmt
        if fmt == "feel":
            self.finding("INFO", "script-feel", "FEEL script task → zeebe:script", **kw)
        else:
            node["jobType"] = f"script-{pid}-{eid}"
            self.finding("TASK", "script-to-worker", f"{fmt or 'unknown'} script task → worker '{node['jobType']}' (script kept as header c7Script)", **kw)

    def _scan_user_task(self, el, attrs, nid, pid, eid, file):
        self.flag("has.userTasks")
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        self.finding("INFO", "user-task", "user task → Camunda user task (zeebe:userTask)", **kw)
        for a in ("assignee", "candidateUsers", "candidateGroups", "dueDate", "followUpDate", "priority"):
            if a in attrs and juel.is_juel(attrs[a]):
                self.add_expression(nid, f"camunda:{a}", attrs[a], process_id=pid, element_id=eid, file=file, line=el.sourceline)
        if "priority" in attrs and not supports(self.target, "userTaskPriority"):
            self.finding("INFO", "attribute-removed", f"user task priority needs {since('userTaskPriority')}+; removed", **kw)
        self._scan_form(el, attrs, nid, pid, eid, file)

    def _scan_start_event(self, el, attrs, nid, pid, eid, file):
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        if attrs.get("initiator"):
            self.finding("TASK", "initiator", f"camunda:initiator='{attrs['initiator']}' is not supported; callers must pass it as a variable", **kw)
        is_process_start = el.getparent().tag == q("bpmn", "process")
        if is_process_start:
            self._scan_form(el, attrs, nid, pid, eid, file)

    def _scan_form(self, el, attrs, nid, pid, eid, file):
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        form_data = el.find(f".//{q('camunda', 'formData')}")
        props = el.findall(f".//{q('camunda', 'formProperty')}")
        form_key, form_ref = attrs.get("formKey"), attrs.get("formRef")
        form_id = f"form:{pid}/{eid}"
        if form_data is not None or props:
            fields = []
            for f in (form_data.findall(q("camunda", "formField")) if form_data is not None else []):
                fields.append({
                    "id": f.get("id"), "label": f.get("label"), "type": f.get("type"),
                    "defaultValue": f.get("defaultValue"), "datePattern": f.get("datePattern"),
                    "values": [{"id": v.get("id"), "name": v.get("name")} for v in f.findall(q("camunda", "value"))],
                    "validation": [{"name": c.get("name"), "config": c.get("config")}
                                   for c in f.findall(f"{q('camunda', 'validation')}/{q('camunda', 'constraint')}")],
                    "properties": {p.get("id"): p.get("value") for p in f.findall(f"{q('camunda', 'properties')}/{q('camunda', 'property')}")},
                })
            for p in props:
                fields.append({"id": p.get("id"), "label": p.get("name"), "type": p.get("type") or "string",
                               "defaultValue": p.get("default"), "required": p.get("required") == "true",
                               "readable": p.get("readable", "true") == "true", "writable": p.get("writable", "true") == "true",
                               "values": [{"id": v.get("id"), "name": v.get("name")} for v in p.findall(q("camunda", "value"))],
                               "validation": [], "properties": {}, "legacyFormProperty": True})
            self.add_node({"id": form_id, "type": "form", "surface": "generated", "owner": nid, "fields": fields,
                           "businessKey": form_data.get("businessKey") if form_data is not None else None,
                           "fieldCount": len(fields), "file": file, "line": el.sourceline})
            self.edge(nid, form_id, "uses-form")
            self.flag("has.forms")
            self.flag("has.generatedForms")
            self.finding("TASK", "form-generated", f"generated form with {len(fields)} field(s) → standard .form (review-gated)", **kw)
            return
        if form_ref or form_key:
            surface, ref = self._classify_form_key(form_key, form_ref)
            node = self.add_node({"id": form_id, "type": "form", "surface": surface, "owner": nid,
                                  "formKey": form_key, "formRef": form_ref,
                                  "formRefBinding": attrs.get("formRefBinding"), "formRefVersion": attrs.get("formRefVersion"),
                                  "resolvedFile": None, "file": file, "line": el.sourceline})
            self.edge(nid, form_id, "uses-form")
            self.flag("has.forms")
            if surface == "embedded":
                self.flag("has.embeddedForms")
                path = re.sub(r"^embedded:(app|deployment):", "", form_key)
                hit = self._find_file(path)
                node["resolvedFile"] = hit
                self.finding("BLOCKER", "form-embedded",
                             f"embedded HTML form '{form_key}' cannot be rendered by Camunda 8: decide rebuild as .form or keep as external app"
                             + ("" if hit else " (HTML file not found in input)"), **kw)
            elif surface == "camunda-form":
                self.flag("has.camundaForms")
                self.finding("REVIEW", "form-camunda", f"Camunda Form reference '{ref}' → relink by form id", **kw)
            elif surface == "expression":
                self.finding("TASK", "form-expression", f"form key is an expression '{form_key}'", **kw)
            else:
                self.flag("has.externalForms")
                self.finding("REVIEW", "form-external", f"external form key '{form_key}' → zeebe:formDefinition externalReference", **kw)
        elif local_name(el.tag) == "userTask":
            self.add_node({"id": form_id, "type": "form", "surface": "none", "owner": nid, "file": file, "line": el.sourceline})
            self.edge(nid, form_id, "uses-form")

    @staticmethod
    def _classify_form_key(form_key, form_ref):
        if form_ref:
            return "camunda-form", form_ref
        fk = form_key.strip()
        if juel.is_juel(fk):
            return "expression", fk
        if fk.startswith("embedded:"):
            return "embedded", fk
        if fk.startswith("camunda-forms:"):
            return "camunda-form", fk.split(":")[-1]
        return "external", fk

    def _find_file(self, rel_path: str) -> str | None:
        name = Path(rel_path).name
        for p in iter_files(self.snap):
            if p.name == name:
                return self.rel(p)
        return None

    def _scan_call_activity(self, el, attrs, nid, pid, eid, file):
        self.flag("has.callActivity")
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        called = el.get("calledElement")
        node = next(n for n in self.nodes if n["id"] == nid)
        node["calledElement"] = called
        if called:
            if juel.is_juel(called):
                self.add_expression(nid, "calledElement", called, process_id=pid, element_id=eid, file=file, line=el.sourceline)
            else:
                self.edge(nid, f"proc:{called}", "calls-process")
        ins = el.findall(f"{q('bpmn', 'extensionElements')}/{q('camunda', 'in')}")
        outs = el.findall(f"{q('bpmn', 'extensionElements')}/{q('camunda', 'out')}")
        node["inputs"] = [dict(i.attrib) for i in ins]
        node["outputs"] = [dict(o.attrib) for o in outs]
        node["businessKeyIntent"] = None
        self.finding("REVIEW", "call-activity-mapping", f"call activity → zeebe:calledElement processId='{called}' with explicit mappings", **kw)
        for m in ins + outs:
            a = {local_name(k): v for k, v in m.attrib.items()}
            if a.get("local") == "true":
                self.finding("TASK", "call-activity-unsupported", "camunda:in/out local='true' is not supported", **kw)
            if "businessKey" in a:
                self.flag("has.businessKey")
                node["businessKeyIntent"] = ("inherit-parent" if re.sub(r"\s", "", a["businessKey"]) in
                                             ("#{execution.processBusinessKey}", "${execution.processBusinessKey}")
                                             else "custom")
                sev = "INFO" if supports(self.target, "businessIdInheritance") else "TASK"
                self.finding(sev, "business-key", "business key propagation to the called process"
                             + (f" maps to business id inheritance ({since('businessIdInheritance')}+)" if sev == "INFO" else f" is not supported below {since('businessIdInheritance')}; pass it as a variable"), **kw)
            if a.get("sourceExpression"):
                self.add_expression(nid, "camunda:in/out sourceExpression", a["sourceExpression"], process_id=pid,
                                    element_id=eid, file=file, line=m.sourceline)
        for a in ("variableMappingClass", "variableMappingDelegateExpression", "calledElementVersion", "caseRef"):
            if a in attrs:
                self.finding("TASK", "call-activity-unsupported", f"camunda:{a} is not supported", **kw)

    def _scan_multi_instance(self, mi, nid, pid, eid, file):
        self.flag("has.multiInstance")
        a = _camunda_attrs(mi)
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=mi.sourceline)
        node = next(n for n in self.nodes if n["id"] == nid)
        node["multiInstance"] = {"isSequential": mi.get("isSequential") == "true", "collection": a.get("collection"),
                                 "elementVariable": a.get("elementVariable"),
                                 "loopCardinality": _text(mi.find(q("bpmn", "loopCardinality"))) or None,
                                 "completionCondition": _text(mi.find(q("bpmn", "completionCondition"))) or None}
        if a.get("collection"):
            self.finding("REVIEW", "multi-instance", "multi-instance collection → zeebe:loopCharacteristics inputCollection", **kw)
            if juel.is_juel(a["collection"]):
                self.add_expression(nid, "camunda:collection", a["collection"], process_id=pid, element_id=eid, file=file, line=mi.sourceline)
        elif node["multiInstance"]["loopCardinality"]:
            self.finding("REVIEW", "loop-cardinality", "loopCardinality → inputCollection over a generated range", **kw)
        for key in ("loopCardinality", "completionCondition"):
            text = node["multiInstance"][key]
            if text:
                self.add_expression(nid, key, text, process_id=pid, element_id=eid, file=file, line=mi.sourceline)

    def _scan_timer(self, el, t, nid, pid, eid, file):
        ted = el.find(q("bpmn", "timerEventDefinition"))
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file, line=el.sourceline)
        for kind in ("timeDate", "timeDuration", "timeCycle"):
            x = ted.find(q("bpmn", kind)) if ted is not None else None
            if x is None:
                continue
            text = _text(x)
            if juel.is_juel(text):
                self.add_expression(nid, f"timer/{kind}", text, process_id=pid, element_id=eid, file=file, line=x.sourceline)
            interrupting = el.get("cancelActivity", "true") == "true" if t == "boundaryEvent" else True
            ok = (kind == "timeDate"
                  or (kind == "timeDuration" and t in ("boundaryEvent", "intermediateCatchEvent")
                      or (kind == "timeDuration" and t == "startEvent" and el.getparent().get("triggeredByEvent") == "true"))
                  or (kind == "timeCycle" and (t == "startEvent" or not interrupting)))
            if not ok:
                self.finding("WARNING", "timer-unsupported", f"{kind} on {t} is not supported in Camunda 8", **kw)
            elif kind == "timeCycle" and t == "startEvent":
                self.finding("REVIEW", "timer", "timer start event: deploying a new version cancels the previous version's timer", **kw)
            elif t == "startEvent" and el.getparent().get("triggeredByEvent") != "true":
                self.finding("INFO", "timer-deployment",
                             f"timer start event ({kind}): deploying a new version replaces the previous version's timer", **kw)

    def _scan_element_extensions(self, el, nid, pid, file):
        ext = el.find(q("bpmn", "extensionElements"))
        if ext is None:
            return
        eid = el.get("id")
        kw = dict(node_id=nid, element_id=eid, process_id=pid, file=file)
        node = next(n for n in self.nodes if n["id"] == nid)
        summary = node.setdefault("extensions", {})
        for lst in ext.findall(q("camunda", "executionListener")):
            self.flag("has.executionListeners")
            event = lst.get("event")
            impl = {k: v for k, v in lst.attrib.items() if k in ("class", "delegateExpression", "expression")}
            script = lst.find(q("camunda", "script"))
            summary.setdefault("executionListeners", []).append({"event": event, **impl, "script": script is not None})
            ok = supports(self.target, "executionListener") and event in ("start", "end") and script is None
            if local_name(el.tag) == "startEvent" and event == "start":
                self.flag("has.startEventStartListener")
                self.finding("TASK", "execution-listener-unsupported",
                             "start listener on a start event is not supported; relocate to the process with approval", line=lst.sourceline, **kw)
            elif ok:
                jt, _ = job_type_for({k: v for k, v in impl.items()})
                self.finding("TASK", "execution-listener", f"execution listener '{event}' → zeebe:executionListener job type '{jt}'",
                             line=lst.sourceline, **kw)
            else:
                self.finding("TASK", "execution-listener-unsupported",
                             f"execution listener '{event}'{' (script)' if script is not None else ''} has no C8 equivalent at {self.target}",
                             line=lst.sourceline, **kw)
            for v in impl.values():
                if juel.is_juel(v) and "expression" in impl:
                    self.add_expression(nid, "executionListener/expression", v, process_id=pid, element_id=eid,
                                        file=file, line=lst.sourceline)
            for fld in lst.findall(q("camunda", "field")):
                self.finding("REVIEW", "field-injection", f"listener field '{fld.get('name')}' → input mapping/header", line=fld.sourceline, **kw)
        for lst in ext.findall(q("camunda", "taskListener")):
            self.flag("has.taskListeners")
            event = lst.get("event")
            impl = {k: v for k, v in lst.attrib.items() if k in ("class", "delegateExpression", "expression")}
            summary.setdefault("taskListeners", []).append({"event": event, **impl})
            if event == "timeout":
                self.finding("TASK", "task-listener", "timeout task listener has no C8 equivalent; use a non-interrupting boundary timer", line=lst.sourceline, **kw)
            elif supports(self.target, "taskListener"):
                jt, _ = job_type_for(impl)
                self.finding("TASK", "task-listener", f"task listener '{event}' → zeebe:taskListener job type '{jt}'", line=lst.sourceline, **kw)
            else:
                self.finding("TASK", "task-listener", f"task listeners need Camunda {since('taskListener')}+", line=lst.sourceline, **kw)
        for io in ext.findall(q("camunda", "inputOutput")):
            for p in list(io):
                if not isinstance(p.tag, str):
                    continue
                complex_child = next((c for c in p if isinstance(c.tag, str)), None)
                summary.setdefault("inputOutput", []).append({"kind": local_name(p.tag), "name": p.get("name"),
                                                              "valueKind": local_name(complex_child.tag) if complex_child is not None else "text"})
                if complex_child is not None and local_name(complex_child.tag) in ("map", "list", "script"):
                    self.finding("WARNING", "input-output-complex",
                                 f"{local_name(p.tag)} '{p.get('name')}' uses camunda:{local_name(complex_child.tag)}; rewrite as a FEEL context/list",
                                 line=p.sourceline, **kw)
                elif (p.text or "").strip():
                    self.add_expression(nid, f"{local_name(p.tag)}:{p.get('name')}", p.text.strip(), process_id=pid,
                                        element_id=eid, file=file, line=p.sourceline)
        for fld in ext.findall(q("camunda", "field")):
            summary.setdefault("fields", []).append(fld.get("name"))
            self.finding("REVIEW", "field-injection", f"field injection '{fld.get('name')}' → zeebe:input", line=fld.sourceline, **kw)

    # ------------------------------------------------------------------ DMN
    def scan_dmn(self, path: Path):
        self.flag("has.dmn")
        tree = parse_xml(path)
        root = tree.getroot()
        file = self.rel(path)
        dmn_ns = ns_of(root.tag)
        version = DMN_LEGACY_NS.get(dmn_ns, "unknown")
        for dec in root.iter(f"{{{dmn_ns}}}decision"):
            did = dec.get("id")
            nid = f"dmn:{did}"
            table = dec.find(f"{{{dmn_ns}}}decisionTable")
            langs, inputs, outputs, rules = set(), [], [], 0
            hit, agg = None, None
            kw = dict(node_id=nid, element_id=did, file=file, line=dec.sourceline)
            if table is not None:
                hit, agg = table.get("hitPolicy", "UNIQUE"), table.get("aggregation")
                for inp in table.findall(f"{{{dmn_ns}}}input"):
                    ie = inp.find(f"{{{dmn_ns}}}inputExpression")
                    if ie is not None and ie.get("expressionLanguage"):
                        langs.add(ie.get("expressionLanguage").lower())
                    if inp.get(f"{{{CAMUNDA_DMN_NS}}}inputVariable"):
                        self.finding("TASK", "dmn-input-variable", f"input '{inp.get('label') or inp.get('id')}' uses camunda:inputVariable", **kw)
                    inputs.append({"id": inp.get("id"), "label": inp.get("label"),
                                   "expression": _text(ie.find(f"{{{dmn_ns}}}text")) if ie is not None else None,
                                   "typeRef": ie.get("typeRef") if ie is not None else None})
                for out in table.findall(f"{{{dmn_ns}}}output"):
                    outputs.append({"id": out.get("id"), "name": out.get("name"), "typeRef": out.get("typeRef")})
                for entry in table.iter(f"{{{dmn_ns}}}inputEntry", f"{{{dmn_ns}}}outputEntry"):
                    if entry.get("expressionLanguage"):
                        langs.add(entry.get("expressionLanguage").lower())
                rules = len(table.findall(f"{{{dmn_ns}}}rule"))
                if hit in ("PRIORITY", "OUTPUT ORDER"):
                    self.finding("TASK", "dmn-hit-policy", f"hit policy {hit} is not supported in Camunda 8; redesign", **kw)
                types = {i.get("typeRef") for i in inputs} | {o.get("typeRef") for o in outputs}
                if types & {"long", "double", "integer"}:
                    self.finding("REVIEW", "dmn-type", "typeRef long/double/integer → number", **kw)
            lit = dec.find(f"{{{dmn_ns}}}literalExpression")
            if lit is not None and lit.get("expressionLanguage"):
                langs.add(lit.get("expressionLanguage").lower())
            non_feel = sorted(l for l in langs if l not in ("feel", "https://www.omg.org/spec/dmn/20191111/feel/"))
            if non_feel:
                self.finding("TASK", "dmn-expression-language", f"non-FEEL expression language(s) {non_feel}", **kw)
            if version != "1.3":
                self.finding("INFO", "dmn-namespace", f"DMN {version} namespace → DMN 1.3", **kw)
            for a in ("historyTimeToLive", "versionTag"):
                if dec.get(f"{{{CAMUNDA_DMN_NS}}}{a}"):
                    self.finding("INFO", "attribute-removed", f"camunda:{a} on decision is removed", **kw)
            self.add_node({"id": nid, "type": "decision", "decisionId": did, "name": dec.get("name"), "file": file,
                           "definitionsId": root.get("id"), "dmnVersion": version, "hitPolicy": hit, "aggregation": agg,
                           "expressionLanguages": sorted(langs), "inputs": inputs, "outputs": outputs,
                           "ruleCount": rules, "literalExpression": lit is not None, "line": dec.sourceline,
                           "requiredDecisions": [r.get("href", "").lstrip("#") for r in dec.iter(f"{{{dmn_ns}}}requiredDecision")]})

    def scan_cmmn(self, path: Path):
        self.flag("has.cmmn")
        nid = f"cmmn:{self.rel(path)}"
        self.add_node({"id": nid, "type": "cmmn", "file": self.rel(path)})
        self.finding("BLOCKER", "cmmn", "CMMN is not supported in Camunda 8; redesign the case in BPMN", node_id=nid, file=self.rel(path))

    def scan_form(self, path: Path):
        file = self.rel(path)
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            self.finding("WARNING", "form-camunda", "form file is not valid JSON", file=file)
            return
        fid = data.get("id") or path.stem
        nid = f"formfile:{fid}"
        self.add_node({"id": nid, "type": "formFile", "formId": fid, "file": file,
                       "executionPlatform": data.get("executionPlatform"), "schemaVersion": data.get("schemaVersion")})
        # A Camunda Form file counts even when no task in the BPMN points at it.
        self.flag("has.forms")
        self.flag("has.camundaForms")
        if "${" in path.read_text(encoding="utf-8"):
            self.finding("TASK", "form-camunda", f"Camunda Form '{fid}' contains JUEL", node_id=nid, file=file)

    def scan_html_form(self, path: Path):
        file = self.rel(path)
        text = path.read_text(encoding="utf-8", errors="replace")
        vars_ = sorted(set(re.findall(r'cam-variable-name\s*=\s*"([^"]+)"', text)))
        self.flag("has.forms")
        self.flag("has.embeddedForms")
        self.add_node({"id": f"html:{file}", "type": "htmlForm", "file": file, "variables": vars_,
                       "hasScript": "cam-script" in text or "<script" in text})

    # ------------------------------------------------------------------ Java / tests / config
    _ROLE_PATTERNS = [
        ("java-delegate", re.compile(r"implements\s+[^{]*\bJavaDelegate\b")),
        ("execution-listener", re.compile(r"implements\s+[^{]*\bExecutionListener\b")),
        ("task-listener", re.compile(r"implements\s+[^{]*\bTaskListener\b")),
        ("external-task-handler", re.compile(r"implements\s+[^{]*\bExternalTaskHandler\b|@ExternalTaskSubscription")),
        ("incident-handler", re.compile(r"implements\s+[^{]*\bIncidentHandler\b")),
        ("engine-plugin", re.compile(r"implements\s+[^{]*\bProcessEnginePlugin\b|extends\s+AbstractProcessEnginePlugin")),
        ("process-application", re.compile(r"@EnableProcessApplication|@ProcessApplication|extends\s+\w*ProcessApplication")),
    ]
    _ENGINE_API = re.compile(r"\b(RuntimeService|TaskService|RepositoryService|HistoryService|ManagementService|IdentityService|"
                             r"FormService|DecisionService|ExternalTaskService|ProcessEngine|CaseService|FilterService|AuthorizationService)\b")
    _API_CALL = re.compile(r"\b(runtimeService|taskService|repositoryService|historyService|managementService|identityService|"
                           r"decisionService|processEngine|formService)\s*\.\s*(\w+)\s*\(")

    def scan_java(self, path: Path):
        text = path.read_text(encoding="utf-8", errors="replace")
        if "org.camunda.bpm" not in text and "camunda" not in text.lower():
            # domain class – record only its name so @JobWorker targets can be found later
            m = re.search(r"^\s*package\s+([\w.]+)\s*;", text, re.M)
            cls = re.search(r"\b(?:class|interface|record|enum)\s+(\w+)", text)
            if cls:
                fqcn = f"{m.group(1)}.{cls.group(1)}" if m else cls.group(1)
                self.add_node({"id": f"java:{fqcn}", "type": "javaClass", "fqcn": fqcn, "file": self.rel(path),
                               "roles": ["domain"], "c7Imports": []})
            return
        self.flag("has.javaCode")
        file = self.rel(path)
        pkg = re.search(r"^\s*package\s+([\w.]+)\s*;", text, re.M)
        cls = re.search(r"\b(?:public\s+)?(?:abstract\s+|final\s+)*(?:class|interface|record|enum)\s+(\w+)", text)
        if not cls:
            return
        simple = cls.group(1)
        fqcn = f"{pkg.group(1)}.{simple}" if pkg else simple
        nid = f"java:{fqcn}"
        roles = [r for r, rx in self._ROLE_PATTERNS if rx.search(text)]
        bean = None
        bm = re.search(r'@(?:Component|Service|Named|Repository)\s*\(\s*(?:value\s*=\s*)?"([^"]+)"\s*\)', text)
        if bm:
            bean = bm.group(1)
        elif re.search(r"@(?:Component|Service|Named|Repository|Configuration)\b", text):
            bean = default_bean_name(simple)
        if bean:
            roles.append("spring-bean")
        api_calls = sorted({f"{m.group(1)}.{m.group(2)}" for m in self._API_CALL.finditer(text)})
        if self._ENGINE_API.search(text) or api_calls:
            roles.append("engine-client")
            self.flag("has.engineApiCalls")
        # A decision evaluated from Java is a decision to migrate even when no .dmn file is in the folder (it may sit in a jar or another module).
        if re.search(r"\b(?:DecisionService|evaluateDecision\w*)\b", text):
            self.flag("has.dmn")
        imports = sorted(set(re.findall(r"^\s*import\s+(org\.camunda\.bpm\.[\w.*]+)\s*;", text, re.M)))
        topics = re.findall(r'@ExternalTaskSubscription\s*\(\s*(?:topicName\s*=\s*)?"([^"]+)"', text)
        topics += re.findall(r'\.subscribe\(\s*"([^"]+)"\s*\)', text)
        node = self.add_node({"id": nid, "type": "javaClass", "fqcn": fqcn, "file": file, "roles": sorted(set(roles)),
                              "beanName": bean, "c7Imports": imports, "engineApiCalls": api_calls, "topics": topics,
                              "throwsBpmnError": "BpmnError" in text, "line": cls.start() and text[:cls.start()].count("\n") + 1})
        if "@SpringBootApplication" in text:
            self.flag("has.springBoot")
        kw = dict(node_id=nid, file=file)
        if "java-delegate" in roles:
            self.flag("has.javaDelegates")
            self.finding("TASK", "transaction-boundary",
                         f"{simple}: JavaDelegate → @JobWorker; confirm it did not rely on the C7 engine transaction", **kw)
        for call in api_calls:
            line = text[:text.find(call.split(".")[1])].count("\n") + 1
            self.finding("TASK", "engine-api", f"{simple}: {call}(...) → CamundaClient", line=line, **kw)
        for m in self._API_CALL.finditer(text):
            if re.fullmatch(r"create\w*Query", m.group(2)):
                self.flag("has.eventualConsistencyQueries")
                self.finding("REVIEW", "eventual-consistency",
                             f"{simple}: {m.group(1)}.{m.group(2)}() becomes a C8 search request; results are eventually "
                             "consistent, so do not rely on read-after-write", line=text[:m.start()].count("\n") + 1, **kw)
        if "incident-handler" in roles:
            self.flag("has.incidentHandler")
            self.finding("TASK", "incident-handler", f"{simple}: custom IncidentHandler has no C8 equivalent", **kw)
        if "engine-plugin" in roles:
            self.flag("has.processEnginePlugin")
            self.finding("TASK", "engine-plugin", f"{simple}: ProcessEnginePlugin has no C8 equivalent", **kw)
        if re.search(r"\bbusinessKey\b|BusinessKey\(", text):
            self.flag("has.businessKey")
            self.finding("TASK", "business-key", f"{simple}: uses businessKey → business id ({since('businessId')}+) or a variable", **kw)
        if re.search(r"ObjectValue|serializationDataFormat|Variables\.objectValue|JAVA_SERIALIZED|fileValue\(", text):
            self.finding("TASK", "java-serialized-variable", f"{simple}: typed/serialized/file variables → JSON", **kw)

    def scan_test(self, path: Path):
        text = path.read_text(encoding="utf-8", errors="replace")
        if "org.camunda.bpm" not in text:
            return self.scan_java(path) if "camunda" in text.lower() else None
        self.flag("has.c7Tests")
        file = self.rel(path)
        pkg = re.search(r"^\s*package\s+([\w.]+)\s*;", text, re.M)
        cls = re.search(r"\bclass\s+(\w+)", text)
        if not cls:
            return
        fqcn = f"{pkg.group(1)}.{cls.group(1)}" if pkg else cls.group(1)
        kind = "unit"
        if "org.camunda.bpm.scenario" in text:
            kind = "scenario"
        elif re.search(r"DmnEngine|DecisionService|DmnDecisionResult", text) and "ProcessInstance" not in text:
            kind = "dmn"
        elif "SpringBootTest" in text or "SpringJUnit" in text:
            kind = "spring"
        elif "ProcessEngineExtension" in text:
            kind = "engine-junit5"
        elif "ProcessEngineRule" in text:
            kind = "engine-junit4"
        if kind in ("unit", "spring", "engine-junit4", "engine-junit5") and ("BpmnAwareTests" in text or "assertions.bpmn" in text):
            kind = "bpm-assert" if kind == "unit" else kind
        deploys = re.findall(r'@Deployment\s*\(\s*resources\s*=\s*\{?([^})]*)', text)
        resources = sorted({r.strip().strip('"') for d in deploys for r in d.split(",") if r.strip()})
        if re.search(r"io\.cucumber|com\.tngtech\.jgiven|org\.jboss\.arquillian|CaseService|\.cmmn\b|CaseInstance", text):
            migration_class = "Report only"
        elif (re.search(r"ProcessEngineRule|ProcessEngineExtension|@Deployment\b|BpmnAwareTests|assertions\.bpmn", text)
              or kind in ("scenario", "dmn")):
            migration_class = "Migrate to CPT"
        else:
            migration_class = "Migrate"
        methods = re.findall(r"@Test\b[^;{]*?(?:public\s+)?void\s+(\w+)\s*\(", text, re.S)
        for m in methods or ["<class>"]:
            nid = f"test:{fqcn}#{m}"
            self.add_node({"id": nid, "type": "test", "fqcn": fqcn, "method": m, "kind": kind, "file": file, "deploys": resources,
                           "migrationClass": migration_class})
        handling = "report-only" if not supports(self.target, "processTestMigration") else "migrate-to-cpt"
        self.findings.add("REVIEW", "test-migration", f"{fqcn}: {len(methods)} {kind} test(s) → {handling}",
                          node_id=f"test:{fqcn}#{methods[0] if methods else '<class>'}", file=file, target=self.target)

    _HTTP_PATTERNS = [
        ("endpoint", re.compile(r"@(?:Get|Post|Put|Delete|Patch|Request)Mapping\b")),
        ("rest-template", re.compile(r"\bRestTemplate\b")),
        ("web-client", re.compile(r"\bWebClient\b")),
        ("http-client", re.compile(r"\bHttpClient\b|\bHttpURLConnection\b")),
        ("engine-rest", re.compile(r"/engine-rest")),
    ]
    _DOC_GLOBS = ("README*", "docs/**/*.md")
    _CI_GLOBS = (".github/workflows/*", "Jenkinsfile", ".gitlab-ci.yml", "azure-pipelines.yml")

    def _scan_http(self, path: Path):
        """HTTP topology of production code: controllers, outbound HTTP clients, /engine-rest callers."""
        text = path.read_text(encoding="utf-8", errors="replace")
        file = self.rel(path)
        if re.search(r"@(?:Rest)?Controller\b", text):
            kinds = self._HTTP_PATTERNS
        else:
            kinds = [k for k in self._HTTP_PATTERNS if k[0] != "endpoint"]
        for kind, rx in kinds:
            m = rx.search(text)
            if not m:
                continue
            line = text[:m.start()].count("\n") + 1
            nid = f"http:{file}:{kind}"
            self.add_node({"id": nid, "type": "httpUsage", "kind": kind, "file": file, "line": line})
            self.flag("has.httpTopology")
            # An outbound HTTP call is what the REST connector replaces, so the connector skill applies.
            if kind not in ("endpoint", "engine-rest"):
                self.flag("has.connectors")
            sev = "REVIEW" if kind == "engine-rest" else "INFO"
            msg = ("calls the C7 /engine-rest API; no C8 equivalent, use the Orchestration Cluster REST API"
                   if kind == "engine-rest" else f"HTTP {kind} in production code; include in the HTTP topology decision")
            self.finding(sev, "http-topology", f"{Path(file).name}: {msg}", node_id=nid, file=file, line=line)

    def _scan_docs_ci(self):
        for node_id, label, globs in (("docs:inventory", "docs", self._DOC_GLOBS), ("ci:inventory", "ci", self._CI_GLOBS)):
            files = sorted({p.relative_to(self.source_root).as_posix() for g in globs
                            for p in self.source_root.glob(g) if p.is_file()}) if self.source_root.is_dir() else []
            if not files:
                continue
            self.add_node({"id": node_id, "type": f"{label}Inventory", "files": files})
            self.finding("INFO", f"{label}-inventory", f"{len(files)} {label} file(s): {', '.join(files)}", node_id=node_id)

    def scan_build(self, path: Path):
        text = path.read_text(encoding="utf-8", errors="replace")
        deps = sorted(set(re.findall(r"<artifactId>(camunda-[\w.-]+)</artifactId>", text))) or \
            sorted(set(re.findall(r"['\"]org\.camunda\.[\w.]+:(camunda-[\w.-]+)", text)))
        name = re.search(r"<name>([^<$]+)</name>", text)
        art = re.search(r"<artifactId>([^<]+)</artifactId>\s*(?:<version>|<packaging>|<name>|<description>)", text)
        self.add_node({"id": f"build:{self.rel(path)}", "type": "build", "file": self.rel(path), "camundaDependencies": deps,
                       "projectName": name.group(1).strip() if name else None,
                       "artifactId": art.group(1).strip() if art else None,
                       "springBoot": "spring-boot" in text})
        if "spring-boot" in text:
            self.flag("has.springBoot")
        if deps:
            self.flag("has.javaCode")
        if any(d.startswith("camunda-connect") for d in deps):
            self.flag("has.connectors")

    def scan_config(self, path: Path):
        text = path.read_text(encoding="utf-8", errors="replace")
        keys = sorted(set(re.findall(r"^\s*(camunda\.bpm[\w.\-\[\]]*)\s*[=:]", text, re.M)))
        if not keys and re.search(r"^\s*camunda\s*:\s*$", text, re.M) and re.search(r"^\s+bpm\s*:", text, re.M):
            keys = ["camunda.bpm (yaml)"]
        if keys or path.name == "processes.xml":
            nid = f"cfg:{self.rel(path)}"
            self.add_node({"id": nid, "type": "config", "file": self.rel(path), "keys": keys})
            self.findings.add("REVIEW", "engine-api", f"{path.name}: camunda.bpm.* configuration → camunda.client.*"
                              if keys else "processes.xml is not used in Camunda 8", node_id=nid, file=self.rel(path), target=self.target)

    # ------------------------------------------------------------------ linking
    def _link_implementations(self):
        java = [n for n in self.nodes if n["type"] == "javaClass"]
        by_fqcn = {n["fqcn"]: n for n in java}
        by_simple = {}
        for n in java:
            by_simple.setdefault(n["fqcn"].rsplit(".", 1)[-1], []).append(n)
        by_bean = {n["beanName"]: n for n in java if n.get("beanName")}
        for el in [n for n in self.nodes if n["type"] == "element"]:
            ref = el.get("implementationRef")
            impl = el.get("implementation")
            target = None
            if impl == "class":
                target = by_fqcn.get(ref) or (by_simple.get(ref.rsplit(".", 1)[-1]) or [None])[0]
            elif impl in ("delegateExpression", "expression"):
                m = re.match(r"\s*[$#]\{\s*([A-Za-z_$][\w$]*)", ref or "")
                target = by_bean.get(m.group(1)) if m else None
            if target:
                self.edge(el["id"], target["id"], "implemented-by")
            for kind in ("executionListeners", "taskListeners"):
                for lst in el.get("extensions", {}).get(kind, []):
                    t = None
                    if lst.get("class"):
                        t = by_fqcn.get(lst["class"]) or (by_simple.get(lst["class"].rsplit(".", 1)[-1]) or [None])[0]
                    elif lst.get("delegateExpression"):
                        m = re.match(r"\s*[$#]\{\s*([A-Za-z_$][\w$]*)", lst["delegateExpression"])
                        t = by_bean.get(m.group(1)) if m else None
                    if t:
                        self.edge(el["id"], t["id"], "listens-on", event=lst.get("event"))
        for topic in [n for n in self.nodes if n["type"] == "externalTopic"]:
            for j in java:
                if topic["topic"] in j.get("topics", []):
                    topic["workerClasses"].append(j["fqcn"])
                    self.edge(topic["id"], j["id"], "implemented-by")
        processes = {n["processId"]: n for n in self.nodes if n["type"] == "process"}
        for t in [n for n in self.nodes if n["type"] == "test"]:
            for res in t.get("deploys", []):
                for p in processes.values():
                    if Path(p["file"]).name == Path(res).name:
                        self.edge(t["id"], p["id"], "deploys")
                        self.edge(p["id"], t["id"], "tested-by")
        # job type collisions: same job type, different implementation refs
        seen: dict[str, set] = {}
        for el in self.nodes:
            if el.get("type") == "element" and el.get("jobType"):
                seen.setdefault(el["jobType"], set()).add(el.get("implementationRef") or el.get("bpmnType"))
        for jt, refs in seen.items():
            if len(refs) > 1:
                self.findings.add("TASK", "job-type-collision",
                                  f"job type '{jt}' is derived from different implementations {sorted(refs)}; use a dispatcher worker",
                                  target=self.target)

    def _derive_flags(self):
        for name in ALL_FLAGS:
            self.flags.setdefault(name, False)


ALL_FLAGS = ["has.bpmn", "has.dmn", "has.cmmn", "has.forms", "has.generatedForms", "has.embeddedForms", "has.camundaForms",
             "has.externalForms", "has.juel", "has.juelMethodCalls", "has.scripts", "has.javaDelegates", "has.externalTasks",
             "has.executionListeners", "has.taskListeners", "has.connectors", "has.multiInstance", "has.callActivity",
             "has.timers", "has.messages", "has.signals", "has.compensation", "has.unsupportedElements", "has.userTasks",
             "has.javaCode", "has.springBoot", "has.engineApiCalls", "has.c7Tests", "has.businessKey",
             "has.httpTopology", "has.incidentHandler", "has.processEnginePlugin", "has.startEventStartListener",
             "has.eventualConsistencyQueries"]
