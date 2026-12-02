"""queueproc_c7_24_bpmn.py - one Camunda 7.24 process per Pega Queue Processor.

  message start event   the item starts the process: message  pega.queue.<Name>, the item's data are the process variables,
                        the business key is the item's unique message id (the Kafka consumer sets it)
  timer catch event     only for a DELAYED processor: waits until the variable processAt (the "date and time for processing" the
                        producer gave, an ISO-8601 text); a missing value means now. Needs the job executor.
  external service task runs the processor's activity: topic  pega.queue.<Name>.  Retries are set by the worker, which is the only
                        place that can hold the Pega schedule (the engine never decrements retries, and a failed external task is
                        retried after the retryTimeout the worker reports): Max attempts, Initial delay and Delay factor.
  end event
An item that fails all its attempts becomes an incident (type failedExternalTask): that is Pega's broken queue; PUT
/external-task/{id}/retries (queueproc_c7_24_worker.py requeue-broken) puts it back.
"""
import xml.etree.ElementTree as ET

NS = {"bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL", "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "dc": "http://www.omg.org/spec/DD/20100524/DC", "di": "http://www.omg.org/spec/DD/20100524/DI",
      "camunda": "http://camunda.org/schema/1.0/bpmn", "modeler": "http://camunda.org/schema/modeler/1.0",
      "xsi": "http://www.w3.org/2001/XMLSchema-instance"}
for _p, _u in NS.items():
    ET.register_namespace(_p, _u)

# processAt is an ISO-8601 date-time text (what the producer sends); a missing value means "now" (now() is an engine expression function)
DELAY_EXPRESSION = "${empty execution.getVariable('processAt') ? now() : execution.getVariable('processAt')}"


def q(p, t):
    return "{%s}%s" % (NS[p], t)


def build_process(process_id, name, doc, message_name, delayed, topic, properties, history_ttl="P30D", version="7.24"):
    defs = ET.Element(q("bpmn", "definitions"), {
        "id": "Definitions_" + process_id, "targetNamespace": "http://bpmn.io/schema/bpmn",
        "exporter": "pega-to-camunda queueproc_c7_24_map.py", "exporterVersion": "1.0",
        q("modeler", "executionPlatform"): "Camunda Platform", q("modeler", "executionPlatformVersion"): version + ".0"})
    ET.SubElement(defs, q("bpmn", "message"), {"id": "Message_Queue", "name": message_name})
    attrs = {"id": process_id, "name": name, "isExecutable": "true"}
    if history_ttl:  # required by the engine since 7.20 unless it is configured to allow none
        attrs[q("camunda", "historyTimeToLive")] = history_ttl
    proc = ET.SubElement(defs, q("bpmn", "process"), attrs)
    ET.SubElement(proc, q("bpmn", "documentation")).text = doc
    nodes = [("Start_Item", 36)]
    start = ET.SubElement(proc, q("bpmn", "startEvent"), {"id": "Start_Item", "name": "Item queued"})
    ET.SubElement(start, q("bpmn", "messageEventDefinition"), {"id": "MsgDef_Queue", "messageRef": "Message_Queue"})
    prev = "Start_Item"
    flows = []
    if delayed:
        timer = ET.SubElement(proc, q("bpmn", "intermediateCatchEvent"), {"id": "Timer_Delay", "name": "Wait until processAt"})
        td = ET.SubElement(timer, q("bpmn", "timerEventDefinition"), {"id": "TimerDef_Delay"})
        ET.SubElement(td, q("bpmn", "timeDate"), {q("xsi", "type"): "bpmn:tFormalExpression"}).text = DELAY_EXPRESSION
        flows.append((prev, "Timer_Delay"))
        prev = "Timer_Delay"
        nodes.append(("Timer_Delay", 36))
    task = ET.SubElement(proc, q("bpmn", "serviceTask"), {"id": "Task_Process", "name": properties.get("pegaActivity") or "Process item",
                                                          q("camunda", "type"): "external", q("camunda", "topic"): topic})
    ext = ET.SubElement(task, q("bpmn", "extensionElements"))
    props = ET.SubElement(ext, q("camunda", "properties"))
    for k, v in properties.items():
        if v not in (None, ""):
            ET.SubElement(props, q("camunda", "property"), {"name": k, "value": str(v)})
    flows.append((prev, "Task_Process"))
    nodes.append(("Task_Process", 100))
    ET.SubElement(proc, q("bpmn", "endEvent"), {"id": "End_Item", "name": "Item processed"})
    flows.append(("Task_Process", "End_Item"))
    nodes.append(("End_Item", 36))
    elems = {e.get("id"): e for e in proc if e.get("id")}
    for i, (a, b) in enumerate(flows, 1):
        fid = "Flow_%d" % i
        ET.SubElement(proc, q("bpmn", "sequenceFlow"), {"id": fid, "sourceRef": a, "targetRef": b})
        for node, tag in ((a, "outgoing"), (b, "incoming")):
            el = elems[node]
            lead = [c for c in el if c.tag in (q("bpmn", "documentation"), q("bpmn", "extensionElements"))]
            ref = [c for c in el if c.tag in (q("bpmn", "incoming"), q("bpmn", "outgoing"))]
            new = ET.Element(q("bpmn", tag))
            new.text = fid
            el.insert(len(lead) + len(ref), new)
    dia = ET.SubElement(defs, q("bpmndi", "BPMNDiagram"), {"id": "BPMNDiagram_1"})
    plane = ET.SubElement(dia, q("bpmndi", "BPMNPlane"), {"id": "BPMNPlane_1", "bpmnElement": process_id})
    x, pos_x = 152, {}
    for eid, w in nodes:
        h, y = (80, 80) if w == 100 else (36, 102)
        sh = ET.SubElement(plane, q("bpmndi", "BPMNShape"), {"id": eid + "_di", "bpmnElement": eid})
        ET.SubElement(sh, q("dc", "Bounds"), {"x": str(x), "y": str(y), "width": str(w), "height": str(h)})
        pos_x[eid] = (x, w)
        x += w + 60
    for i, (a, b) in enumerate(flows, 1):
        e = ET.SubElement(plane, q("bpmndi", "BPMNEdge"), {"id": "Flow_%d_di" % i, "bpmnElement": "Flow_%d" % i})
        ET.SubElement(e, q("di", "waypoint"), {"x": str(pos_x[a][0] + pos_x[a][1]), "y": "120"})
        ET.SubElement(e, q("di", "waypoint"), {"x": str(pos_x[b][0]), "y": "120"})
    ET.indent(defs, space="  ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(defs, encoding="unicode") + "\n"
