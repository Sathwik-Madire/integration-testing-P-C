#!/usr/bin/env python3
"""
Convert the APPROVALS of a Pega flow (Rule-Obj-Flow) into Camunda BPMN, pinned to Camunda 7.24 and Camunda 8.9.

A Pega approval is a subprocess shape of a flow that calls the standard approval flow (pyImplementation = pxApproval,
pyRuleParamsStreamName = pzApprovalFlowWrapper) and carries its settings as named parameters. The script finds every such
shape deterministically and writes one reusable process per approval, Approval_<Flow>_<Shape>:

  Simple (single)             Start -> user task -> approved? -> (approved | rejected)
  Cascading, Authority Matrix Start -> business rule task (the approver list, a DMN) -> loop over the approvers, one user task
                              each, in order -> (approved | rejected)

The process ends with the variable approvalResult = "approved" or "rejected"; the calling process branches on it (a call
activity snippet and the routing of the Pega flow are in the report). A Camunda Form (.form) is written for the approval
screen. Only settings seen in a real export are generated; anything else stops with exit 1.

Usage
  python convert_approval.py FLOW.xml -o OUTDIR --export-dir EXTRACTED_FOLDER [options]
  python convert_approval.py --summary EXTRACTED_FOLDER        # every flow of an export: how many approvals, and the exit code

Options
  -o, --output DIR          output folder (required unless --summary)
  --export-dir DIR          folder written by extract_pega_rap.py (required: decision tables, SLA rules, other flows)
  --report FILE             also write the JSON report to FILE
  --ack LIST                acknowledged review groups, comma separated: groups, decision, form, sla, rejection, behaviour (or all)
  --history-ttl DAYS        Camunda 7.24 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion (default 7.24.0 / 8.9.0)
  --allow-review            write the files even if some items need manual review
  --summary DIR             classify every flow in DIR/other/Rule-Obj-Flow

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review)
  3  nothing to convert (no approval shape in the flow)
  1  error (an approval setting never seen in a real export, an approval-like shape, a missing rule, invalid output)
"""
import argparse
import glob
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape, quoteattr

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from pega_dmn_common import STRING_LIT_RE, ConversionError, as_list, blank, load_rule, make_id, translate_expression  # noqa: E402

# The ONLY difference between the Camunda 7.24 and Camunda 8.9 copies of this script is this line.
TARGET = 'camunda8'
VERSIONS = {'camunda8': '8.9.0', 'camunda7': '7.24.0'}
PLATFORM = {'camunda8': 'Camunda Cloud', 'camunda7': 'Camunda Platform'}
BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
ACK_GROUPS = ('groups', 'decision', 'form', 'sla', 'rejection', 'behaviour')
IMPLEMENTATION = 'pxApproval'
WRAPPER = 'pzApprovalFlowWrapper'


def _q(s):
    return quoteattr(str(s))


def text(v):
    return (v or '').strip() if isinstance(v, str) or v is None else ''


def unquote(v):
    v = text(v)
    return v[1:-1] if len(v) >= 2 and v[0] == '"' and v[-1] == '"' else v


def group_id(name):
    return re.sub(r'[^A-Za-z0-9_]', '_', name)


def to_juel(expr):
    """Pega expression -> JUEL: property references become execution.getVariable('P'); string literals are kept."""
    def prop(chunk):
        c = re.sub(r'\b(?:[Pp]aram|[Pp]rimary)\.', '.', chunk)
        return re.sub(r"(?<![\w)\]'\"])\.([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)", lambda m: "execution.getVariable('%s')%s" % (m.group(1), m.group(2)), c)
    out, pos = [], 0
    for m in STRING_LIT_RE.finditer(expr):
        out.append(prop(expr[pos:m.start()]))
        out.append(m.group(0))
        pos = m.end()
    out.append(prop(expr[pos:]))
    return ''.join(out).strip()


def iso_duration(days, hours, minutes, seconds):
    d, h, m, s = (int(x or 0) for x in (days, hours, minutes, seconds))
    if not (d or h or m or s):
        return None
    date = 'P%dD' % d if d else 'P'
    time = ('%dH' % h if h else '') + ('%dM' % m if m else '') + ('%dS' % s if s else '')
    return date + ('T' + time if time else '')


# --------------------------------------------------------------------------- export lookups
def find_decision_table(export_dir, name):
    for pat in ('decision_tables', os.path.join('other', 'Rule-Declare-DecisionTable')):
        for path in sorted(glob.glob(os.path.join(export_dir, pat, '*.xml'))):
            try:
                r = load_rule(path)
            except ConversionError:
                continue
            if text(r.get('pyRuleName')).lower() == name.lower():
                return r
    return None


def find_sla(export_dir, name):
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-ServiceLevel', '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if text(r.get('pyRuleName')).lower() == name.lower():
            return r
    return None


def find_key(v, key):
    """First non-empty string value stored under `key` anywhere inside a nested rule structure."""
    if isinstance(v, dict):
        if isinstance(v.get(key), str) and v[key].strip():
            return v[key].strip()
        for x in v.values():
            r = find_key(x, key)
            if r:
                return r
    elif isinstance(v, list):
        for x in v:
            r = find_key(x, key)
            if r:
                return r
    return ''


def flow_names_with_approvals(export_dir, own_key):
    out = {}
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-Flow', '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if r.get('pzInsKey') == own_key:
            continue
        shapes = (r.get('pyModelProcess') or {}).get('pyShapes') if isinstance(r.get('pyModelProcess'), dict) else None
        n = sum(1 for s in (shapes or {}).values() if isinstance(s, dict) and is_approval_shape(s))
        if n:
            out[text(r.get('pyRuleName')).lower()] = n
    return out


# --------------------------------------------------------------------------- detection and reading
def is_approval_shape(s):
    return text(s.get('pyImplementation')) == IMPLEMENTATION and text(s.get('pyRuleParamsStreamName')) == WRAPPER


def sla_info(sla, name, review):
    esc = sla.get('pyEscalations') if isinstance(sla.get('pyEscalations'), dict) else {}
    info = {'name': name}
    for k in ('Goal', 'Deadline', 'Late'):
        e = esc.get(k)
        if isinstance(e, dict):
            info[k.lower()] = {'iso': iso_duration(e.get('pyDays'), e.get('pyHours'), e.get('pyMinutes'), e.get('pySeconds')),
                               'businessDays': text(e.get('pyInBusinessDays')).lower() == 'true'}
    info['from'] = text(sla.get('pyCalculateTimesFrom'))
    return info


def read_approval(sid, s, flow_name, export_dir, review):
    p = {}
    holder = s.get('pzRuleParamsHolder') if isinstance(s.get('pzRuleParamsHolder'), dict) else {}
    call = s.get('pyCallParams') if isinstance(s.get('pyCallParams'), dict) else {}
    for k, v in holder.items():
        if isinstance(v, str) and not k.startswith(('px', 'pz')):
            p[k] = v.strip()
    for k, v in call.items():
        if isinstance(v, str) and not k.startswith(('px', 'pz')):
            p[k] = unquote(v)
    name = text(s.get('pyMOName')) or sid
    where = 'approval %r' % name
    kind = p.get('StepApprovalType') or p.get('pyStepApprovalType')
    if kind not in ('Simple', 'Cascading'):
        raise ConversionError('%s has StepApprovalType %r: only Simple and Cascading are known' % (where, kind))
    if (p.get('ApprovalAction') or p.get('pyPostApprovalActions')) != 'Continue':
        raise ConversionError('%s has the approval action %r: only Continue has been seen in a real export' % (where, p.get('ApprovalAction') or p.get('pyPostApprovalActions')))
    if (p.get('RejectionAction') or p.get('pyPostRejectionActions')) != 'UpdateStatus':
        raise ConversionError('%s has the rejection action %r: only UpdateStatus has been seen in a real export' % (where, p.get('RejectionAction') or p.get('pyPostRejectionActions')))
    section = p.get('pyApprovalSectionName') or p.get('pyApprovalSection')
    if not section:
        raise ConversionError('%s names no approval section (pyApprovalSectionName)' % where)
    a = {'shape': sid, 'name': name, 'type': kind, 'section': section, 'useCase': text(s.get('pyUseCaseName')),
         'processId': 'Approval_%s_%s' % (make_id(flow_name), make_id(name)), 'formId': make_id(section),
         'rejectionStatus': p.get('RejectionStatus', ''), 'rejectionMetaData': p.get('RejectionMetaData') or p.get('pyRejectStatus', ''),
         'approvalStatus': p.get('ApprovalStatus', ''), 'defaultOperator': p.get('pyOperatorToAssign', '')}
    if kind == 'Simple':
        at = p.get('ApproverType') or p.get('pyApproverType')
        if at != 'WorkBasket':
            raise ConversionError('%s has the approver type %r: only WorkBasket has been seen in a real export (Operator, manager types and the Reporting Structure are designed, not converted)' % (where, at))
        basket = p.get('OperatorID') or p.get('pyWorkBasketToAssign')
        if not basket:
            raise ConversionError('%s has no work basket (OperatorID / pyWorkBasketToAssign)' % where)
        a['workBasket'] = basket
        a['group'] = group_id(basket)
    else:
        at = p.get('ApprovalType') or p.get('pyApprovalType')
        if at != 'AuthorityMatrix':
            raise ConversionError('%s has the approval type %r: only AuthorityMatrix has been seen in a real export (the Reporting Structure is designed, not converted)' % (where, at))
        dt = p.get('DecisionTableName') or p.get('pyDecisionTable')
        if not dt:
            raise ConversionError('%s is an Authority Matrix approval without DecisionTableName' % where)
        if not export_dir or find_decision_table(export_dir, dt) is None:
            raise ConversionError('%s uses the decision table %r, which is not in the export folder: export it and convert it first' % (where, dt))
        a['decisionTable'] = dt
        a['decisionId'] = make_id(dt)
        a['listPage'] = p.get('ApproverListPage', '')
        a['nameProperty'] = p.get('ApproverNameProperty', '')
    # settings that are not converted
    if text(p.get('EmailApproval') or p.get('pyIsEmailApproval')).lower() == 'true':
        review.append('%s: email approval is on: not converted; configure an email connector and the correlation of the reply' % where)
    if text(p.get('PushNotificationIsEnabled')).lower() == 'true' or text(p.get('pyIsMobileApproval')).lower() == 'true':
        review.append('%s: push / mobile approval is on: not converted (no Camunda equivalent)' % where)
    sla_name = p.get('ApprovalSLA') or p.get('pySLA')
    sla_type = p.get('pySLAType', '')
    a['sla'] = None
    if sla_name and sla_type != 'Never':
        sla = find_sla(export_dir, sla_name) if export_dir else None
        if sla is None:
            review.append('%s: the SLA %s is not in the export: no due date is generated' % (where, sla_name))
        else:
            a['sla'] = sla_info(sla, sla_name, review)
            if any(v.get('businessDays') for v in a['sla'].values() if isinstance(v, dict)):
                review.append('%s: the SLA %s counts business days: Camunda has no business calendar, calendar time is used' % (where, sla_name))
    return a


def read_flow(rule, export_dir, review):
    cls = text(rule.get('pxObjClass'))
    if cls.lower() != 'rule-obj-flow':
        raise ConversionError('pxObjClass is %r, expected Rule-Obj-Flow' % cls)
    name = text(rule.get('pyRuleName'))
    if not name:
        raise ConversionError('the flow has no name')
    m = rule.get('pyModelProcess')
    shapes = {k: v for k, v in (m.get('pyShapes') or {}).items() if isinstance(v, dict)} if isinstance(m, dict) and isinstance(m.get('pyShapes'), dict) else {}
    conns = [c for c in (m.get('pyConnectors') or {}).values() if isinstance(c, dict)] if isinstance(m, dict) and isinstance(m.get('pyConnectors'), dict) else {}
    conns = conns or []
    approvals, calls, routing = [], [], []
    others = flow_names_with_approvals(export_dir, rule.get('pzInsKey')) if export_dir else {}
    for sid, s in shapes.items():
        cls_s = text(s.get('pxObjClass'))
        if not cls_s.startswith('Data-MO-Activity-SubProcess'):
            continue
        impl, stream = text(s.get('pyImplementation')), text(s.get('pyRuleParamsStreamName'))
        if is_approval_shape(s):
            approvals.append(read_approval(sid, s, name, export_dir, review))
        elif IMPLEMENTATION == impl or WRAPPER == stream or 'approval' in text(s.get('pyUseCaseName')).lower():
            raise ConversionError('the shape %r looks like an approval (implementation %r, parameter stream %r, use case %r) but is not a pxApproval / %s shape: not converted'
                                  % (text(s.get('pyMOName')) or sid, impl, stream, text(s.get('pyUseCaseName')), WRAPPER))
        elif impl and impl.lower() in others:
            calls.append({'shape': text(s.get('pyMOName')) or sid, 'flow': impl, 'approvals': others[impl.lower()]})
    if not approvals:
        return None
    by_id = {sid: text(s.get('pyMOName')) or sid for sid, s in shapes.items()}
    for c in conns:
        frm, to = text(c.get('pyFrom')), text(c.get('pyTo'))
        s_from = shapes.get(frm)
        if s_from is not None and text(s_from.get('pxObjClass')) == 'Data-MO-Gateway-Decision' and any(a['shape'] == to for a in approvals):
            expr = find_key(s_from, 'pyExpression')
            feel, probs = translate_expression(expr) if expr else ('', [])
            review.extend('routing %s: %s' % (by_id[frm], pr) for pr in probs)
            routing.append({'decision': by_id[frm], 'expression': expr, 'feel': '=' + feel if feel else '', 'juel': '${%s}' % to_juel(expr) if expr else '',
                            'whenName': text(c.get('pyMOName')), 'goesTo': by_id.get(to, to)})
    if any(text(s.get('pxObjClass')).startswith('Data-MO-Container-SplitJoin') for s in shapes.values()):
        for ap in approvals:
            ap['inSplitJoin'] = True
    return {'name': name, 'id': make_id(name), 'key': rule.get('pzInsKey') or name, 'approvals': approvals, 'calls': calls, 'routing': routing,
            'splitJoin': any(text(s.get('pxObjClass')).startswith('Data-MO-Container-SplitJoin') for s in shapes.values())}


# --------------------------------------------------------------------------- BPMN
SIZE = {'start': (36, 36), 'end': (36, 36), 'gateway': (50, 50), 'task': (110, 80), 'user': (110, 80), 'rule': (110, 80)}
TAG = {'start': 'startEvent', 'end': 'endEvent', 'gateway': 'exclusiveGateway', 'task': 'task', 'user': 'userTask', 'rule': 'businessRuleTask'}


def emit_bpmn(nodes, flows, proc_id, proc_name, ttl, platform_version):
    c7 = TARGET == 'camunda7'
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
         'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
         'xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" '
         'modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"', proc_id,
            _q(PLATFORM[TARGET]), _q(platform_version or VERSIONS[TARGET])),
         '  <bpmn:process id=%s name=%s isExecutable="true"%s>' % (_q(proc_id), _q(proc_name), ' camunda:historyTimeToLive=%s' % _q(ttl) if c7 and ttl else '')]
    for nid, n in nodes.items():
        inc = ''.join('<bpmn:incoming>%s</bpmn:incoming>' % f['id'] for f in flows if f['dst'] == nid)
        out = ''.join('<bpmn:outgoing>%s</bpmn:outgoing>' % f['id'] for f in flows if f['src'] == nid)
        dflt = next((f['id'] for f in flows if f['src'] == nid and f.get('default')), None)
        attrs = n.get('attrs', '') + (' default=%s' % _q(dflt) if dflt and n['kind'] == 'gateway' else '')
        L.append('    <bpmn:%s id=%s name=%s%s>' % (TAG[n['kind']], _q(nid), _q(n['name']), attrs))
        if n.get('doc'):
            L.append('      <bpmn:documentation>%s</bpmn:documentation>' % escape(n['doc']))
        if n.get('ext'):
            L.append('      <bpmn:extensionElements>%s</bpmn:extensionElements>' % n['ext'])
        L.append('      %s%s' % (inc, out))
        L.append('    </bpmn:%s>' % TAG[n['kind']])
    for f in flows:
        nm = ' name=%s' % _q(f['name']) if f.get('name') else ''
        if f.get('cond'):
            L.append('    <bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">%s'
                     '</bpmn:conditionExpression></bpmn:sequenceFlow>' % (_q(f['id']), _q(f['src']), _q(f['dst']), nm, escape(f['cond'])))
        else:
            L.append('    <bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s/>' % (_q(f['id']), _q(f['src']), _q(f['dst']), nm))
    L.append('  </bpmn:process>')
    L.append('  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement=%s>' % _q(proc_id))
    for nid, n in nodes.items():
        w, h = SIZE[n['kind']]
        L.append('    <bpmndi:BPMNShape id="%s_di" bpmnElement=%s%s><dc:Bounds x="%d" y="%d" width="%d" height="%d"/></bpmndi:BPMNShape>'
                 % (nid, _q(nid), ' isMarkerVisible="true"' if n['kind'] == 'gateway' else '', n['cx'] - w // 2, n['cy'] - h // 2, w, h))
    for f in flows:
        s, d = nodes[f['src']], nodes[f['dst']]
        sw, sh = SIZE[s['kind']]
        dw, dh = SIZE[d['kind']]
        if f.get('route') == 'under':
            lane = f['lane']
            pts = [(s['cx'], s['cy'] + sh // 2), (s['cx'], lane), (d['cx'], lane), (d['cx'], d['cy'] + dh // 2)]
        elif s['cy'] == d['cy']:
            pts = [(s['cx'] + sw // 2, s['cy']), (d['cx'] - dw // 2, d['cy'])]
        else:
            mx = (s['cx'] + sw // 2 + d['cx'] - dw // 2) // 2
            pts = [(s['cx'] + sw // 2, s['cy']), (mx, s['cy']), (mx, d['cy']), (d['cx'] - dw // 2, d['cy'])]
        L.append('    <bpmndi:BPMNEdge id="%s_di" bpmnElement=%s>%s</bpmndi:BPMNEdge>' % (f['id'], _q(f['id']), ''.join('<di:waypoint x="%d" y="%d"/>' % p for p in pts)))
    L.append('  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>')
    L.append('</bpmn:definitions>')
    return '\n'.join(L) + '\n'


def validate_bpmn(path):
    problems = []
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as e:
        return ['not well-formed XML: %s' % e]
    ids = {}
    for el in root.iter():
        i = el.get('id')
        if i:
            if i in ids:
                problems.append('duplicate id %r' % i)
            ids[i] = el
    B = '{%s}' % BPMN_NS
    proc = root.find(B + 'process')
    flows = {f.get('id'): f for f in proc.findall(B + 'sequenceFlow')}
    for f in flows.values():
        for a in ('sourceRef', 'targetRef'):
            if f.get(a) not in ids:
                problems.append('flow %s: %s does not resolve' % (f.get('id'), a))
    for n in proc:
        if not n.get('id') or n.tag in (B + 'sequenceFlow', B + 'documentation'):
            continue
        has_in = any(f.get('targetRef') == n.get('id') for f in flows.values())
        has_out = any(f.get('sourceRef') == n.get('id') for f in flows.values())
        if not n.tag.endswith('startEvent') and not has_in:
            problems.append('%s has no incoming flow' % n.get('id'))
        if not n.tag.endswith('endEvent') and not has_out:
            problems.append('%s has no outgoing flow' % n.get('id'))
        if n.tag == B + 'exclusiveGateway':
            d = n.get('default')
            if d not in flows:
                problems.append('gateway %s has no default flow' % n.get('id'))
            for o in [o.text for o in n.findall(B + 'outgoing')]:
                if o != d and flows[o].find(B + 'conditionExpression') is None:
                    problems.append('gateway %s: unconditional non-default flow %s' % (n.get('id'), o))
    di = '{http://www.omg.org/spec/BPMN/20100524/DI}'
    shapes = {e.get('bpmnElement') for e in root.iter(di + 'BPMNShape')}
    for n in proc:
        if n.get('id') and n.tag != B + 'sequenceFlow' and n.get('id') not in shapes:
            problems.append('%s has no diagram shape' % n.get('id'))
    return problems


# --- element builders (the only place where Camunda 7.24 and Camunda 8.9 differ)
def set_vars(pairs):
    """pairs: [(variable, FEEL source, JUEL source)] -> extension elements of a plain task."""
    if TARGET == 'camunda8':
        return '<zeebe:ioMapping>%s</zeebe:ioMapping>' % ''.join('<zeebe:output source=%s target=%s/>' % (_q('=' + f), _q(v)) for v, f, j in pairs)
    return '<camunda:inputOutput>%s</camunda:inputOutput>' % ''.join('<camunda:outputParameter name=%s>%s</camunda:outputParameter>' % (_q(v), escape('${%s}' % j)) for v, f, j in pairs)


def user_task(a, assignee=None, sla=True):
    """-> (attrs, ext) of a user task. assignee: None = the work basket group; else (FEEL, JUEL) for a dynamic assignee."""
    if TARGET == 'camunda8':
        ext = '<zeebe:userTask />'
        if assignee and assignee[0] is None:
            ext += '<zeebe:assignmentDefinition assignee=%s />' % _q(assignee[1])
        elif assignee:
            ext += '<zeebe:assignmentDefinition assignee=%s />' % _q('=' + assignee[0])
        else:
            ext += '<zeebe:assignmentDefinition candidateGroups=%s />' % _q(a['group'])
        if sla and a.get('sla'):
            due = (a['sla'].get('deadline') or {}).get('iso')
            fol = (a['sla'].get('goal') or {}).get('iso')
            if due or fol:
                ext += '<zeebe:taskSchedule%s%s />' % (' dueDate=%s' % _q('= now() + duration("%s")' % due) if due else '',
                                                       ' followUpDate=%s' % _q('= now() + duration("%s")' % fol) if fol else '')
        ext += '<zeebe:formDefinition formId=%s bindingType="deployment" />' % _q(a['formId'])
        return '', ext
    if assignee and assignee[0] is None:
        attrs = ' camunda:assignee=%s' % _q(assignee[1])
    elif assignee:
        attrs = ' camunda:assignee=%s' % _q('${%s}' % assignee[1])
    else:
        attrs = ' camunda:candidateGroups=%s' % _q(a['group'])
    attrs += ' camunda:formRef=%s camunda:formRefBinding="deployment"' % _q(a['formId'])
    return attrs, ''


def outcome_cond():
    return '= approvalOutcome = "approve"' if TARGET == 'camunda8' else "${approvalOutcome == 'approve'}"


def build_process(a, ttl, pv):
    c7 = TARGET == 'camunda7'
    nodes, flows = {}, []

    def node(nid, kind, name, cx, cy, **kw):
        nodes[nid] = dict(kind=kind, name=name, cx=cx, cy=cy, **kw)

    def flow(src, dst, **kw):
        flows.append(dict(id='Flow_%d' % (len(flows) + 1), src=src, dst=dst, **kw))
    result_ok = [('approvalResult', '"approved"', "'approved'")]
    if a['approvalStatus']:
        result_ok.append(('approvalStatus', '"%s"' % a['approvalStatus'], "'%s'" % a['approvalStatus']))
    result_no = [('approvalResult', '"rejected"', "'rejected'"), ('rejectionStatus', '"%s"' % a['rejectionStatus'], "'%s'" % a['rejectionStatus']),
                 ('rejectionMetaData', '"%s"' % a['rejectionMetaData'], "'%s'" % a['rejectionMetaData'])]
    ok_doc = 'Pega ApprovalAction = Continue: the flow goes on. The caller reads approvalResult = "approved".'
    no_doc = ('Pega RejectionAction = UpdateStatus. The values of the Pega parameters RejectionStatus (%r) and RejectionMetaData (%r) are kept in the variables rejectionStatus and '
              'rejectionMetaData; the caller reads approvalResult = "rejected" and sets the work status (the Pega property they map to is not stored in the flow).'
              % (a['rejectionStatus'], a['rejectionMetaData']))
    if a['type'] == 'Simple':
        node('Start', 'start', 'Approval %s requested' % a['name'], 80, 200)
        attrs, ext = user_task(a)
        node('Approval', 'user', a['name'], 240, 200, attrs=attrs, ext=ext,
             doc='Pega approval %s (Simple). Assigned to the work basket %s, as the group %s. The approver completes the form %s with approvalOutcome = approve or reject.'
                 % (a['name'], a['workBasket'], a['group'], a['formId']))
        node('Gateway_Approved', 'gateway', 'Approved?', 400, 200)
        node('Task_Approved', 'task', 'Set approved', 560, 200, ext=set_vars(result_ok), doc=ok_doc)
        node('End_Approved', 'end', 'Approved', 720, 200)
        node('Task_Rejected', 'task', 'Set rejected', 560, 330, ext=set_vars(result_no), doc=no_doc)
        node('End_Rejected', 'end', 'Rejected', 720, 330)
        flow('Start', 'Approval')
        flow('Approval', 'Gateway_Approved')
        flow('Gateway_Approved', 'Task_Approved', name='approve', cond=outcome_cond())
        flow('Gateway_Approved', 'Task_Rejected', name='reject', default=True)
        flow('Task_Approved', 'End_Approved')
        flow('Task_Rejected', 'End_Rejected')
        return emit_bpmn(nodes, flows, a['processId'], 'Approval %s' % a['name'], ttl, pv)
    # cascading, authority matrix
    node('Start', 'start', 'Approval %s requested' % a['name'], 80, 200)
    if c7:
        rattrs = ' camunda:decisionRef=%s camunda:mapDecisionResult="collectEntries" camunda:resultVariable="approverList"' % _q(a['decisionId'])
        rext = ''
    else:
        rattrs = ''
        rext = '<zeebe:calledDecision decisionId=%s resultVariable="approverList" />' % _q(a['decisionId'])
    node('Task_Approvers', 'rule', 'Approver list: %s' % a['decisionTable'], 220, 200, attrs=rattrs, ext=rext,
         doc='Pega authority matrix %s (a decision table evaluated with all rows). The converted decision %s returns the approvers in rule order into approverList. '
             'Check the result shape on your engine (a list of names is expected).' % (a['decisionTable'], a['decisionId']))
    node('Task_Init', 'task', 'First level', 360, 200, ext=set_vars([('level', '0', '0')]), doc='level is the index of the current approver.')
    count = ('count(approverList) = 0', 'approverList.size() == 0')
    more = ('level < count(approverList)', 'level < approverList.size()')
    node('Gateway_Any', 'gateway', 'Any approver?', 500, 200)
    node('Gateway_More', 'gateway', 'More approvers?', 650, 200)
    attrs, ext = user_task(a, assignee=('approverList[level + 1]', 'approverList.get(level)'))
    node('Approval', 'user', '%s: approver at level' % a['name'], 800, 200, attrs=attrs, ext=ext,
         doc='Pega Cascading approval. The approver at index level of approverList (FEEL lists start at 1, Java lists at 0). Completes the form %s with approvalOutcome.' % a['formId'])
    node('Gateway_Outcome', 'gateway', 'Approved?', 950, 200)
    node('Task_Next', 'task', 'Next level', 1100, 200, ext=set_vars([('level', 'level + 1', 'level + 1')]))
    node('Task_Approved', 'task', 'Set approved', 820, 360, ext=set_vars(result_ok), doc=ok_doc)
    node('End_Approved', 'end', 'Approved', 980, 360)
    node('Task_Rejected', 'task', 'Set rejected', 820, 480, ext=set_vars(result_no), doc=no_doc)
    node('End_Rejected', 'end', 'Rejected', 980, 480)
    flow('Start', 'Task_Approvers')
    flow('Task_Approvers', 'Task_Init')
    flow('Task_Init', 'Gateway_Any')
    default_op = a['defaultOperator']
    flow('Gateway_Any', 'Gateway_More', name='approvers', default=True)
    if default_op:
        dattrs, dext = user_task(a, assignee=(None, default_op), sla=False)
        node('Approval_Default', 'user', '%s: default operator' % a['name'], 500, 360, attrs=dattrs, ext=dext,
             doc='The approver list is empty: the Pega default operator %s decides (assumed; confirm in Pega).' % default_op)
        node('Gateway_DefaultOutcome', 'gateway', 'Approved?', 660, 360)
        flow('Gateway_Any', 'Approval_Default', name='none', cond='= ' + count[0] if not c7 else '${%s}' % count[1])
        flow('Approval_Default', 'Gateway_DefaultOutcome')
        flow('Gateway_DefaultOutcome', 'Task_Approved', name='approve', cond=outcome_cond())
        flow('Gateway_DefaultOutcome', 'Task_Rejected', name='reject', default=True)
    else:
        flow('Gateway_Any', 'Task_Rejected', name='none: rejected', cond='= ' + count[0] if not c7 else '${%s}' % count[1])
    flow('Gateway_More', 'Approval', name='more', cond='= ' + more[0] if not c7 else '${%s}' % more[1])
    flow('Gateway_More', 'Task_Approved', name='done', default=True)
    flow('Approval', 'Gateway_Outcome')
    flow('Gateway_Outcome', 'Task_Next', name='approve', cond=outcome_cond())
    flow('Gateway_Outcome', 'Task_Rejected', name='reject', default=True)
    flow('Task_Next', 'Gateway_More', route='under', lane=300)
    flow('Task_Approved', 'End_Approved')
    flow('Task_Rejected', 'End_Rejected')
    return emit_bpmn(nodes, flows, a['processId'], 'Approval %s' % a['name'], ttl, pv)


def build_form(a, pv):
    """A minimal Camunda Form: the outcome and a comment. schemaVersion 16 is an assumption (see the notes)."""
    form = {'components': [{'text': '# %s' % a['name'], 'type': 'text', 'id': 'Field_Title'},
                           {'label': 'Decision', 'type': 'radio', 'id': 'Field_Outcome', 'key': 'approvalOutcome',
                            'values': [{'label': 'Approve', 'value': 'approve'}, {'label': 'Reject', 'value': 'reject'}], 'validate': {'required': True}},
                           {'label': 'Comment', 'type': 'textarea', 'id': 'Field_Comment', 'key': 'approvalComment'}],
            'type': 'default', 'id': a['formId'], 'executionPlatform': PLATFORM[TARGET], 'executionPlatformVersion': pv or VERSIONS[TARGET], 'schemaVersion': 16}
    return json.dumps(form, indent=2) + '\n'


def call_snippet(a):
    if TARGET == 'camunda8':
        return ('<bpmn:callActivity id="Call_%s" name="%s"><bpmn:extensionElements><zeebe:calledElement processId="%s" propagateAllChildVariables="true" />'
                '</bpmn:extensionElements></bpmn:callActivity>' % (make_id(a['name']), escape(a['name']), a['processId']))
    return ('<bpmn:callActivity id="Call_%s" name="%s" calledElement="%s" camunda:calledElementBinding="latest"><bpmn:extensionElements>'
            '<camunda:in variables="all" /><camunda:out variables="all" /></bpmn:extensionElements></bpmn:callActivity>' % (make_id(a['name']), escape(a['name']), a['processId']))


# --------------------------------------------------------------------------- driver
def convert(rule, export_dir):
    review = []
    res = read_flow(rule, export_dir, review)
    return res, review


def summary(folder):
    rows, n_ap = [], {'Simple': 0, 'Cascading': 0}
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-Flow', '*.xml'))):
        try:
            res, review = convert(load_rule(path), folder)
            if res is None:
                code, why, na = 3, [], 0
            else:
                for a in res['approvals']:
                    n_ap[a['type']] += 1
                    build_process(a, None, None)
                code, why, na = 2, review, len(res['approvals'])
        except ConversionError as e:
            code, why, na = 1, [str(e)], 0
        rows.append({'file': os.path.basename(path)[:110], 'approvals': na, 'exit': code, 'why': why})
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    return {'folder': folder, 'flows': len(rows), 'flowsWithApprovals': cnt[0] + cnt[2], 'singleApprovals': n_ap['Simple'], 'cascadingApprovals': n_ap['Cascading'],
            'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1], 'rules': rows,
            'note': 'every approval needs review at least for the groups and the behaviour not confirmed in Pega; flows without an approval give exit 3'}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--ack', default='')
    ap.add_argument('--platform-version')
    if TARGET == 'camunda7':
        ap.add_argument('--history-ttl', default='180', help='days; "none" omits the attribute')
    ap.add_argument('--allow-review', action='store_true')
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if args.summary:
        print(json.dumps(summary(args.summary), indent=1, ensure_ascii=False))
        return 0
    if not args.rule_xml or not args.output:
        ap.error('FLOW.xml and -o OUTDIR are required (or use --summary FOLDER)')
    ack = set(ACK_GROUPS) if args.ack.strip().lower() == 'all' else {x.strip().lower() for x in args.ack.split(',') if x.strip()}
    bad = ack - set(ACK_GROUPS)
    if bad:
        ap.error('--ack: unknown group(s) %s (use %s or all)' % (', '.join(sorted(bad)), ', '.join(ACK_GROUPS)))
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else getattr(args, 'history_ttl', None)
    report = {'input': args.rule_xml, 'target': TARGET, 'camundaVersion': args.platform_version or VERSIONS[TARGET], 'status': None, 'files': {}, 'review': [], 'notes': []}
    review, notes = report['review'], report['notes']

    def finish(code):
        report['exit'] = code
        t = json.dumps(report, indent=1, ensure_ascii=False)
        print(t)
        if args.report:
            with open(args.report, 'w', encoding='utf-8') as f:
                f.write(t + '\n')
        return code

    try:
        rule = load_rule(args.rule_xml)
        if text(rule.get('pxObjClass')).lower() != 'rule-obj-flow':
            raise ConversionError('pxObjClass is %r, expected Rule-Obj-Flow' % text(rule.get('pxObjClass')))
        if not args.export_dir:
            raise ConversionError('--export-dir is required: decision tables, SLA rules and the other flows are read from the export folder')
        res = read_flow(rule, args.export_dir, review)
        if res is None:
            report.update(status='empty', flowCalls=[])
            return finish(3)
        files = {}
        for a in res['approvals']:
            files[a['processId'] + '.bpmn'] = build_process(a, ttl, args.platform_version)
            files[a['formId'] + '.form'] = build_form(a, args.platform_version)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    report.update(flow=res['name'], flowCalls=res['calls'], routing=res['routing'], splitJoin=res['splitJoin'],
                  approvals=[{k: v for k, v in a.items() if k != 'sla'} | {'sla': a['sla'], 'callActivity': call_snippet(a)} for a in res['approvals']])
    pend = []
    if 'groups' not in ack:
        if any(a.get('group') for a in res['approvals']):
            pend.append('the work baskets become candidate groups (%s): create them with their members%s (AP-R1%s)'
                        % (', '.join(sorted({a['group'] for a in res['approvals'] if a.get('group')})), ' and, on Camunda 8.9, the authorizations that make the tasks visible in Tasklist' if TARGET == 'camunda8' else '',
                           ' / AP-R10' if TARGET == 'camunda8' else ''))
        if any(a['defaultOperator'] for a in res['approvals']):
            pend.append('the default operator %s is used as an assignee: the user must exist (AP-R8)' % ', '.join(sorted({a['defaultOperator'] for a in res['approvals'] if a['defaultOperator']})))
    if 'decision' not in ack:
        for a in res['approvals']:
            if a['type'] == 'Cascading':
                pend.append('the authority matrix %s must be converted with the decision-table skill and keep the decision id %s; it is a RULE ORDER decision: '
                            'check that the result of the business rule task is a list of approver names%s (AP-R3)'
                            % (a['decisionTable'], a['decisionId'], '' if TARGET == 'camunda7' else ' (the Camunda 8.9 documentation does not state the result shape of a single-output RULE ORDER decision)'))
    if 'form' not in ack:
        pend.append('the approval form is a minimal generated Camunda Form (decision + comment): build the real form from the Pega section(s) %s (AP-R4)'
                    % ', '.join(sorted({a['section'] for a in res['approvals']})))
    if 'sla' not in ack:
        for a in res['approvals']:
            if a['sla']:
                if TARGET == 'camunda8':
                    pend.append('SLA %s of %s: the deadline (%s) became the due date and the goal (%s) the follow-up date; the escalations (urgency changes, the Late repeat) are not converted (AP-R5)'
                                % (a['sla']['name'], a['name'], (a['sla'].get('deadline') or {}).get('iso'), (a['sla'].get('goal') or {}).get('iso')))
                else:
                    pend.append('SLA %s of %s: not generated on Camunda 7.24 (the due date needs a Date or ISO 8601 value in a variable): set camunda:dueDate yourself; deadline %s, goal %s; '
                                'the escalations are not converted (AP-R5)' % (a['sla']['name'], a['name'], (a['sla'].get('deadline') or {}).get('iso'), (a['sla'].get('goal') or {}).get('iso')))
    if 'rejection' not in ack:
        pend.append('rejection: the Pega parameters RejectionStatus / RejectionMetaData are kept in the variables rejectionStatus / rejectionMetaData and the process ends with approvalResult = "rejected"; '
                    'the caller must set the work status and route to the alternate stage (the Pega property they map to is not stored in the flow) (AP-R7)')
    if 'behaviour' not in ack:
        pend.append('the behaviour of the Pega approval flow (pzApprovalFlowWrapper) is not in the export: confirm with the test cases of the design document (list evaluated once, skipping, '
                    'rejection at a middle level, status values) (AP-R9)')
        for a in res['approvals']:
            if a['type'] == 'Cascading':
                pend.append('empty approver list of %s: %s (AP-R12)' % (a['name'], 'the default operator %s decides (assumed)' % a['defaultOperator'] if a['defaultOperator'] else
                                                                       'no default operator is stored, so the process fails closed and ends rejected (assumed)'))
    review[:] = review + pend
    notes.append('deterministic: the same flow always gives the same files; approvals are found by pyImplementation = pxApproval and pyRuleParamsStreamName = pzApprovalFlowWrapper')
    notes.append('each approval is a reusable process; the calling process starts it with a call activity (report: approvals[].callActivity) and branches on approvalResult; '
                 'the Pega routing decisions in front of the approvals are in the report (routing)')
    for c in res['calls']:
        notes.append('the shape %s of this flow calls the flow %s, which contains %d approval(s): convert that flow too' % (c['shape'], c['flow'], c['approvals']))
    if res['splitJoin']:
        notes.append('the flow has a Split Join: approvals inside it run in parallel (a parallel gateway split and join around the call activities)')
    notes.append('Camunda %s: %s' % (VERSIONS[TARGET], 'user tasks are Camunda user tasks (zeebe:userTask), groups by ID, FEEL lists are 1-based' if TARGET == 'camunda8' else
                                      'user tasks use camunda:candidateGroups and camunda:formRef, the approver list uses mapDecisionResult collectEntries, Java lists are 0-based'))
    notes.append('the .form files use schemaVersion 16 (assumed: the supported schema version was not verified for %s); open them in the Modeler and save' % VERSIONS[TARGET])
    if TARGET == 'camunda7' and ttl is None:
        notes.append('no historyTimeToLive written: deployment is rejected on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    problems = []
    for fn, content in files.items():
        path = os.path.join(args.output, fn)
        with open(path, 'w', encoding='utf-8', newline='\n') as f:
            f.write(content)
        report['files'][fn] = path
        if fn.endswith('.bpmn'):
            problems += validate_bpmn(path)
    if problems:
        report.update(status='error', error='generated files failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
