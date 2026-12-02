"""notify_c8_9_bpmn.py - BPMN for Pega notification (e-mail channel) delivery on Camunda 8.9.

Processes (one pair per sender e-mail account):

PegaSendNotification_<ACCOUNT>  - called by every migrated Send Notification step / pxNotify call (call activity).
  Inputs: notificationName, recipients (list, or a comma/semicolon separated string, of e-mail addresses and/or
  operator ids), subject, htmlBody, defaultFrequency (INSTANT|DAILY|WEEKLY|DISABLE), userCanChange (boolean),
  caseType, caseId.
  Per recipient (sequential multi-instance, local variables):
    operator id -> e-mail address (decision PegaOperatorEmail); e-mail address recipients are Pega "Email ID"
    recipients, for which Pega applies no user preference;
    preference (decision PegaNotificationPreference) -> effective frequency: a "global" row (Receive notifications
    off) always applies, a user row only when users may change this notification, otherwise the rule's default;
    INSTANT -> Email connector; DAILY / WEEKLY -> queued for the digest (message PegaNotificationQueued_<ACCOUNT>,
    published through the Orchestration Cluster REST API with the REST connector); DISABLE -> not sent;
    no e-mail address -> not sent.
  Output: deliveries = [{recipient, email, frequency, result}].

PegaNotificationDigest_<ACCOUNT> - one instance per (recipient e-mail, frequency), started by the first queued item
  (message start event: Zeebe starts no second instance for the same correlation key while one is active), collects
  later items (non-interrupting event subprocess), waits for the digest time, re-checks every item's preference
  (a later opt-out takes effect), sends one digest e-mail with the remaining items, and repeats while items arrived
  after the cut-off.
"""
import xml.etree.ElementTree as ET

from connector_map_common import NS, q

XSI = "http://www.w3.org/2001/XMLSchema-instance"
ET.register_namespace("xsi", XSI)
MESSAGE = "PegaNotificationQueued_%s"


class Proc:
    def __init__(self, pid, name, version, doc):
        self.pid = pid
        self.defs = ET.Element(q("bpmn", "definitions"), {
            "id": "Definitions_" + pid, "targetNamespace": "http://bpmn.io/schema/bpmn",
            "exporter": "pega-to-camunda notify_c8_9_map.py", "exporterVersion": "1.0",
            q("modeler", "executionPlatform"): "Camunda Cloud", q("modeler", "executionPlatformVersion"): version + ".0"})
        self.msgs = []
        self.proc = ET.SubElement(self.defs, q("bpmn", "process"), {"id": pid, "name": name, "isExecutable": "true"})
        ET.SubElement(self.proc, q("bpmn", "documentation")).text = doc
        self.shapes, self.edges, self.n = [], [], 0

    # elements -------------------------------------------------------------------------------------------------
    def _add(self, parent, tag, eid, name, pos, size):
        el = ET.SubElement(parent if parent is not None else self.proc, q("bpmn", tag), {"id": eid})
        if name:
            el.set("name", name)
        self.shapes.append((eid, pos, size, tag))
        return el

    @staticmethod
    def ext(el):
        x = el.find(q("bpmn", "extensionElements"))
        if x is None:
            x = ET.Element(q("bpmn", "extensionElements"))
            el.insert(0, x)
        return x

    def io(self, el, inputs=(), outputs=()):
        m = ET.SubElement(self.ext(el), q("zeebe", "ioMapping"))
        for t, s in inputs:
            ET.SubElement(m, q("zeebe", "input"), {"source": s, "target": t})
        for t, s in outputs:
            ET.SubElement(m, q("zeebe", "output"), {"source": s, "target": t})

    def event(self, kind, eid, name, pos, parent=None):
        return self._add(parent, kind, eid, name, pos, (36, 36))

    def script(self, eid, name, expr, result, pos, parent=None):
        el = self._add(parent, "scriptTask", eid, name, pos, (100, 80))
        ET.SubElement(self.ext(el), q("zeebe", "script"), {"expression": expr, "resultVariable": result})
        return el

    def rule(self, eid, name, decision, result, pos, inputs=(), parent=None):
        el = self._add(parent, "businessRuleTask", eid, name, pos, (100, 80))
        ET.SubElement(self.ext(el), q("zeebe", "calledDecision"), {"decisionId": decision, "resultVariable": result})
        if inputs:
            self.io(el, inputs)
        return el

    def gateway(self, eid, name, pos, parent=None):
        return self._add(parent, "exclusiveGateway", eid, name, pos, (50, 50))

    def task(self, element, pos, parent=None):
        (parent if parent is not None else self.proc).append(element)
        self.shapes.append((element.get("id"), pos, (100, 80), "serviceTask"))
        return element

    def subprocess(self, eid, name, pos, size, event=False):
        el = self._add(None, "subProcess", eid, name, pos, size)
        if event:
            el.set("triggeredByEvent", "true")
        return el

    def message(self, name, correlation=None):
        mid = "Message_" + name.replace("-", "_")
        if mid not in self.msgs:
            m = ET.Element(q("bpmn", "message"), {"id": mid, "name": name})
            if correlation:
                ET.SubElement(ET.SubElement(m, q("bpmn", "extensionElements")), q("zeebe", "subscription"),
                              {"correlationKey": correlation})
            self.defs.insert(list(self.defs).index(self.proc), m)
            self.msgs.append(mid)
        return mid

    def flow(self, a, b, cond=None, parent=None, default_of=None):
        self.n += 1
        fid = "Flow_%d" % self.n
        f = ET.SubElement(parent if parent is not None else self.proc, q("bpmn", "sequenceFlow"),
                          {"id": fid, "sourceRef": a, "targetRef": b})
        if cond:
            ce = ET.SubElement(f, q("bpmn", "conditionExpression"), {"{%s}type" % XSI: "bpmn:tFormalExpression"})
            ce.text = cond
        if default_of is not None:
            default_of.set("default", fid)
        self.edges.append((fid, a, b))
        return fid

    # output ---------------------------------------------------------------------------------------------------
    def xml(self):
        dia = ET.SubElement(self.defs, q("bpmndi", "BPMNDiagram"), {"id": "BPMNDiagram_1"})
        plane = ET.SubElement(dia, q("bpmndi", "BPMNPlane"), {"id": "BPMNPlane_1", "bpmnElement": self.pid})
        box = {}
        for eid, (x, y), (w, h), tag in self.shapes:
            attrs = {"id": eid + "_di", "bpmnElement": eid}
            if tag == "subProcess":
                attrs["isExpanded"] = "true"
            if tag == "exclusiveGateway":
                attrs["isMarkerVisible"] = "true"
            sh = ET.SubElement(plane, q("bpmndi", "BPMNShape"), attrs)
            ET.SubElement(sh, q("dc", "Bounds"), {"x": str(x), "y": str(y), "width": str(w), "height": str(h)})
            box[eid] = (x, y, w, h)
        for fid, a, b in self.edges:
            ax, ay, aw, ah = box[a]
            bx, by, bw, bh = box[b]
            e = ET.SubElement(plane, q("bpmndi", "BPMNEdge"), {"id": fid + "_di", "bpmnElement": fid})
            if bx > ax:
                pts = [(ax + aw, ay + ah // 2), (bx, by + bh // 2)]
                if ay + ah // 2 != by + bh // 2:
                    mx = ax + aw + 20
                    pts = [(ax + aw, ay + ah // 2), (mx, ay + ah // 2), (mx, by + bh // 2), (bx, by + bh // 2)]
            else:  # loop back: under both shapes
                low = max(ay + ah, by + bh) + 30
                pts = [(ax + aw // 2, ay + ah), (ax + aw // 2, low), (bx + bw // 2, low), (bx + bw // 2, by + bh)]
            for px, py in pts:
                ET.SubElement(e, q("di", "waypoint"), {"x": str(px), "y": str(py)})
        ET.indent(self.defs, space="  ")
        return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(self.defs, encoding="unicode") + "\n"


def multi_instance(el, collection, element, sequential=True, out_collection=None, out_element=None):
    lc = ET.SubElement(el, q("bpmn", "multiInstanceLoopCharacteristics"),
                       {"isSequential": "true" if sequential else "false"})
    attrs = {"inputCollection": collection, "inputElement": element}
    if out_collection:
        attrs.update({"outputCollection": out_collection, "outputElement": out_element})
    ET.SubElement(ET.SubElement(lc, q("bpmn", "extensionElements")), q("zeebe", "loopCharacteristics"), attrs)


# FEEL ---------------------------------------------------------------------------------------------------------
RECIPIENT_LIST = ('=(if recipients = null then [] else if recipients instance of string then '
                  '(for r in split(recipients, "[,;]") return trim(r)) else '
                  '(for r in recipients return trim(string(r))))[item != null and item != ""]')
EFFECTIVE = ('={email: if who.email != null then who.email else opEmail, frequency: '
             'if pref != null and pref.frequency != null and (pref.scope = "global" or userCanChange = true) '
             'then pref.frequency else upper case(defaultFrequency)}')


def _due_expr(schedule):
    """FEEL: next digest time after now() for digestFrequency, from {"DAILY": {time, zone}, "WEEKLY": {day, time,
    zone}}. A frequency without a schedule evaluates to null (the timer then raises an incident)."""
    def daily(s):
        t = 'time("%s@%s")' % (s["time"], s["zone"])
        return ('(min([date and time(date(now()) - duration("P1D"), %s), date and time(date(now()), %s), '
                'date and time(date(now()) + duration("P1D"), %s), date and time(date(now()) + duration("P2D"), %s)]'
                '[item > now()]))' % (t, t, t, t))

    def weekly(s):
        t = 'time("%s@%s")' % (s["time"], s["zone"])
        return ('(min((for k in 0..9 return date and time(date(now()) - duration("P1D") + duration("P" + string(k) '
                '+ "D"), %s))[item > now() and day of week(item) = "%s"]))' % (t, s["day"]))
    d = daily(schedule["DAILY"]) if schedule.get("DAILY") else "null"
    w = weekly(schedule["WEEKLY"]) if schedule.get("WEEKLY") else "null"
    return '=if digestFrequency = "WEEKLY" then %s else if digestFrequency = "DAILY" then %s else null' % (w, d)


def _digest_body(layout):
    """FEEL HTML body of a digest: header + one block per item + footer ({subject} / {body} placeholders)."""
    def lit(s):
        return '"%s"' % s.replace("\\", "\\\\").replace('"', '\\"')
    item = layout.get("item_html") or "<h3>{subject}</h3>{body}"
    parts, rest = [], item
    while rest:
        i = min([p for p in (rest.find("{subject}"), rest.find("{body}")) if p >= 0] or [-1])
        if i < 0:
            parts.append(lit(rest))
            break
        if i:
            parts.append(lit(rest[:i]))
        if rest.startswith("{subject}", i):
            parts.append('(if x.subject = null then "" else string(x.subject))')
            rest = rest[i + 9:]
        else:
            parts.append('(if x.htmlBody = null then "" else string(x.htmlBody))')
            rest = rest[i + 6:]
    return ('=%s + string join(for x in toSend return %s, "") + %s'
            % (lit(layout.get("header_html") or ""), " + ".join(parts) or '""', lit(layout.get("footer_html") or "")))


def _digest_subject(layouts):
    def lit(s):
        return '"%s"' % s.replace("\\", "\\\\").replace('"', '\\"')
    d, w = (layouts.get("DAILY") or {}).get("subject"), (layouts.get("WEEKLY") or {}).get("subject")
    return '=if digestFrequency = "WEEKLY" then %s else %s' % (lit(w) if w else "null", lit(d) if d else "null")


# processes ----------------------------------------------------------------------------------------------------
def send_process(account, email_task, publish_task, version):
    pid = "PegaSendNotification_" + account
    p = Proc(pid, "Pega notification delivery (%s)" % account, version,
             "Generated by notify_c8_9_map.py: Pega notification e-mail channel delivery (see notify_c8_9_bpmn.py).")
    p.event("startEvent", "Start_Send", "Notification requested", (152, 222))
    norm = p.script("Task_Recipients", "Recipient list", RECIPIENT_LIST, "recipientList", (240, 200))
    sub = p.subprocess("Sub_Recipient", "Deliver to each recipient", (400, 80), (1530, 400))
    p.io(sub, [(v, "=null") for v in ("who", "opEmail", "pref", "target", "result")])
    multi_instance(sub, "=recipientList", "recipient", True, "deliveries",
                   '={recipient: recipient, email: target.email, frequency: target.frequency, result: result}')
    p.event("endEvent", "End_Send", "Delivered", (1972, 222))
    p.flow("Start_Send", "Task_Recipients")
    p.flow("Task_Recipients", "Sub_Recipient")
    p.flow("Sub_Recipient", "End_Send")

    p.event("startEvent", "Start_R", None, (432, 222), sub)
    p.script("Task_Who", "Recipient type", '={operator: if contains(recipient, "@") then null else recipient, '
             'email: if contains(recipient, "@") then recipient else null}', "who", (500, 200), sub)
    g_op = p.gateway("Gw_IsOperator", "Operator id?", (640, 215), sub)
    p.rule("Rule_OperatorEmail", "Operator e-mail", "PegaOperatorEmail", "opEmail", (730, 110),
           [("operator", "=who.operator")], sub)
    g_join = p.gateway("Gw_Join1", None, (870, 215), sub)
    p.rule("Rule_Preference", "E-mail preference", "PegaNotificationPreference", "pref", (960, 200),
           [("operator", '=if who.operator = null then "" else who.operator')], sub)
    p.script("Task_Effective", "Effective frequency", EFFECTIVE, "target", (1100, 200), sub)
    g_d = p.gateway("Gw_Deliver", "Deliver?", (1240, 215), sub)
    p.task(email_task, (1330, 100), sub)
    p.task(publish_task, (1330, 200), sub)
    p.script("Task_Sent", "Sent", '="sent"', "result", (1470, 100), sub)
    p.script("Task_Queued", "Queued for digest", '="queued " + target.frequency', "result", (1470, 200), sub)
    p.script("Task_Off", "Not sent (preference)", '="not sent: " + string(target.frequency)', "result", (1470, 300), sub)
    p.script("Task_NoAddress", "Not sent (no address)", '="not sent: no e-mail address"', "result", (1330, 380), sub)
    g_end = p.gateway("Gw_Join2", None, (1620, 215), sub)
    p.event("endEvent", "End_R", None, (1712, 222), sub)
    p.flow("Start_R", "Task_Who", parent=sub)
    p.flow("Task_Who", "Gw_IsOperator", parent=sub)
    p.flow("Gw_IsOperator", "Rule_OperatorEmail", "=who.operator != null", sub)
    p.flow("Gw_IsOperator", "Gw_Join1", parent=sub, default_of=g_op)
    p.flow("Rule_OperatorEmail", "Gw_Join1", parent=sub)
    p.flow("Gw_Join1", "Rule_Preference", parent=sub)
    p.flow("Rule_Preference", "Task_Effective", parent=sub)
    p.flow("Task_Effective", "Gw_Deliver", parent=sub)
    p.flow("Gw_Deliver", "Task_NoAddress", "=target.email = null", sub)
    p.flow("Gw_Deliver", email_task.get("id"), '=target.email != null and target.frequency = "INSTANT"', sub)
    p.flow("Gw_Deliver", publish_task.get("id"),
           '=target.email != null and (target.frequency = "DAILY" or target.frequency = "WEEKLY")', sub)
    p.flow("Gw_Deliver", "Task_Off", parent=sub, default_of=g_d)
    p.flow(email_task.get("id"), "Task_Sent", parent=sub)
    p.flow(publish_task.get("id"), "Task_Queued", parent=sub)
    for t in ("Task_Sent", "Task_Queued", "Task_Off", "Task_NoAddress"):
        p.flow(t, "Gw_Join2", parent=sub)
    p.flow("Gw_Join2", "End_R", parent=sub)
    del g_join, g_end, norm
    return pid, p.xml()


def digest_process(account, digest_task, schedule, layouts, version):
    pid = "PegaNotificationDigest_" + account
    p = Proc(pid, "Pega notification digest (%s)" % account, version,
             "Generated by notify_c8_9_map.py: Pega daily / weekly e-mail digest (see notify_c8_9_bpmn.py).")
    mid = p.message(MESSAGE % account, "=digestKey")
    st = p.event("startEvent", "Start_Digest", "Item queued", (152, 222))
    ET.SubElement(st, q("bpmn", "messageEventDefinition"), {"id": "Def_Start", "messageRef": mid})
    p.script("Task_Init", "Start collecting", "=[queuedItem]", "items", (230, 200))
    p.script("Task_Due", "Next digest time", _due_expr(schedule), "digestDue", (370, 200))
    tm = p.event("intermediateCatchEvent", "Timer_Digest", "Digest time", (522, 222))
    tdef = ET.SubElement(tm, q("bpmn", "timerEventDefinition"), {"id": "Def_Timer"})
    ET.SubElement(tdef, q("bpmn", "timeDate"), {"{%s}type" % XSI: "bpmn:tFormalExpression"}).text = "=digestDue"
    p.script("Task_Batch", "Cut-off", "=items", "batch", (600, 200))
    rp = p.rule("Rule_Recheck", "Re-check preferences", "PegaNotificationPreference", "pref", (740, 200),
                [("pref", "=null"), ("operator", '=if digestOperator = null then "" else digestOperator'),
                 ("notificationName", "=entry.notificationName"), ("caseType", "=entry.caseType"),
                 ("caseId", "=entry.caseId")])
    multi_instance(rp, "=batch", "entry", True, "prefs", "=pref")
    keep = ('(if (if prefs[i] != null and prefs[i].frequency != null and (prefs[i].scope = "global" or '
            'batch[i].userCanChange = true) then prefs[i].frequency else upper case(batch[i].defaultFrequency)) '
            '= "DISABLE" then null else batch[i])')
    p.script("Task_Select", "Items to send", "=(for i in 1..count(batch) return %s)[item != null]" % keep,
             "toSend", (880, 200))
    g = p.gateway("Gw_Any", "Anything to send?", (1020, 215))
    p.task(digest_task, (1110, 100))
    g2 = p.gateway("Gw_AnyJoin", None, (1250, 215))
    p.script("Task_Rest", "Items after the cut-off",
             "=if count(items) > count(batch) then sublist(items, count(batch) + 1) else []", "items", (1340, 200))
    g3 = p.gateway("Gw_More", "More items?", (1480, 215))
    p.event("endEvent", "End_Digest", "Digest done", (1572, 222))
    p.flow("Start_Digest", "Task_Init")
    p.flow("Task_Init", "Task_Due")
    p.flow("Task_Due", "Timer_Digest")
    p.flow("Timer_Digest", "Task_Batch")
    p.flow("Task_Batch", "Rule_Recheck")
    p.flow("Rule_Recheck", "Task_Select")
    p.flow("Task_Select", "Gw_Any")
    p.flow("Gw_Any", digest_task.get("id"), "=count(toSend) > 0")
    p.flow("Gw_Any", "Gw_AnyJoin", default_of=g)
    p.flow(digest_task.get("id"), "Gw_AnyJoin")
    p.flow("Gw_AnyJoin", "Task_Rest")
    p.flow("Task_Rest", "Gw_More")
    p.flow("Gw_More", "Task_Due", "=count(items) > 0")
    p.flow("Gw_More", "End_Digest", default_of=g3)
    del g2
    ev = p.subprocess("Sub_Collect", "Collect later items", (230, 420), (420, 160), event=True)
    se = p.event("startEvent", "Start_Collect", "Item queued", (262, 482), ev)
    se.set("isInterrupting", "false")
    ET.SubElement(se, q("bpmn", "messageEventDefinition"), {"id": "Def_Collect", "messageRef": mid})
    p.script("Task_Append", "Add item", "=append(items, queuedItem)", "items", (350, 460), ev)
    p.event("endEvent", "End_Collect", None, (532, 482), ev)
    p.flow("Start_Collect", "Task_Append", parent=ev)
    p.flow("Task_Append", "End_Collect", parent=ev)
    return pid, p.xml()


def caller_process(nid, name, send_pid, inputs, version):
    """Deployable wrapper for one notification: start -> call activity -> end. The call activity is what a migrated
    flow uses in place of the Pega Send Notification step."""
    pid = "PegaNotify_" + nid
    p = Proc(pid, "Notify %s" % name, version, "Generated by notify_c8_9_map.py: replaces Pega notification %s." % name)
    p.event("startEvent", "Start_Notify", None, (152, 102))
    ca = p._add(None, "callActivity", "Call_" + nid, "Send notification %s" % name, (240, 80), (100, 80))
    ET.SubElement(p.ext(ca), q("zeebe", "calledElement"), {"processId": send_pid,
                                                             "propagateAllChildVariables": "false"})
    p.io(ca, inputs, [("notificationDeliveries", "=deliveries")])
    p.event("endEvent", "End_Notify", None, (402, 102))
    p.flow("Start_Notify", "Call_" + nid)
    p.flow("Call_" + nid, "End_Notify")
    return pid, p.xml(), ca


def digest_expressions(schedule, layouts):
    return {"due": _due_expr(schedule), "subject": _digest_subject(layouts), "body": _digest_body(
        layouts.get("ITEM") or {})}


__all__ = ["send_process", "digest_process", "caller_process", "digest_expressions", "MESSAGE", "NS"]
