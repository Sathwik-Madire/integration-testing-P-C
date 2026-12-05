"""
graph_check.py  --  Stage 8: 9-direction bidirectional traceability validator (Kogito, schema v1.0)

Verifies that requirements, design decisions, the BPMN/DMN/DRL models, the Java code and the tests agree, for a
Kogito project on Quarkus or Spring Boot. Source scanning is identifier- and idiom-based: a check fails only on
evidence of a gap, and warns when the shape cannot be judged. There is no AI-governance check: Kogito has no
AI-agent support in these skills (an AI-agent requirement is a blocking open question).

Usage:
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_check.py \
      --req-graph projects/<slug>/requirements/<slug>-req-graph.json \
      --bindings  projects/<slug>/requirements/<slug>-design-bindings.json \
      --project   projects/<slug>

Checks:
  [1] STALENESS              requirement sources re-hashed against the graph
  [2] STEP COVERAGE          every step bound to BPMN elements that exist and match the binding's type
  [3] INTEGRATION COVERAGE   every integration bound; bean class and public method exist, handler registered
  [4] REVERSE BPMN CHECK     every task, subprocess and event in the models traces to a binding; process ids unique
  [5] DECISION COVERAGE      DMN name and namespace match the task, inputs and outputs match the node; rule units and gateways
  [6] USER TASK COVERAGE     every user task assigned, and its node id unique across the project
  [7] TEST COVERAGE          every step, sequence flow, end event and gateway branch covered (code phase); scenarios shown passing in the surefire reports (tests phase)
  [8] RUNTIME CONFORMANCE    no 999-SNAPSHOT, application class not named Application, scan packages, pinned versions
  [9] OPEN QUESTIONS         blocking unresolved = ERROR; informational = WARNING

Output:  <project>/<slug>-graph-check-report.jsonl   (one JSON record per check: name, status PASS|WARN|ERROR, detail; the code phase)
         <project>/<slug>-graph-check-tests-report.jsonl   (the test-execution direction; the tests phase)

--phase code|tests|all (default all): Stage 8 runs around the security review. `code` runs every direction except the
execution of the tests, `tests` runs only that direction.
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations

import argparse
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402
import kogito_project as kp  # noqa: E402

DMN_RULE_IMPL = "http://www.jboss.org/drools/dmn"
DRL_RULE_IMPL = "http://www.jboss.org/drools/rule"


def drools(el, attr):
    return el.get("{%s}%s" % (kp.DROOLS, attr), "")


def text_of(el):
    return " ".join((el.text or "").split()) if el is not None else ""


def input_literal(task, name):
    """The literal assigned to the task's data input called `name` ('' when none)."""
    ids = {d.get("id") for d in task.iter(kp.q("dataInput")) if d.get("name") == name}
    for assoc in task.findall(kp.q("dataInputAssociation")):
        if text_of(assoc.find(kp.q("targetRef"))) in ids:
            return text_of(assoc.find(f"{kp.q('assignment')}/{kp.q('from')}"))
    return ""


def input_assigned(task, name):
    """True when the data input `name` receives a literal or a process variable."""
    ids = {d.get("id") for d in task.iter(kp.q("dataInput")) if d.get("name") == name}
    for assoc in task.findall(kp.q("dataInputAssociation")):
        if text_of(assoc.find(kp.q("targetRef"))) in ids:
            return bool(text_of(assoc.find(f"{kp.q('assignment')}/{kp.q('from')}")) or text_of(assoc.find(kp.q("sourceRef"))))
    return False


# ------------------------------------------------------------------ checks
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
            elif kp.element_kind(found[1]) != b["implementationType"]:
                r.error(f"Step {s['id']}: element '{eid}' is a {kp.element_kind(found[1]) or kp.local(found[1])}, bound as {b['implementationType']}")
        if s["requiresHuman"] and b["implementationType"] not in ("userTask", "subProcess", "adHocSubProcess", "callActivity"):
            r.warn(f"Step {s['id']} needs a person but is bound as {b['implementationType']}")
    if not r.current["issues"]:
        r.ok(f"All {len(steps)} step(s) bound to existing BPMN elements of the declared type")


def check_3(graph, bindings, be, r):
    r.begin(3, "INTEGRATION COVERAGE")
    index = be.element_index()
    by_node = {b["integrationNodeId"]: b for b in bindings.get("integrationBindings", [])}
    registered = be.handler_registrations()
    wid_text = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in be.wid)
    for n in gc.nodes_of(graph, "integration"):
        b = by_node.get(n["id"])
        if b is None:
            r.error(f"Integration node {n['id']} ('{n['targetSystem'] or n['protocol']}') has no integrationBindings entry")
            continue
        mech, found = b["mechanism"], index.get(b["bpmnElementId"])
        if found is None:
            r.error(f"Integration {n['id']}: BPMN element '{b['bpmnElementId']}' does not exist in any model")
            continue
        el = found[1]
        if mech in ("service-bean", "rest-client"):
            cls, op = b.get("javaClass", ""), b.get("operation", "")
            if not cls or not op:
                r.error(f"Integration {n['id']} ({mech}) names no javaClass/operation")
                continue
            source = be.find_class(cls)
            if source is None:
                r.error(f"Integration {n['id']}: class {cls} not found under backend/src/main/java")
                continue
            if not be.has_public_method(source[1], op):
                r.error(f"Integration {n['id']}: {cls} has no public method '{op}'")
            if not kp.BEAN_ANNOTATIONS.search(source[1]):
                r.warn(f"Integration {n['id']}: {cls} carries no bean annotation (CDI or Spring); the engine cannot inject it")
            if kp.local(el) != "serviceTask" or drools(el, "serviceinterface") != cls or drools(el, "serviceoperation") != op:
                r.error(f"Integration {n['id']}: element '{b['bpmnElementId']}' does not call {cls}.{op}")
        elif mech in ("work-item-handler", "rest-work-item"):
            task = b.get("taskName", "")
            if not task:
                r.error(f"Integration {n['id']} ({mech}) names no taskName")
                continue
            if drools(el, "taskName") != task:
                r.error(f"Integration {n['id']}: element '{b['bpmnElementId']}' is not a custom task named '{task}'")
            if mech == "work-item-handler":
                handler = b.get("handlerClass", "")
                source = be.find_class(handler) if handler else None
                if source is None:
                    r.error(f"Integration {n['id']}: handler class {handler or '(none named)'} not found under backend/src/main/java")
                elif not re.search(r"extends\s+DefaultKogitoWorkItemHandler|implements\s+[\w,\s]*KogitoWorkItemHandler", source[1]):
                    r.warn(f"Integration {n['id']}: {handler} is not a Kogito work item handler")
                reg = registered.get(task)
                if reg is None:
                    r.error(f"Integration {n['id']}: no DefaultWorkItemHandlerConfig registers a handler for task '{task}'")
                elif handler and handler.rsplit(".", 1)[-1] not in be.src_java[reg]:
                    r.error(f"Integration {n['id']}: task '{task}' is registered, but not with {handler}")
                if wid_text and f'"{task}"' not in wid_text:
                    r.warn(f"Integration {n['id']}: no .wid file declares task '{task}'")
            elif be.pom is not None and "kogito-rest-workitem" not in be.pom:
                r.warn(f"Integration {n['id']}: REST work item used but the pom has no kogito-rest-workitem dependency")
        elif mech == "messaging":
            if not any(kp.local(c) == "messageEventDefinition" for c in el.iter()):
                r.error(f"Integration {n['id']}: element '{b['bpmnElementId']}' is not a message event")
    for b in bindings.get("integrationBindings", []):
        if b["integrationNodeId"] not in {n["id"] for n in gc.nodes_of(graph, "integration")}:
            r.error(f"integrationBindings entry names unknown integration node {b['integrationNodeId']}")
    if not r.current["issues"]:
        r.ok(f"{len(by_node)} integration binding(s) verified against the models and the Java code")


def check_3b(bindings, req_graph, r, key_file=None):
    """The person's recorded choices (Studio's signed file) against the integration bindings; nothing from another engine is accepted. The options are
    configuration/connector-options.json, profile kogito."""
    r.begin("3b", "USER CHOICES")
    bound = {}
    for b in bindings.get("integrationBindings", []):
        bound.setdefault(b["integrationNodeId"], []).append(b["mechanism"])
    errors = gc.check_recorded_choices(req_graph, "kogito", bound, key_file)
    for e in errors:
        r.error(e)
    if not errors:
        r.ok("The integration bindings match the person's recorded choices (or none were recorded)")


def check_4(graph, bindings, be, r):
    r.begin(4, "REVERSE BPMN CHECK")
    for b in be.bpmn:
        if b.error:
            r.error(f"{b.rel} is not well-formed XML", b.error)
    traced = {e for sb in bindings.get("stepBindings", []) for e in sb["bpmnElementIds"]}
    traced |= {ib["bpmnElementId"] for ib in bindings.get("integrationBindings", [])}
    traced |= {db["bpmnElementId"] for db in bindings.get("decisionBindings", [])}
    seen: dict[str, str] = {}
    for b in be.valid_bpmn():
        for p in b.processes:
            pid = p.get("id", "")
            if pid in seen:
                r.error(f"Process id '{pid}' is used by {seen[pid]} and {b.rel}")
            seen[pid] = b.rel
        for _, el in b.elements():
            if kp.local(el) not in kp.ACTIVITY_TAGS and not (kp.local(el) in kp.EVENT_TAGS and kp.element_kind(el)):
                continue
            if el.get("id") in traced:
                continue
            if kp.local(el) in ("subProcess", "adHocSubProcess", "transaction") and any(d.get("id") in traced for d in el.iter()):
                continue  # a grouped phase is traced through the steps bound inside it
            nested_in_bound = any(a.get("id") in traced for a in b.ancestors(el))
            msg = f"{kp.local(el)} '{el.get('id')}' ({el.get('name') or 'unnamed'}) in {b.rel} traces to no step, integration or decision binding"
            (r.warn if nested_in_bound else r.error)(msg)
    handlers = {drools(el, "taskName") for _, (b, el) in be.element_index().items() if drools(el, "taskName")}
    for task, path in sorted(be.handler_registrations().items()):
        if task not in handlers:
            r.warn(f"Handler for task '{task}' is registered in {be.rel(path)} but no BPMN task uses it")
    if not r.current["issues"]:
        r.ok(f"Every task, subprocess and event in {len(be.valid_bpmn())} model(s) traces to a binding")


def dmn_model(path):
    """(name, namespace, inputData names, decision names) of a DMN file."""
    root = ET.parse(path).getroot()
    names = lambda tag: {e.get("name") for e in root.iter() if kp.local(e) == tag and e.get("name")}  # noqa: E731
    return root.get("name", ""), root.get("namespace", ""), names("inputData"), names("decision")


def _match(wanted, available):
    """Lenient match of free-text requirement names against model identifiers."""
    keys = {kp.norm(a) for a in available}
    return [w for w in wanted if kp.norm(w) and not any(kp.norm(w) in k or k in kp.norm(w) for k in keys if k)]


def check_5(graph, bindings, be, r):
    r.begin(5, "DECISION COVERAGE")
    index = be.element_index()
    by_node = {b["decisionNodeId"]: b for b in bindings.get("decisionBindings", [])}
    for n in gc.nodes_of(graph, "decision"):
        b = by_node.get(n["id"])
        if n["classification"] == "blocked":
            continue  # its blocking open question stops approval until answered (check 9)
        if b is None:
            r.error(f"Decision node {n['id']} ('{n['label']}') has no decisionBindings entry")
            continue
        if b["classification"] != n["classification"]:
            r.error(f"Decision {n['id']} is a {n['classification']} requirement but bound as {b['classification']}")
        found = index.get(b["bpmnElementId"])
        if found is None:
            r.error(f"Decision {n['id']}: BPMN element '{b['bpmnElementId']}' does not exist in any model")
            continue
        el = found[1]
        if b["classification"] == "gateway-condition":
            if kp.local(el) not in ("exclusiveGateway", "inclusiveGateway"):
                r.error(f"Decision {n['id']}: element '{b['bpmnElementId']}' is not an exclusive or inclusive gateway")
        elif b["classification"] == "dmn":
            check_dmn(n, b, el, be, r)
        else:
            check_rule_unit(n, b, el, be, r)
    for b in bindings.get("decisionBindings", []):
        if b["decisionNodeId"] not in {n["id"] for n in gc.nodes_of(graph, "decision")}:
            r.error(f"decisionBindings entry names unknown decision node {b['decisionNodeId']}")
    if not r.current["issues"]:
        r.ok(f"{len(by_node)} decision binding(s) verified against the models")


def check_dmn(n, b, el, be, r):
    model_file = be.root.parent / b["modelFile"] if b.get("modelFile") else None
    if model_file is None or not model_file.is_file():
        r.error(f"Decision {n['id']}: DMN file not found: {b.get('modelFile') or '(none named)'}")
        return
    try:
        name, namespace, inputs, decisions = dmn_model(model_file)
    except ET.ParseError as exc:
        r.error(f"Decision {n['id']}: {b['modelFile']} is not well-formed XML", str(exc))
        return
    for field, actual in (("modelName", name), ("modelNamespace", namespace)):
        if b.get(field) and b[field] != actual:
            r.error(f"Decision {n['id']}: binding {field} '{b[field]}' differs from the DMN file ('{actual}')")
    if kp.local(el) != "businessRuleTask" or el.get("implementation") != DMN_RULE_IMPL:
        r.error(f"Decision {n['id']}: element '{b['bpmnElementId']}' is not a DMN business rule task")
        return
    for label, actual in (("model", name), ("namespace", namespace)):
        if input_literal(el, label) != actual:
            r.error(f"Decision {n['id']}: task '{b['bpmnElementId']}' passes {label} '{input_literal(el, label)}', the DMN file says '{actual}'")
    task_inputs = {d.get("name") for d in el.iter(kp.q("dataInput")) if d.get("name") not in ("namespace", "model")}
    task_outputs = {d.get("name") for d in el.iter(kp.q("dataOutput"))}
    for missing in sorted(inputs - task_inputs):
        r.error(f"Decision {n['id']}: DMN input '{missing}' is not passed by task '{b['bpmnElementId']}'")
    for missing in sorted(decisions - task_outputs):
        r.error(f"Decision {n['id']}: DMN decision '{missing}' is not mapped back by task '{b['bpmnElementId']}'")
    for w in _match(n["inputs"], inputs):
        r.warn(f"Decision {n['id']}: requirement input '{w}' matches no DMN input")
    for w in _match(n["outputs"], decisions):
        r.warn(f"Decision {n['id']}: requirement output '{w}' matches no DMN decision")


def check_rule_unit(n, b, el, be, r):
    unit = b.get("ruleUnit", "")
    if not unit or be.find_class(unit) is None:
        r.error(f"Decision {n['id']}: rule unit class {unit or '(none named)'} not found under backend/src/main/java")
        return
    simple = unit.rsplit(".", 1)[-1]
    drls = [be.root.parent / b["modelFile"]] if b.get("modelFile") else be.drl
    if not any(p.is_file() and re.search(r"^\s*unit\s+%s\b" % re.escape(simple), p.read_text(encoding="utf-8", errors="replace"), re.M) for p in drls):
        r.error(f"Decision {n['id']}: no .drl file declares 'unit {simple}'")
    if kp.local(el) != "businessRuleTask" or el.get("implementation") != DRL_RULE_IMPL or drools(el, "ruleFlowGroup") != f"unit:{unit}":
        r.error(f"Decision {n['id']}: element '{b['bpmnElementId']}' is not a rule task for unit '{unit}'")


def check_6(graph, bindings, be, r):
    r.begin(6, "USER TASK COVERAGE")
    tasks = [(b, el) for b in be.valid_bpmn() for _, el in b.elements() if kp.local(el) == "userTask"]
    owners: dict[str, list[str]] = {}
    for b, el in tasks:
        owners.setdefault(el.get("id"), []).append(b.rel)
        potential = [text_of(f) for f in el.iter(kp.q("formalExpression"))]
        if not (any(potential) or input_assigned(el, "GroupId") or input_assigned(el, "ActorId")):
            r.error(f"User task '{el.get('id')}' ({el.get('name') or 'unnamed'}) in {b.rel} has no owner or group")
    for tid, files in sorted(owners.items()):
        if len(files) > 1:
            r.error(f"User task node id '{tid}' is used {len(files)} times ({', '.join(sorted(set(files)))}); the task API cannot tell them apart")
    if any(s["requiresHuman"] for s in gc.nodes_of(graph, "step")) and not tasks:
        r.error("Steps require a person but no model contains a user task")
    if not r.current["issues"]:
        r.ok(f"{len(tasks)} user task(s), each assigned, with unique node ids")


def _surefire(be):
    """{(classname, testcase): 'passed'|'failed'|'skipped'} from target/surefire-reports, None when there are none."""
    files = sorted(be.surefire.glob("TEST-*.xml")) if be.surefire.is_dir() else []
    if not files:
        return None
    results = {}
    for f in files:
        try:
            root = ET.parse(f).getroot()
        except ET.ParseError:
            continue
        for case in root.iter("testcase"):
            bad = any(c.tag in ("failure", "error") for c in case)
            results[(case.get("classname", ""), case.get("name", ""))] = "failed" if bad else "skipped" if case.find("skipped") is not None else "passed"
    return results


def _scenario_result(results, cls, method):
    """Statuses of the test cases a scenario names (a class, or one method including parameterised runs)."""
    return [st for (c, m), st in results.items()
            if (c == cls or c.endswith("." + cls)) and (not method or m == method or m.startswith(method + "["))]


def check_7(graph, bindings, be, r, phase="all"):
    """Test coverage. `code` checks the declared coverage (scenarios, test classes and methods); `tests` checks the surefire results; `all` does both."""
    scenarios = bindings.get("testScenarios", [])
    if phase == "tests":
        r.begin(7, "TEST EXECUTION", phase="tests")
        _check_7_executed(be, scenarios, r)
        if not r.current["issues"]:
            r.ok(f"{len(scenarios)} scenario(s) executed and passed")
        return
    r.begin(7, "TEST COVERAGE")
    _check_7_declared(graph, be, scenarios, r)
    if phase == "all":
        _check_7_executed(be, scenarios, r)
    if not r.current["issues"]:
        r.ok(f"{len(scenarios)} scenario(s) cover every step, sequence flow, end event and gateway branch" + (", and passed" if phase == "all" else ""))


def _check_7_declared(graph, be, scenarios, r):
    if not scenarios:
        r.error("No testScenarios defined in design-bindings")
    flows, ends, branches = {}, {}, {}
    for b in be.valid_bpmn():
        for p in b.processes:
            owner = {f.get("id"): (f.get("sourceRef"), f.get("targetRef")) for f in p.iter(kp.q("sequenceFlow"))}
            flows.update(owner)
            kinds = {el.get("id"): kp.local(el) for el in p.iter() if el.get("id")}
            for f_id, (src, _) in owner.items():
                if kinds.get(src) in kp.DIVERGING_GATEWAYS and sum(1 for s, _ in owner.values() if s == src) > 1:
                    branches[f_id] = src
            for el in p.iter(kp.q("endEvent")):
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
            continue
        source = _test_source(be, cls)
        if source is None:
            r.error(f"Scenario {s['scenarioId']}: test class {cls} not found under backend/src/test/java")
        elif method and not re.search(r"\bvoid\s+%s\s*\(" % re.escape(method), source):
            r.error(f"Scenario {s['scenarioId']}: {cls} has no test method '{method}'")


def _test_source(be, cls):
    return next((t for p, t in be.test_java.items() if p.stem == cls.rsplit(".", 1)[-1]), None)


def _check_7_executed(be, scenarios, r):
    results = _surefire(be) if scenarios else {}
    unverifiable = [s["scenarioId"] for s in scenarios if not s.get("testClass")]
    if unverifiable:
        r.warn(f"{len(unverifiable)} scenario(s) name no testClass, so their execution cannot be verified: {unverifiable}")
    if results is None and scenarios:
        r.warn("No surefire reports found — scenario coverage is declared, not proven to have run")
    for s in scenarios:
        cls, method = s.get("testClass"), s.get("testMethod")
        if not cls or _test_source(be, cls) is None:
            continue
        if results:
            statuses = _scenario_result(results, cls, method)
            if not statuses:
                r.error(f"Scenario {s['scenarioId']} ({cls}{'#' + method if method else ''}) has no entry in the surefire reports")
            elif any(st == "failed" for st in statuses):
                r.error(f"Scenario {s['scenarioId']} did not pass ({cls}{'#' + method if method else ''} failed)")
            elif any(st == "skipped" for st in statuses):
                r.error(f"Scenario {s['scenarioId']} was skipped ({cls}{'#' + method if method else ''})")


def check_8(be, r):
    r.begin(8, "RUNTIME CONFORMANCE")
    if be.pom is None:
        r.error("backend/pom.xml not found (Stage 4 scaffolds the application)")
        return
    if "999-SNAPSHOT" in be.pom:
        r.error("pom.xml uses a 999-SNAPSHOT version copied from the upstream examples; use the pinned release")
    runtime = kp.pom_runtime(be.pom)
    if runtime is None:
        r.error("Cannot tell the runtime from pom.xml (expected exactly one of Quarkus or Spring Boot)")
    pins = kp.standard_pins()
    if not pins:
        r.warn("The Kogito implementation standard has no readable version table; versions not compared")
    pom_values = {
        "kogito": ("kogito.version", kp.pom_value(be.pom, "kogito.version")),
        "javaRelease": ("maven.compiler.release or java.version", kp.pom_value(be.pom, "maven.compiler.release") or kp.pom_value(be.pom, "java.version")),
    }
    if runtime == "quarkus":
        pom_values["quarkus"] = ("quarkus.platform.version", kp.pom_value(be.pom, "quarkus.platform.version"))
    elif runtime == "spring-boot":
        parent = re.search(r"<parent>.*?<version>\s*([^<\s]+)\s*</version>", be.pom, re.S)
        pom_values["springBoot"] = ("spring-boot-starter-parent version", parent.group(1) if parent else None)
    for key, (label, actual) in pom_values.items():
        if key not in pins:
            continue
        if actual is None or actual.startswith("${"):
            r.warn(f"pom.xml: {label} not found or not literal; cannot compare with the standard")
        elif actual != pins[key]:
            r.error(f"pom.xml: {label} is {actual}, the standard pins {pins[key]}")
    port = re.search(r"^\s*(?:quarkus\.http\.port|server\.port)\s*=\s*(\d+)", be.properties, re.M)
    if port and "port" in pins and port.group(1) != pins["port"]:
        r.warn(f"application.properties sets port {port.group(1)}; the standard's port is {pins['port']} (fine only if the user named another)")
    process_packages = be.process_packages()
    if runtime == "spring-boot":
        apps = be.application_classes()
        if not apps:
            r.error("No @SpringBootApplication class found under backend/src/main/java")
        for path, name, annotation in apps:
            if name == "Application":
                r.error(f"{be.rel(path)}: the main class is named Application, which clashes with org.kie.kogito.app.Application")
            scanned = kp.scan_packages(annotation)
            if not kp.package_scanned("org.kie.kogito", scanned):
                r.error(f"{be.rel(path)}: scanBasePackages does not include org.kie.kogito.**")
            for pid, pkg in sorted(process_packages.items()):
                if pkg and not kp.package_scanned(pkg, scanned):
                    r.error(f"{be.rel(path)}: scanBasePackages does not cover package '{pkg}' of process '{pid}'")
    for pid, pkg in sorted(process_packages.items()):
        if not pkg:
            r.warn(f"Process '{pid}' sets no drools:packageName")
    if not r.current["issues"]:
        r.ok(f"{runtime} runtime conforms to the standard")


def check_9(graph, bindings, r):
    r.begin(9, "OPEN QUESTIONS")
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


def check_9b(graph, project, r):
    r.begin("9b", "DATABASE STAGES")
    problem = gc.database_stages_skipped(graph, project)
    if problem:
        r.error(problem)
    else:
        r.ok("The database stages were not skipped against the requirements")


def main():
    ap = argparse.ArgumentParser(description="Stage 8: 9-direction Kogito traceability check (schema v1.0).")
    ap.add_argument("--req-graph", required=True)
    ap.add_argument("--bindings", required=True)
    ap.add_argument("--project", required=True, help="Project directory (projects/<slug>)")
    ap.add_argument("--phase", choices=gc.PHASES, default="all",
                    help="code: every direction except test execution (before the security review); tests: only test execution (after it); all: the complete check in one report (default)")
    args = ap.parse_args()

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
            print(f"ERROR: {label} does not match the Kogito schema:", file=sys.stderr)
            for e in errs[:10]:
                print(f"  - {e}", file=sys.stderr)
            sys.exit(1)
    be = kp.Backend(root)
    report = gc.Report(graph.get("meta", {}).get("slug", root.name))
    print(f"Project  : {args.project}\nBackend  : {len(be.valid_bpmn())} model(s), {len(be.src_java)} source file(s), {len(be.test_java)} test file(s)")

    phases = gc.phases_to_run(args.phase)
    if gc.PHASE_CODE in phases:
        check_1(graph, report)
        check_2(graph, bindings, be, report)
        check_3(graph, bindings, be, report)
        check_3b(bindings, args.req_graph, report)
        check_4(graph, bindings, be, report)
        check_5(graph, bindings, be, report)
        check_6(graph, bindings, be, report)
        check_7(graph, bindings, be, report, phase="code" if args.phase == "code" else "all")
        check_8(be, report)
        check_9(graph, bindings, report)
        check_9b(graph, args.project, report)
    if args.phase == gc.PHASE_TESTS:
        check_7(graph, bindings, be, report, phase=gc.PHASE_TESTS)

    report.ledger.note_phase(args.phase, "7")
    report.write(args.project, phases)
    sys.exit(report.summary())


if __name__ == "__main__":
    main()
