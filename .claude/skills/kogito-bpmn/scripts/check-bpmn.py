#!/usr/bin/env python3
"""Structural check for Kogito (Apache KIE) BPMN files.

Usage: python check-bpmn.py <file.bpmn> [<file.bpmn> ...]

Checks what can be decided from the XML alone: well-formedness, process attributes
(including drools:packageName), unique ids, sequence-flow and boundary references, gateway conditions,
Java service-task wiring, and complete BPMN diagram interchange (DI). When several files are given it also
checks that process ids and user task node ids are unique across all of them: the task API reports a user
task by its node id, so two processes sharing one id share one task definition. It does not replace
`mvn clean package -DskipTests`, which is the real model check. Exit code 1 when any error is found.
"""
import sys
import xml.etree.ElementTree as ET

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
BPMNDI = "http://www.omg.org/spec/BPMN/20100524/DI"
DC = "http://www.omg.org/spec/DD/20100524/DC"
DI = "http://www.omg.org/spec/DD/20100524/DI"
DROOLS = "http://www.jboss.org/drools"

FLOW_NODES = {
    "startEvent", "endEvent", "intermediateCatchEvent", "intermediateThrowEvent", "boundaryEvent",
    "task", "scriptTask", "serviceTask", "userTask", "businessRuleTask", "sendTask", "receiveTask",
    "manualTask", "callActivity", "subProcess", "adHocSubProcess", "transaction",
    "exclusiveGateway", "inclusiveGateway", "parallelGateway", "eventBasedGateway", "complexGateway",
}
CONDITIONAL_GATEWAYS = {"exclusiveGateway", "inclusiveGateway"}


def q(ns, tag):
    return "{%s}%s" % (ns, tag)


def local(element):
    return element.tag.rsplit("}", 1)[-1]


def check(path):
    errors, warnings = [], []
    try:
        tree = ET.parse(path)
    except (ET.ParseError, OSError) as exc:
        return ["not well-formed XML: %s" % exc], []
    root = tree.getroot()
    if root.tag != q(BPMN, "definitions"):
        return ["root element is not bpmn2:definitions in the BPMN 2.0 MODEL namespace"], []

    ids = {}
    for el in root.iter():
        element_id = el.get("id")
        if element_id is None:
            continue
        if element_id in ids:
            # The editor repeats property and itemDefinition ids for subprocess-local variables; the engine accepts it.
            repeated = errors if local(el) not in ("property", "itemDefinition") else warnings
            repeated.append("duplicate id '%s'" % element_id)
        ids[element_id] = el

    processes = root.findall(q(BPMN, "process"))
    if not processes:
        errors.append("no bpmn2:process element")
    item_definitions = {el.get("id") for el in root.findall(q(BPMN, "itemDefinition"))}

    flow_nodes, flows = {}, {}
    for process in processes:
        pid = process.get("id", "?")
        if not process.get("id"):
            errors.append("process without id")
        if process.get("isExecutable") != "true":
            errors.append("process '%s': isExecutable must be \"true\"" % pid)
        if not process.get(q(DROOLS, "packageName")):
            warnings.append("process '%s': no drools:packageName (set it, or the generated code uses a default package "
                            "and Spring Boot component scanning cannot be configured for it)" % pid)
        for prop in process.findall(q(BPMN, "property")):
            ref = prop.get("itemSubjectRef")
            if ref and ref not in item_definitions:
                errors.append("property '%s': itemSubjectRef '%s' has no itemDefinition" % (prop.get("id"), ref))
        for el in process.iter():
            name = local(el)
            if name in FLOW_NODES and el.tag.startswith("{%s}" % BPMN):
                flow_nodes[el.get("id")] = el
            elif name == "sequenceFlow":
                flows[el.get("id")] = el

    outgoing = {nid: 0 for nid in flow_nodes}
    incoming = {nid: 0 for nid in flow_nodes}
    for fid, flow in flows.items():
        for attr, counter in (("sourceRef", outgoing), ("targetRef", incoming)):
            ref = flow.get(attr)
            if ref not in flow_nodes:
                errors.append("sequenceFlow '%s': %s '%s' is not a flow node" % (fid, attr, ref))
            else:
                counter[ref] += 1

    for nid, node in flow_nodes.items():
        kind = local(node)
        label = "%s '%s'" % (kind, nid)
        if kind == "startEvent":
            if incoming[nid]:
                errors.append("%s has an incoming flow" % label)
            if not outgoing[nid]:
                errors.append("%s has no outgoing flow" % label)
        elif kind == "endEvent":
            if not incoming[nid]:
                errors.append("%s has no incoming flow" % label)
        elif kind == "boundaryEvent":
            if incoming[nid]:
                errors.append("%s has an incoming flow" % label)
            if node.get("attachedToRef") not in flow_nodes:
                errors.append("%s: attachedToRef '%s' is not a flow node" % (label, node.get("attachedToRef")))
        elif kind in ("subProcess", "adHocSubProcess", "transaction") and node.get("triggeredByEvent") == "true":
            pass
        elif node.get("isForCompensation") != "true" and not _inside(node, root, ("adHocSubProcess",)):
            if not incoming[nid] and not _inside(node, root, ("subProcess", "transaction"), triggered=True):
                warnings.append("%s has no incoming flow" % label)
            if not outgoing[nid] and kind != "adHocSubProcess":
                warnings.append("%s has no outgoing flow" % label)
        if kind in CONDITIONAL_GATEWAYS and outgoing[nid] > 1:
            default = node.get("default")
            for flow in flows.values():
                if flow.get("sourceRef") == nid and flow.get("id") != default \
                        and flow.find(q(BPMN, "conditionExpression")) is None:
                    errors.append("%s: outgoing flow '%s' has no conditionExpression and is not the default"
                                  % (label, flow.get("id")))
        if kind == "serviceTask" and node.get("implementation") == "Java":
            if not node.get(q(DROOLS, "serviceinterface")) or not node.get(q(DROOLS, "serviceoperation")):
                errors.append("%s: Java service task needs drools:serviceinterface and drools:serviceoperation" % label)
            operation_ref = node.get("operationRef")
            if operation_ref and operation_ref not in ids:
                errors.append("%s: operationRef '%s' has no bpmn2:operation" % (label, operation_ref))
        if kind == "callActivity" and not node.get("calledElement"):
            errors.append("%s: missing calledElement" % label)

    shapes, edges = {}, {}
    for el in root.iter(q(BPMNDI, "BPMNShape")):
        shapes[el.get("bpmnElement")] = el
    for el in root.iter(q(BPMNDI, "BPMNEdge")):
        edges[el.get("bpmnElement")] = el
    if not list(root.iter(q(BPMNDI, "BPMNPlane"))):
        errors.append("no BPMNDiagram/BPMNPlane: diagram interchange is required for the modeler")
    else:
        for plane in root.iter(q(BPMNDI, "BPMNPlane")):
            if plane.get("bpmnElement") not in {p.get("id") for p in processes}:
                errors.append("BPMNPlane bpmnElement '%s' is not a process id" % plane.get("bpmnElement"))
        for nid in flow_nodes:
            shape = shapes.get(nid)
            if shape is None:
                errors.append("flow node '%s' has no BPMNShape" % nid)
            elif shape.find(q(DC, "Bounds")) is None:
                errors.append("BPMNShape of '%s' has no dc:Bounds" % nid)
        for fid in flows:
            edge = edges.get(fid)
            if edge is None:
                errors.append("sequenceFlow '%s' has no BPMNEdge" % fid)
            elif len(edge.findall(q(DI, "waypoint"))) < 2:
                errors.append("BPMNEdge of '%s' needs at least 2 di:waypoint" % fid)
        for ref in list(shapes) + list(edges):
            if ref not in ids:
                errors.append("diagram element refers to unknown id '%s'" % ref)
    return errors, warnings


def declared_ids(path):
    """Return (process ids, user task node ids) of a file, or ([], []) when it cannot be parsed."""
    try:
        root = ET.parse(path).getroot()
    except (ET.ParseError, OSError):
        return [], []
    processes = [el.get("id") for el in root.iter(q(BPMN, "process"))]
    tasks = [el.get("id") for el in root.iter(q(BPMN, "userTask"))]
    return processes, tasks


def cross_file_errors(paths):
    seen, errors = {}, []
    for path in paths:
        processes, tasks = declared_ids(path)
        for kind, ids in (("process id", processes), ("user task node id", tasks)):
            for element_id in ids:
                key = (kind, element_id)
                if key in seen and seen[key] != path:
                    errors.append("%s '%s' is declared in both %s and %s" % (kind, element_id, seen[key], path))
                seen.setdefault(key, path)
    return errors


def _inside(node, root, kinds, triggered=False):
    """True when node sits in a container of one of the given kinds (event subprocesses only if triggered)."""
    for sub in root.iter():
        if local(sub) in kinds and (not triggered or sub.get("triggeredByEvent") == "true"):
            if sub is not node and any(child is node for child in sub.iter()):
                return True
    return False


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    failed = False
    for path in argv[1:]:
        errors, warnings = check(path)
        print("%s: %d error(s), %d warning(s)" % (path, len(errors), len(warnings)))
        for message in errors:
            print("  ERROR   " + message)
        for message in warnings:
            print("  WARNING " + message)
        failed = failed or bool(errors)
    for message in cross_file_errors(argv[1:]):
        print("ERROR   " + message)
        failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
