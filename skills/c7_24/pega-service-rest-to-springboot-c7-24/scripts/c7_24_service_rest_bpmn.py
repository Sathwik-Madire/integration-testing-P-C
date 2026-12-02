"""c7_24_service_rest_bpmn.py - one Camunda 7.24 process per Pega Service-REST method.

  start event -> external service task (topic pega.activity.<Activity>) -> end event
camunda:historyTimeToLive is set (required since 7.20; the facade reads the result from the history after the instance ended, so
the history must be kept at least until the caller has read it). The facade starts the process through the engine REST API; the
external task handler (worker) of the generated app (ActivityTasks) runs the converted activity for the topic.
"""
import xml.etree.ElementTree as ET

NS = {"bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL", "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "dc": "http://www.omg.org/spec/DD/20100524/DC", "di": "http://www.omg.org/spec/DD/20100524/DI",
      "camunda": "http://camunda.org/schema/1.0/bpmn", "modeler": "http://camunda.org/schema/modeler/1.0"}
for _p, _u in NS.items():
    ET.register_namespace(_p, _u)


def q(p, t):
    return "{%s}%s" % (NS[p], t)


def build_process(process_id, name, doc, activity, topic, history_ttl="P30D", version="7.24"):
    """BPMN XML text (deterministic: fixed ids, fixed layout)."""
    defs = ET.Element(q("bpmn", "definitions"), {
        "id": "Definitions_" + process_id, "targetNamespace": "http://bpmn.io/schema/bpmn",
        "exporter": "pega-to-camunda c7_24_service_rest_bpmn.py", "exporterVersion": "1.0",
        q("modeler", "executionPlatform"): "Camunda Platform", q("modeler", "executionPlatformVersion"): version + ".0"})
    attrs = {"id": process_id, "name": name, "isExecutable": "true"}
    if history_ttl:
        attrs[q("camunda", "historyTimeToLive")] = history_ttl
    proc = ET.SubElement(defs, q("bpmn", "process"), attrs)
    ET.SubElement(proc, q("bpmn", "documentation")).text = doc
    start = ET.SubElement(proc, q("bpmn", "startEvent"), {"id": "Start_Request", "name": "Request"})
    ET.SubElement(start, q("bpmn", "outgoing")).text = "Flow_1"
    task = ET.SubElement(proc, q("bpmn", "serviceTask"), {"id": "Task_Activity", "name": activity,
                                                          q("camunda", "type"): "external", q("camunda", "topic"): topic})
    ET.SubElement(task, q("bpmn", "incoming")).text = "Flow_1"
    ET.SubElement(task, q("bpmn", "outgoing")).text = "Flow_2"
    end = ET.SubElement(proc, q("bpmn", "endEvent"), {"id": "End_Response", "name": "Response"})
    ET.SubElement(end, q("bpmn", "incoming")).text = "Flow_2"
    ET.SubElement(proc, q("bpmn", "sequenceFlow"), {"id": "Flow_1", "sourceRef": "Start_Request", "targetRef": "Task_Activity"})
    ET.SubElement(proc, q("bpmn", "sequenceFlow"), {"id": "Flow_2", "sourceRef": "Task_Activity", "targetRef": "End_Response"})
    dia = ET.SubElement(defs, q("bpmndi", "BPMNDiagram"), {"id": "BPMNDiagram_1"})
    plane = ET.SubElement(dia, q("bpmndi", "BPMNPlane"), {"id": "BPMNPlane_1", "bpmnElement": process_id})
    for eid, x, y, w, h in (("Start_Request", 152, 102, 36, 36), ("Task_Activity", 250, 80, 100, 80), ("End_Response", 412, 102, 36, 36)):
        sh = ET.SubElement(plane, q("bpmndi", "BPMNShape"), {"id": eid + "_di", "bpmnElement": eid})
        ET.SubElement(sh, q("dc", "Bounds"), {"x": str(x), "y": str(y), "width": str(w), "height": str(h)})
    for fid, a, b in (("Flow_1", 188, 250), ("Flow_2", 350, 412)):
        e = ET.SubElement(plane, q("bpmndi", "BPMNEdge"), {"id": fid + "_di", "bpmnElement": fid})
        ET.SubElement(e, q("di", "waypoint"), {"x": str(a), "y": "120"})
        ET.SubElement(e, q("di", "waypoint"), {"x": str(b), "y": "120"})
    ET.indent(defs, space="  ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(defs, encoding="unicode") + "\n"
