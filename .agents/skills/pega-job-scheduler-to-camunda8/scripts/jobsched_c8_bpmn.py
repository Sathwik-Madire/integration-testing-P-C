"""jobsched_c8_bpmn.py - one Camunda 8.9 process per Pega Job Scheduler.

  start event   enabled rule: timer start event with the deploy-time FEEL cycle (jobsched_c8_schedule.py)
                disabled rule (pyIsEnabled=false): none start event, so nothing runs on a schedule, exactly like
                the disabled Pega rule; the cycle is kept in the documentation and the mapping to enable it
  service task  runs what the scheduler runs: job type pega.activity.<Activity>, task headers pegaActivity and
                pegaClass (the activity's logic is application code: implement the job worker)
  end event
Each scheduler gets its own process (deploying a process cancels the previous timers of that process id only).
"""
import threading
import xml.etree.ElementTree as ET

NS = {"bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL", "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "dc": "http://www.omg.org/spec/DD/20100524/DC", "di": "http://www.omg.org/spec/DD/20100524/DI",
      "zeebe": "http://camunda.org/schema/zeebe/1.0", "modeler": "http://camunda.org/schema/modeler/1.0"}
for _p, _u in NS.items():
    ET.register_namespace(_p, _u)


_NS_LOCK = threading.Lock()


def tostring(el):
    """Serialize with this module's prefixes. ElementTree's namespace registry is process-wide and other BPMN/DMN writers in the same
    process register the same URIs under other prefixes (``""`` for BPMN), so the prefixes are registered again right here."""
    with _NS_LOCK:
        for _p, _u in NS.items():
            ET.register_namespace(_p, _u)
        return ET.tostring(el, encoding="unicode")


def q(p, t):
    return "{%s}%s" % (NS[p], t)


def build_process(process_id, name, doc, cycle_expression, enabled, job_type, headers, version="8.9"):
    defs = ET.Element(q("bpmn", "definitions"), {
        "id": "Definitions_" + process_id, "targetNamespace": "http://bpmn.io/schema/bpmn",
        "exporter": "pega-to-camunda jobsched_c8_map.py", "exporterVersion": "1.0",
        q("modeler", "executionPlatform"): "Camunda Cloud", q("modeler", "executionPlatformVersion"): version + ".0"})
    proc = ET.SubElement(defs, q("bpmn", "process"), {"id": process_id, "name": name, "isExecutable": "true"})
    ET.SubElement(proc, q("bpmn", "documentation")).text = doc
    start = ET.SubElement(proc, q("bpmn", "startEvent"), {"id": "Start_Schedule", "name": "Schedule" if enabled else
                                                          "Disabled in Pega (no schedule)"})
    ET.SubElement(start, q("bpmn", "outgoing")).text = "Flow_1"
    if enabled and cycle_expression:
        td = ET.SubElement(start, q("bpmn", "timerEventDefinition"), {"id": "TimerDef_Schedule"})
        ET.SubElement(td, q("bpmn", "timeCycle"), {"xsi:type": "bpmn:tFormalExpression"}).text = cycle_expression
    task = ET.SubElement(proc, q("bpmn", "serviceTask"), {"id": "Task_RunActivity", "name": headers.get("pegaActivity") or "Run activity"})
    ext = ET.SubElement(task, q("bpmn", "extensionElements"))
    ET.SubElement(ext, q("zeebe", "taskDefinition"), {"type": job_type, "retries": "3"})
    th = ET.SubElement(ext, q("zeebe", "taskHeaders"))
    for k, v in headers.items():
        if v:
            ET.SubElement(th, q("zeebe", "header"), {"key": k, "value": str(v)})
    ET.SubElement(task, q("bpmn", "incoming")).text = "Flow_1"
    ET.SubElement(task, q("bpmn", "outgoing")).text = "Flow_2"
    end = ET.SubElement(proc, q("bpmn", "endEvent"), {"id": "End_Schedule"})
    ET.SubElement(end, q("bpmn", "incoming")).text = "Flow_2"
    ET.SubElement(proc, q("bpmn", "sequenceFlow"), {"id": "Flow_1", "sourceRef": "Start_Schedule", "targetRef": "Task_RunActivity"})
    ET.SubElement(proc, q("bpmn", "sequenceFlow"), {"id": "Flow_2", "sourceRef": "Task_RunActivity", "targetRef": "End_Schedule"})
    dia = ET.SubElement(defs, q("bpmndi", "BPMNDiagram"), {"id": "BPMNDiagram_1"})
    plane = ET.SubElement(dia, q("bpmndi", "BPMNPlane"), {"id": "BPMNPlane_1", "bpmnElement": process_id})
    for eid, x, y, w, h in (("Start_Schedule", 152, 102, 36, 36), ("Task_RunActivity", 250, 80, 100, 80),
                            ("End_Schedule", 412, 102, 36, 36)):
        sh = ET.SubElement(plane, q("bpmndi", "BPMNShape"), {"id": eid + "_di", "bpmnElement": eid})
        ET.SubElement(sh, q("dc", "Bounds"), {"x": str(x), "y": str(y), "width": str(w), "height": str(h)})
    for fid, x1, x2 in (("Flow_1", 188, 250), ("Flow_2", 350, 412)):
        e = ET.SubElement(plane, q("bpmndi", "BPMNEdge"), {"id": fid + "_di", "bpmnElement": fid})
        ET.SubElement(e, q("di", "waypoint"), {"x": str(x1), "y": "120"})
        ET.SubElement(e, q("di", "waypoint"), {"x": str(x2), "y": "120"})
    ET.indent(defs, space="  ")
    xml = tostring(defs)
    xml = xml.replace("<bpmn:definitions ", '<bpmn:definitions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ', 1)
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + xml + "\n"
