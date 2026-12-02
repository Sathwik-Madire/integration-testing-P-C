"""queueproc_c8_9_bpmn.py - one Camunda 8.9 process per Pega Queue Processor (the "message start" design).

  message start event   an item is queued by publishing the message  pega.queue.<Name>  with a correlation key per
                        queued item (unique per call, as in Pega; the item id alone makes a duplicate be ignored while its
                        instance is active) and the item's data as variables. With kafka=... the start event is the Kafka
                        Consumer connector (entry "kafka"): the queue is a Kafka topic, one record = one item.
  timer catch event     only for a DELAYED processor: waits until the variable processAt (the "date and time for
                        processing" the producer gave); a missing value means now
  service task          runs the processor's activity: job type  pega.queue.<Name>  (workers started for one of the rule's
                        node types serve it), retries = Pega max attempts, headers carry the rest (see queueproc_c8_9_map.py)
  end event
An item that fails all its attempts becomes an incident: that is Pega's broken queue. Resolve it with
queueproc_c8_9_worker.py requeue-broken.
"""
import xml.etree.ElementTree as ET

NS = {"bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL", "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "dc": "http://www.omg.org/spec/DD/20100524/DC", "di": "http://www.omg.org/spec/DD/20100524/DI",
      "zeebe": "http://camunda.org/schema/zeebe/1.0", "modeler": "http://camunda.org/schema/modeler/1.0",
      "xsi": "http://www.w3.org/2001/XMLSchema-instance"}
for _p, _u in NS.items():
    ET.register_namespace(_p, _u)

# processAt is an ISO-8601 date-time text (what the producer sends); a missing value means "now"
DELAY_EXPRESSION = "=if processAt = null then now() else date and time(processAt)"


def q(p, t):
    return "{%s}%s" % (NS[p], t)


def build_process(process_id, name, doc, message_name, delayed, job_type, retries, headers, version="8.9", kafka=None):
    defs = ET.Element(q("bpmn", "definitions"), {
        "id": "Definitions_" + process_id, "targetNamespace": "http://bpmn.io/schema/bpmn",
        "exporter": "pega-to-camunda queueproc_c8_9_map.py", "exporterVersion": "1.0",
        q("modeler", "executionPlatform"): "Camunda Cloud", q("modeler", "executionPlatformVersion"): version + ".0"})
    ET.SubElement(defs, q("bpmn", "message"), {"id": "Message_Queue", "name": message_name})
    proc = ET.SubElement(defs, q("bpmn", "process"), {"id": process_id, "name": name, "isExecutable": "true"})
    ET.SubElement(proc, q("bpmn", "documentation")).text = doc
    nodes = [("Start_Item", 36)]
    start_attrs = {"id": "Start_Item", "name": "Item queued"}
    if kafka:  # the Kafka Consumer connector element template on the message start event (queueproc_c8_9_kafka.py)
        start_attrs[q("zeebe", "modelerTemplate")] = kafka["template_id"]
        start_attrs[q("zeebe", "modelerTemplateVersion")] = str(kafka["template_version"])
    start = ET.SubElement(proc, q("bpmn", "startEvent"), start_attrs)
    if kafka:
        sx = ET.SubElement(start, q("bpmn", "extensionElements"))
        sp = ET.SubElement(sx, q("zeebe", "properties"))
        for k, v in kafka["properties"]:
            ET.SubElement(sp, q("zeebe", "property"), {"name": k, "value": v})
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
    task = ET.SubElement(proc, q("bpmn", "serviceTask"), {"id": "Task_Process", "name": headers.get("pegaActivity") or "Process item"})
    ext = ET.SubElement(task, q("bpmn", "extensionElements"))
    ET.SubElement(ext, q("zeebe", "taskDefinition"), {"type": job_type, "retries": str(retries)})
    th = ET.SubElement(ext, q("zeebe", "taskHeaders"))
    for k, v in headers.items():
        if v not in (None, ""):
            ET.SubElement(th, q("zeebe", "header"), {"key": k, "value": str(v)})
    flows.append((prev, "Task_Process"))
    nodes.append(("Task_Process", 100))
    end = ET.SubElement(proc, q("bpmn", "endEvent"), {"id": "End_Item", "name": "Item processed"})
    flows.append(("Task_Process", "End_Item"))
    nodes.append(("End_Item", 36))
    # flows and their incoming / outgoing references
    elems = {e.get("id"): e for e in proc if e.get("id")}
    for i, (a, b) in enumerate(flows, 1):
        fid = "Flow_%d" % i
        ET.SubElement(proc, q("bpmn", "sequenceFlow"), {"id": fid, "sourceRef": a, "targetRef": b})
        for node, tag in ((a, "outgoing"), (b, "incoming")):
            el = elems[node]
            pos = 1 if len(el) and el[0].tag in (q("bpmn", "extensionElements"),) else 0
            if tag == "incoming":
                n_in = sum(1 for c in el if c.tag == q("bpmn", "incoming"))
                el.insert(pos + n_in, ET.Element(q("bpmn", "incoming")))
                el[pos + n_in].text = fid
            else:
                n = sum(1 for c in el if c.tag in (q("bpmn", "incoming"), q("bpmn", "outgoing")))
                el.insert(pos + n, ET.Element(q("bpmn", "outgoing")))
                el[pos + n].text = fid
    # diagram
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
