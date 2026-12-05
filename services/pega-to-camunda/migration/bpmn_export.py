"""Decoded Pega flow -> BPMN 2.0 XML (with diagram geometry so modelers can open it).

Neutral BPMN 2.0: no engine-specific attributes. Everything the export does not
prove is marked instead of hidden, with attributes in the
``http://parser-graphify/migration`` namespace (prefix ``pg``):

* ``pg:pegaType`` / ``pg:pegaId``: where the element came from;
* ``pg:status="unresolved"``: a placeholder or a node of an unknown type;
* ``pg:status="unverified"``: a transition the export only suggests;
* ``pg:status="needs_translation"``: a condition that is not simple FEEL.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from typing import Any

from .expressions import translate_condition

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
BPMNDI = "http://www.omg.org/spec/BPMN/20100524/DI"
DC = "http://www.omg.org/spec/DD/20100524/DC"
DI = "http://www.omg.org/spec/DD/20100524/DI"
PG = "http://parser-graphify/migration"
FEEL = "https://www.omg.org/spec/DMN/20191111/FEEL/"
XSI = "http://www.w3.org/2001/XMLSchema-instance"

# Pega node type -> (BPMN element, note)
TYPE_MAP = {
    "start": ("startEvent", None),
    "end": ("endEvent", None),
    "assignment": ("userTask", "Pega assignment: a person works on it."),
    "decision": ("exclusiveGateway", None),
    "activity": ("serviceTask", "Pega activity: implement as a job worker."),
    "process_model_activity": ("serviceTask", "Pega process-model activity: implement as a job worker."),
    "subprocess": ("callActivity", "Pega subprocess: point calledElement at the migrated process."),
}
SIZES = {"startEvent": (36, 36), "endEvent": (36, 36), "exclusiveGateway": (50, 50)}
DEFAULT_SIZE = (110, 80)


def _safe_id(text: str, used: set[str]) -> str:
    base = "n_" + (re.sub(r"[^A-Za-z0-9_]+", "_", text).strip("_") or "x")
    candidate, n = base, 2
    while candidate in used:
        candidate, n = f"{base}_{n}", n + 1
    used.add(candidate)
    return candidate


def _layers(order: list[str], edges: list[tuple[str, str]], starts: list[str]) -> dict[str, int]:
    """Column per node: longest path from a start node; back edges (loops) are ignored."""
    out: dict[str, list[str]] = {n: [] for n in order}
    for a, b in edges:
        out[a].append(b)
    layer = {n: 0 for n in order}
    state: dict[str, int] = {}

    def visit(root: str) -> None:
        stack = [(root, iter(out[root]))]
        state[root] = 1
        while stack:
            node, it = stack[-1]
            for nxt in it:
                if state.get(nxt) == 1:
                    continue  # loop back edge
                layer[nxt] = max(layer[nxt], layer[node] + 1)
                if state.get(nxt) is None:
                    state[nxt] = 1
                    stack.append((nxt, iter(out[nxt])))
                    break
            else:
                state[node] = 2
                stack.pop()

    for s in starts or order[:1]:
        if state.get(s) is None:
            visit(s)
    for n in order:  # anything not reachable from a start
        if state.get(n) is None:
            visit(n)
    return layer


def workflow_to_bpmn(workflow: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    nodes = [n for n in workflow.get("nodes") or [] if isinstance(n, dict) and n.get("id") is not None]
    if not nodes:
        raise ValueError("This flow has no nodes to draw.")
    raw_edges = [e for e in workflow.get("edges") or [] if isinstance(e, dict)]
    name = workflow.get("display_name") or workflow.get("flow_name") or "Flow"

    used: set[str] = {"Definitions", "Process", "Diagram", "Plane"}
    node_ids: dict[str, str] = {}
    report: dict[str, Any] = {"nodes": 0, "edges": 0, "unresolved": [], "unverified_edges": 0, "needs_translation": [], "warnings": []}

    ET.register_namespace("", BPMN)
    for prefix, uri in (("bpmndi", BPMNDI), ("dc", DC), ("di", DI), ("pg", PG), ("xsi", XSI)):
        ET.register_namespace(prefix, uri)
    q = lambda tag: f"{{{BPMN}}}{tag}"  # noqa: E731
    pg = lambda tag: f"{{{PG}}}{tag}"  # noqa: E731

    definitions = ET.Element(q("definitions"), {"id": "Definitions", "targetNamespace": "http://parser-graphify/bpmn"})
    process = ET.SubElement(definitions, q("process"), {"id": _safe_id(workflow.get("flow_name") or "process", used), "name": name, "isExecutable": "false"})

    elements: list[tuple[str, str]] = []  # (element id, bpmn tag)
    for n in nodes:
        pega_type = str(n.get("type") or "")
        tag, note = TYPE_MAP.get(pega_type, ("task", None))
        el_id = _safe_id(str(n["id"]), used)
        node_ids[str(n["id"])] = el_id
        attrs = {"id": el_id, "name": str(n.get("display_name") or n.get("name") or n["id"]), pg("pegaType"): pega_type, pg("pegaId"): str(n["id"])}
        if tag == "task":
            attrs[pg("status")] = "unresolved"
            report["unresolved"].append({"id": str(n["id"]), "reason": f"unknown Pega node type '{pega_type}'"})
        el = ET.SubElement(process, q(tag), attrs)
        if tag == "task":
            ET.SubElement(el, q("documentation")).text = f"Unknown Pega node type '{pega_type}'; decide what it becomes."
        elif note:
            ET.SubElement(el, q("documentation")).text = note
        elements.append((el_id, tag))

    for e in raw_edges:  # transitions that mention a node the flow does not contain
        for end in (str(e.get("from")), str(e.get("to"))):
            if end not in node_ids:
                el_id = _safe_id(end, used)
                node_ids[end] = el_id
                ET.SubElement(process, q("task"), {"id": el_id, "name": f"UNRESOLVED: {end}", pg("status"): "unresolved", pg("pegaId"): end})
                elements.append((el_id, "task"))
                report["unresolved"].append({"id": end, "reason": "referenced by a transition but not in the flow"})

    gateways = {el_id for el_id, tag in elements if tag == "exclusiveGateway"}
    flows: list[tuple[str, str, str]] = []
    gateway_el = {el.get("id"): el for el in process if el.get("id") in gateways}
    for index, e in enumerate(raw_edges, start=1):
        src, dst = node_ids[str(e["from"])], node_ids[str(e["to"])]
        flow_id = _safe_id(f"flow_{index}", used)
        attrs = {"id": flow_id, "sourceRef": src, "targetRef": dst}
        cond = e.get("condition")
        ctype = str(cond.get("type") or "") if isinstance(cond, dict) else ""
        when = str(cond.get("when") or "") if isinstance(cond, dict) else (str(cond) if cond else "")
        label = str(cond.get("label") or "") if isinstance(cond, dict) else ""
        if label:
            attrs["name"] = label
        if e.get("verified") is False:
            attrs[pg("status")] = "unverified"
            report["unverified_edges"] += 1
        flow_el = ET.SubElement(process, q("sequenceFlow"), attrs)
        if ctype.lower() == "else" and src in gateways:
            gateway_el[src].set("default", flow_id)
        elif ctype.lower() == "when" or (not ctype and when):
            feel = translate_condition(when)
            expr = ET.SubElement(flow_el, q("conditionExpression"), {f"{{{XSI}}}type": "tFormalExpression", "language": FEEL})
            if feel is not None:
                expr.text = feel
            else:
                expr.text = f"/* TODO translate from Pega */ {when}"
                flow_el.set(pg("status"), "needs_translation")
                report["needs_translation"].append({"flow": flow_id, "from": str(e["from"]), "to": str(e["to"]), "source": when})
        if when:
            ET.SubElement(flow_el, q("documentation")).text = f"Pega condition ({ctype or 'condition'}): {when}"
        flows.append((flow_id, src, dst))

    # ---- diagram geometry
    order = [el_id for el_id, _ in elements]
    pairs = [(s, d) for _, s, d in flows]
    starts = [el_id for el_id, tag in elements if tag == "startEvent"]
    layer = _layers(order, pairs, starts)
    column_counts: dict[int, int] = {}
    box: dict[str, tuple[float, float, float, float]] = {}
    for el_id, tag in elements:
        w, h = SIZES.get(tag, DEFAULT_SIZE)
        col = layer[el_id]
        row = column_counts.get(col, 0)
        column_counts[col] = row + 1
        box[el_id] = (160.0 + col * 200, 100.0 + row * 120 + (80 - h) / 2, w, h)

    diagram = ET.SubElement(definitions, f"{{{BPMNDI}}}BPMNDiagram", {"id": "Diagram"})
    plane = ET.SubElement(diagram, f"{{{BPMNDI}}}BPMNPlane", {"id": "Plane", "bpmnElement": process.get("id")})
    for el_id, tag in elements:
        x, y, w, h = box[el_id]
        shape = ET.SubElement(plane, f"{{{BPMNDI}}}BPMNShape", {"id": f"{el_id}_di", "bpmnElement": el_id})
        ET.SubElement(shape, f"{{{DC}}}Bounds", {"x": str(x), "y": str(y), "width": str(w), "height": str(h)})
    for flow_id, src, dst in flows:
        sx, sy, sw, sh = box[src]
        tx, ty, _tw, th = box[dst]
        edge_di = ET.SubElement(plane, f"{{{BPMNDI}}}BPMNEdge", {"id": f"{flow_id}_di", "bpmnElement": flow_id})
        ET.SubElement(edge_di, f"{{{DI}}}waypoint", {"x": str(sx + sw), "y": str(sy + sh / 2)})
        ET.SubElement(edge_di, f"{{{DI}}}waypoint", {"x": str(tx), "y": str(ty + th / 2)})

    tag_list = [tag for _, tag in elements]
    if "startEvent" not in tag_list:
        report["warnings"].append("This flow has no start event in the export.")
    if "endEvent" not in tag_list:
        report["warnings"].append("This flow has no end event in the export.")
    report["nodes"] = len(nodes)
    report["edges"] = len(raw_edges)

    ET.indent(definitions)
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(definitions, encoding="unicode"), report
