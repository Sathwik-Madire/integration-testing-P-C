"""The Camunda 7 and Camunda 8 generators: the files they write for a small synthetic model (no Java build, no engine)."""
import json
import re
import xml.etree.ElementTree as ET

import pytest

import dmn_fixtures
import dmn_helper
from migration.targets import camunda7, camunda8
from migration.targets.bpmn import (BPMN, BPMNDI, DC, DI, DMN, case_process, routing_choices, sla_marks, with_current_operator,
                                    written_variables)

ZEEBE = camunda8.ZEEBE
CAMUNDA = camunda7.CAMUNDA
TARGETS = ("camunda7", "camunda8-8.9", "camunda8-8.10")
SOURCE = "src/main/java/com/migrated/orderapp"


# ----------------------------------------------------------------------------- a small model (the contract of migration/case_model.py)

def _cmp(variable, value):
    return {"tree": ["cmp", "==", variable, value, False], "source": f"{variable} is {value}"}


def _node(node_id, node_type, **extra):
    return {"id": node_id, "name": extra.pop("name", node_id), "type": node_type, **extra}


def _task(node_id, kind, value, form, status=None, sla=None, outcome=None, actions=("Submit",)):
    return _node(node_id, "user_task", assignment={"type": kind, "value": value}, form=form, status=status, sla=sla, outcome_variable=outcome,
                 actions=[{"id": a, "label": a.title(), "form": form} for a in actions])


def _flow(flow_id, nodes, edges):
    """``edges``: ``(from, to)``, ``(from, to, condition)`` or ``(from, to, "default")``."""
    built = []
    for index, edge in enumerate(edges, 1):
        extra = edge[2] if len(edge) > 2 else None
        built.append({"id": f"e{index}", "from": edge[0], "to": edge[1], "condition": None if extra == "default" else extra,
                      "default": extra == "default"})
    return {"id": flow_id, "name": flow_id, "label": flow_id.replace("_", " "),
            "nodes": [_node("start", "start"), _node("end", "end"), *nodes], "edges": built}


def _field(key, kind="text", readonly=False, options=(), columns=()):
    return {"key": key, "label": key.title(), "type": kind, "readonly": readonly, "required": False,
            "options": [{"value": o, "label": o.title()} for o in options], "columns": list(columns), "pega_component": None}


def _sla(name, scope, goal=None, deadline=None, passed=None):
    return {"name": name, "scope": scope, "goal": goal, "deadline": deadline, "passed_deadline": passed}


def _stage(stage_id, name, following, groups=(), terminal=False, entry=None, resolution=None, sla=None, kind="primary"):
    return {"id": stage_id, "name": name, "kind": kind, "terminal": terminal, "entry_status": entry, "resolution_status": resolution,
            "next": following, "groups": [list(g) for g in groups], "sla": sla}


def _item(flow, condition=None):
    return {"flow": flow, "label": flow, "condition": condition}


def synthetic_model():
    """Parallel flows, a subflow, every kind of stage change, service levels on all three levels and three decision tables."""
    flows = [
        _flow("flow_A", [_task("A1", "work_queue", "Queue@x", "form_a"), _node("A_gate", "gateway"), _node("A_skip", "jump", target="NEXT")],
              [("start", "A1"), ("A1", "A_gate"), ("A_gate", "A_skip", _cmp("skipRest", "yes")), ("A_gate", "end", "default"),
               ("A_skip", "end")]),
        _flow("flow_B", [_task("B1", "user", "bob@x.com", "form_b", status="B-Pending")], [("start", "B1"), ("B1", "end")]),
        _flow("flow_C", [_node("Do1", "service_task", job_type="do-c", pega_name="DoC"), _task("C1", "current_user", None, "form_c")],
              [("start", "Do1"), ("Do1", "C1"), ("C1", "end")]),
        _flow("flow_Main", [
            _task("M1", "property", "reviewer", "form_m", sla=_sla("Review", "assignment", "PT10M", "PT20M", "PT5M"), outcome="action_m1",
                  actions=("finish", "back", "sub")),
            _node("M_gate", "gateway"), _node("M_back", "jump", target="PREVIOUS"), _node("M_sub", "subflow", flow="flow_Sub"),
            _node("M_after", "service_task", job_type="after-sub", pega_name="After*/Sub\\u"),
            _node("M_status", "set_status", status="Reviewed 'ok'"), _node("orphan", "service_task", job_type="do-c", pega_name="DoC")],
              [("start", "M1"), ("M1", "M_gate"), ("M_gate", "M_back", _cmp("action_m1", "back")),
               ("M_gate", "M_sub", _cmp("action_m1", "sub")), ("M_gate", "M_status", "default"), ("M_back", "end"), ("M_sub", "M_after"),
               ("M_after", "end"), ("M_status", "end"), ("orphan", "end")]),
        _flow("flow_Sub", [_task("SUB1", "case_creator", "ToWorkList", "form_sub"), _node("S_gate", "gateway"),
                           _node("S_reject", "jump", target="ALT1")],
              [("start", "SUB1"), ("SUB1", "S_gate"), ("S_gate", "S_reject", _cmp("approveSub", "no")), ("S_gate", "end", "default"),
               ("S_reject", "end")]),
        _flow("flow_Opt", [_task("O1", "custom_router", "ToRouter", "form_c")], [("start", "O1"), ("O1", "end")]),
    ]
    stages = [
        _stage("PRIM0", "Collect", "PRIM1", [[_item("flow_A"), _item("flow_B", {"tree": ["cmp", "!=", "alpha", "no-b", True],
                                                                               "source": "alpha"})], [_item("flow_C")]],
               entry="New", sla=_sla("Collect", "stage", "PT1H")),
        _stage("PRIM1", "Review", "PRIM2", [[_item("flow_Main")]]),
        _stage("PRIM2", "Done", "END", terminal=True, resolution="Resolved-Completed"),
        _stage("ALT1", "Rejected", "END", terminal=True, resolution="Resolved-Rejected", kind="alternate"),
    ]
    kinds = {"caseStatus": "string", "caseCreator": "string", "currentStage": "string", "previousStage": "string", "nextStage": "string",
             "stageJump": "boolean", "alpha": "string", "beta": "number", "skipRest": "string", "reviewer": "string",
             "action_m1": "string", "approveSub": "string", "agreed": "boolean", "items": "list"}
    defaults = {"string": "", "number": 0, "boolean": False, "list": []}
    case = {"key": "Order", "class_name": "Order", "process_id": "case_Order", "name": "Order", "pega_class": "Org-App-Work-Order",
            "initial_stage": "PRIM0", "stages": stages, "flows": flows,
            "variables": [{"name": n, "type": k, "default": defaults[k], "label": n} for n, k in kinds.items()],
            "work_queues": ["Queue@x"], "users": ["bob@x.com"], "sla": _sla("Order", "case", "PT1H", "PT2H", "PT3H"), "statuses": [],
            "optional_flows": ["flow_Opt"]}
    forms = [
        {"id": "form_a", "title": "A", "synthesized": False, "fields": [_field("alpha"), _field("skipRest", "radio", options=("no", "yes"))]},
        {"id": "form_b", "title": "B", "synthesized": False, "fields": [
            _field("beta", "number"), _field("items", "table", True, columns=[_field("alpha", readonly=True)])]},
        {"id": "form_c", "title": "C", "synthesized": True, "fields": [_field("agreed", "checkbox")]},
        {"id": "form_m", "title": "M", "synthesized": False, "fields": [
            _field("alpha", readonly=True), _field("action_m1", "radio", options=("finish", "back", "sub"))]},
        {"id": "form_sub", "title": "Sub", "synthesized": False, "fields": [_field("approveSub", "select", options=("yes", "no"))]},
    ]
    # Two clean tables with the same rule name, and one the converter flags for review (a row that calls another table).
    decisions = [dmn_helper.decision("ORG_A_Risk", "Risk", dmn_helper.amount_table()),
                 dmn_helper.decision("ORG_B_Risk", "Risk", dmn_helper.amount_table()),
                 dmn_helper.decision("ORG_C_Risk", "Risk", dmn_fixtures.table_call())]
    return {
        "application": {"name": "Order App", "slug": "orderapp", "java_package": "com.migrated.orderapp", "pega_version": None},
        "cases": [case], "forms": forms,
        "services": [{"job_type": "do-c", "kind": "activity", "pega_name": "DoC", "todo": ["Property-Set */ \\u0000", "Call X"]},
                     {"job_type": "after-sub", "kind": "activity", "pega_name": "AfterSub", "todo": []},
                     {"job_type": "aftersub", "kind": "activity", "pega_name": "aftersub", "todo": []}],
        "decisions": decisions, "activities": [],
        "connectors": [{"name": "GETRATE", "type": "rest", "url": "https://example.invalid/rate", "settings": {}}],
        "notifications": [{"name": "WELCOME!EMAIL", "kind": "correspondence"}],
        "data_types": [{"name": "String", "class_name": "Org-Data-String", "fields": [
            {"name": "class", "type": "Text", "label": None}, {"name": "Total", "type": "Decimal", "label": None},
            {"name": "total", "type": "PageList", "label": None}]}],
        "mapping": [],
    }


# ----------------------------------------------------------------------------- helpers

@pytest.fixture(scope="module", params=TARGETS)
def project(request, tmp_path_factory):
    root = tmp_path_factory.mktemp(request.param.replace(".", "_"))
    module = camunda7 if request.param == "camunda7" else camunda8
    module.generate(synthetic_model(), root, request.param)
    return request.param, root


def _processes(root):
    out = {}
    for path in sorted((root / "src/main/resources/bpmn").glob("*.bpmn")):
        tree = ET.parse(path).getroot()
        process = tree.find(f"{{{BPMN}}}process")
        out[process.get("id")] = tree
    return out


def _by_id(tree, element_id):
    return next(e for e in tree.iter() if e.get("id") == element_id)


def _tag(element):
    return element.tag.split("}")[1]


def _targets(tree, source):
    return {f.get("targetRef"): f for f in tree.iter(f"{{{BPMN}}}sequenceFlow") if f.get("sourceRef") == source}


def _assignments(target, element):
    """``[(variable, expression)]`` of an assignment element, in the order they run."""
    if target == "camunda7":
        found = [re.fullmatch(r"\$\{execution\.setVariable\('(\w+)', (.*)\)\}", x.get("expression"))
                 for x in element.iter(f"{{{CAMUNDA}}}executionListener")]
        return [(m.group(1), m.group(2)) for m in found]
    own = element.find(f"{{{BPMN}}}extensionElements")  # a script task, or a subprocess with output mappings
    return [(o.get("target"), o.get("source")) for o in own.iter(f"{{{ZEEBE}}}output")]


def _condition(flow):
    expression = flow.find(f"{{{BPMN}}}conditionExpression")
    return None if expression is None else expression.text


# ----------------------------------------------------------------------------- structure and diagrams

def test_one_process_per_case_and_per_flow(project):
    _target, root = project
    assert set(_processes(root)) == {"case_Order", "flow_A", "flow_B", "flow_C", "flow_Main", "flow_Sub", "flow_Opt"}


def test_ids_are_unique_and_every_flow_stays_in_its_scope(project):
    _target, root = project
    for process_id, tree in _processes(root).items():
        ids = [e.get("id") for e in tree.iter() if e.get("id")]
        assert len(ids) == len(set(ids)), process_id
        for scope in [tree.find(f"{{{BPMN}}}process"), *tree.iter(f"{{{BPMN}}}subProcess")]:
            nodes = {c.get("id"): c for c in scope if c.get("id") and _tag(c) != "sequenceFlow"}
            for flow in scope.findall(f"{{{BPMN}}}sequenceFlow"):
                assert flow.get("sourceRef") in nodes and flow.get("targetRef") in nodes, (process_id, flow.get("id"))
            for node_id, node in nodes.items():
                incoming = [f.text for f in node.findall(f"{{{BPMN}}}incoming")]
                outgoing = [f.text for f in node.findall(f"{{{BPMN}}}outgoing")]
                assert incoming or _tag(node) in ("startEvent", "boundaryEvent"), (process_id, node_id)
                assert outgoing or _tag(node) == "endEvent", (process_id, node_id)
                if _tag(node) == "exclusiveGateway" and len(outgoing) > 1:
                    unconditional = [f for f in outgoing if _condition(_by_id(tree, f)) is None]
                    assert unconditional == ([node.get("default")] if node.get("default") else []), (process_id, node_id)
                if _tag(node) == "exclusiveGateway" and len(outgoing) == 1:
                    assert _condition(_by_id(tree, outgoing[0])) is None and node.get("default") is None


def test_every_element_has_a_shape_and_every_flow_waypoints(project):
    _target, root = project
    for process_id, tree in _processes(root).items():
        shapes = {s.get("bpmnElement"): s for s in tree.iter(f"{{{BPMNDI}}}BPMNShape")}
        edges = {e.get("bpmnElement"): e for e in tree.iter(f"{{{BPMNDI}}}BPMNEdge")}
        bounds = {k: tuple(float(s.find(f"{{{DC}}}Bounds").get(a)) for a in ("x", "y", "width", "height")) for k, s in shapes.items()}
        for scope in [tree.find(f"{{{BPMN}}}process"), *tree.iter(f"{{{BPMN}}}subProcess")]:
            boxes = []
            for child in scope:
                if not child.get("id"):
                    continue
                if _tag(child) == "sequenceFlow":
                    assert len(edges[child.get("id")].findall(f"{{{DI}}}waypoint")) >= 2
                    continue
                x, y, w, h = bounds[child.get("id")]
                if scope.get("id") in bounds:  # inside its subprocess
                    px, py, pw, ph = bounds[scope.get("id")]
                    assert px <= x and py <= y and x + w <= px + pw and y + h <= py + ph, (process_id, child.get("id"))
                if _tag(child) != "boundaryEvent":
                    boxes.append((child.get("id"), x, y, w, h))
            for i, (a, ax, ay, aw, ah) in enumerate(boxes):
                for b, bx, by, bw, bh in boxes[i + 1:]:
                    assert ax + aw <= bx or bx + bw <= ax or ay + ah <= by or by + bh <= ay, (process_id, a, b)


def test_unreachable_steps_are_left_out(project):
    _target, root = project
    assert not [e for e in _processes(root)["flow_Main"].iter() if e.get("id") == "orphan"]


# ----------------------------------------------------------------------------- the stage router

def test_router_leads_to_each_stage_and_to_the_end(project):
    target, root = project
    tree = _processes(root)["case_Order"]
    routes = _targets(tree, "stage_router")
    assert set(routes) == {"Stage_PRIM0", "Stage_PRIM1", "Stage_PRIM2", "Stage_ALT1", "case_end"}
    expected = "${execution.getVariable('nextStage') == 'PRIM1'}" if target == "camunda7" else '=nextStage = "PRIM1"'
    assert _condition(routes["Stage_PRIM1"]) == expected
    assert "END" in _condition(routes["case_end"])
    assert _by_id(tree, "stage_router").get("default") is None  # an unknown stage must fail, not end the case
    for stage in ("Stage_PRIM0", "Stage_PRIM1"):
        assert "stage_router" in _targets(tree, stage)


def test_entering_a_stage_sets_the_stage_variables_in_order(project):
    target, root = project
    tree = _processes(root)["case_Order"]
    names = [v for v, _ in _assignments(target, _by_id(tree, "PRIM0_enter"))]
    assert names == ["previousStage", "currentStage", "nextStage", "stageJump", "caseStatus"]
    values = dict(_assignments(target, _by_id(tree, "PRIM0_enter")))
    assert "currentStage" in values["previousStage"] and "PRIM1" in values["nextStage"] and "New" in values["caseStatus"]
    assert "PRIM2_resolve" in {e.get("id") for e in tree.iter()}  # only terminal stages resolve
    assert "PRIM1_resolve" not in {e.get("id") for e in tree.iter()}


def test_the_stage_router_loop_holds_no_element_zeebe_refuses_in_a_loop(project):
    target, root = project
    if target == "camunda7":
        return
    # Zeebe rejects a deployment with a wait-free loop through any of these; a call activity leaves the loop for the called process.
    tags = {_tag(e) for e in _processes(root)["case_Order"].iter()}
    assert not tags & {"scriptTask", "task", "manualTask", "businessRuleTask", "intermediateThrowEvent"}


def test_a_stage_change_skips_the_rest_of_the_stage(project):
    _target, root = project
    tree = _processes(root)["case_Order"]
    gate = _targets(tree, "PRIM0_jumped1")
    assert "stageJump" in _condition(gate["PRIM0_leaving"])
    assert "PRIM0_continue1" in gate and "PRIM0_flow_C" in _targets(tree, "PRIM0_continue1")


def test_case_variables_are_initialised(project):
    target, root = project
    tree = _processes(root)["case_Order"]
    if target == "camunda7":
        start = _by_id(tree, "start")
        assert start.get(f"{{{CAMUNDA}}}initiator") == "caseCreator"
        listener = start.find(f".//{{{CAMUNDA}}}executionListener")
        assert listener.get("delegateExpression") == "${orderCaseStart}"
        java = (root / SOURCE / "cases/OrderCaseStart.java").read_text(encoding="utf-8")
        assert 'values.put("beta", 0);' in java and 'values.put("items", Spin.JSON("[]"));' in java and 'return "PRIM0";' in java
    else:
        values = dict(_assignments(target, _by_id(tree, "initialise")))
        assert set(values) == {v["name"] for v in synthetic_model()["cases"][0]["variables"]} | {"currentUser"}
        assert values["beta"] == "=if beta = null then 0 else beta" and values["items"] == "=if items = null then [] else items"
        assert values["nextStage"] == '="PRIM0"' and values["stageJump"] == "=false"


# ----------------------------------------------------------------------------- calls, parallel flows and jumps

def test_a_single_flow_gets_and_returns_every_variable(project):
    target, root = project
    call = _by_id(_processes(root)["case_Order"], "PRIM1_flow_Main")
    if target == "camunda7":
        assert call.get("calledElement") == "flow_Main"
        assert [x.attrib for x in call.iter(f"{{{CAMUNDA}}}out")] == [{"variables": "all"}]
        assert {"variables": "all"} in [x.attrib for x in call.iter(f"{{{CAMUNDA}}}in")]
    else:
        called = call.find(f".//{{{ZEEBE}}}calledElement")
        assert called.attrib == {"processId": "flow_Main", "propagateAllChildVariables": "true"}


def test_parallel_flows_return_only_what_they_write_and_combine_their_jumps(project):
    target, root = project
    tree = _processes(root)["case_Order"]
    outputs = {}
    for flow in ("flow_A", "flow_B"):
        call = _by_id(tree, f"PRIM0_{flow}")
        if target == "camunda7":
            outputs[flow] = {(x.get("source"), x.get("target")) for x in call.iter(f"{{{CAMUNDA}}}out")}
        else:
            assert call.find(f".//{{{ZEEBE}}}calledElement").get("propagateAllChildVariables") == "false"
            outputs[flow] = {(o.get("source")[1:], o.get("target")) for o in call.iter(f"{{{ZEEBE}}}output")}
    assert outputs["flow_A"] == {("alpha", "alpha"), ("skipRest", "skipRest"), ("currentUser", "currentUser"),
                                 ("stageJump", "stageJump_flow_A"), ("nextStage", "nextStage_flow_A")}
    assert outputs["flow_B"] == {("beta", "beta"), ("caseStatus", "caseStatus"), ("currentUser", "currentUser")}
    assert _tag(_by_id(tree, "PRIM0_fork1")) == "parallelGateway" and _tag(_by_id(tree, "PRIM0_join1")) == "parallelGateway"
    combined = dict(_assignments(target, _by_id(tree, "PRIM0_combine1")))
    assert "nextStage_flow_A" in combined["nextStage"] and "stageJump_flow_A" in combined["stageJump"]
    assert [v for v, _ in _assignments(target, _by_id(tree, "PRIM0_reset1"))] == ["stageJump_flow_A", "nextStage_flow_A"]
    skip = _targets(tree, "PRIM0_flow_B_when")  # a process condition skips the process when false
    assert _condition(skip["PRIM0_flow_B"]) and _by_id(tree, "PRIM0_flow_B_when").get("default") == skip["PRIM0_flow_B_done"].get("id")


def test_jumps_set_the_next_stage(project):
    target, root = project
    flows = _processes(root)
    back = dict(_assignments(target, _by_id(flows["flow_Main"], "M_back")))
    assert list(back) == ["stageJump", "nextStage"] and "previousStage" in back["nextStage"]
    assert [v for v, _ in _assignments(target, _by_id(flows["flow_A"], "A_skip"))] == ["stageJump"]  # NEXT keeps the successor
    assert "ALT1" in dict(_assignments(target, _by_id(flows["flow_Sub"], "S_reject")))["nextStage"]


def test_a_jump_inside_a_subflow_also_leaves_the_calling_flow(project):
    _target, root = project
    tree = _processes(root)["flow_Main"]
    gate = _targets(tree, "M_sub_jumped")
    assert "stageJump" in _condition(gate["end"]) and "M_after" in gate


def test_written_variables_follow_subflows():
    model = synthetic_model()
    flows = {f["id"]: f for f in model["cases"][0]["flows"]}
    assert written_variables(model, flows, "flow_Main") == ["action_m1", "approveSub", "caseStatus"]


# ----------------------------------------------------------------------------- tasks and service levels

def test_task_assignment(project):
    target, root = project
    flows = _processes(root)
    queue, user, creator, prop = (_by_id(flows[f], t) for f, t in (("flow_A", "A1"), ("flow_B", "B1"), ("flow_Sub", "SUB1"),
                                                                   ("flow_Main", "M1")))
    if target == "camunda7":
        assert queue.get(f"{{{CAMUNDA}}}candidateGroups") == "Queue@x" and queue.get(f"{{{CAMUNDA}}}formRef") == "form_a"
        assert user.get(f"{{{CAMUNDA}}}assignee") == "bob@x.com"
        assert "caseCreator" in creator.get(f"{{{CAMUNDA}}}assignee") and "reviewer" in prop.get(f"{{{CAMUNDA}}}assignee")
    else:
        def of(task, tag):
            return task.find(f".//{{{ZEEBE}}}{tag}")
        assert of(queue, "userTask") is not None
        assert of(queue, "assignmentDefinition").attrib == {"candidateGroups": "Queue@x"}
        assert of(user, "assignmentDefinition").attrib == {"assignee": "bob@x.com"}
        assert "caseCreator" in of(creator, "assignmentDefinition").get("assignee")
        assert "reviewer" in of(prop, "assignmentDefinition").get("assignee")
        assert of(queue, "formDefinition").attrib == {"formId": "form_a", "bindingType": "latest"}
    operator = _by_id(flows["flow_C"], "C1")  # whoever completed the previous task, else the creator
    if target == "camunda7":
        assert operator.get(f"{{{CAMUNDA}}}assignee") == (
            "${not empty execution.getVariable('currentUser') ? execution.getVariable('currentUser') : "
            "(empty execution.getVariable('caseCreator') ? null : execution.getVariable('caseCreator'))}")
        for task in (queue, user, operator):  # every task records its completer
            listener = task.find(f".//{{{CAMUNDA}}}taskListener")
            assert listener.get("event") == "complete"
            assert "setVariable('currentUser', not empty authenticatedUserId" in listener.get("expression")
    else:
        assignee = operator.find(f".//{{{ZEEBE}}}assignmentDefinition").get("assignee")
        assert assignee.startswith('=if currentUser != null and currentUser != "" then currentUser else') and "caseCreator" in assignee
        for task in (queue, user, operator):
            assert task.find(f".//{{{ZEEBE}}}taskListener").attrib == {"eventType": "completing", "type": "record-current-operator"}
        worker = (root / SOURCE / "worker/RecordCurrentOperatorWorker.java").read_text(encoding="utf-8")
        assert 'Map.of("currentUser", assignee)' in worker and "newSetVariablesCommand(job.getProcessInstanceKey())" in worker
    status = _by_id(flows["flow_B"], "B1_status")
    assert "B-Pending" in dict(_assignments(target, status))["caseStatus"] and "B1" in _targets(flows["flow_B"], "B1_status")


def test_service_level_timers(project):
    _target, root = project
    flows = _processes(root)
    timers = {}
    for tree in flows.values():
        for tag in ("boundaryEvent", "intermediateCatchEvent"):
            for event in tree.iter(f"{{{BPMN}}}{tag}"):
                timers[event.get("id")] = (event.get("attachedToRef"), event.get("cancelActivity"),
                                           event.find(f".//{{{BPMN}}}timeDuration").text)
    assert timers["sla_M1_goal"] == ("M1", "false", "PT600S")  # boundary timers count from the start of the activity
    assert timers["sla_M1_deadline"] == ("M1", "false", "PT1200S")
    assert timers["sla_M1_passed_deadline"] == ("M1", "false", "PT1500S")
    assert timers["sla_Stage_PRIM0_goal"] == ("Stage_PRIM0", "false", "PT3600S")
    assert [timers[f"case_sla_{e}"][2] for e in ("goal", "deadline", "passed_deadline")] == ["PT3600S", "PT3600S", "PT10800S"]
    case = flows["case_Order"]
    assert _by_id(case, "case_end").find(f"{{{BPMN}}}terminateEventDefinition") is not None
    assert "case_sla_goal" in _targets(case, "sla_fork") and "stage_router" in _targets(case, "sla_fork")


def test_a_deadline_at_the_goal_follows_it_without_waiting():
    model = synthetic_model()
    model["cases"][0]["sla"] = _sla("Order", "case", "PT1H", "PT1H", "PT3H")
    graph = case_process(model, model["cases"][0], camunda8.Camunda8("8.9.0", "sla-notification"))
    waits = {e.id: e.timer for e in graph.elements.values() if e.tag == "intermediateCatchEvent"}
    assert waits == {"case_sla_goal": "PT3600S", "case_sla_deadline": "PT0S", "case_sla_passed_deadline": "PT10800S"}
    assert sla_marks(_sla("x", "stage", "PT2H", "PT1H")) == [("deadline", "PT3600S"), ("goal", "PT7200S")]


def test_no_terminate_end_without_a_case_service_level():
    model = synthetic_model()
    model["cases"][0]["sla"] = None
    graph = case_process(model, model["cases"][0], camunda8.Camunda8("8.9.0", "sla-notification"))
    assert not graph.elements["case_end"].terminate and "sla_fork" not in graph.elements


def test_sla_marks_are_cumulative():
    assert sla_marks(_sla("x", "stage", "P1D", "P2D", "PT1H")) == [("goal", "PT86400S"), ("deadline", "PT172800S"),
                                                                   ("passed_deadline", "PT176400S")]
    assert sla_marks(None) == [] and sla_marks(_sla("x", "stage", "two days")) == []


# ----------------------------------------------------------------------------- resources and Java

def test_untranslated_decision_tables_are_not_deployed(project):
    target, root = project
    deployed = sorted(p.name for p in (root / "src/main/resources/dmn").glob("*.dmn"))
    assert deployed == ["ORG_A_Risk.dmn", "ORG_B_Risk.dmn"]
    assert [p.name for p in (root / "not-deployed/dmn").glob("*.dmn")] == ["ORG_C_Risk.dmn"]
    assert "not-deployed/dmn/" in (root / "README.md").read_text(encoding="utf-8")
    ids = []
    for name in deployed:
        tree = ET.parse(root / "src/main/resources/dmn" / name).getroot()
        decision = tree.find(f"{{{DMN}}}decision")
        ids += [tree.get("id"), decision.get("id")]
        ttl = decision.get("{http://camunda.org/schema/1.0/dmn}historyTimeToLive")
        assert ttl == ("180" if target == "camunda7" else None)
    assert len(set(ids)) == 4  # the two tables share a rule name but not an id


def test_every_form_is_written_for_the_platform(project):
    target, root = project
    forms = [json.loads(p.read_text(encoding="utf-8")) for p in (root / "src/main/resources/forms").glob("*.form")]
    assert {f["id"] for f in forms} == {f["id"] for f in synthetic_model()["forms"]}
    platform = {"camunda7": ("Camunda Platform", "7.24.0"), "camunda8-8.9": ("Camunda Cloud", "8.9.0"),
                "camunda8-8.10": ("Camunda Cloud", "8.10.0")}[target]
    assert {(f["executionPlatform"], f["executionPlatformVersion"]) for f in forms} == {platform}
    tree = _processes(root)["case_Order"]
    assert (tree.get("{http://camunda.org/schema/modeler/1.0}executionPlatform"),
            tree.get("{http://camunda.org/schema/modeler/1.0}executionPlatformVersion")) == platform


def test_each_job_type_has_a_stub_with_a_distinct_class_name(project):
    target, root = project
    folder, suffix = ("delegate", "Delegate") if target == "camunda7" else ("worker", "Worker")
    names = sorted(p.stem for p in (root / SOURCE / folder).glob("*.java"))
    # do-c, after-sub, aftersub, SLA notification; Camunda 8 also records the current operator with a worker
    assert len(names) == len({n.lower() for n in names}) == (4 if target == "camunda7" else 5)
    stub = (root / SOURCE / folder / f"DoC{suffix}.java").read_text(encoding="utf-8")
    assert "//   Property-Set * / /u0000" in stub and "//   Call X" in stub and "\\u" not in stub
    if target == "camunda7":
        assert '@Component("doCDelegate")' in stub
        service = _by_id(_processes(root)["flow_C"], "Do1")
        assert service.get(f"{{{CAMUNDA}}}delegateExpression") == "${doCDelegate}"
    else:
        assert '@JobWorker(type = "do-c")' in stub
        service = _by_id(_processes(root)["flow_C"], "Do1")
        assert service.find(f".//{{{ZEEBE}}}taskDefinition").get("type") == "do-c"
    record = (root / SOURCE / "model/StringData.java").read_text(encoding="utf-8")
    assert "String p_class" in record and "java.math.BigDecimal Total" in record and "java.util.List<Object> total2" in record
    assert (root / SOURCE / "connector/GetrateConnector.java").is_file()


def test_project_files(project):
    target, root = project
    pom = (root / "pom.xml").read_text(encoding="utf-8")
    version = {"camunda7": "7.24.0", "camunda8-8.9": "8.9.19", "camunda8-8.10": "8.10.12"}[target]
    assert f"<camunda.version>{version}</camunda.version>" in pom
    assert "case_Order" in (root / "README.md").read_text(encoding="utf-8")
    assert (root / "src/main/resources/application.yaml").is_file()
    if target == "camunda7":
        plan = json.loads((root / "src/test/resources/case-test-plan.json").read_text(encoding="utf-8"))
        assert plan["decisions"] == ["Decision_ORG_A_Risk", "Decision_ORG_B_Risk"]
        assert plan["cases"][0]["caseNotifications"] == ["case_sla_goal_notify", "case_sla_deadline_notify",
                                                         "case_sla_passed_deadline_notify"]
    else:
        application = (root / SOURCE / "Application.java").read_text(encoding="utf-8")
        assert '"classpath*:/dmn/*.dmn"' in application and '"classpath*:/forms/*.form"' in application


def test_only_cases_with_a_task_for_the_current_operator_track_it():
    model = synthetic_model()
    tracked = with_current_operator(model)["cases"][0]
    assert tracked["operator_variable"] == "currentUser" and tracked["variables"][-1]["name"] == "currentUser"
    assert "operator_variable" not in model["cases"][0]  # the shared model is not changed
    for flow in model["cases"][0]["flows"]:
        for node in flow["nodes"]:
            if node["type"] == "user_task" and node["assignment"]["type"] == "current_user":
                node["assignment"]["type"] = "case_creator"
    assert "operator_variable" not in with_current_operator(model)["cases"][0]


def test_routing_choices_cover_the_values_that_change_the_route():
    model = synthetic_model()
    choices = routing_choices(model, model["cases"][0])
    assert choices["flow_Main/M1"]["variables"] == {"action_m1": ["finish", "back", "sub"]}
    assert choices["flow_A/A1"]["variables"] == {"alpha": ["no-b", ""], "skipRest": ["no", "yes"]}
    assert "flow_C/C1" not in choices


@pytest.mark.parametrize("edges", [[("start", "T"), ("T", "end"), ("T", "start")], [("start", "T"), ("T", "G"), ("G", "end"), ("G", "T")]])
def test_a_model_that_breaks_the_contract_is_refused(tmp_path, edges):
    model = synthetic_model()
    model["cases"][0]["flows"].append(_flow("flow_Bad", [_task("T", "user", "u", "form_c"), _node("G", "gateway")], edges))
    with pytest.raises(ValueError, match="flow_Bad"):
        camunda8.generate(model, tmp_path, "camunda8-8.9")
