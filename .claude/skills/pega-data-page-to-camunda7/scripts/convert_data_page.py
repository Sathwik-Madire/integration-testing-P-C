#!/usr/bin/env python3
"""
Convert a Pega data page (Rule-Declare-Pages: Thread, Requestor or Node scope) into Camunda artifacts.

A data page = a LOOKUP (where the data comes from) + a CACHE (scope and refresh). This script writes:
  LoadData_<page>.bpmn   a reusable process (call it with a call activity) that fills the process variable <page>
                         (guarded: it only looks up when the variable is empty or the parameters changed)
  Save_<page>.bpmn       only for savable pages: a placeholder save task
  <page>.dmn             only with --static-data FILE.csv: the data page replaced by a DMN decision table

How the lookup is built depends on the page's source:
  Lookup (ObjOpen)          Camunda 8: SQL connector task          Camunda 7: external task (no database connector)
  Report / Connector / Data Transform / Activity
                            a worker PLACEHOLDER task: the source rule is migrated separately
  Requestor / Node scope    a cached-lookup WORKER task: the cache cannot live in a process variable

Usage
  python convert_data_page.py RULE.xml -o OUTDIR [options]
  python convert_data_page.py --summary EXTRACTED_FOLDER        # classify every data page of an export

Options
  -o, --output DIR          output folder (required unless --summary)
  --report FILE             also write the JSON report to FILE
  --table NAME              Lookup source: database table (default: the Pega lookup class name, sanitized; an assumption)
  --database TYPE           Camunda 8 only: MARIADB | MSSQL | MYSQL | POSTGRESQL | ORACLE (default POSTGRESQL)
  --connection-secret NAME  Camunda 8 only: secret holding the JDBC URI (default DATAPAGE_DB_URI)
  --reload guarded|always   guarded (default): look up only when the variable is empty or the parameters changed;
                            always: look up every time the process is called (Pega "reload once per interaction")
  --static-data FILE.csv    replace the data page by a DMN decision table built from this CSV (static reference data);
                            the first row is the header
  --key COL[=PARAM]         static data: CSV column used as a lookup key, matched with the data page parameter PARAM
                            (default PARAM = COL); repeat for several keys
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the files
  --allow-review            write the files even if some items need manual review
  --summary DIR             classify every Rule-Declare-Pages in DIR/other (counts and percentages of that export)

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review)
  3  nothing to convert (no data source)
  1  error (wrong rule type, unknown scope/source/refresh strategy, several sources, unusable input, invalid output)
"""
import argparse
import csv
import glob
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape, quoteattr

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from pega_dmn_common import (NUMBER_RE, PROFILES, ConversionError, as_list, blank, feel_string, load_rule, make_id,  # noqa: E402
                             pega_type_to_feel, truthy, validate_dmn, write_dmn_multi)

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda7'
PROFILE = PROFILES[TARGET]

SCOPES = {'thread': True, 'requestor': False, 'node': False}      # True = stored value seen in a real export
SOURCE_BY_ACTIVITY = {'pxCallObjOpen': 'ObjOpen', 'pxCallRetrieveReportData': 'ReportDefinition',
                      'pxCallConnector': 'Connector', 'pxCallDataTransform': 'DataTransform'}
SOURCES = {'ObjOpen': True, 'ReportDefinition': True, 'Connector': True, 'DataTransform': True, 'Activity': False}
BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
PLATFORM = {'camunda8': ('Camunda Cloud', '8.6.0'), 'camunda7': ('Camunda Platform', '7.20.0')}
NODE_IDLE_SECONDS = 86400          # Pega's default idle time for "Clear pages after non-use" on Node scope (8.5 help)


def _q(s):
    return quoteattr(str(s))


def real_pages(value):
    return [p for p in as_list(value) if isinstance(p, dict)
            and any(not blank(v) for k, v in p.items() if k not in ('pxObjClass', 'pxSubscript') and not k.startswith('pz'))]


# --------------------------------------------------------------------------- reading
def has_content(v):
    """True if a value holds anything other than Pega's px*/pz* bookkeeping fields."""
    if isinstance(v, dict):
        return any(has_content(x) for k, x in v.items() if not k.startswith(('px', 'pz')))
    if isinstance(v, list):
        return any(has_content(x) for x in v)
    return not blank(v)


def read(rule, review, notes):
    cls = (rule.get('pxObjClass') or '').strip()
    if cls.lower() != 'rule-declare-pages':
        raise ConversionError('pxObjClass is %r, expected Rule-Declare-Pages' % cls)
    name = (rule.get('pyRuleName') or '').strip()
    if not name:
        raise ConversionError('the data page has no name')
    sources = real_pages(rule.get('pyDataSourceList'))
    scope = (rule.get('pyScope') or '').strip().lower()
    if not sources and not scope:
        return None
    if scope not in SCOPES:
        raise ConversionError('scope %r is not mapped (known: thread, requestor, node)' % rule.get('pyScope'))
    structure = (rule.get('pyStructure') or '').strip().lower()
    if structure not in ('page', 'list'):
        raise ConversionError('structure %r is not page or list' % rule.get('pyStructure'))
    strategy = (rule.get('pyRefreshStrategy') or '').strip().lower()
    if strategy not in ('', 'never'):
        raise ConversionError('refresh strategy %r is not mapped yet (seen in a real export: never)' % rule.get('pyRefreshStrategy'))
    if not sources:
        return None
    if len(sources) > 1:
        raise ConversionError('%d data sources: several sources with conditions have not been seen in a real export, so they are not '
                              'converted (export one and add it to the tests)' % len(sources))
    src = sources[0]
    stype = (src.get('pyDeclarePagesDataSource') or '').strip() or SOURCE_BY_ACTIVITY.get((src.get('pyLoadActivity') or '').strip(), '')
    if stype not in SOURCES:
        raise ConversionError('data source type %r is not mapped (known: %s)' % (stype or src.get('pyLoadActivity'), ', '.join(SOURCES)))
    if (src.get('pySourceWhen') or 'Always').strip().lower() not in ('always', 'otherwise'):
        raise ConversionError('the source has the condition %r: source conditions have not been seen in a real export' % src.get('pySourceWhen'))
    editable = truthy(rule.get('pyEditable'))
    if scope == 'node' and editable:
        raise ConversionError('a Node-scope data page cannot be editable in Pega ("editable data pages can only have a Thread or Requestor scope")')
    var = make_id(name)
    params = [make_id(p['pyParametersParamName'].strip()) for p in real_pages(rule.get('pyParameters')) if not blank(p.get('pyParametersParamName'))]
    ptypes = {make_id(p['pyParametersParamName'].strip()): pega_type_to_feel(p.get('pyParametersParamType'))
              for p in real_pages(rule.get('pyParameters')) if not blank(p.get('pyParametersParamName'))}
    res = {'name': name, 'var': var, 'scope': scope, 'structure': structure, 'source': stype, 'params': params, 'param_types': ptypes, 'editable': editable,
           'once': truthy(rule.get('pyRefreshOncePerInteraction')), 'class': (rule.get('pyClassName') or '').strip(),
           'key': rule.get('pzInsKey') or name, 'source_name': src.get('pyLookupName') or src.get('pyLoadReportDefinition')
           or src.get('pyConnectorName') or src.get('pyDTName') or '', 'required': truthy(src.get('pyIsRequired'))}
    if not SCOPES[scope]:
        notes.append('the stored word for %s scope has not been seen in a real export (assumed: %r)' % (scope, scope))
        review.append('%s scope: a process variable cannot be shared across cases or users; the lookup is a cached WORKER task, you must '
                      'implement the cache (see references/mapping.md, "Requestor" / "Node")' % scope)
    if scope == 'requestor' and editable:
        review.append('an editable Requestor-scope page: changes must be visible across threads, so the state must live in a store, not in a process variable')
    if not SOURCES[stype]:
        review.append('data source type %s: the stored name is assumed (never seen in a real export)' % stype)
    if stype == 'ObjOpen':
        keys = []
        for kv in real_pages(src.get('pyClassKeyValueList')):
            if blank(kv.get('pyName')):
                continue
            val = (kv.get('pyValue') or '').strip()
            m = re.match(r'^(?:param\.)(\w+)$', val, re.I)
            keys.append((kv['pyName'].strip(), make_id(m.group(1)) if m else None, val))
        if not keys:
            raise ConversionError('the Lookup source has no key (pyClassKeyValueList is empty)')
        res.update(lookup_class=(src.get('pyLookupClassName') or res['class']).strip(), keys=keys)
    else:
        review.append('data source %s %r is another Pega rule: migrate it separately (report definition, connector rule with its request/response '
                      'data transforms, data transform or activity); the lookup task is a worker PLACEHOLDER until then' % (stype, res['source_name']))
    res['savable'] = bool(real_pages(rule.get('pyDataPageSaveOptionList')))
    if res['savable']:
        kinds = sorted({(o.get('pySaveOptionType') or '').strip() for o in real_pages(rule.get('pyDataPageSaveOptionList'))})
        res['save_kinds'] = kinds
        review.append('savable page (save option %s): the save task is a worker PLACEHOLDER; decide INSERT vs UPDATE and the transaction' % ', '.join(kinds))
        if any(k != 'simplesave' for k in kinds):
            raise ConversionError('save option type %s is not mapped (seen in a real export: simplesave)' % ', '.join(k for k in kinds if k != 'simplesave'))
    if any('postactivity' in k.lower() and has_content(v) for k, v in list(rule.items()) + list(src.items())):
        review.append('post-load processing is configured: migrate that activity and call it after the lookup task')
    if res['once']:
        notes.append('"reload once per interaction" is set: call the process once per user task (or use --reload always); a Camunda process has '
                     'no "interaction", so this is a calling-pattern decision')
    if truthy(rule.get('pyRefreshDataPageAfterSave')):
        notes.append('"refresh after save" is set: call LoadData with --reload always after the save task')
    return res


# --------------------------------------------------------------------------- BPMN
def lookup_spec(res, args):
    """The lookup task description: kind 'sql' (Camunda 8 Lookup), 'worker' (everything else)."""
    var = res['var']
    spec = {'page': res['name'], 'variable': var, 'scope': res['scope'], 'structure': res['structure'], 'source': res['source'],
            'sourceRule': res['source_name'], 'parameters': res['params']}
    if res['source'] == 'ObjOpen':
        table = args.table or make_id(res['lookup_class'])
        where = ' AND '.join('%s = :%s' % (k, k) for k, _, _ in res['keys'])
        variables = {k: (v if v else feel_string(raw)) for k, v, raw in res['keys']}
        spec.update(table=table, sql='SELECT * FROM %s WHERE %s' % (table, where), variables=variables)
    if res['scope'] != 'thread':
        spec['cache'] = {'key': ('userId' if res['scope'] == 'requestor' else 'none (shared by all users)') + ' + parameter values',
                         'ttlSeconds': None, 'idleExpirySeconds': NODE_IDLE_SECONDS if res['scope'] == 'node' else None,
                         'evictionTopic': 'datapage.evict.%s' % var, 'securityContext': 'access group of the Pega page -> service identity of the worker'}
    return spec


def guard_condition(res):
    var, params = res['var'], res['params']
    if TARGET == 'camunda8':
        if not params:
            return '=%s = null' % var
        ctx = '{%s}' % ', '.join('%s: %s' % (p, p) for p in params)
        return '=%s = null or not(%s_params = %s)' % (var, var, ctx)
    get = lambda n: "execution.getVariable('%s')" % n  # noqa: E731
    if not params:
        return '${%s == null}' % get(res['var'])
    expr = get(params[0]) + '.toString()'
    for p in params[1:]:
        expr += ".concat('|').concat(%s.toString())" % get(p)
    return '${%s == null || %s != %s}' % (get(var), get(var + '_key'), expr)


def task_xml(res, spec, args, kind, ttl):
    """(attributes, extensionElements, documentation) for the lookup/save task."""
    var = res['var']
    c7 = TARGET == 'camunda7'
    sj = json.dumps(spec, ensure_ascii=False)
    if kind == 'static':
        attrs = ' camunda:decisionRef=%s camunda:resultVariable=%s camunda:mapDecisionResult=%s' % (
            _q(var), _q(var), _q('resultList' if res['structure'] == 'list' else 'singleResult')) if c7 else ''
        ext = '' if c7 else '<zeebe:calledDecision decisionId=%s resultVariable=%s/>' % (_q(var), _q(var))
        return attrs, ext, ('Static reference data replaced by the DMN decision %s. The result variable %s holds %s.'
                            % (var, var, 'a list of rows' if res['structure'] == 'list' else 'one row (an object)'))
    if kind == 'save':
        topic = 'datapage-save-%s' % var
        if c7:
            return (' camunda:type="external" camunda:topic=%s' % _q(topic),
                    '<camunda:inputOutput><camunda:inputParameter name="datapage">%s</camunda:inputParameter></camunda:inputOutput>' % escape(sj),
                    'PLACEHOLDER. Implement an external task worker for the topic "%s" that saves the variable %s (a Pega "simplesave": a database save of '
                    'the page). Decide INSERT vs UPDATE; commit in its own transaction (Pega saves in an independent transaction).' % (topic, var))
        return ('', '<zeebe:taskDefinition type=%s retries="3"/><zeebe:taskHeaders><zeebe:header key="datapage" value=%s/></zeebe:taskHeaders>'
                % (_q('datapage.save.' + var), _q(sj)),
                'PLACEHOLDER. Implement a job worker of type "datapage.save.%s" that saves the variable %s (a Pega "simplesave": a database save of the '
                'page). Decide INSERT vs UPDATE; commit in its own transaction (Pega saves in an independent transaction).' % (var, var))
    if res['source'] == 'ObjOpen' and res['scope'] == 'thread' and not c7:
        params = '={%s}' % ', '.join('%s: %s' % (k, v) for k, v in spec['variables'].items())
        first = 'response.resultSet[1]' if res['structure'] == 'page' else 'response.resultSet'
        result = '={%s: %s}' % (var, first)
        outputs = ''
        if res['params']:      # once one output mapping exists only mapped variables propagate: map the page too
            outputs = ('<zeebe:output source=%s target=%s/><zeebe:output source=%s target=%s/>'
                       % (_q('=' + var), _q(var), _q('={%s}' % ', '.join('%s: %s' % (p, p) for p in res['params'])), _q(var + '_params')))
        ins = [('database', args.database), ('connection.authType', 'uri'), ('connection.uri', '{{secrets.%s}}' % args.connection_secret),
               ('data.query', spec['sql']), ('data.variables', params), ('data.returnResults', '=true')]
        return ('', '<zeebe:taskDefinition type="io.camunda:connector-jdbc:1" retries="3"/><zeebe:ioMapping>%s%s</zeebe:ioMapping>'
                '<zeebe:taskHeaders><zeebe:header key="resultExpression" value=%s/></zeebe:taskHeaders>'
                % (''.join('<zeebe:input source=%s target=%s/>' % (_q(v), _q(k)) for k, v in ins), outputs, _q(result)),
                'SQL connector task (element template "Execute SQL Statement on Database", io.camunda:connector-jdbc:1). Set the database type, create the '
                'secret %s with the JDBC URI, and adjust the table and column names (assumed from the Pega class and key names). The result expression assumes '
                'the connector response variable is named `response` (resultSet = list of row objects); verify in Modeler.' % args.connection_secret)
    # worker: Camunda 7 Lookup, every other source, Requestor / Node scope
    worker = res['source'] != 'ObjOpen' or res['scope'] != 'thread'
    topic = 'datapage-%s' % var
    what = ('PLACEHOLDER for the %s source %r (migrate that rule, then implement this worker). ' % (res['source'], res['source_name'])
            if res['source'] != 'ObjOpen' else 'Camunda 7 has no database connector. ')
    contract = ('The worker must complete with the variable %s (%s)%s.' % (var, 'one object' if res['structure'] == 'page' else 'an array of objects',
                (' and %s_key (the parameter values joined by "|")' % var) if c7 and res['params'] else
                (' and %s_params (an object with the parameter values)' % var) if res['params'] else ''))
    if res['scope'] != 'thread':
        contract += (' It must CACHE by the key in the "cache" part of the datapage header/parameter (%s), expire after the time-to-live / idle time, '
                     'and evict on the topic %s.' % (spec['cache']['key'], spec['cache']['evictionTopic']))
    if c7:
        return (' camunda:type="external" camunda:topic=%s' % _q(topic),
                '<camunda:inputOutput><camunda:inputParameter name="datapage">%s</camunda:inputParameter></camunda:inputOutput>' % escape(sj), what + contract)
    return ('', '<zeebe:taskDefinition type=%s retries="3"/><zeebe:taskHeaders><zeebe:header key="datapage" value=%s/></zeebe:taskHeaders>'
            % (_q('datapage.' + var), _q(sj)), what + contract)


def build_bpmn(res, spec, args, kind, guarded, ttl, proc_id, name):
    c7 = TARGET == 'camunda7'
    plat, plat_v = PLATFORM[TARGET]
    attrs, ext, doc = task_xml(res, spec, args, kind, ttl)
    tag = 'businessRuleTask' if kind == 'static' else 'serviceTask'
    cond = guard_condition(res) if guarded else None
    row = 120
    pos = {'start': (80, row, 36, 36), 'gw': (210, row, 50, 50), 'task': (380 if guarded else 250, row, 110, 80), 'end': (560 if guarded else 430, row, 36, 36)}
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
         'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
         'xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" '
         'modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"',
            proc_id, _q(plat), _q(args.platform_version or plat_v)),
         '  <bpmn:process id=%s name=%s isExecutable="true"%s>' % (_q(proc_id), _q(name), ' camunda:historyTimeToLive=%s' % _q(ttl) if c7 and ttl else '')]
    first = 'Flow_G' if guarded else 'Flow_T'
    L.append('    <bpmn:startEvent id="StartEvent_1" name=%s><bpmn:outgoing>%s</bpmn:outgoing></bpmn:startEvent>' % (_q('Data needed: ' + res['var']), first))
    flows = []
    if guarded:
        L.append('    <bpmn:exclusiveGateway id="Gateway_Load" name="Load needed?" default="Flow_Skip"><bpmn:incoming>Flow_G</bpmn:incoming>'
                 '<bpmn:outgoing>Flow_T</bpmn:outgoing><bpmn:outgoing>Flow_Skip</bpmn:outgoing></bpmn:exclusiveGateway>')
        flows += [('Flow_G', 'StartEvent_1', 'Gateway_Load', None, None),
                  ('Flow_T', 'Gateway_Load', 'Task_Load', 'yes', cond), ('Flow_Skip', 'Gateway_Load', 'EndEvent_1', 'no', None)]
        incoming_task = 'Flow_T'
        incoming_end = '<bpmn:incoming>Flow_Done</bpmn:incoming><bpmn:incoming>Flow_Skip</bpmn:incoming>'
    else:
        flows += [('Flow_T', 'StartEvent_1', 'Task_Load', None, None)]
        incoming_task = 'Flow_T'
        incoming_end = '<bpmn:incoming>Flow_Done</bpmn:incoming>'
    flows.append(('Flow_Done', 'Task_Load', 'EndEvent_1', None, None))
    L.append('    <bpmn:%s id="Task_Load" name=%s%s>' % (tag, _q(('Save ' if kind == 'save' else 'Get ') + res['var']), attrs))
    L.append('      <bpmn:documentation>%s</bpmn:documentation>' % escape(doc))
    if ext:
        L.append('      <bpmn:extensionElements>%s</bpmn:extensionElements>' % ext)
    L.append('      <bpmn:incoming>%s</bpmn:incoming><bpmn:outgoing>Flow_Done</bpmn:outgoing>' % incoming_task)
    L.append('    </bpmn:%s>' % tag)
    L.append('    <bpmn:endEvent id="EndEvent_1" name=%s>%s</bpmn:endEvent>' % (_q(res['var'] + (' saved' if kind == 'save' else ' available')), incoming_end))
    for fid, s, d, nm, cd in flows:
        n = ' name=%s' % _q(nm) if nm else ''
        if cd:
            L.append('    <bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">%s'
                     '</bpmn:conditionExpression></bpmn:sequenceFlow>' % (_q(fid), _q(s), _q(d), n, escape(cd)))
        else:
            L.append('    <bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s/>' % (_q(fid), _q(s), _q(d), n))
    L.append('  </bpmn:process>')
    L.append('  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement=%s>' % _q(proc_id))
    shapes = {'StartEvent_1': 'start', 'Task_Load': 'task', 'EndEvent_1': 'end'}
    if guarded:
        shapes['Gateway_Load'] = 'gw'
    for eid, k in shapes.items():
        cx, cy, w, h = pos[k]
        L.append('    <bpmndi:BPMNShape id="%s_di" bpmnElement="%s"%s><dc:Bounds x="%d" y="%d" width="%d" height="%d"/></bpmndi:BPMNShape>'
                 % (eid, eid, ' isMarkerVisible="true"' if k == 'gw' else '', cx - w // 2, cy - h // 2, w, h))
    for fid, s, d, nm, cd in flows:
        sk, dk = shapes[s], shapes[d]
        sx, sy, sw, sh = pos[sk]
        dx, dy, dw, dh = pos[dk]
        if fid == 'Flow_Skip':
            pts = [(sx, sy + sh // 2), (sx, sy + 110), (dx, sy + 110), (dx, dy + dh // 2)]
        else:
            pts = [(sx + sw // 2, sy), (dx - dw // 2, dy)]
        L.append('    <bpmndi:BPMNEdge id="%s_di" bpmnElement="%s">%s</bpmndi:BPMNEdge>' % (fid, fid, ''.join('<di:waypoint x="%d" y="%d"/>' % p for p in pts)))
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
    flow_ids = set()
    for f in proc.findall('{%s}sequenceFlow' % BPMN_NS):
        flow_ids.add(f.get('id'))
        for a in ('sourceRef', 'targetRef'):
            if f.get(a) not in ids:
                problems.append('flow %s: %s does not resolve' % (f.get('id'), a))
    for g in proc.findall('{%s}exclusiveGateway' % BPMN_NS):
        if g.get('default') not in flow_ids:
            problems.append('gateway %s: default flow does not exist' % g.get('id'))
    di = '{http://www.omg.org/spec/BPMN/20100524/DI}'
    for el in root.iter():
        if el.tag in (di + 'BPMNShape', di + 'BPMNEdge') and el.get('bpmnElement') not in ids:
            problems.append('diagram element %s refers to a missing element' % el.get('id'))
    return problems


# --------------------------------------------------------------------------- static data -> DMN
def static_decision(res, csv_path, keys):
    with open(csv_path, encoding='utf-8-sig', newline='') as f:
        rows = list(csv.reader(f))
    if len(rows) < 2:
        raise ConversionError('%s needs a header row and at least one data row' % csv_path)
    header = [h.strip() for h in rows[0]]
    if any(not h for h in header) or len(set(header)) != len(header):
        raise ConversionError('the CSV header must have unique, non-empty column names')
    data = [r for r in rows[1:] if any(c.strip() for c in r)]
    if any(len(r) != len(header) for r in data):
        raise ConversionError('every CSV row must have %d cells' % len(header))
    kmap = {}
    for k in keys:
        col, _, param = k.partition('=')
        col = col.strip()
        if col not in header:
            raise ConversionError('--key column %r is not in the CSV header %s' % (col, header))
        param = make_id(param.strip() or col)
        if res['params'] and param not in res['params']:
            raise ConversionError('--key %s: %r is not a parameter of the data page %s' % (col, param, res['params']))
        kmap[col] = param

    def col_type(vals):
        v = [x.strip() for x in vals if x.strip()]
        if v and all(NUMBER_RE.match(x) for x in v):
            return 'number'
        if v and all(x.lower() in ('true', 'false') for x in v):
            return 'boolean'
        return 'string'
    types = {h: col_type([r[i] for r in data]) for i, h in enumerate(header)}
    # A key column takes the type of the page PARAMETER: the process passes that type, so a numeric-looking key against a STRING
    # parameter must be matched as a string (otherwise no rule ever matches).
    for col, param in kmap.items():
        types[col] = res.get('param_types', {}).get(param) or types[col]

    def cell(h, x):
        x = x.strip()
        if not x:
            return ''
        return x.lower() if types[h] == 'boolean' else x if types[h] == 'number' else feel_string(x)  # string / date / other: quoted
    in_cols = [h for h in header if h in kmap]
    out_cols = [h for h in header if h not in kmap]
    if not out_cols:
        raise ConversionError('the CSV has only key columns: there is nothing to return')
    inputs = [{'label': h, 'expression': kmap[h], 'typeRef': types[h]} for h in in_cols] or [{'label': 'always', 'expression': 'true', 'typeRef': 'boolean'}]
    names = [make_id(h) for h in out_cols]
    if len(set(names)) != len(names):
        raise ConversionError('output column names collide after sanitizing: %s' % names)
    rules = [{'inputs': [cell(h, r[header.index(h)]) or '-' for h in in_cols] or ['-'],
              'outputs': [cell(h, r[header.index(h)]) for h in out_cols], 'description': 'CSV row %d' % (n + 2)} for n, r in enumerate(data)]
    collect = res['structure'] == 'list'
    return {'id': res['var'], 'name': res['name'], 'kind': 'table', 'hitPolicy': 'COLLECT' if collect else 'FIRST',
            'description': 'Static reference data replacing the Pega data page %s (%s). %d rows from %s.' % (res['name'], res['structure'], len(data), os.path.basename(csv_path)),
            'inputs': inputs, 'outputs': [{'label': h, 'name': n, 'typeRef': types[h]} for h, n in zip(out_cols, names)],
            'rules': rules, 'requires': [], 'inputData': [k for k in kmap.values()]}, list(dict.fromkeys(kmap.values()))


# --------------------------------------------------------------------------- summary
def summary(folder):
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Declare-Pages', '*.xml'))):
        review, notes = [], []
        try:
            res = read(load_rule(path), review, notes)
            code = 3 if res is None else 2 if review else 0
            label = None if res is None else '%s / %s / %s' % (res['scope'], res['structure'], res['source'])
        except ConversionError as e:
            code, label, review = 1, None, [str(e)]
        rows.append({'file': os.path.basename(path), 'exit': code, 'page': label, 'why': review})
    n = len(rows)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    pct = lambda x: round(100.0 * x / n, 1) if n else None  # noqa: E731
    return {'folder': folder, 'dataPages': n, 'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1],
            'percentConvertedClean': pct(cnt[0]), 'percentConvertedWithReview': pct(cnt[2]), 'percentConvertible': pct(cnt[0] + cnt[2]), 'rules': rows,
            'note': 'percentages count the data pages in this export; "with review" means a worker placeholder or a design decision remains'}


# --------------------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--summary')
    ap.add_argument('--table')
    ap.add_argument('--reload', choices=('guarded', 'always'), default='guarded')
    ap.add_argument('--static-data')
    ap.add_argument('--key', action='append', default=[])
    ap.add_argument('--platform-version', default=PROFILE['platform_version'])
    if TARGET == 'camunda8':
        ap.add_argument('--database', default='POSTGRESQL', type=str.upper, choices=('MARIADB', 'MSSQL', 'MYSQL', 'POSTGRESQL', 'ORACLE'))
        ap.add_argument('--connection-secret', default='DATAPAGE_DB_URI')
    else:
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
        decision = None
        if args.static_data:
            decision, inputs = static_decision(res, args.static_data, args.key)
            review.clear()                        # the source rule and the scope no longer matter: the data is in the model
            notes.append('static data: the source (%s %r) and the %s scope are replaced by a DMN decision table; the data is versioned with the deployment'
                         % (res['source'], res['source_name'], res['scope']))
            if res['editable'] or res['savable']:
                review.append('the page is editable or savable, but a DMN table is read-only: changes and saves are not converted')
            if len(decision['outputs']) == 1:
                col = decision['outputs'][0]['name']
                notes.append('the table has ONE output column (%s): %s' % (col, 'Camunda 8 returns the bare value, so read the variable %s directly (a list of bare values for a list page)' % res['var']
                             if TARGET == 'camunda8' else 'Camunda 7 mapDecisionResult returns a map {%s: value} (page) or a list of such maps (list)' % col))
        elif args.key:
            raise ConversionError('--key is only used with --static-data')
        spec = lookup_spec(res, args)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    var = res['var']
    guarded = args.reload == 'guarded' and decision is None
    report.update(page=res['name'], scope=res['scope'], structure=res['structure'], source=res['source'], resultVariable=var, parameters=res['params'],
                  design=('DMN decision table from static data' if decision else 'cached lookup worker' if res['scope'] != 'thread'
                          else 'process variable + guarded lookup task'),
                  lookup=spec, processBinding=({'zeebe:calledElement': {'processId': 'LoadData_' + var, 'propagateAllChildVariables': True}} if TARGET == 'camunda8'
                                               else {'camunda:calledElement': 'LoadData_' + var, 'camunda:in': 'variables=all (the parameters)', 'camunda:out': 'variables=all (the page)'}))
    if TARGET == 'camunda7':
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
        if res['params'] and decision is None:
            notes.append('Camunda 7 guard compares %s_key (the parameter values joined by "|", set by the worker) with the current values; required '
                         'parameters are assumed non-null' % var)
    if res['source'] == 'ObjOpen' and decision is None:
        notes.append('table and column names are assumptions (Pega class %s, key names %s): adjust them to the real schema'
                     % (res['lookup_class'], [k for k, _, _ in res['keys']]))
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    problems = []
    kind = 'static' if decision else 'lookup'
    if decision:
        dmn = os.path.join(args.output, var + '.dmn')
        ks = {'name': 'Pega %s' % (rule.get('pyRuleSet') or 'ruleset'), 'description': 'Source rule: %s (class %s)' % (res['key'], res['class'] or '?')}
        notes += [n for n in write_dmn_multi([decision], dmn, TARGET, history_ttl=ttl, platform_version=args.platform_version,
                                             input_data=[{'name': n, 'typeRef': None} for n in inputs], knowledge_source=ks) if n not in notes]
        problems += validate_dmn(dmn, TARGET, require_ttl=ttl is not None)
        report['files']['dmn'] = dmn
    path = os.path.join(args.output, 'LoadData_%s.bpmn' % var)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(build_bpmn(res, spec, args, kind, guarded, ttl, 'LoadData_' + var, 'Load data page %s' % res['name']))
    problems += validate_bpmn(path)
    report['files']['loadBpmn'] = path
    if res['savable'] and decision is None:
        spath = os.path.join(args.output, 'Save_%s.bpmn' % var)
        with open(spath, 'w', encoding='utf-8', newline='\n') as f:
            f.write(build_bpmn(res, spec, args, 'save', False, ttl, 'Save_' + var, 'Save data page %s' % res['name']))
        problems += validate_bpmn(spath)
        report['files']['saveBpmn'] = spath
    if problems:
        report.update(status='error', error='generated files failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
