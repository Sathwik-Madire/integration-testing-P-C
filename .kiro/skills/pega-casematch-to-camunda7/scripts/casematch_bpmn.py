#!/usr/bin/env python3
"""
BPMN generator for a converted Pega Case Match (duplicate search).

The process it writes is a reusable fragment:
    start -> find candidate cases -> any candidates? -> [evaluate DMN per candidate -> any duplicates?]
          -> review potential duplicates (user task) -> resolution? -> Resolved-Duplicate | continue

How the candidate search is implemented depends on the target:
  camunda8 : SQL (JDBC) outbound connector task   io.camunda:connector-jdbc:1   (official connector)
  camunda7 : external task worker (topic)         Camunda 7 has no official database connector

Shared by both skills; the target is passed in by convert_casematch.py.
"""
import json
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape, quoteattr

BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
NS = {'bpmn': BPMN_NS}
PLATFORM = {'camunda8': ('Camunda Cloud', '8.6.0'), 'camunda7': ('Camunda Platform', '7.20.0')}
SIZE = {'start': (36, 36), 'end': (36, 36), 'task': (110, 80), 'gateway': (50, 50)}


def _q(s):
    return quoteattr(str(s))


def build_bpmn(target, proc_id, proc_name, query, has_dmn, decision_id, platform_version=None, history_ttl=None,
               database='POSTGRESQL', connection_secret='CASEMATCH_DB_URI', decision_outputs=('isDuplicate',)):
    """query: {'sql', 'params': {name: feel_expression}, 'caseType', 'table', 'filters', 'logic'}
    decision_outputs: output names of the CaseMatch decision. On Camunda 8 a single-output decision returns the
    bare value (`match` is true/false); with two outputs it returns an object (`match.isDuplicate`, `match.score`)."""
    c7 = target == 'camunda7'
    plat, plat_v = PLATFORM[target]
    topic = 'find-duplicate-candidates-' + proc_id
    nodes, flows = [], []

    def node(i, kind, name, role=None):
        nodes.append({'id': i, 'kind': kind, 'name': name, 'role': role})

    def flow(i, s, d, name=None, cond=None, default=False):
        flows.append({'id': i, 'src': s, 'dst': d, 'name': name, 'cond': cond, 'default': default})

    node('StartEvent_1', 'start', 'New case created')
    node('Task_Find', 'task', 'Find candidate cases', 'find')
    node('Gateway_Candidates', 'gateway', 'Any candidates?')
    if has_dmn:
        node('Task_Evaluate', 'task', 'Evaluate duplicate match', 'eval')
        node('Gateway_Duplicates', 'gateway', 'Any duplicates?')
    node('Task_Review', 'task', 'Review potential duplicates', 'review')
    node('Gateway_Resolution', 'gateway', 'Resolved as duplicate?')
    node('End_Duplicate', 'end', 'Resolved-Duplicate')
    node('End_Continue', 'end', 'Not a duplicate: continue')

    cond_cand = '${candidates != null && candidates.size() > 0}' if c7 else '=count(candidates) > 0'
    cond_dup = '${matches != null && matches.size() > 0}' if c7 else '=count(matches[isDuplicate = true]) > 0'
    cond_res = "${resolution == 'duplicate'}" if c7 else '=resolution = "duplicate"'
    flow('Flow_1', 'StartEvent_1', 'Task_Find')
    flow('Flow_2', 'Task_Find', 'Gateway_Candidates')
    if has_dmn:
        flow('Flow_3', 'Gateway_Candidates', 'Task_Evaluate', 'yes', cond_cand)
        flow('Flow_4', 'Gateway_Candidates', 'End_Continue', 'no', default=True)
        flow('Flow_5', 'Task_Evaluate', 'Gateway_Duplicates')
        flow('Flow_6', 'Gateway_Duplicates', 'Task_Review', 'yes', cond_dup)
        flow('Flow_7', 'Gateway_Duplicates', 'End_Continue', 'no', default=True)
    else:
        flow('Flow_3', 'Gateway_Candidates', 'Task_Review', 'yes', cond_cand)
        flow('Flow_4', 'Gateway_Candidates', 'End_Continue', 'no', default=True)
    flow('Flow_8', 'Task_Review', 'Gateway_Resolution')
    flow('Flow_9', 'Gateway_Resolution', 'End_Duplicate', 'duplicate', cond_res)
    flow('Flow_10', 'Gateway_Resolution', 'End_Continue', 'not a duplicate', default=True)

    dup_expr = '${matches}' if c7 and has_dmn else '${candidates}' if c7 else \
        '=matches[isDuplicate = true]' if has_dmn else '=candidates'
    qjson = json.dumps(query, ensure_ascii=False)

    # ---- layout: main row on one line, shared "continue" end below the last column
    main = [n for n in nodes if n['id'] != 'End_Continue']
    cy, step = 200, 170
    for k, n in enumerate(main):
        n['cx'], n['cy'] = 80 + step * k, cy
    ec = next(n for n in nodes if n['id'] == 'End_Continue')
    ec['cx'], ec['cy'] = main[-1]['cx'], cy + 170
    by_id = {n['id']: n for n in nodes}
    for n in nodes:
        n['w'], n['h'] = SIZE[n['kind']]

    def ext(role):
        if role == 'find':
            if c7:
                return (' camunda:type="external" camunda:topic=%s' % _q(topic),
                        '<camunda:inputOutput><camunda:inputParameter name="candidateQuery">%s</camunda:inputParameter>'
                        '</camunda:inputOutput>' % escape(qjson), '',
                        'Camunda 7 has no official database connector. Implement an external task worker for the topic '
                        '"%s": run the SQL from candidateQuery.sql, binding each parameter from the process variable '
                        '`current`, and complete the task with a variable `candidates` (a list of case objects). '
                        'Alternatives: a JavaDelegate, or the HTTP connector calling a query endpoint.' % topic)
            params = '={%s}' % ', '.join('%s: %s' % (k, v) for k, v in query['params'].items())
            ins = [('database', database), ('connection.authType', 'uri'),
                   ('connection.uri', '{{secrets.%s}}' % connection_secret), ('data.query', query['sql']),
                   ('data.variables', params), ('data.returnResults', '=true')]
            return (' ', '<zeebe:taskDefinition type="io.camunda:connector-jdbc:1" retries="3"/><zeebe:ioMapping>%s</zeebe:ioMapping>'
                    '<zeebe:taskHeaders><zeebe:header key="resultExpression" value=%s/></zeebe:taskHeaders>'
                    % (''.join('<zeebe:input source=%s target=%s/>' % (_q(v), _q(k)) for k, v in ins),
                       _q('={candidates: response.resultSet}')), '',
                    'SQL connector task (element template "Execute SQL Statement on Database", io.camunda:connector-jdbc:1). '
                    'Set the database type and create the secret %s with the JDBC URI. Table and column names are '
                    'assumptions: adjust them to your schema. The result expression assumes the connector response '
                    'variable is named `response` (resultSet = list of row objects); verify in Modeler.' % connection_secret)
        if role == 'eval':
            if c7:
                return (' camunda:decisionRef=%s camunda:resultVariable="match" camunda:mapDecisionResult="singleResult"' % _q(decision_id),
                        '<camunda:executionListener delegateExpression="${collectMatchesListener}" event="end"/>',
                        '<bpmn:multiInstanceLoopCharacteristics isSequential="false" camunda:collection="candidates" '
                        'camunda:elementVariable="candidate"/>',
                        'Runs once per candidate. Camunda 7 multi-instance does not collect results: implement the listener '
                        '`collectMatchesListener`: when match.isDuplicate is true, append {case: candidate, score: match.score} '
                        '(score only if the decision has it) to the list variable `matches`.')
            if 'score' in decision_outputs:           # two outputs: the decision returns an object
                out_el = '={case: candidate, isDuplicate: match.isDuplicate, score: match.score}'
            else:                                      # one output: the decision returns the bare value
                out_el = '={case: candidate, isDuplicate: match}'
            return ('', '<zeebe:calledDecision decisionId=%s resultVariable="match"/>' % _q(decision_id),
                    '<bpmn:multiInstanceLoopCharacteristics><bpmn:extensionElements><zeebe:loopCharacteristics '
                    'inputCollection="=candidates" inputElement="candidate" outputCollection="matches" outputElement=%s/>'
                    '</bpmn:extensionElements></bpmn:multiInstanceLoopCharacteristics>' % _q(out_el),
                    'Runs once per candidate (`candidate`); `current` is the new case. `matches` collects one item per '
                    'candidate: {case, isDuplicate%s}.' % (', score' if 'score' in decision_outputs else ''))
        if role == 'review':
            if c7:
                return ('', '<camunda:inputOutput><camunda:inputParameter name="duplicates">%s</camunda:inputParameter>'
                        '</camunda:inputOutput>' % escape(dup_expr), '',
                        'Show `duplicates` next to the current case. The user completes the task by setting `resolution` to '
                        '"duplicate" or "notDuplicate".')
            return ('', '<zeebe:userTask/><zeebe:ioMapping><zeebe:input source=%s target="duplicates"/></zeebe:ioMapping>' % _q(dup_expr), '',
                    'Show `duplicates` next to the current case. The user completes the task by setting `resolution` to '
                    '"duplicate" or "notDuplicate".')
        return ('', '', '', None)

    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" '
         'xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" '
         'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s '
         'id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" modeler:executionPlatform=%s '
         'modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"',
            proc_id, _q(plat), _q(platform_version or plat_v)),
         '  <bpmn:process id=%s name=%s isExecutable="true"%s>'
         % (_q(proc_id), _q(proc_name), ' camunda:historyTimeToLive=%s' % _q(history_ttl) if c7 and history_ttl else '')]
    for n in nodes:
        inc = [f['id'] for f in flows if f['dst'] == n['id']]
        out = [f['id'] for f in flows if f['src'] == n['id']]
        io = ''.join('<bpmn:incoming>%s</bpmn:incoming>' % i for i in inc) + ''.join('<bpmn:outgoing>%s</bpmn:outgoing>' % o for o in out)
        dflt = next((f['id'] for f in flows if f['src'] == n['id'] and f['default']), None)
        if n['kind'] == 'start':
            L.append('    <bpmn:startEvent id=%s name=%s>%s</bpmn:startEvent>' % (_q(n['id']), _q(n['name']), io))
        elif n['kind'] == 'end':
            L.append('    <bpmn:endEvent id=%s name=%s>%s</bpmn:endEvent>' % (_q(n['id']), _q(n['name']), io))
        elif n['kind'] == 'gateway':
            L.append('    <bpmn:exclusiveGateway id=%s name=%s%s>%s</bpmn:exclusiveGateway>'
                     % (_q(n['id']), _q(n['name']), ' default=%s' % _q(dflt) if dflt else '', io))
        else:
            tag = {'find': 'serviceTask', 'eval': 'businessRuleTask', 'review': 'userTask'}[n['role']]
            attrs, ex, mi, doc = ext(n['role'])
            L.append('    <bpmn:%s id=%s name=%s%s>' % (tag, _q(n['id']), _q(n['name']), attrs.rstrip()))
            if doc:
                L.append('      <bpmn:documentation>%s</bpmn:documentation>' % escape(doc))
            if ex:
                L.append('      <bpmn:extensionElements>%s</bpmn:extensionElements>' % ex)
            L.append('      ' + io)
            if mi:
                L.append('      ' + mi)
            L.append('    </bpmn:%s>' % tag)
    for f in flows:
        nm = ' name=%s' % _q(f['name']) if f['name'] else ''
        if f['cond']:
            L.append('    <bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">%s'
                     '</bpmn:conditionExpression></bpmn:sequenceFlow>' % (_q(f['id']), _q(f['src']), _q(f['dst']), nm, escape(f['cond'])))
        else:
            L.append('    <bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s/>' % (_q(f['id']), _q(f['src']), _q(f['dst']), nm))
    L.append('  </bpmn:process>')
    L.append('  <bpmndi:BPMNDiagram id="BPMNDiagram_1">')
    L.append('    <bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement=%s>' % _q(proc_id))
    for n in nodes:
        L.append('      <bpmndi:BPMNShape id="%s_di" bpmnElement=%s%s><dc:Bounds x="%d" y="%d" width="%d" height="%d"/></bpmndi:BPMNShape>'
                 % (n['id'], _q(n['id']), ' isMarkerVisible="true"' if n['kind'] == 'gateway' else '',
                    n['cx'] - n['w'] // 2, n['cy'] - n['h'] // 2, n['w'], n['h']))
    for f in flows:
        s, d = by_id[f['src']], by_id[f['dst']]
        if d['id'] == 'End_Continue' and s['cy'] != d['cy']:
            pts = [(s['cx'], s['cy'] + s['h'] // 2), (s['cx'], d['cy']), (d['cx'] - d['w'] // 2, d['cy'])] if s['cx'] != d['cx'] else \
                [(s['cx'], s['cy'] + s['h'] // 2), (d['cx'], d['cy'] - d['h'] // 2)]
        else:
            pts = [(s['cx'] + s['w'] // 2, s['cy']), (d['cx'] - d['w'] // 2, d['cy'])]
        L.append('      <bpmndi:BPMNEdge id="%s_di" bpmnElement=%s>%s</bpmndi:BPMNEdge>'
                 % (f['id'], _q(f['id']), ''.join('<di:waypoint x="%d" y="%d"/>' % p for p in pts)))
    L.append('    </bpmndi:BPMNPlane>')
    L.append('  </bpmndi:BPMNDiagram>')
    L.append('</bpmn:definitions>')
    return '\n'.join(L) + '\n'


def validate_bpmn(path):
    """Structural checks: well-formed, unique ids, flows and diagram refs resolve, gateway defaults valid."""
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
    proc = root.find('bpmn:process', NS)
    if proc is None:
        return problems + ['no bpmn:process']
    flow_ids = set()
    for f in proc.findall('bpmn:sequenceFlow', NS):
        flow_ids.add(f.get('id'))
        for a in ('sourceRef', 'targetRef'):
            if f.get(a) not in ids:
                problems.append('flow %s: %s %r does not resolve' % (f.get('id'), a, f.get(a)))
    for g in proc.findall('bpmn:exclusiveGateway', NS):
        d = g.get('default')
        if d and d not in flow_ids:
            problems.append('gateway %s: default flow %r does not exist' % (g.get('id'), d))
        outs = [o.text for o in g.findall('bpmn:outgoing', NS)]
        unconditional = [f for f in proc.findall('bpmn:sequenceFlow', NS) if f.get('id') in outs
                         and f.find('bpmn:conditionExpression', NS) is None and f.get('id') != d]
        if unconditional:
            problems.append('gateway %s: unconditional non-default outgoing flow' % g.get('id'))
    di = '{http://www.omg.org/spec/BPMN/20100524/DI}'
    for el in root.iter():
        if el.tag in (di + 'BPMNShape', di + 'BPMNEdge') and el.get('bpmnElement') not in ids:
            problems.append('diagram element %s refers to missing %r' % (el.get('id'), el.get('bpmnElement')))
    shapes = {el.get('bpmnElement') for el in root.iter(di + 'BPMNShape')}
    for n in list(proc):
        if n.get('id') and not n.tag.endswith('sequenceFlow') and n.get('id') not in shapes:
            problems.append('%s has no diagram shape' % n.get('id'))
    return problems
