"""What the two Camunda targets share: the process structure built from the case model, its BPMN XML with diagram geometry, and the
parts of the generated Java project that do not depend on the engine.

The structure is the same for both engines; a ``Dialect`` renders the engine-specific parts (assignments, tasks, calls, conditions).

Behaviour:

* one process per case: each stage is an embedded subprocess and one exclusive gateway routes on ``nextStage``;
* each flow is its own process, called with all case variables. A flow that runs in parallel with others gives back only the variables
  it writes itself (otherwise the last one to finish would overwrite its siblings with the values it started with), and its stage jump
  goes into variables of its own that are combined after the parallel join;
* a task for the Pega current operator goes to whoever completed the previous user task of the case, else to the case creator; a case
  with such a task keeps that person in one more variable;
* a case service level runs beside the case body, which ends with a terminate end event so open timers are cancelled; stage and
  assignment service levels are non-interrupting boundary timers, each counted from the start of the activity;
* assignments in the case process go through ``Dialect.stage_assign``: Zeebe refuses some of them as script tasks, because the stage
  router closes loops that need not wait.
"""

from __future__ import annotations

import hashlib
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..case_model import comment_safe
from .common import java_name, java_string, sla_waits, write

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
BPMNDI = "http://www.omg.org/spec/BPMN/20100524/DI"
DC = "http://www.omg.org/spec/DD/20100524/DC"
DI = "http://www.omg.org/spec/DD/20100524/DI"
XSI = "http://www.w3.org/2001/XMLSchema-instance"
MODELER = "http://camunda.org/schema/modeler/1.0"
DMN = "https://www.omg.org/spec/DMN/20191111/MODEL/"
SLA_EVENTS = {"goal": "Goal", "deadline": "Deadline", "passed_deadline": "Passed deadline"}


def q(namespace: str, tag: str) -> str:
    return f"{{{namespace}}}{tag}"


def xml_element(namespace: str, tag: str, attributes: dict | None = None, children: list | None = None) -> ET.Element:
    element = ET.Element(q(namespace, tag), {k: str(v) for k, v in (attributes or {}).items() if v is not None})
    element.extend(children or [])
    return element


# --------------------------------------------------------------------------- graph

@dataclass
class Element:
    id: str
    tag: str
    name: str | None = None
    attrs: dict = field(default_factory=dict)
    extensions: list = field(default_factory=list)
    documentation: str | None = None
    timer: str | None = None
    terminate: bool = False
    attached_to: str | None = None
    graph: "Graph | None" = None


@dataclass
class Flow:
    id: str
    source: str
    target: str
    condition: str | None = None
    default: bool = False
    name: str | None = None


class Graph:
    """The elements and sequence flows of one process or subprocess; ``used`` keeps ids unique across the whole file."""

    def __init__(self, used: set[str]):
        self.used = used
        self.elements: dict[str, Element] = {}
        self.flows: list[Flow] = []

    def unique(self, hint: str) -> str:
        base = re.sub(r"[^A-Za-z0-9_]+", "_", str(hint)).strip("_") or "n"
        if not base[0].isalpha():
            base = f"n_{base}"
        candidate, number = base, 2
        while candidate in self.used:
            candidate, number = f"{base}_{number}", number + 1
        self.used.add(candidate)
        return candidate

    def add(self, tag: str, hint: str, name: str | None = None, **extra: Any) -> Element:
        element = Element(self.unique(hint), tag, name, **extra)
        self.elements[element.id] = element
        return element

    def connect(self, source: Element | str, target: Element | str, condition: str | None = None, default: bool = False,
                name: str | None = None) -> Flow:
        source_id = source if isinstance(source, str) else source.id
        target_id = target if isinstance(target, str) else target.id
        flow = Flow(self.unique(f"f_{source_id}_{target_id}"), source_id, target_id, condition, default, name)
        self.flows.append(flow)
        return flow


# --------------------------------------------------------------------------- layout

SIZES = {"startEvent": (36, 36), "endEvent": (36, 36), "intermediateCatchEvent": (36, 36), "boundaryEvent": (36, 36),
         "exclusiveGateway": (50, 50), "parallelGateway": (50, 50)}
TASK_SIZE = (120, 80)
GAP_X, GAP_Y, PAD_X, PAD_TOP, PAD_BOTTOM = 70, 50, 30, 45, 30
Box = tuple  # (x, y, width, height)


def _back_edges(order: list[str], out: dict[str, list]) -> set[str]:
    """Ids of the flows that close a loop (found depth first from the elements nothing leads to)."""
    incoming = {target for flows in out.values() for _, target in flows}
    state: dict[str, int] = {}
    back: set[str] = set()
    for root in [n for n in order if n not in incoming] + order:
        if root in state:
            continue
        state[root] = 1
        stack = [(root, iter(out[root]))]
        while stack:
            node, iterator = stack[-1]
            for flow_id, target in iterator:
                if state.get(target) == 1:
                    back.add(flow_id)
                elif target not in state:
                    state[target] = 1
                    stack.append((target, iter(out[target])))
                    break
            else:
                state[node] = 2
                stack.pop()
    return back


def _crosses(points: list, boxes: list) -> bool:
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        for x, y, w, h in boxes:
            if max(x1, x2) > x + 1 and min(x1, x2) < x + w - 1 and max(y1, y2) > y + 1 and min(y1, y2) < y + h - 1:
                return True
    return False


def layout(graph: Graph) -> tuple[float, float, dict, dict]:
    """``(width, height, {element id: box}, {flow id: waypoints})`` from (0, 0), including everything inside subprocesses."""
    inner: dict[str, tuple] = {}
    size: dict[str, tuple] = {}
    for element in graph.elements.values():
        if element.graph is not None:
            inner[element.id] = layout(element.graph)
            size[element.id] = (inner[element.id][0] + 2 * PAD_X, inner[element.id][1] + PAD_TOP + PAD_BOTTOM)
        else:
            size[element.id] = SIZES.get(element.tag, TASK_SIZE)
    boundary = {e.id: e.attached_to for e in graph.elements.values() if e.attached_to}
    order = [e for e in graph.elements if e not in boundary]
    out: dict[str, list] = {n: [] for n in order}
    for flow in graph.flows:
        out[boundary.get(flow.source, flow.source)].append((flow.id, flow.target))
    back = _back_edges(order, out)
    layer = {n: 0 for n in order}
    waiting = {n: 0 for n in order}
    for flows in out.values():
        for flow_id, target in flows:
            if flow_id not in back:
                waiting[target] += 1
    ready = [n for n in order if not waiting[n]]
    parents: dict[str, list] = {n: [] for n in order}
    while ready:
        node = ready.pop(0)
        for flow_id, target in out[node]:
            if flow_id in back:
                continue
            layer[target] = max(layer[target], layer[node] + 1)
            parents[target].append(node)
            waiting[target] -= 1
            if not waiting[target]:
                ready.append(target)
    boundary_targets = {f.target: boundary[f.source] for f in graph.flows if f.source in boundary}
    columns: dict[int, list] = {}
    for node in order:
        columns.setdefault(layer[node], []).append(node)
    boxes: dict[str, Box] = {}
    baseline = max((size[n][1] / 2 for n in columns.get(0, [])), default=40)
    x = 0.0
    for index in sorted(columns):
        def wanted(node: str) -> float:
            known = [boxes[p][1] + boxes[p][3] / 2 for p in parents[node] if p in boxes]
            return known[0] if known else baseline

        column = sorted(columns[index], key=lambda n: (n in boundary_targets, graph.elements[n].graph is not None, wanted(n),
                                                       order.index(n)))
        bottom = None
        for node in column:
            width, height = size[node]
            y = max(0.0, wanted(node) - height / 2)
            if bottom is not None:
                y = max(y, bottom + GAP_Y)
            host = boundary_targets.get(node)
            if host in boxes:
                y = max(y, boxes[host][1] + boxes[host][3] + GAP_Y)
            boxes[node] = (x, y, width, height)
            bottom = y + height
        widest = max(size[n][0] for n in column)
        for node in column:
            bx, by, width, height = boxes[node]
            if graph.elements[node].graph is None:  # subprocesses keep one left edge, so edges can run beside them
                boxes[node] = (x + (widest - width) / 2, by, width, height)
        x += widest + GAP_X
    attached: dict[str, int] = {}
    for event, host in boundary.items():
        hx, hy, hw, hh = boxes[host]
        number = attached.get(host, 0)
        attached[host] = number + 1
        boxes[event] = (hx + 15 + number * 46, hy + hh - 18, 36, 36)

    waypoints: dict[str, list] = {}
    for number, flow in enumerate(graph.flows):
        sx, sy, sw, sh = boxes[flow.source]
        tx, ty, tw, th = boxes[flow.target]
        smx, smy, tmx, tmy = sx + sw / 2, sy + sh / 2, tx + tw / 2, ty + th / 2
        others = [b for n, b in boxes.items() if n not in (flow.source, flow.target) and n not in boundary]
        if flow.source in boundary:
            others = [b for n, b in boxes.items() if n not in (flow.source, flow.target, boundary[flow.source]) and n not in boundary]
            routes = [[(smx, sy + sh), (smx, tmy), (tx, tmy)] if tx > smx else
                      [(smx, sy + sh), (smx, sy + sh + 20), (tmx, sy + sh + 20), (tmx, ty)]]
        elif flow.id in back:
            lane = sy + sh + 16 + (number % 4) * 4
            beside = tx + tw + 14 + (number % 4) * 3
            low = max(b[1] + b[3] for b in boxes.values()) + 20 + (number % 6) * 5
            routes = [[(smx, sy + sh), (smx, lane), (tmx, lane), (tmx, ty + th)],
                      [(smx, sy + sh), (smx, lane), (beside, lane), (beside, tmy), (tx + tw, tmy)],
                      [(sx + sw, smy), (sx + sw + 15, smy), (sx + sw + 15, low), (tx - 15, low), (tx - 15, tmy), (tx, tmy)]]
        else:
            source_tag = graph.elements[flow.source].tag
            target_tag = graph.elements[flow.target].tag
            if abs(smy - tmy) < 1:
                routes = [[(sx + sw, smy), (tx, tmy)]]
            elif source_tag.endswith("Gateway"):
                routes = [[(smx, sy + sh if tmy > smy else sy), (smx, tmy), (tx, tmy)]]
            elif target_tag.endswith("Gateway"):
                routes = [[(sx + sw, smy), (tmx, smy), (tmx, ty + th if smy > tmy else ty)]]
            else:
                routes = []
            if abs(smy - tmy) >= 1:  # beside the source, or beside the target
                routes += [[(sx + sw, smy), (channel, smy), (channel, tmy), (tx, tmy)] for channel in (sx + sw + 25, tx - 25)]
            spanned = [b for b in boxes.values() if b[0] + b[2] > sx and b[0] < tx + tw]
            lane = max(b[1] + b[3] for b in spanned) + 22 + (number % 4) * 5
            routes.append([(smx, sy + sh), (smx, lane), (tmx, lane), (tmx, ty + th)])
        points = next((r for r in routes if not _crosses(r, others)), routes[-1])
        waypoints[flow.id] = points

    nested_boxes: dict[str, Box] = {}
    for element_id, (_w, _h, child_boxes, child_points) in inner.items():
        ox, oy = boxes[element_id][0] + PAD_X, boxes[element_id][1] + PAD_TOP
        nested_boxes.update({k: (bx + ox, by + oy, bw, bh) for k, (bx, by, bw, bh) in child_boxes.items()})
        waypoints.update({k: [(px + ox, py + oy) for px, py in points] for k, points in child_points.items()})
    width = max([b[0] + b[2] for b in boxes.values()] + [p[0] for f in graph.flows for p in waypoints[f.id]], default=0)
    height = max([b[1] + b[3] for b in boxes.values()] + [p[1] for f in graph.flows for p in waypoints[f.id]], default=0)
    return width, height, {**boxes, **nested_boxes}, waypoints


# --------------------------------------------------------------------------- XML

def _write_scope(parent: ET.Element, graph: Graph) -> None:
    incoming: dict[str, list] = {}
    outgoing: dict[str, list] = {}
    for flow in graph.flows:
        outgoing.setdefault(flow.source, []).append(flow)
        incoming.setdefault(flow.target, []).append(flow)
    for element in graph.elements.values():
        attrs = {"id": element.id}
        if element.name:
            attrs["name"] = element.name
        attrs.update(element.attrs)
        if element.attached_to:
            attrs.update(attachedToRef=element.attached_to, cancelActivity="false")
        default = next((f for f in outgoing.get(element.id, []) if f.default), None)
        if default and len(outgoing[element.id]) > 1:
            attrs["default"] = default.id
        node = ET.SubElement(parent, q(BPMN, element.tag), attrs)
        if element.documentation:
            ET.SubElement(node, q(BPMN, "documentation")).text = element.documentation
        if element.extensions:
            ET.SubElement(node, q(BPMN, "extensionElements")).extend(element.extensions)
        for flow in incoming.get(element.id, []):
            ET.SubElement(node, q(BPMN, "incoming")).text = flow.id
        for flow in outgoing.get(element.id, []):
            ET.SubElement(node, q(BPMN, "outgoing")).text = flow.id
        if element.timer:
            definition = ET.SubElement(node, q(BPMN, "timerEventDefinition"), {"id": graph.unique(f"{element.id}_timer")})
            duration = ET.SubElement(definition, q(BPMN, "timeDuration"), {q(XSI, "type"): "bpmn:tFormalExpression"})
            duration.text = element.timer
        if element.terminate:
            ET.SubElement(node, q(BPMN, "terminateEventDefinition"), {"id": graph.unique(f"{element.id}_terminate")})
        if element.graph is not None:
            _write_scope(node, element.graph)
    for flow in graph.flows:
        attrs = {"id": flow.id, "sourceRef": flow.source, "targetRef": flow.target}
        if flow.name:
            attrs["name"] = flow.name
        node = ET.SubElement(parent, q(BPMN, "sequenceFlow"), attrs)
        if flow.condition:
            ET.SubElement(node, q(BPMN, "conditionExpression"), {q(XSI, "type"): "bpmn:tFormalExpression"}).text = flow.condition


def _all_elements(graph: Graph):
    for element in graph.elements.values():
        yield element
        if element.graph is not None:
            yield from _all_elements(element.graph)


def _all_flows(graph: Graph):
    yield from graph.flows
    for element in graph.elements.values():
        if element.graph is not None:
            yield from _all_flows(element.graph)


def to_xml(process_id: str, name: str, graph: Graph, dialect: "Dialect") -> str:
    for prefix, uri in (("bpmn", BPMN), ("bpmndi", BPMNDI), ("dc", DC), ("di", DI), ("xsi", XSI), ("modeler", MODELER),
                        (dialect.prefix, dialect.namespace)):
        ET.register_namespace(prefix, uri)
    definitions = ET.Element(q(BPMN, "definitions"), {
        "id": graph.unique(f"Definitions_{process_id}"), "targetNamespace": "http://bpmn.io/schema/bpmn",
        q(MODELER, "executionPlatform"): dialect.platform, q(MODELER, "executionPlatformVersion"): dialect.platform_version})
    process = ET.SubElement(definitions, q(BPMN, "process"), {"id": process_id, "name": name, "isExecutable": "true",
                                                              **dialect.process_attributes})
    _write_scope(process, graph)
    _w, _h, boxes, waypoints = layout(graph)
    diagram = ET.SubElement(definitions, q(BPMNDI, "BPMNDiagram"), {"id": graph.unique(f"Diagram_{process_id}")})
    plane = ET.SubElement(diagram, q(BPMNDI, "BPMNPlane"), {"id": graph.unique(f"Plane_{process_id}"), "bpmnElement": process_id})
    number = lambda value: str(int(round(value)))  # noqa: E731
    for element in _all_elements(graph):
        x, y, width, height = boxes[element.id]
        attrs = {"id": graph.unique(f"{element.id}_di"), "bpmnElement": element.id}
        if element.graph is not None:
            attrs["isExpanded"] = "true"
        if element.tag == "exclusiveGateway":
            attrs["isMarkerVisible"] = "true"
        shape = ET.SubElement(plane, q(BPMNDI, "BPMNShape"), attrs)
        ET.SubElement(shape, q(DC, "Bounds"), {"x": number(x + 150), "y": number(y + 80), "width": number(width), "height": number(height)})
    for flow in _all_flows(graph):
        edge = ET.SubElement(plane, q(BPMNDI, "BPMNEdge"), {"id": graph.unique(f"{flow.id}_di"), "bpmnElement": flow.id})
        for x, y in waypoints[flow.id]:
            ET.SubElement(edge, q(DI, "waypoint"), {"x": number(x + 150), "y": number(y + 80)})
    ET.indent(definitions)
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(definitions, encoding="unicode") + "\n"


# --------------------------------------------------------------------------- the process structure

class Dialect:
    """The engine-specific parts. Assignment values are ``("literal", value)``, ``("var", name)``, ``("previous",)`` (the previous
    stage, or the current successor when there is none), ``("any", [booleans])`` and ``("pick", [(flag, variable)], fallback)``."""

    prefix = ""
    namespace = ""
    platform = ""
    platform_version = ""
    process_attributes: dict = {}

    def condition(self, tree: list) -> str:
        raise NotImplementedError

    def initialise(self, graph: Graph, start: Element, case: dict) -> Element:
        raise NotImplementedError

    def assign(self, graph: Graph, hint: str, name: str, assignments: list) -> Element:
        raise NotImplementedError

    def stage_assign(self, graph: Graph, hint: str, name: str, assignments: list) -> Element:
        """An assignment in the case process itself, which loops through the stage router."""
        return self.assign(graph, hint, name, assignments)

    def user_task(self, graph: Graph, node: dict, operator: str | None) -> Element:
        """``operator``: the variable that records who completes each task, in a case with a task for the current operator."""
        raise NotImplementedError

    def service_task(self, graph: Graph, hint: str, name: str, job_type: str) -> Element:
        raise NotImplementedError

    def sla_task(self, graph: Graph, hint: str, sla: dict, event: str) -> Element:
        raise NotImplementedError

    def call(self, graph: Graph, hint: str, name: str, flow_id: str, outputs: list | None) -> Element:
        """A call activity passing every variable in; ``outputs`` is ``[(child variable, parent variable)]``, or None for all."""
        raise NotImplementedError


def _equals(variable: str, value: object) -> list:
    return ["cmp", "==", variable, value, False]


def _flows_by_id(case: dict) -> dict[str, dict]:
    return {f["id"]: f for f in case["flows"]}


def reachable_nodes(flow: dict) -> set[str]:
    start = next(n["id"] for n in flow["nodes"] if n["type"] == "start")
    seen, todo = {start}, [start]
    while todo:
        current = todo.pop()
        for edge in flow["edges"]:
            if edge["from"] == current and edge["to"] not in seen:
                seen.add(edge["to"])
                todo.append(edge["to"])
    return seen


def can_jump(flows: dict, flow_id: str, seen: set | None = None) -> bool:
    seen = seen if seen is not None else set()
    if flow_id in seen or flow_id not in flows:
        return False
    seen.add(flow_id)
    flow = flows[flow_id]
    live = reachable_nodes(flow)
    return any(n["type"] == "jump" or (n["type"] == "subflow" and can_jump(flows, n["flow"], seen))
               for n in flow["nodes"] if n["id"] in live)


def with_current_operator(model: dict) -> dict:
    """The model with, on each case that routes a task to the current operator, ``operator_variable``: a case variable (the same name in
    every case) that holds who completed the previous user task."""
    taken = {v["name"] for c in model["cases"] for v in c["variables"]}
    name = "currentUser"
    while name in taken:
        name += "_engine"
    cases = []
    for case in model["cases"]:
        if any(n["type"] == "user_task" and n["assignment"]["type"] == "current_user" for f in case["flows"] for n in f["nodes"]):
            variable = {"name": name, "type": "string", "label": "Current operator", "default": ""}
            case = {**case, "operator_variable": name, "variables": [*case["variables"], variable]}
        cases.append(case)
    return {**model, "cases": cases}


def written_variables(model: dict, flows: dict, flow_id: str, operator: str | None = None, seen: set | None = None) -> list[str]:
    """The case variables a flow writes itself (forms, outcomes, statuses, the current operator), including the flows it calls. Stage
    jumps excluded."""
    seen = seen if seen is not None else set()
    if flow_id in seen or flow_id not in flows:
        return []
    seen.add(flow_id)
    forms = {f["id"]: f for f in model["forms"]}
    out: list[str] = []
    for node in flows[flow_id]["nodes"]:
        if node["type"] == "user_task":
            for form_id in [node["form"]] + [a["form"] for a in node.get("actions") or []]:
                out += [f["key"] for f in forms.get(form_id, {}).get("fields", []) if not f["readonly"] and f["type"] != "static"]
            if node.get("outcome_variable"):
                out.append(node["outcome_variable"])
            if node.get("status"):
                out.append("caseStatus")
            if operator:
                out.append(operator)
        elif node["type"] == "set_status":
            out.append("caseStatus")
        elif node["type"] == "subflow":
            out += written_variables(model, flows, node["flow"], operator, seen)
    return list(dict.fromkeys(out))


def sla_marks(sla: dict | None) -> list[tuple[str, str]]:
    """``[(event, ISO duration from the start of the activity)]``."""
    marks, elapsed = [], 0
    for event, wait in sla_waits(sla or {}):
        elapsed += int(wait[2:-1])
        marks.append((event, f"PT{elapsed}S"))
    return marks


def _boundary_sla(graph: Graph, dialect: Dialect, host: Element, sla: dict | None) -> None:
    for event, duration in sla_marks(sla):
        label = f"{sla['name']}: {SLA_EVENTS[event]}"
        timer = graph.add("boundaryEvent", f"sla_{host.id}_{event}", label, attached_to=host.id, timer=duration)
        notify = dialect.sla_task(graph, f"sla_{host.id}_{event}_notify", sla, event)
        done = graph.add("endEvent", f"sla_{host.id}_{event}_end")
        graph.connect(timer, notify)
        graph.connect(notify, done)


def flow_process(model: dict, case: dict, flow: dict, dialect: Dialect) -> Graph:
    graph = Graph({flow["id"]})
    flows = _flows_by_id(case)
    live = reachable_nodes(flow)
    nodes = [n for n in flow["nodes"] if n["id"] in live]
    entry: dict[str, Element] = {}
    leave: dict[str, Element] = {}
    for node in nodes:
        kind = node["type"]
        if kind == "start":
            first = last = graph.add("startEvent", node["id"], node["name"])
        elif kind == "end":
            first = last = graph.add("endEvent", node["id"], node["name"])
        elif kind == "user_task":
            status = None
            if node.get("status"):
                status = dialect.assign(graph, f"{node['id']}_status", f"Status: {node['status']}",
                                        [("caseStatus", ("literal", node["status"]))])
            task = dialect.user_task(graph, node, case.get("operator_variable"))
            if status:
                graph.connect(status, task)
            _boundary_sla(graph, dialect, task, node.get("sla"))
            first, last = status or task, task
        elif kind == "service_task":
            first = last = dialect.service_task(graph, node["id"], node["name"], node["job_type"])
        elif kind == "gateway":
            first = last = graph.add("exclusiveGateway", node["id"], node["name"])
        elif kind == "jump":
            assignments = [("stageJump", ("literal", True))]
            if node["target"] == "PREVIOUS":
                assignments.append(("nextStage", ("previous",)))
            elif node["target"] != "NEXT":
                assignments.append(("nextStage", ("literal", node["target"])))
            first = last = dialect.assign(graph, node["id"], node["name"], assignments)
        elif kind == "set_status":
            first = last = dialect.assign(graph, node["id"], node["name"], [("caseStatus", ("literal", node["status"]))])
        elif kind == "subflow":
            first = last = dialect.call(graph, node["id"], node["name"], node["flow"], None)
        else:
            raise ValueError(f"{flow['id']}: unknown node type {kind!r}")
        entry[node["id"]], leave[node["id"]] = first, last
    start = next(n["id"] for n in nodes if n["type"] == "start")
    if any(e["to"] == start for e in flow["edges"] if e["from"] in live):  # BPMN allows nothing to lead back to a start event
        merge = graph.add("exclusiveGateway", "restart", "Restart")
        graph.connect(entry[start], merge)
        entry[start] = leave[start] = merge
    end = next((n["id"] for n in nodes if n["type"] == "end"), None)
    for node in nodes:
        outgoing = [e for e in flow["edges"] if e["from"] == node["id"]]
        source = leave[node["id"]]
        if node["type"] == "subflow" and can_jump(flows, node["flow"], {flow["id"]}) and outgoing and outgoing[0]["to"] != end:
            if end is None:
                end = "__end"
                entry[end] = graph.add("endEvent", "end", "End")
            gate = graph.add("exclusiveGateway", f"{node['id']}_jumped", "Stage changed?")
            graph.connect(source, gate)
            graph.connect(gate, entry[end], dialect.condition(_equals("stageJump", True)), name="yes")
            graph.connect(gate, entry[outgoing[0]["to"]], default=True)
            continue
        for edge in outgoing:
            if node["type"] != "gateway":
                if len(outgoing) != 1 or edge["condition"]:
                    raise ValueError(f"{flow['id']}: {node['id']} must have exactly one unconditional outgoing edge")
                graph.connect(source, entry[edge["to"]])
                continue
            if len(outgoing) == 1:
                graph.connect(source, entry[edge["to"]])
            elif edge["default"]:
                graph.connect(source, entry[edge["to"]], default=True, name="otherwise")
            elif edge["condition"]:
                graph.connect(source, entry[edge["to"]], dialect.condition(edge["condition"]["tree"]),
                              name=str(edge["condition"].get("source") or "")[:80] or None)
            else:
                raise ValueError(f"{flow['id']}: gateway {node['id']} has an edge with neither a condition nor the default mark")
    return graph


def _flow_step(graph: Graph, dialect: Dialect, previous: Element, stage_id: str, item: dict, outputs: list | None) -> Element:
    """One process of a stage: its condition (skip when false) around the call activity. Returns the element to continue from."""
    call_name = item.get("label") or item["flow"]
    if not item.get("condition"):
        call = dialect.call(graph, f"{stage_id}_{item['flow']}", call_name, item["flow"], outputs)
        graph.connect(previous, call)
        return call
    split = graph.add("exclusiveGateway", f"{stage_id}_{item['flow']}_when", f"{call_name}?")
    call = dialect.call(graph, f"{stage_id}_{item['flow']}", call_name, item["flow"], outputs)
    merge = graph.add("exclusiveGateway", f"{stage_id}_{item['flow']}_done")
    graph.connect(previous, split)
    graph.connect(split, call, dialect.condition(item["condition"]["tree"]), name=str(item["condition"].get("source") or "")[:80] or None)
    graph.connect(split, merge, default=True, name="skip")
    graph.connect(call, merge)
    return merge


def _stage_graph(model: dict, case: dict, stage: dict, used: set, dialect: Dialect) -> Graph:
    graph = Graph(used)
    flows = _flows_by_id(case)
    sid = stage["id"]
    start = graph.add("startEvent", f"{sid}_start")
    entering = [("previousStage", ("var", "currentStage")), ("currentStage", ("literal", sid)), ("nextStage", ("literal", stage["next"])),
                ("stageJump", ("literal", False))]
    if stage.get("entry_status"):
        entering.append(("caseStatus", ("literal", stage["entry_status"])))
    previous = dialect.stage_assign(graph, f"{sid}_enter", f"Enter {stage['name']}", entering)
    graph.connect(start, previous)
    groups = [[i for i in g if i["flow"] in flows] for g in stage["groups"]]
    groups = [g for g in groups if g]
    leaving = None
    for index, group in enumerate(groups):
        if len(group) == 1:
            previous = _flow_step(graph, dialect, previous, sid, group[0], None)
        else:
            jumping = [i["flow"] for i in group if can_jump(flows, i["flow"])]
            jumping = list(dict.fromkeys(jumping))
            if jumping:
                reset = dialect.stage_assign(graph, f"{sid}_reset{index + 1}", "Reset parallel results",
                                       [a for f in jumping for a in ((f"stageJump_{f}", ("literal", False)),
                                                                     (f"nextStage_{f}", ("literal", "")))])
                graph.connect(previous, reset)
                previous = reset
            fork = graph.add("parallelGateway", f"{sid}_fork{index + 1}")
            join = graph.add("parallelGateway", f"{sid}_join{index + 1}")
            graph.connect(previous, fork)
            for item in group:
                outputs = [(v, v) for v in written_variables(model, flows, item["flow"], case.get("operator_variable"))]
                if item["flow"] in jumping:
                    outputs += [("stageJump", f"stageJump_{item['flow']}"), ("nextStage", f"nextStage_{item['flow']}")]
                graph.connect(_flow_step(graph, dialect, fork, sid, item, outputs), join)
            previous = join
            if jumping:
                combine = dialect.stage_assign(graph, f"{sid}_combine{index + 1}", "Combine parallel results", [
                    ("nextStage", ("pick", [(f"stageJump_{f}", f"nextStage_{f}") for f in jumping], "nextStage")),
                    ("stageJump", ("any", ["stageJump"] + [f"stageJump_{f}" for f in jumping]))])
                graph.connect(join, combine)
                previous = combine
        remaining_can_be_skipped = index + 1 < len(groups) and any(can_jump(flows, i["flow"]) for i in group)
        if remaining_can_be_skipped:
            leaving = leaving or graph.add("exclusiveGateway", f"{sid}_leaving")
            gate = graph.add("exclusiveGateway", f"{sid}_jumped{index + 1}", "Stage changed?")
            graph.connect(previous, gate)
            graph.connect(gate, leaving, dialect.condition(_equals("stageJump", True)), name="yes")
            onwards = graph.add("exclusiveGateway", f"{sid}_continue{index + 1}")
            graph.connect(gate, onwards, default=True)
            previous = onwards
    if leaving:
        graph.connect(previous, leaving)
        previous = leaving
    if stage.get("terminal") and stage.get("resolution_status"):
        resolve = dialect.stage_assign(graph, f"{sid}_resolve", f"Resolve: {stage['resolution_status']}",
                                 [("caseStatus", ("literal", stage["resolution_status"]))])
        graph.connect(previous, resolve)
        previous = resolve
    graph.connect(previous, graph.add("endEvent", f"{sid}_end"))
    return graph


def case_process(model: dict, case: dict, dialect: Dialect) -> Graph:
    graph = Graph({case["process_id"]})
    start = graph.add("startEvent", "start", "Case created")
    previous = dialect.initialise(graph, start, case)
    marks = sla_waits(case.get("sla") or {})
    router_id = "stage_router"
    if marks:
        fork = graph.add("parallelGateway", "sla_fork")
        graph.connect(previous, fork)
        previous = fork
    router = graph.add("exclusiveGateway", router_id, "Next stage?")
    graph.connect(previous, router)
    if marks:
        waiting = fork
        for event, wait in marks:
            timer = graph.add("intermediateCatchEvent", f"case_sla_{event}", f"{case['sla']['name']}: {SLA_EVENTS[event]}", timer=wait)
            notify = dialect.sla_task(graph, f"case_sla_{event}_notify", case["sla"], event)
            graph.connect(waiting, timer)
            graph.connect(timer, notify)
            waiting = notify
        graph.connect(waiting, graph.add("endEvent", "case_sla_end"))
    routes = []
    for stage in case["stages"]:
        sub = graph.add("subProcess", f"Stage_{stage['id']}", stage["name"], graph=_stage_graph(model, case, stage, graph.used, dialect),
                        documentation=f"{stage['kind'].capitalize()} stage {stage['id']}.")
        routes.append((stage, sub))
    end = graph.add("endEvent", "case_end", "Case closed", terminate=bool(marks))
    for stage, sub in routes:
        graph.connect(router, sub, dialect.condition(_equals("nextStage", stage["id"])), name=stage["name"])
    graph.connect(router, end, dialect.condition(_equals("nextStage", "END")) if routes else None, name="END" if routes else None)
    for stage, sub in routes:
        graph.connect(sub, router)
        _boundary_sla(graph, dialect, sub, stage.get("sla"))
    return graph


# --------------------------------------------------------------------------- the Java project

_KEYWORDS = set("""abstract assert boolean break byte case catch char class const continue default do double else enum extends final
finally float for goto if implements import instanceof int interface long native new package private protected public return short static
strictfp super switch synchronized this throw throws transient try void volatile while true false null record var yield
""".split())
_RESERVED_TYPES = {"object", "string", "integer", "boolean", "long", "double", "float", "short", "byte", "character", "number", "list",
                   "map", "math", "system", "thread", "class", "record", "enum", "override", "deprecated", "process", "package", "module",
                   "error", "exception", "iterable", "runtime", "void", "bigdecimal", "localdate", "offsetdatetime"}


class Names:
    """Names that stay different on a file system that ignores case."""

    def __init__(self, taken: tuple[str, ...] = ()):
        self.taken = {t.lower() for t in taken}

    def new(self, name: str) -> str:
        candidate, number = name, 2
        while candidate.lower() in self.taken:
            candidate, number = f"{name}{number}", number + 1
        self.taken.add(candidate.lower())
        return candidate


def file_stem(identifier: str, names: Names) -> str:
    """A file name for ``identifier`` short enough for Windows paths (resources are found by the ids inside them)."""
    if len(identifier) > 64:
        identifier = f"{identifier[:52]}_{hashlib.sha1(identifier.encode()).hexdigest()[:10]}"
    return names.new(identifier)


def job_types(model: dict) -> list[dict]:
    """Every service the model lists, plus any job type a flow uses that the list lacks."""
    services = {s["job_type"]: s for s in model["services"]}
    for case in model["cases"]:
        for flow in case["flows"]:
            for node in flow["nodes"]:
                if node["type"] == "service_task":
                    services.setdefault(node["job_type"], {"job_type": node["job_type"], "kind": "activity",
                                                           "pega_name": node.get("pega_name") or node["name"], "todo": []})
    return list(services.values())


def free_job_type(model: dict, name: str) -> str:
    """``name`` for a worker of the generator's own, changed if a Pega step already uses it."""
    taken = {s["job_type"] for s in job_types(model)}
    while name in taken:
        name = f"case-{name}"
    return name


def sla_job_type(model: dict) -> str:
    return free_job_type(model, "sla-notification")


def stub_comment(service: dict) -> str:
    lines = [f"// Pega {comment_safe(service['kind'])} \"{comment_safe(service['pega_name'])}\". This is a stub: it only logs."]
    if service["todo"]:
        lines.append("// TODO reimplement these steps and settings from the Pega rule:")
        lines += [f"//   {comment_safe(line)}" for line in service["todo"]]
    else:
        lines.append("// TODO the export states no steps for it; see the rule in Pega.")
    return "\n".join(lines)


def prepare_dmn(model: dict, history_time_to_live: int | None) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """``(deployable, held back)`` as ``(file name, xml)``. Held back: a decision the converter flagged for review (``review``: a call to
    another rule, a cell it could not translate...), a table with an empty input expression or result (the engine refuses the whole
    deployment) or an untranslated cell. Ids are made unique per file because the converter derives them from the rule name alone;
    diagram and requirement references follow the new ids. The Camunda 7 target (a history time to live) takes the Camunda 7 variant."""
    camunda = "http://camunda.org/schema/1.0/dmn"
    good, bad, names = [], [], Names()
    for decision in model["decisions"]:
        ET.register_namespace("", DMN)
        if history_time_to_live:
            ET.register_namespace("camunda", camunda)
        source = decision.get("dmn_camunda7") if history_time_to_live and decision.get("dmn_camunda7") else decision["dmn"]
        root = ET.fromstring(source.encode("utf-8"))
        untranslated = bool(decision.get("review")) or any("TODO translate" in (t.text or "") for t in root.iter(q(DMN, "text")))
        untranslated = untranslated or any((t.text or "").strip() in ("", "-") for tag in ("inputExpression", "outputEntry")
                                           for e in root.iter(q(DMN, tag)) for t in e.findall(q(DMN, "text")))
        for element in root.iter():
            if element.get("typeRef") == "Any":  # not a type either engine knows; leaving it out means the same
                del element.attrib["typeRef"]
        root.set("id", f"Definitions_{decision['id']}")
        renamed = {}
        for index, element in enumerate(root.findall(q(DMN, "decision")), 1):
            renamed[element.get("id")] = f"Decision_{decision['id']}" + ("" if index == 1 else f"_{index}")
            element.set("id", renamed[element.get("id")])
            if history_time_to_live:
                element.set(q(camunda, "historyTimeToLive"), str(history_time_to_live))
        for element in root.iter():
            if element.get("dmnElementRef") in renamed:
                element.set("dmnElementRef", renamed[element.get("dmnElementRef")])
            if (element.get("href") or "")[1:] in renamed:
                element.set("href", "#" + renamed[element.get("href")[1:]])
        ET.indent(root)
        text = '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(root, encoding="unicode") + "\n"
        file = file_stem(Path(decision["file"]).stem, names) + ".dmn"
        (bad if untranslated else good).append((file, text))
    return good, bad


_JAVA_TYPES = {"text": "String", "identifier": "String", "password": "String", "decimal": "java.math.BigDecimal",
               "double": "Double", "integer": "Integer", "truefalse": "Boolean", "date": "java.time.LocalDate",
               "datetime": "java.time.OffsetDateTime", "timeofday": "String"}


def _java_field(prop: dict) -> str:
    kind = str(prop.get("type") or "").lower()
    if kind.startswith(("pagelist", "valuelist", "pagegroup", "valuegroup")):
        return "java.util.List<Object>"
    if kind.startswith("page"):
        return "java.util.Map<String, Object>"
    return _JAVA_TYPES.get(kind, "String")


def write_records(model: dict, root: Path, source: str, package: str) -> None:
    """One Java record per Pega data class (a plain class when it has more fields than a record can take)."""
    names = Names()
    for data in model["data_types"]:
        name = java_name(data["name"])
        if name.lower() in _RESERVED_TYPES:
            name += "Data"
        name = names.new(name)
        fields, seen = [], Names(("hashCode", "toString", "getClass", "notify", "notifyAll", "wait", "clone", "finalize"))
        for prop in data["fields"]:
            field_name = re.sub(r"[^A-Za-z0-9_]", "_", prop["name"]) or "field"
            if field_name in _KEYWORDS or not field_name[0].isalpha() or field_name == "_":
                field_name = f"p_{field_name}"
            fields.append((_java_field(prop), seen.new(field_name)))
        head = f"package {package}.model;\n\n/** Pega data class {comment_safe(data['class_name'])}. */\n"
        if len(fields) > 250:
            body = f"public class {name} {{\n" + "".join(f"    public {t} {n};\n" for t, n in fields) + "}\n"
        else:
            body = f"public record {name}(" + ",".join(f"\n        {t} {n}" for t, n in fields) + ") {\n}\n"
        write(root, f"{source}/model/{name}.java", head + body)


def write_connectors(model: dict, root: Path, source: str, package: str) -> None:
    names = Names()
    for connector in model["connectors"]:
        name = names.new(java_name(connector["name"].lower()) + "Connector")
        write(root, f"{source}/connector/{name}.java", f"""package {package}.connector;

import org.springframework.stereotype.Component;

// TODO implement the Pega {comment_safe(connector['type'])} connector "{comment_safe(connector['name'])}": request, response and
// credentials. The settings the export states are listed in MIGRATION.md.
@Component
public class {name} {{
    /** The address the export states (empty when it states none). */
    public static final String ADDRESS = {java_string(connector.get('url') or '')};

    public String call(String request) {{
        throw new UnsupportedOperationException("Connector " + {java_string(connector['name'])} + " is not implemented");
    }}
}}
""")


def _comparisons(tree: list | None) -> list[tuple[str, object]]:
    if not tree:
        return []
    if tree[0] in ("and", "or"):
        return [c for part in tree[1] for c in _comparisons(part)]
    if tree[0] == "not":
        return _comparisons(tree[1])
    if tree[0] == "cmp":
        return [(tree[2], tree[3])]
    return [(tree[1], True), (tree[1], False)] if tree[0] == "flag" else []


def _candidates(literals: list) -> list:
    """Values on both sides of what conditions compare a typed field with."""
    out: list = []
    for value in literals:
        if isinstance(value, bool):
            out += [value, not value]
        elif isinstance(value, (int, float)):
            out += [value, value + 1, value - 1]
        elif value is not None:
            out += [value, ""]
    return list(dict.fromkeys(out))


def routing_choices(model: dict, case: dict) -> dict[str, dict]:
    """``{"flow/task": {"case", "variables": {name: [values]}}}``: for each user task, the values it can set that change the route."""
    conditions = [e["condition"]["tree"] for f in case["flows"] for e in f["edges"] if e.get("condition")]
    conditions += [i["condition"]["tree"] for s in case["stages"] for g in s["groups"] for i in g if i.get("condition")]
    read: dict[str, list] = {}
    for tree in conditions:
        for variable, value in _comparisons(tree):
            if value not in read.setdefault(variable, []):
                read[variable].append(value)
    forms = {f["id"]: f for f in model["forms"]}
    out = {}
    for flow in case["flows"]:
        for node in flow["nodes"]:
            if node["type"] != "user_task":
                continue
            variables = {}
            for item in forms.get(node["form"], {}).get("fields", []):
                if item["readonly"] or (item["key"] not in read and item["key"] != node.get("outcome_variable")):
                    continue
                values = [o["value"] for o in item["options"]] or _candidates(read.get(item["key"], []))
                if values:
                    variables[item["key"]] = values[:10]
            outcome = node.get("outcome_variable")
            if outcome and outcome not in variables:
                variables[outcome] = [a["id"] for a in node["actions"]]
            if variables:
                out[f"{flow['id']}/{node['id']}"] = {"case": case["process_id"], "variables": variables}
    return out


def engine_test_plan(model: dict, deployable_dmn: list, form_files: list[str]) -> dict:
    """What a generated engine test needs to know about the project."""
    decisions = []
    for _file, text in deployable_dmn:
        decisions += [d.get("id") for d in ET.fromstring(text.encode("utf-8")).findall(q(DMN, "decision"))]
    cases = []
    for case in model["cases"]:
        slas = [case.get("sla")] + [s.get("sla") for s in case["stages"]] + [n.get("sla") for f in case["flows"] for n in f["nodes"]]
        cases.append({"processId": case["process_id"], "hasServiceLevel": any(sla_marks(s) for s in slas),
                      "caseNotifications": [f"case_sla_{event}_notify" for event, _ in sla_waits(case.get("sla") or {})]})
    choices: dict = {}
    for case in model["cases"]:
        choices.update(routing_choices(model, case))
    return {"processes": [p for c in model["cases"] for p in [c["process_id"]] + [f["id"] for f in c["flows"]]],
            "decisions": decisions, "forms": form_files, "cases": cases, "choices": choices,
            "groups": sorted({g for c in model["cases"] for g in c["work_queues"]}),
            "users": sorted({u for c in model["cases"] for u in c["users"]})}


def readme_findings(model: dict, held_back: list) -> list[str]:
    """The README parts that depend on what the model holds."""
    lines = ["## Users and groups", ""]
    queues = sorted({q_ for c in model["cases"] for q_ in c["work_queues"]})
    users = sorted({u for c in model["cases"] for u in c["users"]})
    lines += [f"- Candidate groups (Pega work queues): {', '.join(f'`{g}`' for g in queues) or 'none'}",
              f"- Named assignees (Pega operators): {', '.join(f'`{u}`' for u in users) or 'none'}",
              "- A task routed to the Pega *current operator* goes to whoever completed the previous user task of the case, else to the "
              "case creator (`caseCreator`).", "- A task with a custom Pega router is left unassigned."]
    lines += ["", "## Stubs to implement", ""]
    services = job_types(model)
    lines += [f"- `{s['job_type']}`: Pega {s['kind']} {s['pega_name']}" for s in services] or ["- No service steps."]
    lines += [f"- Connector {c['name']} ({c['type']})" for c in model["connectors"]]
    lines += [f"- {n['kind'].capitalize()} {n['name']}: not sent by anything yet" for n in model["notifications"]]
    untimed = [f"{c['name']}: {s['name']}" for c in model["cases"]
               for s in [c.get("sla")] + [x.get("sla") for x in c["stages"]] + [n.get("sla") for f in c["flows"] for n in f["nodes"]]
               if s and not sla_marks(s)]
    if untimed:
        lines += ["", "## Service levels without a timer", "", "The export states no fixed interval for these; add the timer by hand:", ""]
        lines += [f"- {entry}" for entry in untimed]
    if held_back:
        lines += ["", "## Decision tables that are NOT deployed", "",
                  "They hold cells that are empty or not translated: the deployment would fail or the table would decide wrongly. They "
                  "are in `not-deployed/dmn/`. Complete those cells, then move them to `src/main/resources/dmn/`.", ""]
        lines += [f"- `{file}`" for file, _ in held_back]
    lines += ["", "## Behaviour to check", "",
              "- A flow runs as its own process and works on a copy of the case variables; the case sees its changes (also "
              "`caseStatus`) when the flow ends.",
              "- Processes that run in parallel in a stage give back only the variables their forms, outcomes and statuses write. If a "
              "worker you implement in such a flow sets another variable, add it to the call activity's output mappings.",
              "- A stage change inside one parallel process does not cancel the others; the case moves after all of them end.",
              "- While processes run in parallel each tracks the current operator itself; the case then takes the value of the one that "
              "ends last.",
              "- Leaving a terminal stage sets its resolution status.",
              "- Optional (ad hoc) processes are deployed but nothing starts them; pass the case variables when you start one."]
    optional = [f for c in model["cases"] for f in c["optional_flows"]]
    if optional:
        lines.append(f"- Optional processes: {', '.join(f'`{o}`' for o in optional)}")
    return lines
