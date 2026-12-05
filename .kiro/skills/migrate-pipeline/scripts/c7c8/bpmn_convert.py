"""Builtin Camunda 7 -> 8 BPMN converter (deterministic pass, standard §3–§5).

Operates on an lxml tree in place: rewrites `camunda:*` attributes and extension elements into
`zeebe:*`, translates JUEL to FEEL, preserves every id and the complete BPMN DI. Constructs that
need a human decision are left recognizable and reported as findings.
"""
from __future__ import annotations

import re

from lxml import etree

from . import juel
from .common import NS, local_name, ns_of, q, since, supports
from .connect import connector_disposition
from .inventory import UNSUPPORTED, job_type_for

C = NS["camunda"]
Z = NS["zeebe"]
TASK_LISTENER_EVENTS = {"create": "creating", "assignment": "assigning", "update": "updating",
                        "complete": "completing", "delete": "canceling"}


class Converter:
    def __init__(self, tree, target: str, file_label: str, connector_decisions: dict | None = None):
        # element node id (el:<process>/<element>) -> the person's recorded decision for that connector task
        self.connector_decisions = connector_decisions or {}
        self.tree = tree
        self.root = tree.getroot()
        self.target = target
        self.file = file_label
        self.findings: list[dict] = []
        self.mappings: list[dict] = []
        self._pid = None

    # ------------------------------------------------------------------ helpers
    def find(self, sev, cat, msg, el=None, auto=False):
        eid = el.get("id") if el is not None else None
        self.findings.append({"severity": sev, "category": cat, "message": msg, "processId": self._pid,
                              "elementId": eid, "file": self.file, "line": el.sourceline if el is not None else None,
                              "autoFix": auto})

    def ext(self, el, create=True):
        e = el.find(q("bpmn", "extensionElements"))
        if e is None and create:
            e = etree.Element(q("bpmn", "extensionElements"))
            pos = 0
            for i, child in enumerate(el):
                if isinstance(child.tag, str) and local_name(child.tag) == "documentation":
                    pos = i + 1
            el.insert(pos, e)
        return e

    def zeebe(self, el, local, **attrs):
        """Get-or-create a zeebe:<local> child in el's extensionElements and set attrs."""
        ext = self.ext(el)
        z = ext.find(f"{{{Z}}}{local}")
        if z is None:
            z = etree.SubElement(ext, f"{{{Z}}}{local}")
        for k, v in attrs.items():
            if v is not None:
                z.set(k, str(v))
        return z

    def feel(self, text, el, where, *, literal_as_string=False):
        """Translate a C7 value to a C8 value. Returns the new value or None when untranslatable."""
        if text is None:
            return None
        if not juel.is_juel(text):
            if literal_as_string:
                return "=" + juel._feel_string(text)
            return text
        res = juel.translate(text)
        if res.feel is None:
            cat = "juel-execution-access" if res.classification == "execution-access" else "juel-method-call"
            self.find("TASK", cat, f"{where}: '{text}' cannot be translated to FEEL ({res.reason})", el)
            return None
        if res.review:
            self.find("REVIEW", "juel-simple", f"{where}: '{text}' → '={res.feel}' (heuristic mapping, verify)", el, auto=True)
        return "=" + res.feel

    @staticmethod
    def camunda_attrs(el):
        return {local_name(k): v for k, v in el.attrib.items() if ns_of(k) == C}

    @staticmethod
    def drop_camunda_attrs(el):
        for k in [k for k in el.attrib if ns_of(k) == C]:
            del el.attrib[k]

    def map(self, el, c8type=None, status=None, job_type=None, notes=None):
        sev_rank = {"INFO": 0, "REVIEW": 1, "WARNING": 2, "TASK": 2, "BLOCKER": 3}
        own = [f for f in self.findings if f["elementId"] == el.get("id") and f["processId"] == self._pid]
        worst = max((sev_rank[f["severity"]] for f in own), default=0)
        if status is None:
            status = {0: "converted", 1: "converted-review", 2: "manual", 3: "blocked"}[worst]
        self.mappings.append({"c7NodeId": f"el:{self._pid}/{el.get('id')}", "processId": self._pid,
                              "elementId": el.get("id"), "c7Type": self._c7type.get(el.get("id"), local_name(el.tag)),
                              "c8Type": c8type or local_name(el.tag), "status": status, "jobType": job_type,
                              "notes": notes or ""})

    # ------------------------------------------------------------------ entry
    def run(self):
        self._c7type = {}
        for proc in self.root.iter(q("bpmn", "process")):
            self._pid = proc.get("id")
            for el in proc.iter():
                if isinstance(el.tag, str) and ns_of(el.tag) == NS["bpmn"] and el.get("id"):
                    self._c7type[el.get("id")] = local_name(el.tag)
            self.convert_process(proc)
            for el in list(proc.iter()):
                if not isinstance(el.tag, str) or ns_of(el.tag) != NS["bpmn"] or el is proc:
                    continue
                t = local_name(el.tag)
                if t == "sequenceFlow":
                    self.convert_flow(el)
                elif el.get("id") and (t.endswith(("Task", "Event", "Gateway")) or t in (
                        "task", "subProcess", "adHocSubProcess", "transaction", "callActivity")):
                    self.convert_flow_node(el)
        self._pid = None
        # camunda:* leftovers outside processes (collaboration, participants, message flows, lanes)
        for el in self.root.iter():
            if isinstance(el.tag, str) and ns_of(el.tag) == NS["bpmn"] and any(ns_of(k) == C for k in el.attrib):
                if local_name(el.tag) not in ("message", "error", "escalation", "signal"):
                    self.drop_camunda_attrs(el)
            if isinstance(el.tag, str) and local_name(el.tag) == "extensionElements" and el.getparent() is not None                     and local_name(el.getparent().tag) in ("collaboration", "participant", "messageFlow", "lane", "laneSet"):
                for child in [c for c in el if isinstance(c.tag, str) and ns_of(c.tag) == C]:
                    el.remove(child)
        for msg in self.root.iter(q("bpmn", "message")):
            name = msg.get("name")
            if name and juel.is_juel(name):
                new = self.feel(name, msg, "message name")
                if new:
                    msg.set("name", new)
        for err in self.root.iter(q("bpmn", "error"), q("bpmn", "escalation")):
            code = err.get("errorCode") or err.get("escalationCode")
            if code and juel.is_juel(code):
                self.find("TASK", "error-code-variable", f"{local_name(err.tag)} code '{code}' is an expression; C8 needs a static code", err)
            self.drop_camunda_attrs(err)
        for sig in self.root.iter(q("bpmn", "signal")):
            if sig.get("name") and juel.is_juel(sig.get("name")):
                new = self.feel(sig.get("name"), sig, "signal name")
                if new:
                    sig.set("name", new)
        self.finish_definitions()
        return self

    # ------------------------------------------------------------------ process
    def convert_process(self, proc):
        attrs = self.camunda_attrs(proc)
        if attrs.get("versionTag") and supports(self.target, "versionBinding"):
            self.zeebe(proc, "versionTag", value=attrs["versionTag"])
        self.convert_listeners(proc)
        self.convert_properties(proc)
        self.drop_camunda_attrs(proc)
        self.cleanup_ext(proc)

    # ------------------------------------------------------------------ sequence flows
    def convert_flow(self, flow):
        cond = flow.find(q("bpmn", "conditionExpression"))
        if cond is not None:
            lang = cond.get("language")
            text = "".join(cond.itertext()).strip()
            if lang and lang.lower() != "feel":
                self.find("TASK", "script-to-worker", f"condition written in {lang}: rewrite as FEEL", flow)
            elif lang and lang.lower() == "feel":
                cond.text = text if text.startswith("=") else "=" + text
                del cond.attrib["language"]
            else:
                new = self.feel(text, flow, "condition")
                if new is not None:
                    cond.text = new if new.startswith("=") else "=" + juel._feel_string(new)
            if cond.get(f"{{{C}}}resource"):
                self.find("TASK", "script-to-worker", "external condition resource: rewrite as FEEL", flow)
            source = self.root.find(f".//*[@id='{flow.get('sourceRef')}']")
            if source is not None and local_name(source.tag) not in ("exclusiveGateway", "inclusiveGateway"):
                self.find("TASK", "conditional-flow",
                          f"conditional flow leaves {local_name(source.tag)} '{source.get('id')}'; insert an exclusive gateway", flow, auto=True)
            self.map(flow, "sequenceFlow")
        self.convert_listeners(flow)
        self.drop_camunda_attrs(flow)
        self.cleanup_ext(flow)

    # ------------------------------------------------------------------ flow nodes
    def convert_flow_node(self, el):
        t = local_name(el.tag)
        attrs = self.camunda_attrs(el)
        job_type = None
        c8type = t
        if t in UNSUPPORTED or t == "complexGateway":
            self.find("BLOCKER", "unsupported-element", f"{UNSUPPORTED.get(t, t)} is not supported in Camunda 8", el)
        defs = [c for c in el if isinstance(c.tag, str) and local_name(c.tag).endswith("EventDefinition")]
        if len(defs) > 1 or any(local_name(d.tag) == "cancelEventDefinition" for d in defs):
            self.find("BLOCKER", "unsupported-element", "multiple/cancel event definitions are not supported", el)
        if el.find(q("bpmn", "standardLoopCharacteristics")) is not None:
            self.find("BLOCKER", "unsupported-element", "standard loop characteristics are not supported", el)

        retries = self.retries(el)
        if t in ("serviceTask", "sendTask") or (t in ("intermediateThrowEvent", "endEvent") and self._message_impl(el) is not None):
            holder = self._message_impl(el) if t in ("intermediateThrowEvent", "endEvent") else el
            job_type = self.convert_job(el, holder, retries)
        elif t == "businessRuleTask":
            if attrs.get("decisionRef"):
                self.convert_business_rule(el, attrs)
            else:
                job_type = self.convert_job(el, el, retries)
        elif t == "scriptTask":
            job_type, c8type = self.convert_script(el, attrs, retries)
        elif t == "userTask":
            self.convert_user_task(el, attrs)
        elif t == "receiveTask" or (t in ("intermediateCatchEvent", "boundaryEvent") and self._has_def(el, "message")):
            self.find("TASK", "message-correlation", "add zeebe:subscription correlationKey on the message (derive from C7 correlation code)", el)
        elif t == "startEvent" and self._has_def(el, "message") and el.getparent().get("triggeredByEvent") == "true":
            self.find("TASK", "message-correlation", "message event subprocess start needs zeebe:subscription correlationKey", el)
        if t == "callActivity":
            self.convert_call_activity(el, attrs)
        if t == "startEvent" and attrs.get("initiator"):
            self.find("TASK", "initiator", f"camunda:initiator='{attrs['initiator']}' removed: callers must pass '{attrs['initiator']}' as a variable", el)
        if t in ("startEvent", "userTask"):
            self.note_forms(el, attrs)

        self.convert_timers(el)
        self.convert_conditional(el)
        self.convert_error_events(el)
        self.convert_signal_events(el)
        self.convert_multi_instance(el)
        self.convert_io(el)
        self.convert_listeners(el)
        self.convert_properties(el)
        for a in ("asyncBefore", "asyncAfter", "exclusive"):
            if a in attrs:
                self.find("INFO", "attribute-removed", f"camunda:{a} removed (each C8 job is its own transaction)", el, auto=True)
        self.drop_camunda_attrs(el)
        for d in defs:
            self.drop_camunda_attrs(d)
        self.cleanup_ext(el)
        self.map(el, c8type, job_type=job_type)

    # ---- implementations
    @staticmethod
    def _has_def(el, kind):
        return el.find(q("bpmn", f"{kind}EventDefinition")) is not None

    def _message_impl(self, el):
        md = el.find(q("bpmn", "messageEventDefinition"))
        if md is not None and any(ns_of(k) == C for k in md.attrib) or (md is not None and md.find(f".//{{{C}}}connector") is not None):
            return md
        return None

    def retries(self, el):
        cycle = el.get(f"{{{C}}}failedJobRetryTimeCycle")
        ext = el.find(q("bpmn", "extensionElements"))
        if ext is not None:
            node = ext.find(f"{{{C}}}failedJobRetryTimeCycle")
            if node is not None:
                cycle = (node.text or "").strip()
                ext.remove(node)
        if cycle:
            m = re.match(r"R(\d+)", cycle)
            if m:
                self.find("REVIEW", "attribute-removed",
                          f"failedJobRetryTimeCycle '{cycle}' → retries={m.group(1)}; implement the backoff in the worker", el, auto=True)
                return m.group(1)
            self.find("REVIEW", "attribute-removed", f"failedJobRetryTimeCycle '{cycle}' removed; set retries manually", el)
        return "3"

    def convert_job(self, el, holder, retries):
        attrs = self.camunda_attrs(holder)
        job_type, kind = job_type_for(attrs)
        headers = {}
        connector = holder.find(f".//{{{C}}}connector")
        if connector is not None:
            cid = "".join(connector.find(f"{{{C}}}connectorId").itertext()).strip() if connector.find(f"{{{C}}}connectorId") is not None else "connector"
            job_type = job_type or cid  # connector id is kept as the job type (same as the official converter)
            headers["c7ConnectorId"] = cid
            io = connector.find(f"{{{C}}}inputOutput")
            if io is not None:
                self._convert_io_element(el, io)
            connector.getparent().remove(connector)
            disp = connector_disposition(cid)
            chosen = self.connector_decisions.get(f"el:{self._pid}/{el.get('id')}")
            if chosen:
                # the person's recorded answer (Studio-signed or chat) settles the task: it is converted per choice, nothing is left to decide
                headers["c7ConnectorDecision"] = chosen["decision"]
                if chosen.get("templateId"):
                    headers["c7ConnectorTemplate"] = str(chosen["templateId"])
                follow = {"connector": f"bind the connector template {chosen.get('templateId') or '(chosen in Studio)'} to this task",
                          "worker": f"write a job worker for the job type '{job_type}'",
                          "custom": "build a custom connector for this task",
                          "agent": "the agent picks by best practice and records the reason"}.get(chosen["decision"], "follow the recorded decision")
                self.find("REVIEW", "connector", f"camunda:connector '{cid}': the person decided '{chosen['decision']}'; next: {follow}", el, auto=True)
            else:
                self.find("TASK" if disp["needsDecision"] else "REVIEW", "connector", f"camunda:connector '{cid}' {disp['why']}; until then it keeps the job type '{job_type}'", el)
        if kind == "expression":
            headers["c7Expression"] = attrs["expression"]
            if attrs.get("resultVariable"):
                headers["resultVariable"] = attrs["resultVariable"]
        if kind == "class":
            headers["c7Class"] = attrs["class"]
        if not job_type:
            self.find("TASK", "job-type-collision", f"no job type derivable from {kind or 'missing implementation'}; set zeebe:taskDefinition type", el)
            job_type = f"todo-{el.get('id')}"
        else:
            self.find("REVIEW", "job-type-derived", f"{kind or 'connector'} → job type '{job_type}'", el, auto=True)
        self.zeebe(el, "taskDefinition", type=job_type, retries=retries)
        if headers:
            self.headers(el, headers)
        for fld in holder.findall(f"{q('bpmn', 'extensionElements')}/{{{C}}}field"):
            self._convert_field(el, fld)
            fld.getparent().remove(fld)
        if holder is not el:
            self.drop_camunda_attrs(holder)
            hext = holder.find(q("bpmn", "extensionElements"))
            if hext is not None and len(hext) == 0:
                holder.remove(hext)
        if attrs.get("taskPriority"):
            if supports(self.target, "jobPriority"):
                self.zeebe(el, "jobPriorityDefinition", priority=attrs["taskPriority"])
            else:
                self.find("INFO", "attribute-removed", f"camunda:taskPriority removed (job priority needs {since('jobPriority')}+)", el, auto=True)
        return job_type

    def headers(self, el, mapping: dict):
        th = self.zeebe(el, "taskHeaders")
        for k, v in mapping.items():
            h = etree.SubElement(th, f"{{{Z}}}header")
            h.set("key", k)
            h.set("value", v)

    def _convert_field(self, el, fld):
        name = fld.get("name")
        value = fld.get("stringValue") or fld.get("expression")
        child = next((c for c in fld if isinstance(c.tag, str)), None)
        if child is not None:
            value = "".join(child.itertext()).strip()
        source = self.feel(value, el, f"field '{name}'", literal_as_string=True)
        if source is None:
            return
        io = self.zeebe(el, "ioMapping")
        inp = etree.Element(f"{{{Z}}}input")
        inp.set("source", source)
        inp.set("target", name)
        self._insert_io(io, inp)
        self.find("REVIEW", "field-injection", f"field injection '{name}' → input variable '{name}' (worker reads it as a variable)", el, auto=True)

    @staticmethod
    def _insert_io(io, node):
        if local_name(node.tag) == "input":
            outs = io.findall(f"{{{Z}}}output")
            if outs:
                outs[0].addprevious(node)
                return
        io.append(node)

    def convert_business_rule(self, el, attrs):
        ref = attrs["decisionRef"]
        decision_id = self.feel(ref, el, "decisionRef") if juel.is_juel(ref) else ref
        result = attrs.get("resultVariable")
        if not result:
            result = f"{el.get('id')}Result"
            self.find("REVIEW", "decision-result-mapping", f"no resultVariable in C7; using '{result}'", el)
        cd = self.zeebe(el, "calledDecision", decisionId=decision_id or ref, resultVariable=result)
        binding = attrs.get("decisionRefBinding")
        if binding and binding != "latest":
            if supports(self.target, "versionBinding") and binding in ("deployment", "versionTag"):
                cd.set("bindingType", binding)
                if binding == "versionTag" and attrs.get("decisionRefVersionTag"):
                    cd.set("versionTag", attrs["decisionRefVersionTag"])
            else:
                self.find("TASK", "decision-result-mapping", f"decisionRefBinding='{binding}' is not supported at {self.target}", el)
        mdr = attrs.get("mapDecisionResult", "resultList")
        self.find("REVIEW", "decision-result-mapping",
                  f"mapDecisionResult '{mdr}' removed; check downstream reads of '{result}' against the C8 result shape", el)

    def convert_script(self, el, attrs, retries):
        fmt = (el.get("scriptFormat") or "").lower()
        script = el.find(q("bpmn", "script"))
        text = "".join(script.itertext()).strip() if script is not None else ""
        result_var = attrs.get("resultVariable")
        if fmt == "feel":
            self.zeebe(el, "script", expression=text if text.startswith("=") else "=" + text,
                       resultVariable=result_var or f"{el.get('id')}Result")
            if not result_var:
                self.find("REVIEW", "script-feel", "FEEL script without resultVariable; C8 requires one", el)
            if script is not None:
                el.remove(script)
            el.attrib.pop("scriptFormat", None)
            self.find("INFO", "script-feel", "FEEL script → zeebe:script", el, auto=True)
            return None, "scriptTask"
        job_type = f"script-{self._pid}-{el.get('id')}"
        el.tag = q("bpmn", "serviceTask")
        if script is not None:
            el.remove(script)
        el.attrib.pop("scriptFormat", None)
        self.zeebe(el, "taskDefinition", type=job_type, retries=retries)
        headers = {"c7ScriptFormat": fmt or "unknown", "c7Script": text or attrs.get("resource", "")}
        if result_var:
            headers["resultVariable"] = result_var
        self.headers(el, headers)
        self.find("TASK", "script-to-worker", f"{fmt or 'unknown'} script → service task, job type '{job_type}'; implement a worker", el)
        return job_type, "serviceTask"

    def convert_user_task(self, el, attrs):
        if supports(self.target, "nativeUserTask"):
            self.zeebe(el, "userTask")
        assign = {}
        for c7, c8 in (("assignee", "assignee"), ("candidateUsers", "candidateUsers"), ("candidateGroups", "candidateGroups")):
            if attrs.get(c7):
                v = self.feel(attrs[c7], el, f"camunda:{c7}") if juel.is_juel(attrs[c7]) else attrs[c7]
                if v is not None:
                    assign[c8] = v
        if assign:
            self.zeebe(el, "assignmentDefinition", **assign)
        sched = {}
        for c7 in ("dueDate", "followUpDate"):
            if attrs.get(c7):
                v = self.feel(attrs[c7], el, f"camunda:{c7}")
                if v is not None:
                    sched[c7] = v
        if sched:
            self.zeebe(el, "taskSchedule", **sched)
        if attrs.get("priority"):
            if supports(self.target, "userTaskPriority"):
                v = self.feel(attrs["priority"], el, "camunda:priority") if juel.is_juel(attrs["priority"]) else attrs["priority"]
                if v is not None:
                    self.zeebe(el, "priorityDefinition", priority=v)
                    self.find("REVIEW", "user-task", "task priority mapped; C8 range is 0–100", el)
        ext = el.find(q("bpmn", "extensionElements"))
        for lst in (ext.findall(f"{{{C}}}taskListener") if ext is not None else []):
            event = lst.get("event")
            impl = {k: v for k, v in lst.attrib.items() if k in ("class", "delegateExpression", "expression")}
            jt, _ = job_type_for(impl)
            if event in TASK_LISTENER_EVENTS and supports(self.target, "taskListener") and jt:
                tls = self.zeebe(el, "taskListeners")
                tl = etree.SubElement(tls, f"{{{Z}}}taskListener")
                tl.set("eventType", TASK_LISTENER_EVENTS[event])
                tl.set("type", jt)
                tl.set("retries", "3")
                self.find("TASK", "task-listener", f"task listener '{event}' → zeebe:taskListener '{TASK_LISTENER_EVENTS[event]}' type '{jt}'; implement a worker", el)
            else:
                self.find("TASK", "task-listener", f"task listener '{event}' not converted (needs {since('taskListener')}+ and a class/bean implementation)", el)
            ext.remove(lst)
        self.find("INFO", "user-task", "user task → Camunda user task", el, auto=True)

    def note_forms(self, el, attrs):
        ext = el.find(q("bpmn", "extensionElements"))
        form_data = ext.find(f"{{{C}}}formData") if ext is not None else None
        props = ext.findall(f"{{{C}}}formProperty") if ext is not None else []
        if form_data is not None or props:
            self.find("TASK", "form-generated", "generated form removed from the model; Stage 3 generates and links a .form", el)
            if form_data is not None:
                ext.remove(form_data)
            for p in props:
                ext.remove(p)
        if attrs.get("formRef"):
            self.find("REVIEW", "form-camunda", f"Camunda Form '{attrs['formRef']}' is linked in Stage 3", el)
        elif attrs.get("formKey"):
            fk = attrs["formKey"]
            cat = "form-embedded" if fk.startswith("embedded:") else ("form-expression" if juel.is_juel(fk) else
                                                                     ("form-camunda" if fk.startswith("camunda-forms:") else "form-external"))
            sev = {"form-embedded": "BLOCKER", "form-expression": "TASK"}.get(cat, "REVIEW")
            self.find(sev, cat, f"form key '{fk}' is handled in Stage 3", el)

    def convert_call_activity(self, el, attrs):
        called = el.get("calledElement")
        pid = self.feel(called, el, "calledElement") if called and juel.is_juel(called) else called
        ext = el.find(q("bpmn", "extensionElements"))
        ins = ext.findall(f"{{{C}}}in") if ext is not None else []
        outs = ext.findall(f"{{{C}}}out") if ext is not None else []
        all_in = any(i.get("variables") == "all" for i in ins)
        all_out = any(o.get("variables") == "all" for o in outs)
        ce = self.zeebe(el, "calledElement", processId=pid or called,
                        propagateAllChildVariables="true" if all_out else "false")
        if supports(self.target, "parentVariablePropagation"):
            ce.set("propagateAllParentVariables", "true" if all_in else "false")
        binding = attrs.get("calledElementBinding")
        if binding and binding != "latest":
            if supports(self.target, "versionBinding") and binding in ("deployment", "versionTag"):
                ce.set("bindingType", binding)
                if binding == "versionTag" and attrs.get("calledElementVersionTag"):
                    ce.set("versionTag", attrs["calledElementVersionTag"])
            else:
                self.find("TASK", "call-activity-unsupported", f"calledElementBinding='{binding}' is not supported", el)
        for m in ins + outs:
            kind = local_name(m.tag)
            if m.get("businessKey") is not None:
                self.find("INFO" if supports(self.target, "businessIdInheritance") else "TASK", "business-key",
                          f"business key propagation: inherited as business id ({since('businessIdInheritance')}+)" if supports(self.target, "businessIdInheritance")
                          else f"business key propagation is not supported below {since('businessIdInheritance')}; pass it as a variable", el)
            elif m.get("variables") == "all":
                pass
            elif m.get("local") == "true":
                self.find("TASK", "call-activity-unsupported", f"camunda:{kind} local='true' is not supported", el)
            else:
                src = m.get("source")
                expr = m.get("sourceExpression")
                target = m.get("target")
                source = ("=" + src) if src else self.feel(expr, el, f"camunda:{kind} sourceExpression")
                if source and target:
                    io = self.zeebe(el, "ioMapping")
                    node = etree.Element(f"{{{Z}}}{'input' if kind == 'in' else 'output'}")
                    node.set("source", source)
                    node.set("target", target)
                    self._insert_io(io, node)
            ext.remove(m)
        self.find("REVIEW", "call-activity-mapping",
                  f"call activity → zeebe:calledElement '{called}' (propagateAllChildVariables={'true' if all_out else 'false'})", el, auto=True)
        for a in ("variableMappingClass", "variableMappingDelegateExpression", "calledElementVersion", "caseRef"):
            if a in attrs:
                self.find("TASK", "call-activity-unsupported", f"camunda:{a} is not supported", el)

    # ---- events
    def convert_timers(self, el):
        for ted in el.findall(q("bpmn", "timerEventDefinition")):
            for kind in ("timeDate", "timeDuration", "timeCycle"):
                x = ted.find(q("bpmn", kind))
                if x is None:
                    continue
                text = "".join(x.itertext()).strip()
                if juel.is_juel(text):
                    v = self.feel(text, el, f"timer {kind}")
                    if v is not None:
                        x.text = v
                        self.find("REVIEW", "timer", f"timer {kind} '{text}' → '{v}'", el, auto=True)

    def convert_conditional(self, el):
        for ced in el.findall(q("bpmn", "conditionalEventDefinition")):
            if not ced.get("id"):
                ced.set("id", f"ConditionalEventDefinition_{el.get('id')}")
                self.find("REVIEW", "conditional-event", "added missing conditionalEventDefinition id", el, auto=True)
            if ced.get(f"{{{C}}}variableName"):
                self.find("REVIEW", "conditional-event", "camunda:variableName filter is not supported; the condition is evaluated on every change", el)
            if "delete" in (ced.get(f"{{{C}}}variableEvents") or ""):
                self.find("TASK", "conditional-event", "variableEvents='delete' is not supported", el)
            cond = ced.find(q("bpmn", "condition"))
            if cond is not None:
                text = "".join(cond.itertext()).strip()
                v = self.feel(text, el, "conditional event condition")
                if v is not None:
                    cond.text = v
            self.drop_camunda_attrs(ced)

    def convert_error_events(self, el):
        for ed in el.findall(q("bpmn", "errorEventDefinition")):
            if ed.get(f"{{{C}}}errorCodeVariable") or ed.get(f"{{{C}}}errorMessageVariable"):
                self.find("TASK", "error-code-variable",
                          "errorCodeVariable/errorMessageVariable removed: the throwing worker must set these variables", el)

    def convert_signal_events(self, el):
        for sd in el.findall(q("bpmn", "signalEventDefinition")):
            ext = sd.find(q("bpmn", "extensionElements"))
            if ext is not None and ext.find(f"{{{C}}}in") is not None:
                self.find("TASK", "call-activity-unsupported", "camunda:in on a signal event is not supported", el)
                sd.remove(ext)

    def convert_multi_instance(self, el):
        mi = el.find(q("bpmn", "multiInstanceLoopCharacteristics"))
        if mi is None:
            return
        a = self.camunda_attrs(mi)
        collection, element_var = a.get("collection"), a.get("elementVariable")
        card = mi.find(q("bpmn", "loopCardinality"))
        attrs = {}
        if collection:
            v = self.feel(collection, el, "camunda:collection") if juel.is_juel(collection) else "=" + collection
            if v is not None:
                attrs["inputCollection"] = v
            if element_var:
                attrs["inputElement"] = element_var
            self.find("REVIEW", "multi-instance", "collection → zeebe:loopCharacteristics inputCollection", el, auto=True)
        elif card is not None:
            text = "".join(card.itertext()).strip()
            n = self.feel(text, el, "loopCardinality") if juel.is_juel(text) else text
            if n is not None:
                attrs["inputCollection"] = f"=for i in 1..{n.lstrip('=')} return i"
                self.find("REVIEW", "loop-cardinality", "loopCardinality → inputCollection over a generated range", el, auto=True)
        if card is not None:
            mi.remove(card)
        cc = mi.find(q("bpmn", "completionCondition"))
        if cc is not None:
            text = "".join(cc.itertext()).strip()
            v = self.feel(text, el, "completionCondition")
            if v is not None:
                cc.text = v
        if attrs:
            ext = mi.find(q("bpmn", "extensionElements"))
            if ext is None:
                ext = etree.Element(q("bpmn", "extensionElements"))
                mi.insert(0, ext)
            lc = etree.SubElement(ext, f"{{{Z}}}loopCharacteristics")
            for k, v in attrs.items():
                lc.set(k, v)
        mext = mi.find(q("bpmn", "extensionElements"))
        if mext is not None:
            for child in [c for c in mext if isinstance(c.tag, str) and ns_of(c.tag) == C]:
                if local_name(child.tag) == "failedJobRetryTimeCycle":
                    mext.remove(child)
        for k in ("asyncBefore", "asyncAfter", "exclusive"):
            if a.get(k):
                self.find("INFO", "attribute-removed", f"camunda:{k} on multi-instance body removed", el, auto=True)
        self.drop_camunda_attrs(mi)

    # ---- extension elements
    def convert_io(self, el):
        ext = el.find(q("bpmn", "extensionElements"))
        if ext is None:
            return
        for io in ext.findall(f"{{{C}}}inputOutput"):
            self._convert_io_element(el, io)
            ext.remove(io)
        for fld in ext.findall(f"{{{C}}}field"):
            self._convert_field(el, fld)
            ext.remove(fld)

    def _convert_io_element(self, el, io):
        for p in io:
            if not isinstance(p.tag, str):
                continue
            kind = local_name(p.tag)
            name = p.get("name")
            value = self._io_value(el, p, name)
            if value is None:
                continue
            zio = self.zeebe(el, "ioMapping")
            node = etree.Element(f"{{{Z}}}{'input' if kind == 'inputParameter' else 'output'}")
            node.set("source", value)
            node.set("target", name)
            self._insert_io(zio, node)

    def _io_value(self, el, p, name):
        child = next((c for c in p if isinstance(c.tag, str)), None)
        if child is None:
            text = (p.text or "").strip()
            if not text:
                return "=null"
            return self.feel(text, el, f"io '{name}'", literal_as_string=True)
        kind = local_name(child.tag)
        if kind == "list":
            items = []
            for item in child:
                if not isinstance(item.tag, str):
                    continue
                v = self._value_node(el, item, name)
                if v is None:
                    return None
                items.append(v)
            self.find("REVIEW", "input-output-complex", f"camunda:list '{name}' → FEEL list", el, auto=True)
            return "=[" + ", ".join(items) + "]"
        if kind == "map":
            entries = []
            for entry in child.findall(f"{{{C}}}entry"):
                v = self._value_node(el, entry, name)
                if v is None:
                    return None
                entries.append(f"{juel._feel_string(entry.get('key'))}: {v}")
            self.find("REVIEW", "input-output-complex", f"camunda:map '{name}' → FEEL context", el, auto=True)
            return "={" + ", ".join(entries) + "}"
        if kind == "script":
            fmt = (child.get("scriptFormat") or "").lower()
            text = "".join(child.itertext()).strip()
            if fmt == "feel" and text:
                return text if text.startswith("=") else "=" + text
            self.find("TASK", "input-output-complex",
                      f"io '{name}' is a {fmt or 'resource'} script; not converted – compute it in a worker or rewrite as FEEL", el)
            return None
        self.find("TASK", "input-output-complex", f"io '{name}' uses camunda:{kind}; not converted", el)
        return None

    def _value_node(self, el, node, name):
        """Value of a camunda:value / camunda:entry (text or nested list/map/script) as FEEL without '='."""
        child = next((c for c in node if isinstance(c.tag, str)), None)
        if child is None:
            text = (node.text or "").strip()
            if juel.is_juel(text):
                v = self.feel(text, el, f"io '{name}'")
                return v[1:] if v else None
            return juel._feel_string(text)
        fake = etree.Element("p")
        fake.append(etree.fromstring(etree.tostring(child)))
        v = self._io_value(el, fake, name)
        return v[1:] if v else None

    def convert_listeners(self, el):
        ext = el.find(q("bpmn", "extensionElements"))
        if ext is None:
            return
        for lst in ext.findall(f"{{{C}}}executionListener"):
            event = lst.get("event")
            impl = {k: v for k, v in lst.attrib.items() if k in ("class", "delegateExpression", "expression")}
            jt, _ = job_type_for(impl)
            script = lst.find(f"{{{C}}}script")
            is_start_event = local_name(el.tag) == "startEvent"
            if (supports(self.target, "executionListener") and event in ("start", "end") and jt and script is None
                    and not (is_start_event and event == "start")):
                els = self.zeebe(el, "executionListeners")
                x = etree.SubElement(els, f"{{{Z}}}executionListener")
                x.set("eventType", event)
                x.set("retries", "3")
                x.set("type", jt)
                self.find("TASK", "execution-listener", f"execution listener '{event}' → zeebe:executionListener type '{jt}'; implement a worker", el)
            else:
                why = ("start listener on a start event is not supported – relocate to the process with approval" if is_start_event and event == "start"
                       else f"'{event}' listener" + (" (script)" if script is not None else "") + f" not supported at {self.target}")
                self.find("TASK", "execution-listener-unsupported", f"execution listener removed: {why} [{impl or 'script'}]", el)
            ext.remove(lst)

    def convert_properties(self, el):
        ext = el.find(q("bpmn", "extensionElements"))
        if ext is None:
            return
        props = ext.find(f"{{{C}}}properties")
        if props is None:
            return
        zp = self.zeebe(el, "properties")
        for p in props.findall(f"{{{C}}}property"):
            x = etree.SubElement(zp, f"{{{Z}}}property")
            x.set("name", p.get("name") or "")
            x.set("value", p.get("value") or "")
        ext.remove(props)

    def cleanup_ext(self, el):
        ext = el.find(q("bpmn", "extensionElements"))
        if ext is None:
            return
        for child in list(ext):
            if isinstance(child.tag, str) and ns_of(child.tag) == C:
                kind = local_name(child.tag)
                if kind not in ("formData", "formProperty"):
                    self.find("WARNING", "attribute-removed", f"camunda:{kind} extension removed without equivalent", el)
                ext.remove(child)
        if len(ext) == 0:
            el.remove(ext)

    # ------------------------------------------------------------------ definitions
    def finish_definitions(self):
        root = self.root
        for k in [k for k in root.attrib if ns_of(k) == C]:
            del root.attrib[k]
        # final sweep: any camunda:* extension left anywhere (collaboration, lanes, message flows, ...)
        for ext in list(root.iter(q("bpmn", "extensionElements"))):
            owner = ext.getparent()
            for child in [c for c in ext if isinstance(c.tag, str) and ns_of(c.tag) == C]:
                if local_name(child.tag) == "properties":
                    zp = ext.find(f"{{{Z}}}properties")
                    if zp is None:
                        zp = etree.SubElement(ext, f"{{{Z}}}properties")
                    for p in child.findall(f"{{{C}}}property"):
                        x = etree.SubElement(zp, f"{{{Z}}}property")
                        x.set("name", p.get("name") or "")
                        x.set("value", p.get("value") or "")
                else:
                    self.find("WARNING", "attribute-removed", f"camunda:{local_name(child.tag)} removed from {local_name(owner.tag)}", owner)
                ext.remove(child)
            if len(ext) == 0:
                owner.remove(ext)
        root.set(f"{{{NS['modeler']}}}executionPlatform", "Camunda Cloud")
        root.set(f"{{{NS['modeler']}}}executionPlatformVersion", f"{self.target}.0")


def rewrite_namespaces(tree):
    """Declare zeebe/modeler at the root and drop unused namespaces (camunda, conversion)."""
    root = tree.getroot()
    nsmap = {k: v for k, v in (root.nsmap or {}).items() if v not in (NS["camunda"], NS["conversion"])}
    nsmap.setdefault("zeebe", NS["zeebe"])
    nsmap.setdefault("modeler", NS["modeler"])
    new_root = etree.Element(root.tag, attrib=dict(root.attrib), nsmap=nsmap)
    new_root.text = root.text
    for child in list(root):
        new_root.append(child)
    tree._setroot(new_root)
    etree.cleanup_namespaces(tree, top_nsmap={"zeebe": NS["zeebe"], "modeler": NS["modeler"]})
    return tree


def strip_conversion_annotations(tree) -> int:
    """Remove the official converter's conversion:* messages and attributes. Returns count removed."""
    count = 0
    cns = NS["conversion"]
    for el in list(tree.getroot().iter()):
        if not isinstance(el.tag, str):
            continue
        if ns_of(el.tag) == cns:
            parent = el.getparent()
            parent.remove(el)
            count += 1
            if local_name(parent.tag) == "extensionElements" and len(parent) == 0:
                parent.getparent().remove(parent)
            continue
        for k in [k for k in el.attrib if ns_of(k) == cns]:
            del el.attrib[k]
            count += 1
    return count
