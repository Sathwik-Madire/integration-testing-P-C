#!/usr/bin/env python3
"""
Convert a Pega Collection rule (Rule-Declare-Collection) into Camunda artifacts.

A Collection is an ordered list of ROWS: each row has a condition and child steps (Set Property, Stop ...). The script
decides, from the XML, between two outputs (routing):

  PURE_DECISION   every row is "<property> == <constant>" -> Set Property / Stop, one property, distinct constants:
                  the rows cannot overlap, so the Collection is a DECISION TABLE in disguise
                  -> <Collection>.dmn (FIRST) + Collection_<name>.bpmn (one business rule task)
  ORCHESTRATION   anything else (rows could overlap, unconditional rows, several tested properties ...)
                  -> Collection_<name>.bpmn: one gateway per condition, one task per row, a Stop jumps to the end

Either way the process is called with a call activity `Collection_<name>` (this is what Pega's Collect step becomes).

Usage
  python convert_collection.py RULE.xml -o OUTDIR [options]
  python convert_collection.py --summary EXTRACTED_FOLDER        # classify every Collection of an export

Options
  -o, --output DIR          output folder (required unless --summary)
  --report FILE             also write the JSON report to FILE
  --export-dir DIR          folder written by extract_pega_rap.py: report the activities that Collect this Collection
  --as auto|bpmn            auto (default): follow the routing; bpmn: always write the BPMN chain (never a DMN)
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the files
  --allow-review            write the files even if some items need manual review
  --summary DIR             classify every Rule-Declare-Collection in DIR/other

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review)
  3  nothing to convert (no rows)
  1  error (wrong rule type, step method / context / condition not seen in a real export, pre/post steps, invalid output)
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
from pega_dmn_common import (NUMBER_RE, PROFILES, STRING_LIT_RE, ConversionError, as_list, blank, feel_string, literal,  # noqa: E402
                             load_rule, make_id, translate_expression, truthy, validate_dmn, write_dmn_multi)

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda8'
PROFILE = PROFILES[TARGET]

ROW_METHOD = 'Collection-Row'
SET_METHOD = 'Collection-Property-Set'
STOP_METHOD = 'Collection-Stop-Collection'
BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
PLATFORM = {'camunda8': ('Camunda Cloud', '8.6.0'), 'camunda7': ('Camunda Platform', '7.20.0')}
EQ_RE = re.compile(r'^\s*(?:(?:param|primary)\.|\.)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*==?\s*("(?:[^"\\]|\\.)*"|[+-]?\d+(?:\.\d+)?)\s*$', re.I)


def _q(s):
    return quoteattr(str(s))


def has_content(v):
    """True if a value holds anything other than Pega's px*/pz* bookkeeping fields."""
    if isinstance(v, dict):
        return any(has_content(x) for k, x in v.items() if not k.startswith(('px', 'pz')))
    if isinstance(v, list):
        return any(has_content(x) for x in v)
    return not blank(v)


def pages(value):
    return [p for p in as_list(value) if isinstance(p, dict) and has_content(p)]


# --------------------------------------------------------------------------- expressions
def to_juel(expr):
    """Pega (Java-like) expression -> JUEL: property references become execution.getVariable('P'); strings are kept."""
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


def condition(expr, review, where):
    """Pega condition expression -> the gateway condition of the target."""
    feel, probs = translate_expression(expr)
    review.extend('%s: %s' % (where, p) for p in probs)
    return '=' + feel if TARGET == 'camunda8' else '${%s}' % to_juel(expr)


def value_expr(raw, review, where):
    """Set Property value -> (target expression, kind). kind: number | string | boolean | expr."""
    v = (raw or '').strip()
    if v == '':
        return ('=""' if TARGET == 'camunda8' else '${""}'), 'string'
    feel, probs = literal(v, None)
    review.extend('%s: %s' % (where, p) for p in probs)
    if NUMBER_RE.match(v):
        kind = 'number'
    elif v.startswith('"') and STRING_LIT_RE.fullmatch(v):
        kind = 'string'
    elif v.lower() in ('true', 'false'):
        kind = 'boolean'
    else:
        kind = 'expr'
    return ('=' + feel if TARGET == 'camunda8' else '${%s}' % (to_juel(v) if kind == 'expr' else v.lower() if kind == 'boolean' else v)), kind


def prop_var(name):
    n = (name or '').strip()
    n = re.sub(r'^(?:param|primary)\.', '', n, flags=re.I).lstrip('.')
    return make_id(n.replace('.', '_'))


# --------------------------------------------------------------------------- reading
def read(rule, review, notes):
    cls = (rule.get('pxObjClass') or '').strip()
    if cls.lower() != 'rule-declare-collection':
        raise ConversionError('pxObjClass is %r, expected Rule-Declare-Collection' % cls)
    name = (rule.get('pyRuleName') or '').strip()
    if not name:
        raise ConversionError('the Collection has no name')
    for k in ('pyPreSteps', 'pyPostSteps'):
        if has_content(rule.get(k)):
            raise ConversionError('%s are present: the storage of pre/post actions has not been seen in a real export, so they are not converted '
                                  '(export one and add it to the tests)' % k)
    raw = pages(rule.get('pySteps'))
    if not raw:
        return None
    rows = []
    for n, r in enumerate(raw, 1):
        method = (r.get('pyStepsActivityName') or '').strip()
        if method != ROW_METHOD:
            raise ConversionError('row %d has the step method %r: only %s has been seen in a real export' % (n, method, ROW_METHOD))
        kind = (r.get('pyExecuteCondition') or '').strip()
        where = 'row %d' % n
        cond = None
        if kind == 'When':
            pre = pages(r.get('pyStepsPreCondParams'))
            expr = (pre[0].get('pyStepsPreCondParamsWhen') or '').strip() if pre else ''
            if not expr:
                raise ConversionError('%s has the condition When but no expression (a when-rule name has not been seen in a real export)' % where)
            cond = expr
        elif kind == 'Always':
            review.append('%s: condition "Always" (assumed name, never seen at row level): the row is unconditional' % where)
        elif kind == 'Disabled':
            review.append('%s: condition "Disabled" (assumed name): the row was omitted' % where)
            continue
        else:
            raise ConversionError('%s has the condition kind %r: only "When" has been seen in a real export' % (where, kind))
        extra = [p for p in pages(r.get('pyParamArray')) if (p.get('PropertiesName') or '').strip().lower() != 'param.pxreturnvalue']
        if extra:
            review.append('%s: row-level parameters other than param.pxReturnValue are not converted: %s' % (where, [p.get('PropertiesName') for p in extra]))
        children = []
        for m, c in enumerate(pages(r.get('pySteps')), 1):
            cm = (c.get('pyStepsActivityName') or '').strip()
            cwhere = '%s step %d' % (where, m)
            if (c.get('pyExecuteChildCondition') or 'Always').strip() != 'Always':
                raise ConversionError('%s has the condition %r: only "Always" has been seen on a child step' % (cwhere, c.get('pyExecuteChildCondition')))
            if (c.get('pyExecuteContext') or 'CurrentPage').strip() != 'CurrentPage':
                raise ConversionError('%s has the context %r: only CurrentPage has been seen (list/group and other-page contexts are not converted)'
                                      % (cwhere, c.get('pyExecuteContext')))
            if has_content(c.get('pyStepsRepeatDef')):
                raise ConversionError('%s has a loop definition (pyStepsRepeatDef): list contexts have not been seen in a real export' % cwhere)
            if cm == SET_METHOD:
                sets = []
                for p in pages(c.get('pyParamArray')):
                    if blank(p.get('PropertiesName')):
                        continue
                    val, vk = value_expr(p.get('PropertiesValue'), review, cwhere)
                    sets.append({'prop': prop_var(p['PropertiesName']), 'raw': p['PropertiesName'].strip(), 'value': val, 'kind': vk,
                                 'text': (p.get('PropertiesValue') or '').strip()})
                if not sets:
                    raise ConversionError('%s sets no property' % cwhere)
                children.append({'type': 'set', 'sets': sets})
            elif cm == STOP_METHOD:
                allp = truthy((c.get('pyStepsCallParams') or {}).get('StopAllProcessing')) if isinstance(c.get('pyStepsCallParams'), dict) else False
                if allp:
                    review.append('%s: StopAllProcessing = true (stored value assumed): stops the enclosing Collections too; confirm' % cwhere)
                children.append({'type': 'stop', 'all': allp})
            else:
                raise ConversionError('%s has the step method %r: only %s and %s have been seen in a real export'
                                      % (cwhere, cm, SET_METHOD, STOP_METHOD))
        if not children and cond is None:
            continue
        rows.append({'n': n, 'cond': cond, 'children': children, 'text': (r.get('pyDescription') or cond or '').strip()})
    if not rows:
        return None
    params = [make_id(p['pyParametersParamName'].strip()) for p in pages(rule.get('pyParameters')) if not blank(p.get('pyParametersParamName'))]
    if params:
        notes.append('parameters %s are expected as process variables with the same names (Pega passes Collection parameters by value)' % params)
    if (rule.get('pyCircumstanceType') or '').strip() not in ('', 'None'):
        review.append('the Collection is circumstanced: circumstancing is not converted; convert each version separately')
    return {'name': name, 'id': make_id(name), 'key': rule.get('pzInsKey') or name, 'class': (rule.get('pyClassName') or '').strip(), 'rows': rows,
            'params': params}


# --------------------------------------------------------------------------- routing
def route(res):
    """PURE_DECISION or ORCHESTRATION, from the rows alone. Returns (class, reasons, cases)."""
    reasons = []
    cases, prop = [], None
    for r in res['rows']:
        if r['cond'] is None:
            return 'ORCHESTRATION', ['row %d is unconditional' % r['n']], None
        m = EQ_RE.match(r['cond'])
        if not m:
            return 'ORCHESTRATION', ['row %d: the condition %r is not "<property> == <constant>"' % (r['n'], r['cond'])], None
        p, const = m.group(1), m.group(2)
        if prop is None:
            prop = p
        elif p != prop:
            return 'ORCHESTRATION', ['rows test different properties (%s, %s): they could be true together' % (prop, p)], None
        key = const if const.startswith('"') else repr(float(const))
        stop = [c for c in r['children'] if c['type'] == 'stop']
        if stop and r['children'][-1]['type'] != 'stop':
            return 'ORCHESTRATION', ['row %d has steps after a Stop' % r['n']], None
        if cases and cases[-1]['key'] == key:          # consecutive rows with the same condition: one case (set, then stop)
            cases[-1]['rows'].append(r)
            cases[-1]['children'] += r['children']
        else:
            cases.append({'key': key, 'const': const, 'rows': [r], 'children': list(r['children'])})
    tested = prop_var(prop)
    for r in res['rows']:
        for ch in r['children']:
            for s in (ch['sets'] if ch['type'] == 'set' else []):
                if s['prop'] == tested:
                    return 'ORCHESTRATION', ['row %d sets %s, the property the rows test: Pega re-checks every condition against the values left by the earlier rows, '
                                             'which a decision table cannot do' % (r['n'], s['raw'])], None
    keys = [c['key'] for c in cases]
    if len(set(keys)) != len(keys):
        return 'ORCHESTRATION', ['a value is tested in non-consecutive rows: those rows could both apply'], None
    for c in cases:
        for i, ch in enumerate(c['children']):
            if ch['type'] == 'stop' and i != len(c['children']) - 1:
                return 'ORCHESTRATION', ['a Stop is followed by more steps for the same value'], None
    reasons.append('every row tests %s == <constant> with distinct values, and only sets properties or stops: the rows cannot overlap' % prop)
    return 'PURE_DECISION', reasons, {'property': prop, 'cases': cases}


# --------------------------------------------------------------------------- DMN (PURE_DECISION)
def build_decision(res, plan, review, notes):
    prop = plan['property']
    cases = plan['cases']
    outputs = []
    for c in cases:
        for ch in c['children']:
            if ch['type'] == 'set':
                for s in ch['sets']:
                    if s['prop'] not in outputs:
                        outputs.append(s['prop'])
    if not outputs:
        raise ConversionError('the Collection sets no property: there is nothing to return')
    kinds = {o: set() for o in outputs}
    rules = []
    for c in cases:
        vals = {}
        for ch in c['children']:
            if ch['type'] == 'set':
                for s in ch['sets']:
                    if s['prop'] in vals:
                        notes.append('rows %s: %s is set twice for %s; the last value is kept' % (', '.join(str(r['n']) for r in c['rows']), s['prop'], c['const']))
                    vals[s['prop']] = s
                    kinds[s['prop']].add(s['kind'])
        if any(ch['type'] == 'stop' for ch in c['children']) and len(c['rows']) > 1:
            review.append('rows %s: the Stop row repeats the condition of the row before it and was dropped (a FIRST decision table ends at the first matching rule)'
                          % ', '.join(str(r['n']) for r in c['rows']))
        feel_in = c['const']
        rules.append({'inputs': [feel_in], 'outputs': [(literal(vals[o]['text'], None)[0] if o in vals else '') for o in outputs],
                      'description': 'Pega row%s %s' % ('s' if len(c['rows']) > 1 else '', ', '.join(str(r['n']) for r in c['rows']))})
    otypes = {}
    for o in outputs:
        k = kinds[o] - {'expr'}
        if len(kinds[o]) > 1 or 'expr' in kinds[o]:
            otypes[o] = None
            if len(kinds[o] - {'expr'}) > 1:
                review.append('%s is set to values of different types (%s) in different rows: kept as written, the output is untyped; decide whether the types should agree'
                              % (o, ', '.join(sorted(kinds[o]))))
        else:
            otypes[o] = {'number': 'number', 'string': 'string', 'boolean': 'boolean'}[next(iter(kinds[o]))]
    in_kinds = {'string' if c['const'].startswith('"') else 'number' for c in cases}
    in_type = next(iter(in_kinds)) if len(in_kinds) == 1 else None
    pvar = prop_var(prop)
    dec = {'id': res['id'], 'name': res['name'], 'kind': 'table', 'hitPolicy': 'FIRST',
           'description': 'Pure-decision Collection converted to a decision table. Converted from Pega %s.' % res['key'],
           'inputs': [{'label': pvar, 'expression': pvar, 'typeRef': in_type}],
           'outputs': [{'label': o, 'name': o, 'typeRef': otypes[o]} for o in outputs], 'rules': rules, 'requires': [], 'inputData': [pvar]}
    return dec, outputs, pvar


# --------------------------------------------------------------------------- BPMN emitter
def emit_bpmn(nodes, flows, proc_id, proc_name, ttl, platform_version):
    """nodes: dict id -> {kind, name, cx, cy, ext, attrs, doc, mi}; flows: [{id, src, dst, name, cond, default, route}]"""
    c7 = TARGET == 'camunda7'
    plat, plat_v = PLATFORM[TARGET]
    size = {'start': (36, 36), 'end': (36, 36), 'gateway': (50, 50), 'task': (110, 80), 'brt': (110, 80)}
    tag = {'start': 'startEvent', 'end': 'endEvent', 'gateway': 'exclusiveGateway', 'task': 'task', 'brt': 'businessRuleTask'}
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
         'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
         'xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" '
         'modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"',
            proc_id, _q(plat), _q(platform_version or plat_v)),
         '  <bpmn:process id=%s name=%s isExecutable="true"%s>' % (_q(proc_id), _q(proc_name), ' camunda:historyTimeToLive=%s' % _q(ttl) if c7 and ttl else '')]
    for nid, n in nodes.items():
        inc = ''.join('<bpmn:incoming>%s</bpmn:incoming>' % f['id'] for f in flows if f['dst'] == nid)
        out = ''.join('<bpmn:outgoing>%s</bpmn:outgoing>' % f['id'] for f in flows if f['src'] == nid)
        dflt = next((f['id'] for f in flows if f['src'] == nid and f.get('default')), None)
        t = tag[n['kind']]
        attrs = n.get('attrs', '') + (' default=%s' % _q(dflt) if dflt and n['kind'] == 'gateway' else '')
        L.append('    <bpmn:%s id=%s name=%s%s>' % (t, _q(nid), _q(n['name']), attrs))
        if n.get('doc'):
            L.append('      <bpmn:documentation>%s</bpmn:documentation>' % escape(n['doc']))
        if n.get('ext'):
            L.append('      <bpmn:extensionElements>%s</bpmn:extensionElements>' % n['ext'])
        L.append('      %s%s' % (inc, out))
        L.append('    </bpmn:%s>' % t)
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
        w, h = size[n['kind']]
        L.append('    <bpmndi:BPMNShape id="%s_di" bpmnElement=%s%s><dc:Bounds x="%d" y="%d" width="%d" height="%d"/></bpmndi:BPMNShape>'
                 % (nid, _q(nid), ' isMarkerVisible="true"' if n['kind'] == 'gateway' else '', n['cx'] - w // 2, n['cy'] - h // 2, w, h))
    for f in flows:
        s, d = nodes[f['src']], nodes[f['dst']]
        sw, sh = size[s['kind']]
        dw, dh = size[d['kind']]
        if f.get('route') == 'under':
            lane = s['cy'] + 120 if f['dst'] != 'End' else s['cy'] + 170
            pts = [(s['cx'], s['cy'] + sh // 2), (s['cx'], lane), (d['cx'], lane), (d['cx'], d['cy'] + dh // 2)]
        else:
            pts = [(s['cx'] + sw // 2, s['cy']), (d['cx'] - dw // 2, d['cy'])]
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
    proc = root.find('{%s}process' % BPMN_NS)
    flows = {f.get('id'): f for f in proc.findall('{%s}sequenceFlow' % BPMN_NS)}
    for f in flows.values():
        for a in ('sourceRef', 'targetRef'):
            if f.get(a) not in ids:
                problems.append('flow %s: %s does not resolve' % (f.get('id'), a))
    for n in proc:
        if not n.get('id') or n.tag.endswith('sequenceFlow') or n.tag.endswith('documentation'):
            continue
        has_in = any(f.get('targetRef') == n.get('id') for f in flows.values())
        has_out = any(f.get('sourceRef') == n.get('id') for f in flows.values())
        if not n.tag.endswith('startEvent') and not has_in:
            problems.append('%s has no incoming flow' % n.get('id'))
        if not n.tag.endswith('endEvent') and not has_out:
            problems.append('%s has no outgoing flow' % n.get('id'))
    for g in proc.findall('{%s}exclusiveGateway' % BPMN_NS):
        outs = [o.text for o in g.findall('{%s}outgoing' % BPMN_NS)]
        d = g.get('default')
        if d not in flows:
            problems.append('gateway %s: it has no default flow (the process would get stuck when no condition is true)' % g.get('id'))
        for o in outs:
            if o != d and flows[o].find('{%s}conditionExpression' % BPMN_NS) is None:
                problems.append('gateway %s: unconditional non-default flow %s' % (g.get('id'), o))
    di = '{http://www.omg.org/spec/BPMN/20100524/DI}'
    shapes = {e.get('bpmnElement') for e in root.iter(di + 'BPMNShape')}
    for el in root.iter():
        if el.tag in (di + 'BPMNShape', di + 'BPMNEdge') and el.get('bpmnElement') not in ids:
            problems.append('diagram element %s refers to a missing element' % el.get('id'))
    for n in proc:
        if n.get('id') and not n.tag.endswith('sequenceFlow') and n.get('id') not in shapes:
            problems.append('%s has no diagram shape' % n.get('id'))
    return problems


def set_ext(sets):
    if TARGET == 'camunda8':
        return '<zeebe:ioMapping>%s</zeebe:ioMapping>' % ''.join('<zeebe:output source=%s target=%s/>' % (_q(s['value']), _q(s['prop'])) for s in sets)
    return '<camunda:inputOutput>%s</camunda:inputOutput>' % ''.join('<camunda:outputParameter name=%s>%s</camunda:outputParameter>' % (_q(s['prop']), escape(s['value'])) for s in sets)


def decision_bpmn(res, outputs, ttl, pv):
    """Start -> business rule task (the decision) -> end. The decision result is mapped to the properties, keeping a value when no row matches."""
    rv = res['id'] + '_result'
    if TARGET == 'camunda8':
        attrs, mi = '', ''
        # Camunda 8 returns the BARE value for a single-output decision and an object for several outputs
        pick = (lambda o: rv) if len(outputs) == 1 else (lambda o: '%s.%s' % (rv, o))
        outs = ''.join('<zeebe:output source=%s target=%s/>' % (_q('=if %s = null then %s else %s' % (pick(o), o, pick(o))), _q(o)) for o in outputs)
        ext = '<zeebe:calledDecision decisionId=%s resultVariable=%s/><zeebe:ioMapping>%s</zeebe:ioMapping>' % (_q(res['id']), _q(rv), outs)
    else:
        attrs = ' camunda:decisionRef=%s camunda:resultVariable=%s camunda:mapDecisionResult="singleResult"' % (_q(res['id']), _q(rv))
        ext = '<camunda:inputOutput>%s</camunda:inputOutput>' % ''.join(
            '<camunda:outputParameter name=%s>%s</camunda:outputParameter>' % (_q(o), escape("${%s == null ? execution.getVariable('%s') : %s.%s}" % (rv, o, rv, o)))
            for o in outputs)
    doc = ('Calls the decision %s (the Collection %s as a decision table) and copies each output to the process variable of the same name. '
           'When no rule matches Pega leaves the properties unchanged, so the previous value is kept.' % (res['id'], res['name']))
    nodes = {'Start': {'kind': 'start', 'name': 'Collect %s' % res['name'], 'cx': 80, 'cy': 140},
             'Task_Decision': {'kind': 'brt', 'name': 'Evaluate %s' % res['name'], 'cx': 250, 'cy': 140, 'attrs': attrs, 'ext': ext, 'doc': doc},
             'End': {'kind': 'end', 'name': '%s done' % res['name'], 'cx': 420, 'cy': 140}}
    flows = [{'id': 'Flow_1', 'src': 'Start', 'dst': 'Task_Decision'}, {'id': 'Flow_2', 'src': 'Task_Decision', 'dst': 'End'}]
    return emit_bpmn(nodes, flows, 'Collection_' + res['id'], 'Collection %s' % res['name'], ttl, pv)


def chain_bpmn(res, ttl, pv, review):
    """ORCHESTRATION: one gateway per condition, one task per row's Set Property steps, a Stop jumps to the end."""
    nodes, flows = {'Start': {'kind': 'start', 'name': 'Collect %s' % res['name'], 'cx': 80, 'cy': 140}}, []
    order = ['Start']
    pending = [('Start', None, None, False)]
    stop_from = []
    to_end = []          # flows that go straight to the end event (an unconditional row that only stops)
    x = 80

    def add(nid, node):
        nonlocal x
        x += 170 if node['kind'] != 'gateway' else 150
        node.update(cx=x, cy=140)
        nodes[nid] = node
        order.append(nid)

    def link(dst, srcs=None):
        for src, nm, cd, dflt in (pending if srcs is None else srcs):
            flows.append({'id': 'Flow_%d' % (len(flows) + 1), 'src': src, 'dst': dst, 'name': nm, 'cond': cd, 'default': dflt})
    for r in res['rows']:
        if not pending:
            review.append('row %d and the rows after it are unreachable (an unconditional Stop comes first) and were dropped' % r['n'])
            break
        entry = None
        sets = [s for ch in r['children'] if ch['type'] == 'set' for s in ch['sets']]
        stops = [ch for ch in r['children'] if ch['type'] == 'stop']
        after_stop = False
        seen_stop = False
        for ch in r['children']:
            if ch['type'] == 'stop':
                seen_stop = True
            elif seen_stop:
                after_stop = True
        if after_stop:
            review.append('row %d: steps after a Stop are unreachable and were dropped' % r['n'])
            first_stop = next(i for i, ch in enumerate(r['children']) if ch['type'] == 'stop')
            sets = [s for ch in r['children'][:first_stop] if ch['type'] == 'set' for s in ch['sets']]
        gid = tid = None
        if r['cond'] is not None:
            gid = 'Gateway_%d' % r['n']
            add(gid, {'kind': 'gateway', 'name': ('Row %d: %s' % (r['n'], r['text']))[:90], 'attrs': ''})
            link(gid)
            cond = condition(r['cond'], review, 'row %d' % r['n'])
        if sets:
            tid = 'Task_%d' % r['n']
            add(tid, {'kind': 'task', 'name': 'Row %d: set %s' % (r['n'], ', '.join(s['prop'] for s in sets)), 'ext': set_ext(sets),
                      'doc': 'Sets %s (Pega Collection-Property-Set).' % ', '.join('%s = %s' % (s['raw'], s['text']) for s in sets)})
        if gid:
            if tid:
                flows.append({'id': 'Flow_%d' % (len(flows) + 1), 'src': gid, 'dst': tid, 'name': 'yes', 'cond': cond})
                tail = tid
            else:
                tail = None
            # the "no" branch continues to the next row; a Stop-only row sends "yes" to the end
            pending = [(gid, 'no', None, True)]
            if stops:
                stop_from.append((tail, gid, cond if tail is None else None))
            elif tail:
                pending.append((tail, None, None, False))
        else:
            if tid:
                link(tid)
            if stops and tid:
                stop_from.append((tid, None, None))
                pending = []
            elif stops:                      # unconditional Stop with no task: whatever reaches this row ends here
                to_end += pending
                pending = []
            elif tid:
                pending = [(tid, None, None, False)]
    add('End', {'kind': 'end', 'name': '%s done' % res['name']})
    link('End', pending + to_end)
    for tail, gid, cond in stop_from:
        src = tail or gid
        if src is None:
            continue
        flows.append({'id': 'Flow_%d' % (len(flows) + 1), 'src': src, 'dst': 'End', 'name': 'Stop' if tail else 'yes: Stop', 'cond': cond, 'route': 'under'})
    idx = {n: i for i, n in enumerate(order)}
    for f in flows:
        if 'route' not in f:
            f['route'] = 'straight' if idx[f['dst']] == idx[f['src']] + 1 else 'under'
    return emit_bpmn(nodes, flows, 'Collection_' + res['id'], 'Collection %s' % res['name'], ttl, pv)


# --------------------------------------------------------------------------- callers (K22)
def find_callers(export_dir, name):
    out = []
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-Activity', '*.xml'))):
        act = load_rule(path)
        for n, st in enumerate(as_list(act.get('pySteps')), 1):
            if isinstance(st, dict) and (st.get('pyStepsActivityName') or '').strip().lower() == ('collect ' + name).lower():
                out.append({'activity': act.get('pyRuleName'), 'step': n})
    return out


# --------------------------------------------------------------------------- summary
def summary(folder):
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Declare-Collection', '*.xml'))):
        review, notes = [], []
        try:
            res = read(load_rule(path), review, notes)
            if res is None:
                code, klass = 3, None
            else:
                klass = route(res)[0]
                build_review = []
                if klass == 'PURE_DECISION':
                    build_decision(res, route(res)[2], build_review, [])
                else:
                    chain_bpmn(res, None, None, build_review)
                code = 2 if (review or build_review) else 0
                review = review + build_review
        except ConversionError as e:
            code, klass, review = 1, None, [str(e)]
        rows.append({'file': os.path.basename(path), 'exit': code, 'class': klass, 'why': review})
    n = len(rows)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    pct = lambda x: round(100.0 * x / n, 1) if n else None  # noqa: E731
    return {'folder': folder, 'collections': n, 'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1],
            'percentConvertible': pct(cnt[0] + cnt[2]), 'rules': rows,
            'note': 'percentages count the Collections in this export; "convertible" includes those that need review'}


# --------------------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--as', dest='as_', choices=('auto', 'bpmn'), default='auto')
    ap.add_argument('--platform-version', default=PROFILE['platform_version'])
    if TARGET == 'camunda7':
        ap.add_argument('--history-ttl', default='180', help='days; "none" omits the attribute')
    ap.add_argument('--allow-review', action='store_true')
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if args.summary:
        print(json.dumps(summary(args.summary), indent=1, ensure_ascii=False))
        return 0
    if not args.rule_xml or not args.output:
        ap.error('RULE.xml and -o OUTDIR are required (or use --summary FOLDER)')
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else args.history_ttl
    review, notes = [], []
    report = {'input': args.rule_xml, 'target': TARGET, 'status': None, 'files': {}, 'review': review, 'notes': notes}

    def finish(code):
        report['exit'] = code
        text = json.dumps(report, indent=1, ensure_ascii=False)
        print(text)
        if args.report:
            with open(args.report, 'w', encoding='utf-8') as f:
                f.write(text + '\n')
        return code

    try:
        rule = load_rule(args.rule_xml)
        res = read(rule, review, notes)
        if res is None:
            report['status'] = 'empty'
            return finish(3)
        klass, reasons, plan = route(res)
        if args.as_ == 'bpmn' and klass == 'PURE_DECISION':
            notes.append('--as bpmn: the pure-decision Collection is written as a BPMN chain instead of a decision table')
            klass_used = 'ORCHESTRATION'
        else:
            klass_used = klass
        decision = outputs = None
        if klass_used == 'PURE_DECISION':
            decision, outputs, _ = build_decision(res, plan, review, notes)
            bpmn_text = decision_bpmn(res, outputs, ttl, args.platform_version)
        else:
            bpmn_text = chain_bpmn(res, ttl, args.platform_version, review)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    callers = find_callers(args.export_dir, res['name']) if args.export_dir else None
    report.update(collection=res['name'], routing={'class': klass, 'written_as': klass_used, 'reasons': reasons}, rows=[{'row': r['n'], 'condition': r['cond'],
                  'children': [c['type'] for c in r['children']]} for r in res['rows']], callers=callers, processId='Collection_' + res['id'],
                  processBinding=({'zeebe:calledElement': {'processId': 'Collection_' + res['id'], 'propagateAllChildVariables': True}} if TARGET == 'camunda8'
                                  else {'camunda:calledElement': 'Collection_' + res['id'], 'camunda:in': 'variables=all', 'camunda:out': 'variables=all'}))
    if callers:
        notes.append('called by the activit%s %s via a Collect step: the call activity replaces that step when the activity is migrated'
                     % ('ies' if len(callers) > 1 else 'y', ', '.join('%s (step %d)' % (c['activity'], c['step']) for c in callers)))
    if decision:
        notes.append('when no row matches, Pega leaves the properties unchanged: the process keeps the previous values (the task maps each output with a null guard)')
        if len(outputs) == 1 and TARGET == 'camunda8':
            notes.append('single output column: Camunda 8 returns the bare value, so the generated mapping reads the result variable %s_result directly (several outputs: %s_result.<column>)' % (res['id'], res['id']))
    if TARGET == 'camunda8':
        notes.append('Set Property steps are plain tasks with output mappings (an undefined BPMN task passes through); check this in Modeler for your Camunda 8 version')
    else:
        notes.append('Camunda 7: Set Property steps are plain tasks with camunda:inputOutput output parameters; conditions use JUEL with execution.getVariable (a missing variable is null)')
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
        if decision:
            notes.append('Camunda 7: mapDecisionResult singleResult returns null when no rule matches (to verify); the outputs keep their previous value in that case')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    problems = []
    if decision:
        dmn = os.path.join(args.output, res['id'] + '.dmn')
        ks = {'name': 'Pega %s' % (rule.get('pyRuleSet') or 'ruleset'), 'description': 'Source rule: %s (class %s)' % (res['key'], res['class'] or '?')}
        notes += [n for n in write_dmn_multi([decision], dmn, TARGET, history_ttl=ttl, platform_version=args.platform_version,
                                             input_data=[{'name': decision['inputData'][0], 'typeRef': None}], knowledge_source=ks) if n not in notes]
        problems += validate_dmn(dmn, TARGET, require_ttl=ttl is not None)
        report['files']['dmn'] = dmn
    bpmn = os.path.join(args.output, 'Collection_%s.bpmn' % res['id'])
    with open(bpmn, 'w', encoding='utf-8', newline='\n') as f:
        f.write(bpmn_text)
    problems += validate_bpmn(bpmn)
    report['files']['bpmn'] = bpmn
    if problems:
        report.update(status='error', error='generated files failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
