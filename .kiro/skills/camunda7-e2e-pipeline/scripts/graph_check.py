"""
graph_check.py  --  Stage 8: bidirectional traceability validator for Camunda 7 projects (schema v1.2, .claude/skills/camunda7-e2e-pipeline/scripts/graph_schema.json)

Verifies that the requirements graph, the design bindings, the BPMN/DMN/forms, the Java beans and workers and the tests agree
for a Camunda 7 project (Spring Boot, embedded engine, models under backend/src/main/resources). Source scanning is identifier-
and idiom-based: a check fails only on evidence of a gap. The Camunda 8 .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py does not understand
`camunda:`; never use it as a Camunda 7 result.

Usage:
    python .claude/skills/camunda7-e2e-pipeline/scripts/graph_check.py \
      --req-graph projects/<slug>/requirements/<slug>-req-graph.json \
      --bindings  projects/<slug>/requirements/<slug>-design-bindings.json \
      --project   projects/<slug> [--phase code|tests|all]

Checks:
  [1] STALENESS              requirement sources re-hashed against the graph
  [2] STEP COVERAGE          every step bound to BPMN elements that exist and match the binding's type
  [3] WORKER COVERAGE        no connectorBindings (Camunda 8 templates); every workerBinding names the bean, topic, expression or Camunda Connect /
                             mail connectorId the BPMN uses, and the backend source and pom provide it; every delegate, listener and expression
                             bean the BPMN names exists; no stub left
  [3b] USER CHOICES          when Studio recorded the person's choices (signed file), each workerBinding with that connectorNodeId uses the mechanism
                             the person chose; "let the agent decide" bindings carry a reason and stay within the Camunda 7 options (the agent may not
                             pick the community mail connector); a step Studio asked about must have a choice; nothing from Camunda 8 is accepted
  [3c] CHOSEN CONNECTORS     the task bound to each chosen connector node implements exactly that option (and carries its Modeler template); no task uses a
                             Mail or Camunda Connect connector nobody chose; the mail settings are declared by name in the required-settings file
  [4] REVERSE BPMN CHECK     every task, subprocess and service implementation traces to a binding; process ids unique
  [5] DECISION COVERAGE      every decisionRef resolves to a DMN decision; decisionBindings point at it; decisions carry historyTimeToLive
  [6] USER TASK AND FORMS    every user task assigned and with a form; every formRef/formKey resolves to a form file
  [7] HISTORY TIME TO LIVE   every executable process has camunda:historyTimeToLive (or the application configures a default)
  [8] TEST COVERAGE          every step, sequence flow, end event and gateway branch covered (code phase); scenarios shown passing in the surefire reports (tests phase)
  [9] MODEL TOOLCHAIN        camunda-tool.mjs validate and lint on every model; a toolchain that cannot run is an ERROR
  [10] OPEN QUESTIONS        blocking unresolved = ERROR; informational = WARNING

Output:  <project>/<slug>-graph-check-report.jsonl  (the code phase, or the complete check)
         <project>/<slug>-graph-check-tests-report.jsonl  (--phase tests)
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(Path(__file__).resolve().parent))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402
import c7_project as cp  # noqa: E402
import pega_coverage_check as pega_check  # noqa: E402
import connector_options as co  # noqa: E402
import required_env as renv  # noqa: E402
import json  # noqa: E402

SERVICE_KINDS = {"serviceTask", "sendTask"}
BEAN_CALL = re.compile(r"\$\{\s*([A-Za-z_]\w*)\s*[.(]")
FORM_KEY = re.compile(r"camunda-forms:deployment:(.+)")


def check_1(graph, r):
    r.begin(1, "STALENESS")
    problems = gc.check_staleness(graph)
    for p in problems:
        r.error(f"Source {p}")
    if not problems:
        r.ok(f"All {len(graph.get('meta', {}).get('sources', []))} source hash(es) verified")


def check_2(graph, bindings, be, r):
    r.begin(2, "STEP COVERAGE")
    index = be.element_index()
    steps = gc.nodes_of(graph, "step")
    step_ids = {s["id"] for s in steps}
    bound = {b["stepNodeId"]: b for b in bindings.get("stepBindings", [])}
    for sid in sorted(set(bound) - step_ids):
        r.error(f"stepBindings entry names unknown step node {sid}")
    if steps and not index:
        r.error(f"The project has no BPMN model under {pp.C7_MODEL_ROOT_POSIX}")
    for s in steps:
        b = bound.get(s["id"])
        if b is None:
            r.error(f"Step {s['id']} has no stepBindings entry")
            continue
        if b["status"] == "pending-user-input":
            r.warn(f"Step {s['id']} is pending-user-input", b.get("notes", ""))
            continue
        if not b["bpmnElementIds"]:
            r.error(f"Step {s['id']} is bound but names no BPMN element")
        for eid in b["bpmnElementIds"]:
            found = index.get(eid)
            if found is None:
                r.error(f"Step {s['id']}: BPMN element '{eid}' does not exist in any model")
            elif cp.element_kind(found[1]) != b["implementationType"]:
                r.error(f"Step {s['id']}: element '{eid}' is a {cp.element_kind(found[1]) or cp.local(found[1])}, bound as {b['implementationType']}")
    if not r.current["issues"]:
        r.ok(f"All {len(steps)} step(s) bound to existing BPMN elements of the declared type")


def _bean_of_expression(text):
    m = BEAN_CALL.match(text)
    return m.group(1) if m and m.group(1) not in cp.IMPLICIT_OBJECTS else None


def _resolve(kind, value, be, beans, topics):
    """'' when the implementation resolves to the backend source, else the reason it does not."""
    if kind == "delegate":
        return "" if value in beans else f"no bean named '{value}' (@Component, @Service, @Named or @Bean) under backend/src/main/java"
    if kind == "external-task":
        return "" if value in topics else f"no external-task handler for topic '{value}' under backend/src/main/java"
    if kind == "connect":
        if value in cp.CONNECT_IDS or (be is not None and _has_connector_provider(be)):
            return ""  # a custom connector is accepted only with its provider registered in META-INF/services
        return f"'{value}' is not a Camunda Connect connector id ({', '.join(cp.CONNECT_IDS)}) and the backend registers no custom org.camunda.connect.spi.ConnectorProvider; use a delegate or an external task instead"
    if kind == "mail":
        return "" if value in cp.MAIL_IDS else f"'{value}' is not a mail connector id ({', '.join(cp.MAIL_IDS)})"
    if kind == "class":
        return "" if be.find_class(value) else f"class {value} is not under backend/src/main/java"
    bean = _bean_of_expression(value)
    return "" if bean is None or bean in beans else f"expression {value} calls bean '{bean}', which does not exist"


# The option ids and the binding kind of each come from configuration/connector-options.json (profile camunda7), read through connector_options.
CONNECT_POM = ("camunda-connect-connectors-all", "camunda-engine-plugin-connect")
MAIL_POM = "camunda-bpm-mail-core"  # org.camunda.bpm.extension:camunda-bpm-mail-core, as .claude/skills/camunda7-bpmn/assets/element-templates/index.json names it


def _has_connector_provider(be):
    return any(be.root.rglob("META-INF/services/org.camunda.connect.spi.ConnectorProvider")) if getattr(be, "root", None) and be.root.is_dir() else False


def _pom_gap(kind, be):
    """The dependency a Camunda Connect or mail step needs and the backend pom lacks ('' when there is no pom to read or all are there)."""
    pom = be.root / "pom.xml"
    if not pom.is_file() or kind not in ("connect", "mail"):
        return ""
    text = pom.read_text(encoding="utf-8", errors="replace")
    if kind == "connect":
        return next((d for d in CONNECT_POM if d not in text), "")
    return "" if MAIL_POM in text else MAIL_POM


def check_3(graph, bindings, be, r):
    r.begin(3, "WORKER COVERAGE")
    index, beans, topics = be.element_index(), be.beans(), be.topics()
    steps = {s["id"] for s in gc.nodes_of(graph, "step")}
    for cb in bindings.get("connectorBindings", []):
        r.error(f"connectorBindings entry '{cb['connectorNodeId']}': connectorBindings holds Camunda 8 element templates, which Camunda 7 never uses; bind the step in workerBindings as delegate, external-task, expression, connect (Camunda Connect) or mail")
    seen = set()
    for w in bindings.get("workerBindings", []):
        label = f"Worker binding for step {w['stepNodeId']}"
        if w["stepNodeId"] not in steps:
            r.error(f"{label} names an unknown step node")
        found = index.get(w["bpmnElementId"])
        if found is None:
            r.error(f"{label}: BPMN element '{w['bpmnElementId']}' does not exist in any model")
            continue
        seen.add(w["bpmnElementId"])
        impl = cp.implementation(found[1])
        if impl is None:
            r.error(f"{label}: element '{w['bpmnElementId']}' has no delegateExpression, camunda:topic, camunda:expression or camunda:connector")
            continue
        kind, value = impl
        if kind == "class" or w["decision"] != kind:
            r.error(f"{label}: element '{w['bpmnElementId']}' is implemented as {kind} '{value}', bound as {w['decision']}"
                    + (" (camunda:class is not allowed; use a delegate bean)" if kind == "class" else ""))
            continue
        if w["workerType"] != value:
            r.error(f"{label}: workerType '{w['workerType']}' differs from the BPMN's '{value}' on '{w['bpmnElementId']}'")
        reason = _resolve(kind, value, be, beans, topics)
        if reason:
            r.error(f"{label}: {reason}")
        elif _pom_gap(kind, be):
            r.error(f"{label}: '{value}' is a {'Camunda Connect' if kind == 'connect' else 'community mail'} step, but backend/pom.xml has no {_pom_gap(kind, be)} dependency")
        elif w.get("owningClass") and be.find_class(w["owningClass"]) is None:
            r.error(f"{label}: owningClass {w['owningClass']} is not under backend/src/main/java")
    for b in be.valid_bpmn():
        for el, attr, value in cp.delegate_refs(b):
            if el.get("id") in seen and cp.local(el) not in ("taskListener", "executionListener"):
                continue  # resolved above through its workerBinding
            kind = {"delegateExpression": "delegate", "class": "class", "expression": "expression"}[attr]
            bare = re.fullmatch(r"\$\{\s*([A-Za-z_]\w*)\s*\}", value)
            reason = _resolve(kind, bare.group(1) if kind == "delegate" and bare else value, be, beans, topics)
            if reason:
                r.error(f"{b.rel}: {cp.local(el)} '{el.get('id') or ''}' {attr}={value}: {reason}")
        for _, el in b.elements():
            if cp.is_stub(el):
                r.error(f"{b.rel}: '{el.get('id')}' is still a stub (camunda:property stub=true); Stage 4 builds it and removes the marker")
    if not r.current["issues"]:
        r.ok(f"{len(bindings.get('workerBindings', []))} worker binding(s) match the BPMN and the backend source; no Camunda 8 connector, no stub")


def check_3b(bindings, req_graph, choices_path, key_file, r):
    """The person's connector choices (Studio's signed record) against the worker bindings. A choice the person made always wins and is bound as its
    mechanism; a step left to the agent must stay inside the Camunda 7 options, say why, and may not use the community mail connector (only the person's own
    pick of it counts); a step Studio asked about must have a choice."""
    r.begin("3b", "USER CHOICES")
    if choices_path is None:
        r.ok("This project has no connector step that needed a choice, so there is nothing to check")
        return
    workers = {}
    for w in bindings.get("workerBindings", []):
        if w.get("connectorNodeId"):
            workers.setdefault(w["connectorNodeId"], []).append(w)
    errors = gc.check_recorded_choices(req_graph, "camunda7", {n: [w["decision"] for w in ws] for n, ws in workers.items()}, key_file)
    data, status = gc.load_connector_choices(choices_path, key_file)
    if status == "ok":
        for node, ws in workers.items():
            entry = data["choices"].get(node) or {}
            agent = gc.chosen_option(entry) == "agent"
            for w in ws:
                if w.get("chosenBy") == "user" and gc.chosen_option(entry) in ("", "agent", "skip"):
                    errors.append(f"{node}: chosenBy is user, but Studio recorded no such choice by the person")
                if agent and not str(w.get("decisionReason", "")).strip():
                    errors.append(f"{node}: the person left this step to the agent, so decisionReason must say why this mechanism fits")
                if agent and w["decision"] == "mail":
                    errors.append(f"{node}: the agent may not pick the community mail connector; use a delegate unless the person chose the mail option")
    for e in errors:
        r.error(e)
    if not errors:
        r.ok("The workerBindings match the person's recorded choices (or none were recorded)")


MODELER_NS = "http://camunda.org/schema/modeler/1.0"
TEMPLATE_DIR = _SKILLS / "camunda7-bpmn" / "assets" / "element-templates"


def _templates_by_option() -> dict:
    """option id -> [{'id': template id, 'connectorId': the connector id its Hidden property sets}], read from .claude/skills/camunda7-bpmn/assets/element-templates (the Studio list)."""
    out: dict = {}
    try:
        index = json.loads((TEMPLATE_DIR / "index.json").read_text(encoding="utf-8"))["templates"]
    except (OSError, ValueError, KeyError):
        return out
    for t in index:
        connector_id = ""
        try:
            body = json.loads((TEMPLATE_DIR / t["file"]).read_text(encoding="utf-8"))
            for scope in body.get("scopes", []):
                for prop in scope.get("properties", []):
                    if prop.get("binding", {}).get("name") == "connectorId":
                        connector_id = prop.get("value", "")
        except (OSError, ValueError):
            pass
        out.setdefault(t["optionId"], []).append({"id": t["id"], "connectorId": connector_id})
    return out


def _describe(kind, value):
    words = {"delegate": "a delegate", "external-task": "an external task", "connect": "a Camunda Connect connector", "mail": "the Mail connector",
             "expression": "an expression", "class": "a Java class"}
    return words.get(kind, kind) + (f" ({value})" if value and kind in ("connect", "mail") else "")


def check_3c(bindings, req_graph, choices_path, be, project, r, key_file=None):
    """STRICT USE of the person's choices in the BPMN itself: the task bound to a chosen connector node implements exactly that option (and carries
    its Camunda Modeler template when one exists); no task uses a Mail or Camunda Connect connector that nobody chose; the settings those
    connectors need are declared by name."""
    r.begin("3c", "CHOSEN CONNECTORS USED IN THE MODEL")
    for b in be.valid_bpmn():
        for _, el in b.elements():
            if cp.local(el) == "serviceTask" and cp.connector_id(el) == cp.MAIL_SEND_ID:
                r.error(f"Task '{el.get('name') or el.get('id')}' ({el.get('id')}) in {b.rel} sends mail as a service task; a step that sends mail must be a send task (bpmn:sendTask) with the same {cp.MAIL_SEND_ID} connector, so every tool draws the mail icon.")
    if choices_path is None:
        used = sum(1 for b in be.valid_bpmn() for _, el in b.elements() if cp.connector_id(el))
        r.ok("The model has no connector steps, so there is nothing to check" if not used else
             f"The model has {used} connector step(s) but no choice was recorded in Studio; only the mail rule above was checked")
        return
    data, status = gc.load_connector_choices(choices_path, key_file)
    if status != "ok":
        r.ok("No readable choices record; check [3b] reports that")
        return
    options = {o["id"]: o for o in co.profile("camunda7")["options"]}
    templates = _templates_by_option()
    index = be.element_index()
    chosen_nodes = {}
    for w in bindings.get("workerBindings", []):
        node = w.get("connectorNodeId")
        if not node:
            continue
        option = gc.chosen_option(data["choices"].get(node) or {})
        chosen_nodes.setdefault(w["bpmnElementId"], (node, option))
        if option not in options:
            continue  # "agent" and "skip" are held to the Camunda 7 options by [3b]
        found = index.get(w["bpmnElementId"])
        if found is None:
            continue
        el = found[1]
        name = f"Task '{el.get('name') or w['bpmnElementId']}' ({w['bpmnElementId']})"
        want, label = options[option]["mechanism"], options[option]["label"]
        impl = cp.implementation(el)
        kind, value = impl if impl else ("nothing", "")
        if kind != want:
            r.error(f"{name} must use the {label} you chose ({node}), but it uses {_describe(kind, value) if impl else 'no implementation'}.")
            continue
        ids = [t["connectorId"] for t in templates.get(option, []) if t["connectorId"]]
        if want in ("connect", "mail") and ids and value not in ids:
            r.error(f"{name} must use the {label} you chose ({node}) with one of the connector ids {', '.join(ids)}, but it uses '{value}'.")
            continue
        wanted = [t["id"] for t in templates.get(option, []) if t["connectorId"] == value] if want in ("connect", "mail") else []
        if wanted and el.get("{%s}template" % MODELER_NS) not in wanted:
            r.error(f"{name} uses the {label} but does not carry its Camunda Modeler template {wanted[0]} (modeler:template), so the Modeler cannot show it as that connector.")
    for b in be.valid_bpmn():
        for _, el in b.elements():
            impl = cp.implementation(el) if cp.local(el) in SERVICE_KINDS else None
            if not impl or impl[0] not in ("connect", "mail"):
                continue
            option = chosen_nodes.get(el.get("id"), (None, ""))[1]
            allowed = (option in options and options[option]["mechanism"] == impl[0]) or (option == "agent" and impl[0] == "connect")
            if not allowed:
                label = next((o["label"] for o in options.values() if o["mechanism"] == impl[0]), impl[0])
                r.error(f"Task '{el.get('name') or el.get('id')}' ({el.get('id')}) in {b.rel} uses the {label}, but nobody chose it for this step.")
    used = {cp.implementation(el)[0] for b in be.valid_bpmn() for _, el in b.elements() if cp.local(el) in SERVICE_KINDS and cp.implementation(el)}
    for kind in ("connect", "mail"):
        if kind in used and not (be.root / "pom.xml").is_file():
            r.warn(f"The model uses a {'Camunda Connect' if kind == 'connect' else 'Mail'} connector, but there is no backend/pom.xml yet; the library it needs is checked in [3] once the backend exists")
    if "mail" in used:
        prefix = next((o.get("settingsEnvPrefix") for o in options.values() if o["mechanism"] == "mail"), None)
        names = [v.get("name", "") for v in renv.declared(project)]
        if prefix and not any(n.startswith(prefix) for n in names):
            r.error(f"The model sends mail, but the required settings file declares no mail setting (a name starting with {prefix}); declare the mail server settings by name there, never their values.")
    if not r.current["issues"]:
        r.ok("Every chosen connector option is used exactly as chosen, none is used unchosen, and its settings are declared")


def check_4(graph, bindings, be, r):
    r.begin(4, "REVERSE BPMN CHECK")
    for b in be.bpmn:
        if b.error:
            r.error(f"{b.rel} is not well-formed XML", b.error)
    traced = {e for sb in bindings.get("stepBindings", []) for e in sb["bpmnElementIds"]}
    traced |= {w["bpmnElementId"] for w in bindings.get("workerBindings", [])}
    traced |= {d["bpmnElementId"] for d in bindings.get("decisionBindings", [])}
    workers = {w["bpmnElementId"] for w in bindings.get("workerBindings", [])}
    seen: dict[str, str] = {}
    for b in be.valid_bpmn():
        for p in b.processes:
            pid = p.get("id", "")
            if pid in seen:
                r.error(f"Process id '{pid}' is used by {seen[pid]} and {b.rel}")
            seen[pid] = b.rel
        for _, el in b.elements():
            if cp.local(el) not in cp.ACTIVITY_TAGS:
                continue
            nested = any(a.get("id") in traced for a in b.ancestors(el))
            if cp.local(el) in SERVICE_KINDS and cp.implementation(el) and el.get("id") not in workers:
                (r.warn if nested else r.error)(f"{cp.local(el)} '{el.get('id')}' in {b.rel} is implemented ({cp.implementation(el)[1]}) but has no workerBindings entry")
            if el.get("id") in traced:
                continue
            if cp.local(el) in ("subProcess", "adHocSubProcess", "transaction") and any(d.get("id") in traced for d in el.iter()):
                continue  # a grouped phase is traced through the steps bound inside it
            (r.warn if nested else r.error)(f"{cp.local(el)} '{el.get('id')}' ({el.get('name') or 'unnamed'}) in {b.rel} traces to no step, worker or decision binding")
    if not r.current["issues"]:
        r.ok(f"Every task and subprocess in {len(be.valid_bpmn())} model(s) traces to a binding")


def check_5(graph, bindings, be, r):
    r.begin(5, "DECISION COVERAGE")
    decisions = be.decisions()
    index = be.element_index()
    bound = {d["bpmnElementId"]: d for d in bindings.get("decisionBindings", [])}
    default_ttl = _default_ttl(be)
    tasks = [(b, el) for b in be.valid_bpmn() for _, el in b.elements() if cp.local(el) == "businessRuleTask"]
    for b, el in tasks:
        ref = cp.cam(el, "decisionRef")
        if not ref:
            r.error(f"businessRuleTask '{el.get('id')}' in {b.rel} has no camunda:decisionRef")
        elif ref not in decisions:
            r.error(f"businessRuleTask '{el.get('id')}' refers to decision '{ref}', which no DMN file under {pp.C7_MODEL_ROOT_POSIX} declares")
        d = bound.get(el.get("id"))
        if d is None:
            r.error(f"businessRuleTask '{el.get('id')}' has no decisionBindings entry")
        elif d["classification"] in ("not-required", "blocked"):
            r.error(f"businessRuleTask '{el.get('id')}' is bound with classification {d['classification']}")
    for d in bindings.get("decisionBindings", []):
        el = index.get(d["bpmnElementId"])
        if el is None:
            r.error(f"Decision binding {d['decisionNodeId']}: BPMN element '{d['bpmnElementId']}' does not exist")
            continue
        if cp.local(el[1]) != "businessRuleTask":
            r.error(f"Decision binding {d['decisionNodeId']}: element '{d['bpmnElementId']}' is a {cp.local(el[1])}, not a businessRuleTask")
            continue
        files = [p for p in be.dmn_files if p.name == Path(d["dmnFile"]).name]
        if not files:
            r.error(f"Decision binding {d['decisionNodeId']}: DMN file '{d['dmnFile']}' not found under {pp.C7_MODEL_ROOT_POSIX}")
        elif cp.cam(el[1], "decisionRef") in decisions and decisions[cp.cam(el[1], "decisionRef")][0] not in files:
            r.error(f"Decision binding {d['decisionNodeId']}: decision '{cp.cam(el[1], 'decisionRef')}' is not declared in {d['dmnFile']}")
    for did, (path, el) in sorted(decisions.items()):
        if not cp.cam(el, "historyTimeToLive") and not default_ttl:
            r.error(f"DMN decision '{did}' in {be.rel(path)} has no camunda:historyTimeToLive and the application configures no default")
    if not r.current["issues"]:
        r.ok(f"{len(tasks)} business rule task(s) resolve to {len(decisions)} DMN decision(s)")


def _default_ttl(be):
    return bool(re.search(r"(?:history-time-to-live|historyTimeToLive)\s*[:=]\s*\S+", be.config))


def check_6(graph, bindings, be, r):
    r.begin(6, "USER TASK AND FORMS")
    forms = be.forms()
    tasks = 0
    for b in be.valid_bpmn():
        for _, el in b.elements():
            tag = cp.local(el)
            ref, key = cp.cam(el, "formRef"), cp.cam(el, "formKey")
            if tag == "userTask":
                tasks += 1
                if not (cp.cam(el, "assignee") or cp.cam(el, "candidateGroups") or cp.cam(el, "candidateUsers")):
                    r.error(f"userTask '{el.get('id')}' in {b.rel} has no assignee, candidateGroups or candidateUsers")
                if not ref and not key:
                    r.error(f"userTask '{el.get('id')}' in {b.rel} has no form (camunda:formRef or formKey)")
            if ref and ref not in forms:
                r.error(f"{tag} '{el.get('id')}' in {b.rel}: camunda:formRef '{ref}' matches no .form file under {pp.C7_MODEL_ROOT_POSIX}")
            if key:
                m = FORM_KEY.match(key)
                if m and m.group(1) not in forms and Path(m.group(1)).stem not in forms:
                    r.error(f"{tag} '{el.get('id')}' in {b.rel}: formKey '{key}' matches no .form file")
                elif not m:
                    r.warn(f"{tag} '{el.get('id')}' in {b.rel}: formKey '{key}' is not a deployed Camunda Form, so it cannot be checked")
    if not r.current["issues"]:
        r.ok(f"{tasks} user task(s), each assigned and with a form that exists")


def check_7(be, r):
    r.begin(7, "HISTORY TIME TO LIVE")
    default = _default_ttl(be)
    for b in be.valid_bpmn():
        for p in b.processes:
            if p.get("isExecutable") == "true" and not cp.cam(p, "historyTimeToLive") and not default:
                r.error(f"Process '{p.get('id')}' in {b.rel} has no camunda:historyTimeToLive and the application configures no default (the engine refuses the deployment)")
    if not r.current["issues"]:
        r.ok("Every executable process has a history time to live")


def check_8(graph, bindings, be, r, phase="all"):
    """Test coverage. `code` checks the declared coverage; `tests` checks the surefire results; `all` does both."""
    scenarios = bindings.get("testScenarios", [])
    if phase == "tests":
        r.begin(8, "TEST EXECUTION", phase="tests")
        _executed(be, scenarios, r)
        if not r.current["issues"]:
            r.ok(f"{len(scenarios)} scenario(s) executed and passed")
        return
    r.begin(8, "TEST COVERAGE")
    _declared(graph, be, scenarios, r)
    if phase == "all":
        _executed(be, scenarios, r)
    if not r.current["issues"]:
        r.ok(f"{len(scenarios)} scenario(s) cover every step, sequence flow, end event and gateway branch" + (", and passed" if phase == "all" else ""))


def _declared(graph, be, scenarios, r):
    if not scenarios:
        r.error("No testScenarios defined in design-bindings")
    flows, ends, branches = {}, {}, {}
    for b in be.valid_bpmn():
        for p in b.processes:
            owner = {f.get("id"): (f.get("sourceRef"), f.get("targetRef")) for f in p.iter(cp.q("sequenceFlow"))}
            flows.update(owner)
            kinds = {el.get("id"): cp.local(el) for el in p.iter() if el.get("id")}
            for f_id, (src, _) in owner.items():
                if kinds.get(src) in cp.DIVERGING_GATEWAYS and sum(1 for s, _ in owner.values() if s == src) > 1:
                    branches[f_id] = src
            for el in p.iter(cp.q("endEvent")):
                ends[el.get("id")] = [f for f, (_, t) in owner.items() if t == el.get("id")]
    covered_steps = {i for s in scenarios for i in s["coveredStepNodeIds"]}
    covered_flows = {i for s in scenarios for i in s["coveredSequenceFlowIds"]}
    covered_elements = {i for s in scenarios for i in s["coveredBpmnElementIds"]}
    for n in gc.nodes_of(graph, "step"):
        if n["id"] not in covered_steps:
            r.error(f"Step node {n['id']} is not covered by any test scenario")
    for fid in sorted(covered_flows - set(flows)):
        r.error(f"A scenario claims sequence flow '{fid}', which no model contains")
    for fid in sorted(branches):
        if fid not in covered_flows:
            r.error(f"Gateway branch '{fid}' (out of '{branches[fid]}') is not covered by any test scenario")
    for fid in sorted(set(flows) - set(branches)):
        if fid not in covered_flows:
            r.error(f"Sequence flow '{fid}' is not covered by any test scenario")
    for eid, incoming in sorted(ends.items()):
        if eid not in covered_elements and not set(incoming) & covered_flows:
            r.error(f"End event '{eid}' is reached by no test scenario")
    if scenarios and not be.test_java:
        r.error("testScenarios are declared but the project contains no test files")
    for s in scenarios:
        cls, method = s.get("testClass"), s.get("testMethod")
        if not cls:
            r.warn(f"Scenario {s['scenarioId']} names no testClass, so its execution cannot be verified")
            continue
        source = be.test_source(cls)
        if source is None:
            r.error(f"Scenario {s['scenarioId']}: test class {cls} not found under backend/src/test/java")
        elif method and not re.search(r"\bvoid\s+%s\s*\(" % re.escape(method), source):
            r.error(f"Scenario {s['scenarioId']}: {cls} has no test method '{method}'")


def _executed(be, scenarios, r):
    results = be.surefire_results() if scenarios else {}
    if results is None:
        r.error("No surefire reports under backend/target/surefire-reports: run `mvn test` in backend; declared coverage is not proof")
        return
    for s in scenarios:
        cls, method = s.get("testClass"), s.get("testMethod")
        where = f"{cls}{'#' + method if method else ''}"
        if not cls:
            r.error(f"Scenario {s['scenarioId']} names no testClass, so its execution cannot be verified")
            continue
        statuses = cp.scenario_statuses(results, cls, method)
        if not statuses:
            r.error(f"Scenario {s['scenarioId']} ({where}) has no entry in the surefire reports")
        elif "failed" in statuses:
            r.error(f"Scenario {s['scenarioId']} did not pass ({where} failed)")
        elif "skipped" in statuses:
            r.error(f"Scenario {s['scenarioId']} was skipped ({where})")


def check_9(be, r):
    r.begin(9, "MODEL TOOLCHAIN")
    problem = cp.toolchain_problem()
    if problem:
        r.error(f"The model toolchain cannot run: {problem}")
        return
    for b in be.valid_bpmn():
        for command in ("validate", "lint"):
            errors, warnings, failure = cp.run_camunda_tool(command, b.path)
            if failure:
                r.error(f"camunda-tool {command} {b.rel}: {failure}")
            for e in errors:
                r.error(f"camunda-tool {command} {b.rel}: {e}")
            for w in warnings:
                r.warn(f"camunda-tool {command} {b.rel}: {w}")
    if not r.current["issues"]:
        r.ok(f"camunda-tool validate and lint are clean on {len(be.valid_bpmn())} model(s)")


def check_10(graph, bindings, r):
    r.begin(10, "OPEN QUESTIONS")
    resolved = {x["questionNodeId"] for x in bindings.get("openQuestionResolutions", [])}
    for n in gc.nodes_of(graph, "open-question"):
        if n["resolutionStatus"] != "unresolved" or n["id"] in resolved:
            continue
        if n["severity"] == "blocking":
            r.error(f"Blocking open question {n['id']} is unresolved", n["text"][:80])
        else:
            r.warn(f"Informational open question {n['id']} is unresolved", n["text"][:80])
    if not r.current["issues"]:
        r.ok("Zero unresolved open questions")


def check_10b(graph, project, r):
    r.begin("10b", "DATABASE STAGES")
    problem = gc.database_stages_skipped(graph, project)
    if problem:
        r.error(problem)
    else:
        r.ok("The database stages were not skipped against the requirements")


def check_11(project, pega_graph, r, phase):
    """A Pega migration: every Pega workflow, step and condition has a matrix row that is in the BPMN and, in the tests phase, proven by an executed test."""
    r.begin(11, "PEGA MAPPING COVERAGE" + (" (executed tests)" if phase == gc.PHASE_TESTS else ""), gc.PHASE_TESTS if phase == gc.PHASE_TESTS else gc.PHASE_CODE)
    errors, warnings = pega_check.run(project, "camunda7", phase, pega_graph)
    for msg in errors:
        r.error(msg)
    for msg in warnings:
        r.warn(msg)
    if not errors:
        r.ok("Every Pega item has a matrix row that the process names")


def main():
    ap = argparse.ArgumentParser(description="Stage 8: Camunda 7 traceability check (schema v1.2).")
    ap.add_argument("--req-graph", required=True)
    ap.add_argument("--bindings", required=True)
    ap.add_argument("--project", required=True, help="Project directory (projects/<slug>)")
    ap.add_argument("--phase", choices=gc.PHASES, default="all",
                    help="code: every direction except test execution (before the security review); tests: only test execution (after it); all: the complete check in one report (default)")
    args = ap.parse_args()

    if not gc.SCHEMA_VALIDATION:
        print("ERROR: the jsonschema package is missing, so the graph and bindings cannot be validated: install .claude/skills/orkest-core/scripts/requirements.txt", file=sys.stderr)
        sys.exit(1)
    root = Path(args.project).resolve()
    for label, supplied in (("req-graph", args.req_graph), ("design-bindings", args.bindings)):
        try:
            Path(supplied).resolve().relative_to(root)
        except ValueError:
            print(f"ERROR: {label} must be stored inside project directory {root}: {supplied}", file=sys.stderr)
            sys.exit(1)

    graph = gc.load_json(args.req_graph, "req-graph")
    bindings = gc.load_json(args.bindings, "design-bindings")
    for label, data in (("req-graph", graph), ("design-bindings", bindings)):
        errs = gc.validate_schema(data, Path(__file__).parent / "graph_schema.json")
        if errs:
            print(f"ERROR: {label} does not match the Camunda 7 schema:", file=sys.stderr)
            for e in errs[:10]:
                print(f"  - {e}", file=sys.stderr)
            sys.exit(1)
    be = cp.Backend(root)
    report = gc.Report(graph.get("meta", {}).get("slug", root.name))
    print(f"Project  : {args.project}\nBackend  : {len(be.valid_bpmn())} model(s), {len(be.src_java)} source file(s), {len(be.test_java)} test file(s)")

    pega_graph = pega_check.applies(args.project)  # only a project handed over from Pega has one; every other project is checked as before
    phases = gc.phases_to_run(args.phase)
    if gc.PHASE_CODE in phases:
        check_1(graph, report)
        check_2(graph, bindings, be, report)
        check_3(graph, bindings, be, report)
        check_3b(bindings, args.req_graph, gc.choices_path_for(args.req_graph), None, report)
        check_3c(bindings, args.req_graph, gc.choices_path_for(args.req_graph), be, root, report)
        check_4(graph, bindings, be, report)
        check_5(graph, bindings, be, report)
        check_6(graph, bindings, be, report)
        check_7(be, report)
        check_8(graph, bindings, be, report, phase="code" if args.phase == "code" else "all")
        check_9(be, report)
        check_10(graph, bindings, report)
        check_10b(graph, args.project, report)
        if pega_graph is not None:
            check_11(args.project, pega_graph, report, "code" if args.phase == "code" else "all")
    if args.phase == gc.PHASE_TESTS:
        check_8(graph, bindings, be, report, phase=gc.PHASE_TESTS)
        if pega_graph is not None:
            check_11(args.project, pega_graph, report, gc.PHASE_TESTS)

    report.ledger.note_phase(args.phase, "8")
    report.write(args.project, phases)
    sys.exit(report.summary())


if __name__ == "__main__":
    main()
