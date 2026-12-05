"""Camunda 8 compatibility analysis of converted BPMN (shared by convert_models and the quality gate).

Each issue: {"level": "ERROR"|"WARN", "code": ..., "category": <finding category>, "message": ...,
             "processId": ..., "elementId": ..., "file": ..., "line": ...}
"""
from __future__ import annotations

import re

from .common import NS, local_name, ns_of, q, since, supports

Z = NS["zeebe"]
C7_NS = (NS["camunda"], "http://camunda.org/schema/1.0/dmn")
JUEL = re.compile(r"[$#]\{")
JOB_ELEMENTS = {"serviceTask", "sendTask"}
CATCH_MESSAGE = {"intermediateCatchEvent", "boundaryEvent", "receiveTask"}
FLOW_NODES = {"startEvent", "endEvent", "intermediateCatchEvent", "intermediateThrowEvent", "boundaryEvent", "task",
              "userTask", "serviceTask", "sendTask", "receiveTask", "scriptTask", "businessRuleTask", "manualTask",
              "exclusiveGateway", "parallelGateway", "inclusiveGateway", "eventBasedGateway", "complexGateway",
              "subProcess", "adHocSubProcess", "transaction", "callActivity"}


def juel_residue(root):
    """Yield (element, description) for every JUEL (`${`/`#{`) left in an attribute or leaf text.

    The single residue detector: used by `analyze_bpmn` (quality gate JUEL_RESIDUE) and by
    migration_check direction 4, so the two can never disagree. zeebe:header attributes and
    documentation text keep C7 text for reference and are exempt."""
    for el in root.iter():
        if not isinstance(el.tag, str) or ns_of(el.tag) in C7_NS:
            continue
        for k, v in el.attrib.items():
            if ns_of(k) not in C7_NS and JUEL.search(v or "") and not (local_name(el.tag) == "header" and ns_of(el.tag) == Z):
                yield el, f"attribute {local_name(k)}='{v}' still contains JUEL"
        if local_name(el.tag) != "documentation" and el.text and JUEL.search(el.text) and len(el) == 0:
            yield el, f"<{local_name(el.tag)}> text '{el.text.strip()[:80]}' still contains JUEL"


def _zeebe(el, local):
    ext = el.find(q("bpmn", "extensionElements"))
    return ext.find(f"{{{Z}}}{local}") if ext is not None else None


def analyze_bpmn(tree, target: str, file: str) -> list[dict]:
    root = tree.getroot()
    issues: list[dict] = []
    pid_of: dict[str, str] = {}

    def add(level, code, category, message, el=None, pid=None):
        eid = el.get("id") if el is not None else None
        issues.append({"level": level, "code": code, "category": category, "message": message,
                       "processId": pid or (pid_of.get(eid) if eid else None), "elementId": eid, "file": file,
                       "line": el.sourceline if el is not None else None})

    # ---- definitions
    if root.get(f"{{{NS['modeler']}}}executionPlatform") != "Camunda Cloud":
        add("ERROR", "EXECUTION_PLATFORM", "namespace", "definitions must declare modeler:executionPlatform=\"Camunda Cloud\"", root)
    version = root.get(f"{{{NS['modeler']}}}executionPlatformVersion") or ""
    if not version.startswith(f"{target}."):
        add("WARN", "EXECUTION_PLATFORM_VERSION", "namespace", f"executionPlatformVersion '{version}' does not match target {target}", root)

    processes = list(root.iter(q("bpmn", "process")))
    for proc in processes:
        for el in proc.iter():
            if isinstance(el.tag, str) and el.get("id"):
                pid_of[el.get("id")] = proc.get("id")
    if not any(p.get("isExecutable") == "true" for p in processes):
        add("ERROR", "NOT_EXECUTABLE", "namespace", "no process with isExecutable=\"true\"", root)

    messages = {m.get("id"): m for m in root.iter(q("bpmn", "message"))}
    errors = {e.get("id"): e for e in root.iter(q("bpmn", "error"))}
    by_id = {el.get("id"): el for el in root.iter() if isinstance(el.tag, str) and el.get("id")}

    # ---- residue: camunda namespace + JUEL anywhere
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        if ns_of(el.tag) in C7_NS:
            add("ERROR", "C7_ELEMENT", "namespace", f"Camunda 7 element <{local_name(el.tag)}> remains", el.getparent())
            continue
        for k in el.attrib:
            if ns_of(k) in C7_NS:
                add("ERROR", "C7_ATTRIBUTE", "namespace", f"Camunda 7 attribute camunda:{local_name(k)} remains", el)
    for el, why in juel_residue(root):
        add("ERROR", "JUEL_RESIDUE", "juel-method-call", why, _owner(el))

    # ---- per element
    for proc in processes:
        pid = proc.get("id")
        for el in proc.iter():
            if not isinstance(el.tag, str) or ns_of(el.tag) != NS["bpmn"]:
                continue
            t = local_name(el.tag)
            defs = [local_name(c.tag) for c in el if isinstance(c.tag, str) and c.tag.endswith("EventDefinition")]
            if t == "sequenceFlow":
                cond = el.find(q("bpmn", "conditionExpression"))
                if cond is not None:
                    text = "".join(cond.itertext()).strip()
                    if cond.get("language") and cond.get("language").lower() != "feel":
                        add("ERROR", "CONDITION_LANGUAGE", "script-to-worker", f"condition language '{cond.get('language')}' is not supported", el, pid)
                    elif text and not text.startswith("="):
                        add("ERROR", "FEEL_PREFIX", "juel-simple", f"condition '{text[:60]}' must be a FEEL expression starting with '='", el, pid)
                    src = by_id.get(el.get("sourceRef"))
                    if src is not None and local_name(src.tag) not in ("exclusiveGateway", "inclusiveGateway"):
                        add("ERROR", "CONDITIONAL_FLOW", "conditional-flow",
                            f"conditional flow leaves {local_name(src.tag)} '{src.get('id')}'; only gateways may have conditions", el, pid)
                continue
            if t not in FLOW_NODES:
                continue
            if t == "complexGateway":
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", "complex gateway is not supported", el, pid)
            if t == "transaction":
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", "transaction subprocess is not supported", el, pid)
            if len(defs) > 1 or "cancelEventDefinition" in defs:
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", "multiple/cancel event definitions are not supported", el, pid)
            if el.find(q("bpmn", "standardLoopCharacteristics")) is not None:
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", "standard loop characteristics are not supported", el, pid)
            if "conditionalEventDefinition" in defs and not supports(target, "conditionalEvent"):
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", f"conditional events need {since('conditionalEvent')}+", el, pid)
            if t == "inclusiveGateway" and len(el.findall(q("bpmn", "incoming"))) > 1 and not supports(target, "inclusiveGatewayJoin"):
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", f"inclusive gateway join needs {since('inclusiveGatewayJoin')}+", el, pid)
            if t == "startEvent" and "compensateEventDefinition" in defs and el.getparent().get("triggeredByEvent") == "true":
                add("ERROR", "UNSUPPORTED_ELEMENT", "unsupported-element", "compensation event subprocess is not supported", el, pid)

            # job-based elements
            needs_job = t in JOB_ELEMENTS or (t in ("intermediateThrowEvent", "endEvent") and "messageEventDefinition" in defs)
            if t == "businessRuleTask" and _zeebe(el, "calledDecision") is None:
                needs_job = True
            if t == "scriptTask" and _zeebe(el, "script") is None:
                needs_job = True
            if needs_job:
                td = _zeebe(el, "taskDefinition")
                if td is None or not (td.get("type") or "").strip():
                    add("ERROR", "MISSING_TASK_DEFINITION", "job-type-collision", f"{t} needs zeebe:taskDefinition type", el, pid)
                elif td.get("type").startswith("todo-"):
                    add("ERROR", "PLACEHOLDER_JOB_TYPE", "job-type-collision", f"placeholder job type '{td.get('type')}'", el, pid)
            if t == "businessRuleTask":
                cd = _zeebe(el, "calledDecision")
                if cd is not None and not (cd.get("decisionId") and cd.get("resultVariable")):
                    add("ERROR", "CALLED_DECISION", "decision-result-mapping", "zeebe:calledDecision needs decisionId and resultVariable", el, pid)
            if t == "scriptTask":
                sc = _zeebe(el, "script")
                if sc is not None and not (sc.get("expression", "").startswith("=") and sc.get("resultVariable")):
                    add("ERROR", "SCRIPT", "script-feel", "zeebe:script needs a FEEL expression ('=') and resultVariable", el, pid)
                if el.get("scriptFormat") or el.find(q("bpmn", "script")) is not None:
                    add("ERROR", "SCRIPT_RESIDUE", "script-to-worker", "bpmn:script / scriptFormat remains", el, pid)
            if t == "userTask" and supports(target, "nativeUserTask") and _zeebe(el, "userTask") is None:
                add("ERROR", "USER_TASK", "user-task", f"user task needs <zeebe:userTask/> (job-based user tasks are removed in {since('jobBasedUserTaskRemoved')})", el, pid)
            if t == "userTask":
                fd = _zeebe(el, "formDefinition")
                if fd is not None and fd.get("formKey"):
                    add("ERROR", "FORM_KEY", "form-external", "zeebe:formDefinition formKey is the deprecated job-based form; use formId or externalReference", el, pid)
            if t == "callActivity":
                ce = _zeebe(el, "calledElement")
                if ce is None or not ce.get("processId"):
                    add("ERROR", "CALLED_ELEMENT", "call-activity-mapping", "call activity needs zeebe:calledElement processId", el, pid)
            # messages
            is_msg_catch = "messageEventDefinition" in defs and (t in CATCH_MESSAGE or (
                t == "startEvent" and el.getparent().get("triggeredByEvent") == "true"))
            if t == "receiveTask" or is_msg_catch:
                ref = el.get("messageRef") if t == "receiveTask" else el.find(q("bpmn", "messageEventDefinition")).get("messageRef")
                msg = messages.get(ref)
                if msg is None:
                    add("ERROR", "MESSAGE_REF", "message-correlation", "message catch has no bpmn:message reference", el, pid)
                else:
                    subs = msg.findall(f"{q('bpmn', 'extensionElements')}/{{{Z}}}subscription")
                    if len(subs) != 1 or not (subs[0].get("correlationKey") or "").strip():
                        add("ERROR", "MESSAGE_SUBSCRIPTION", "message-correlation",
                            f"message '{msg.get('name')}' needs exactly one zeebe:subscription with a correlationKey", el, pid)
                    if not msg.get("name"):
                        add("ERROR", "MESSAGE_NAME", "message-correlation", "message has no name", el, pid)
            if "messageEventDefinition" in defs and t == "startEvent":
                ref = el.find(q("bpmn", "messageEventDefinition")).get("messageRef")
                if ref not in messages or not messages[ref].get("name"):
                    add("ERROR", "MESSAGE_NAME", "message-correlation", "message start event needs a named message", el, pid)
            # errors
            if "errorEventDefinition" in defs:
                ed = el.find(q("bpmn", "errorEventDefinition"))
                if t in ("endEvent", "intermediateThrowEvent") and ed.get("errorRef") not in errors:
                    add("ERROR", "ERROR_REF", "error-code-variable", "error throw event must reference a bpmn:error", el, pid)
                if t == "boundaryEvent" and el.get("cancelActivity") == "false":
                    add("ERROR", "ERROR_NON_INTERRUPTING", "unsupported-element", "error boundary events cannot be non-interrupting", el, pid)
            # timers
            if "timerEventDefinition" in defs:
                ted = el.find(q("bpmn", "timerEventDefinition"))
                interrupting = el.get("cancelActivity", "true") != "false"
                in_event_sub = el.getparent().get("triggeredByEvent") == "true"
                for kind in ("timeDate", "timeDuration", "timeCycle"):
                    x = ted.find(q("bpmn", kind))
                    if x is None:
                        continue
                    ok = (kind == "timeDate"
                          or (kind == "timeDuration" and (t in ("boundaryEvent", "intermediateCatchEvent") or (t == "startEvent" and in_event_sub)))
                          or (kind == "timeCycle" and (t == "startEvent" or (t == "boundaryEvent" and not interrupting))))
                    if not ok:
                        add("ERROR", "TIMER_DEFINITION", "timer-unsupported", f"{kind} is not supported on {t}", el, pid)
                    text = "".join(x.itertext()).strip()
                    if not text:
                        add("ERROR", "TIMER_EMPTY", "timer", f"empty {kind}", el, pid)
                    elif not text.startswith("=") and re.match(r"^PT\d+D", text):
                        add("ERROR", "TIMER_ISO", "timer", f"invalid ISO 8601 duration '{text}' (days must come before 'T')", el, pid)
            # multi-instance
            mi = el.find(q("bpmn", "multiInstanceLoopCharacteristics"))
            if mi is not None:
                lc = mi.find(f"{q('bpmn', 'extensionElements')}/{{{Z}}}loopCharacteristics")
                if lc is None or not lc.get("inputCollection"):
                    add("ERROR", "MULTI_INSTANCE", "multi-instance", "multi-instance needs zeebe:loopCharacteristics inputCollection", el, pid)
                elif not lc.get("inputCollection").startswith("="):
                    add("ERROR", "FEEL_PREFIX", "multi-instance", "inputCollection must be a FEEL expression starting with '='", el, pid)
            # io mappings: sources must be FEEL
            for io in el.findall(f"{q('bpmn', 'extensionElements')}/{{{Z}}}ioMapping/*"):
                src = io.get("source") or ""
                if src and not src.startswith("="):
                    add("WARN", "IO_STATIC", "input-output-complex", f"{local_name(io.tag)} '{io.get('target')}' source '{src[:40]}' is a static value", el, pid)
            # listeners
            for lst in el.findall(f"{q('bpmn', 'extensionElements')}/{{{Z}}}executionListeners/{{{Z}}}executionListener"):
                if not supports(target, "executionListener"):
                    add("ERROR", "EXECUTION_LISTENER", "execution-listener", f"execution listeners need {since('executionListener')}+", el, pid)
                if not lst.get("type"):
                    add("ERROR", "EXECUTION_LISTENER", "execution-listener", "execution listener without job type", el, pid)
            for lst in el.findall(f"{q('bpmn', 'extensionElements')}/{{{Z}}}taskListeners/{{{Z}}}taskListener"):
                if not supports(target, "taskListener"):
                    add("ERROR", "TASK_LISTENER", "task-listener", f"task listeners need {since('taskListener')}+", el, pid)

    # ---- DI completeness
    shapes = {s.get("bpmnElement") for s in root.iter(q("bpmndi", "BPMNShape"))}
    edges = {e.get("bpmnElement") for e in root.iter(q("bpmndi", "BPMNEdge"))}
    if root.find(f".//{q('bpmndi', 'BPMNDiagram')}") is None:
        add("WARN", "NO_DI", "namespace", "no BPMN diagram (DI); Modeler and Operate cannot render the process", root)
    else:
        for proc in processes:
            for el in proc.iter():
                if not isinstance(el.tag, str) or ns_of(el.tag) != NS["bpmn"]:
                    continue
                t = local_name(el.tag)
                if t in FLOW_NODES and el.get("id") not in shapes:
                    add("ERROR", "MISSING_SHAPE", "namespace", f"{t} has no BPMNShape", el, proc.get("id"))
                if t == "sequenceFlow" and el.get("id") not in edges:
                    add("ERROR", "MISSING_EDGE", "namespace", "sequence flow has no BPMNEdge", el, proc.get("id"))
    return issues


def _owner(el):
    """Nearest ancestor with an id (for reporting)."""
    cur = el
    while cur is not None and not cur.get("id"):
        cur = cur.getparent()
    return cur if cur is not None else el
