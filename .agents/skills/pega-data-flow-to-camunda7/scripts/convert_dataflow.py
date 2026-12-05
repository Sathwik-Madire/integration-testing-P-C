#!/usr/bin/env python3
"""
Convert a Pega data flow (Rule-Decision-DDF) into Camunda artifacts: a SQL statement and a BPMN process.

A data flow is a data pipeline over many records. Camunda orchestrates, it does not process data sets, so the set-based
work (read, join, convert columns) becomes ONE SQL statement and a process pages through the result and calls the
destination for each record:

  Start / message start [/ timer] -> init (offset, batchSize) -> run SQL page -> rows? -> for each row: call the
  destination process (multi-instance) -> next page -> more? (loop) -> End

Supported (seen in a real export): Database Table data set sources, Convert shapes (mapping, constants, auto-copy),
a Merge shape (equality conditions, inner / left join, primary precedence) and an ACTIVITY destination. Everything else
(stream sources, Filter, Compose, Data Transform, Strategy, Branch, other destinations ...) stops with exit 1.

Usage
  python convert_dataflow.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER [options]
  python convert_dataflow.py --summary EXTRACTED_FOLDER        # classify every data flow of an export

Options
  -o, --output DIR          output folder (required unless --summary)
  --export-dir DIR          folder written by extract_pega_rap.py (required: data sets, properties and references are read there)
  --report FILE             also write the JSON report to FILE
  --column-map FILE         JSON: {"default": {"Prop": "column"}, "tables": {"table_name": {"Prop": "column"}}} (or a flat
                            {"Prop": "column"}); a property without an entry uses its lower-cased name (review item)
  --batch-size N            rows per page (default 500)
  --parallel                run the per-row calls in parallel (default: one after the other)
  --timer-cycle ISO         add a timer start event with this ISO 8601 cycle, e.g. R/PT24H
  --database TYPE           Camunda 8 only: database type of the SQL connector (default postgresql)
  --connection-secret NAME  Camunda 8 only: secret holding the JDBC URI (default DATAFLOW_DB_URI)
  --ack LIST                comma list of acknowledged review groups: columns, run, join, destination (or all)
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the files
  --allow-review            write the files even if some items need manual review
  --summary DIR             classify every Rule-Decision-DDF in DIR/other

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review)
  3  nothing to convert (no shapes, or only an abstract source and destination)
  1  error (wrong rule type, a source / shape / destination never seen in a real export, data set not found, invalid output)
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
from pega_dmn_common import (NUMBER_RE, PROFILES, STRING_LIT_RE, ConversionError, as_list, blank, load_rule, make_id)  # noqa: E402

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda7'
PROFILE = PROFILES[TARGET]

BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
PLATFORM = {'camunda8': ('Camunda Cloud', '8.6.0'), 'camunda7': ('Camunda Platform', '7.20.0')}
SUPPORTED = {'Data-MO-DDF-Source': 'source', 'Data-MO-DDF-Convert': 'convert', 'Data-MO-DDF-Merge': 'merge', 'Data-MO-DDF-Destination': 'destination'}
ALIASES = 'stuvwxyz'
ACK_GROUPS = ('columns', 'run', 'join', 'destination')


def _q(s):
    return quoteattr(str(s))


def text(v):
    return (v or '').strip() if isinstance(v, str) or v is None else ''


def has_content(v):
    if isinstance(v, dict):
        return any(has_content(x) for k, x in v.items() if not k.startswith(('px', 'pz')))
    if isinstance(v, list):
        return any(has_content(x) for x in v)
    return not blank(v)


def pages(value):
    return [p for p in as_list(value) if isinstance(p, dict) and has_content(p)]


def plain_prop(expr, what):
    """'.Name' or 'Name' -> 'Name'; anything else (page path, function) -> ConversionError."""
    e = text(expr)
    n = e[1:] if e.startswith('.') else e
    if not re.fullmatch(r'[A-Za-z_]\w*', n):
        raise ConversionError('%s %r is not a plain property: page paths and expressions have not been seen in a real export' % (what, expr))
    return n


# --------------------------------------------------------------------------- export lookups
_PROPS = {}


def prop_defined(export_dir, klass, prop):
    """True when a Rule-Obj-Property for exactly this class and property is in the export."""
    if export_dir not in _PROPS:
        s = set()
        for path in glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-Property', '*.xml')):
            try:
                root = ET.parse(path).getroot()
            except ET.ParseError:
                continue
            c = n = ''
            for el in root:
                if el.tag == 'pyClassName':
                    c = (el.text or '').strip().lower()
                elif el.tag == 'pyRuleName':
                    n = (el.text or '').strip().lower()
            if c and n:
                s.add((c, n))
        _PROPS[export_dir] = s
    return (klass.lower(), prop.lower()) in _PROPS[export_dir]


def find_dataset(export_dir, name, klass):
    best = None
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Decision-DataSet', '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if text(r.get('pyRuleName')).lower() == name.lower():
            same = text(r.get('pyClassName')).lower() == (klass or '').lower()
            if best is None or same or not best[0]:
                best = (same, r)
    return best[1] if best else None


def find_activity(export_dir, name):
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-Activity', '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if text(r.get('pyRuleName')).lower() == name.lower():
            return r
    return None


def find_references(export_dir, name, own_key):
    """Rules (other than the flow itself) that mention the data flow name in a field value: who runs it."""
    out = []
    for cls in ('Rule-Obj-Activity', 'Rule-Async-JobScheduler', 'Rule-Async-QueueProcessor', 'Rule-Service-REST', 'Rule-Obj-Flow'):
        for path in sorted(glob.glob(os.path.join(export_dir, 'other', cls, '*.xml'))):
            try:
                root = ET.parse(path).getroot()
            except ET.ParseError:
                continue
            for el in root.iter():
                if len(el) == 0 and (el.text or '').strip().lower() == name.lower() and el.tag not in ('pyRuleName', 'pyLabel', 'pyPurpose'):
                    out.append({'kind': cls, 'rule': os.path.basename(path)[:90]})
                    break
    return out


# --------------------------------------------------------------------------- column names
class Columns:
    def __init__(self, mapping):
        m = mapping or {}
        self.default = {k.lower(): v for k, v in (m.get('default') or {k: v for k, v in m.items() if isinstance(v, str)}).items()}
        self.tables = {t.lower(): {k.lower(): v for k, v in d.items()} for t, d in (m.get('tables') or {}).items()}
        self.assumed = []                              # (table, property) pairs that fell back to the lower-cased name

    def col(self, table, prop):
        c = self.tables.get(table.lower(), {}).get(prop.lower()) or self.default.get(prop.lower())
        if c:
            return c
        if (table, prop) not in self.assumed:
            self.assumed.append((table, prop))
        return prop.lower()


def ident(name):
    return name if re.fullmatch(r'[A-Za-z_]\w*', name) else '"%s"' % name.replace('"', '""')


def sql_literal(raw):
    v = (raw or '').strip()
    if STRING_LIT_RE.fullmatch(v) and v.startswith('"'):
        return "'%s'" % v[1:-1].replace('\\"', '"').replace("'", "''"), 'string'
    if NUMBER_RE.match(v):
        return v, 'number'
    if v.lower() in ('true', 'false'):
        return v.upper(), 'boolean'
    return None, None


# --------------------------------------------------------------------------- the relational model
class Rel:
    def __init__(self):
        self.froms = []                # ['FROM tbl s', 'LEFT JOIN tbl t ON ...']
        self.tables = []               # [(alias, table)]
        self.star = None               # alias whose columns are all selected (auto-copy)
        self.cols = {}                 # prop.lower() -> (prop, sql expression)
        self.cls = ''
        self.order = None
        self.keys = []

    def copy(self):
        r = Rel()
        r.froms, r.tables, r.star, r.cols, r.cls, r.order, r.keys = list(self.froms), list(self.tables), self.star, dict(self.cols), self.cls, self.order, list(self.keys)
        return r


class Builder:
    def __init__(self, rule, export_dir, columns, review, notes):
        self.export_dir = export_dir
        self.columns = columns
        self.review = review
        self.notes = notes
        m = rule.get('pyModelProcess')
        if not isinstance(m, dict):
            raise ConversionError('the data flow has no model (pyModelProcess)')
        self.shapes = {k: v for k, v in (m.get('pyShapes') or {}).items() if isinstance(v, dict)} if isinstance(m.get('pyShapes'), dict) else {}
        conns = m.get('pyConnectors') if isinstance(m.get('pyConnectors'), dict) else {}
        self.conns = [c for c in conns.values() if isinstance(c, dict) and text(c.get('pyFrom')) and text(c.get('pyTo'))]
        self.alias_n = 0
        self.sources = []
        self.merges = []
        self.converts = []
        self.assumed_precedence = []
        self.not_inner = False
        self.known_props = []          # output properties the destination can rely on (mapped targets, join keys)

    def kind(self, sid):
        s = self.shapes.get(sid)
        if s is None:
            raise ConversionError('a connector points to the shape %r, which is not in the flow' % sid)
        k = SUPPORTED.get(text(s.get('pxObjClass')))
        if not k:
            raise ConversionError('the shape %s is of the class %r: only Source, Convert, Merge and Destination have been seen in a real export '
                                  '(Filter, Compose, Data Transform, Strategy, Event Strategy, Text Analyzer, Branch and Sub data flow are not converted)'
                                  % (sid, text(s.get('pxObjClass'))))
        return k

    def inputs(self, sid):
        return [c for c in self.conns if text(c.get('pyTo')) == sid]

    def next_alias(self):
        if self.alias_n >= len(ALIASES):
            raise ConversionError('the flow reads more than %d tables' % len(ALIASES))
        a = ALIASES[self.alias_n]
        self.alias_n += 1
        return a

    def build(self, sid, seen=()):
        if sid in seen:
            raise ConversionError('the flow has a cycle at the shape %s' % sid)
        k = self.kind(sid)
        s = self.shapes[sid]
        if k == 'source':
            return self.source(sid, s)
        if k == 'convert':
            ins = self.inputs(sid)
            if len(ins) != 1:
                raise ConversionError('the Convert shape %s has %d inputs, expected 1' % (sid, len(ins)))
            return self.convert(sid, s, self.build(text(ins[0]['pyFrom']), seen + (sid,)))
        if k == 'merge':
            return self.merge(sid, s, seen + (sid,))
        raise ConversionError('the shape %s (%s) cannot be an input of another shape' % (sid, text(s.get('pxObjClass'))))

    # -- Source
    def source(self, sid, s):
        stype = text(s.get('pySourceType'))
        if stype.lower() != 'data set':
            raise ConversionError('the source %s has the type %r: only "Data set" sources have been seen (report definition, data flow and abstract sources are not converted)'
                                  % (sid, stype))
        name = text(s.get('pyMOName')) or text(s.get('pyRuleName'))
        klass = text(s.get('pyInputClass')) or text(s.get('pyOutputClass'))
        ds = find_dataset(self.export_dir, name, klass)
        if ds is None:
            raise ConversionError('the data set %r (source %s) is not in the export folder: export it first' % (name, sid))
        dtype = text(ds.get('pyType'))
        if dtype != 'Data-Admin-DataSet-DB':
            raise ConversionError('the data set %r has the type %r (%s): only Database Table data sets (Data-Admin-DataSet-DB) are converted; stream, Kafka, file, '
                                  'Decision Data Store, HBase, HDFS, Monte Carlo and social data sets are redesigns' % (name, dtype, text(ds.get('pyTypeLabel'))))
        cfg = ds.get('pyConfiguration') if isinstance(ds.get('pyConfiguration'), dict) else {}
        table = text(cfg.get('pyTableName'))
        if not table:
            raise ConversionError('the data set %r has no table name (pyConfiguration.pyTableName)' % name)
        keys = [plain_prop(p.get('pyKey'), 'the key of the data set %s' % name) for p in pages(cfg.get('pyKeys')) if text(p.get('pyKey'))]
        alias = self.next_alias()
        r = Rel()
        r.froms = ['FROM %s %s' % (ident(table), alias)]
        r.tables = [(alias, table)]
        r.star = alias
        r.cls = klass
        r.keys = keys
        r.order = '%s.%s' % (alias, ident(self.columns.col(table, keys[0]))) if keys else None
        self.sources.append({'shape': sid, 'dataSet': name, 'class': klass, 'table': table, 'keys': keys, 'alias': alias})
        return r

    # -- expressions
    def expr(self, raw, rel, where):
        v = text(raw)
        lit, kind = sql_literal(v)
        if lit is not None:
            return lit
        n = v[1:] if v.startswith('.') else v
        if re.fullmatch(r'[A-Za-z_]\w*', n):
            if n.lower() in rel.cols:
                return rel.cols[n.lower()][1]
            alias, table = rel.tables[0]
            return '%s.%s' % (alias, ident(self.columns.col(table, n)))
        self.review.append('%s: the expression %r is not a property or a constant: it is written as NULL and must be translated by hand (DF-R6)' % (where, v))
        return 'NULL /* TODO translate: %s */' % v.replace('*/', '* /')

    # -- Convert
    def convert(self, sid, s, rel):
        mode = text(s.get('pyMode'))
        if mode and mode.lower() != 'toplevel':
            raise ConversionError('the Convert shape %s is in %r mode: only top-level mode has been seen (embedded mode builds a nested object)' % (sid, mode))
        out = rel.copy()
        auto = text(s.get('pyDoAutoCopy')).lower() != 'false'
        if not auto:
            out.star = None
        mapped = []
        for n, p in enumerate(pages(s.get('pyMappings')), 1):
            tgt = plain_prop(p.get('pyLeftExpr'), 'the target of mapping %d of %s' % (n, sid))
            e = self.expr(p.get('pyRightExpr'), rel, 'Convert %s mapping %d' % (sid, n))
            if rel.star and tgt.lower() not in rel.cols and prop_defined(self.export_dir, rel.cls, tgt):
                self.review.append('Convert %s maps %s, which is also a property of the class %s: the SELECT returns that column twice (the table column through "%s.*" and '
                                   'the mapped value); list the columns explicitly (DF-R9)' % (sid, tgt, rel.cls, rel.star))
            out.cols[tgt.lower()] = (tgt, e)
            mapped.append(tgt)
        out.cls = text(s.get('pyOutputClass')) or rel.cls
        self.converts.append({'shape': sid, 'toClass': out.cls, 'autoCopy': auto, 'mapped': mapped})
        for t in mapped:
            if t not in self.known_props:
                self.known_props.append(t)
        return out

    # -- Merge
    def merge(self, sid, s, seen):
        prim_id = text(s.get('pyPrimaryInputSubscript'))
        ins = [text(c['pyFrom']) for c in self.inputs(sid)]
        if len(ins) != 2 or prim_id not in ins:
            raise ConversionError('the Merge shape %s must have exactly two inputs, one of them the primary (pyPrimaryInputSubscript = %r); found %s' % (sid, prim_id, ins))
        sec_id = [i for i in ins if i != prim_id][0]
        prec = text(s.get('pyUsePrimaryPathForConflicts'))
        if prec != 'Primary':
            raise ConversionError('the Merge shape %s resolves conflicts with %r: only "Primary" has been seen in a real export' % (sid, prec))
        prim = self.build(prim_id, seen)
        sec = self.build(sec_id, seen)
        if len(sec.froms) != 1:
            raise ConversionError('the secondary input of the Merge %s is itself a join: only a data set (with Convert shapes) has been seen as a secondary input' % sid)
        conds = pages(s.get('pyMergeConditions'))
        if not conds:
            raise ConversionError('the Merge shape %s has no merge condition' % sid)
        on = []
        for n, c in enumerate(conds, 1):
            lp = plain_prop(c.get('pyLeftExpr'), 'the left side of condition %d of %s' % (n, sid))
            rp = plain_prop(c.get('pyRightExpr'), 'the right side of condition %d of %s' % (n, sid))
            on.append('%s = %s' % (self.expr('.' + lp, prim, sid), self.expr('.' + rp, sec, sid)))
            for p in (lp,):
                if p not in self.known_props:
                    self.known_props.append(p)
        inner = text(s.get('pyIsInnerJoin')).lower() == 'true'
        alias, table = sec.tables[0]
        out = prim.copy()
        out.froms = prim.froms + ['%s JOIN %s %s ON %s' % ('INNER' if inner else 'LEFT', ident(table), alias, ' AND '.join(on))]
        out.tables = prim.tables + sec.tables
        out.cls = text(s.get('pyOutputClass')) or prim.cls
        dropped = []
        for key, (prop, e) in sec.cols.items():
            if key in prim.cols or prop_defined(self.export_dir, prim.cls, prop):
                dropped.append(prop)
            else:
                out.cols[key] = (prop, e)
        if dropped:
            self.review.append('Merge %s: the properties %s exist on the primary side, so the primary value is kept and the secondary value is discarded (primary precedence) (DF-R5)'
                               % (sid, ', '.join(sorted(dropped))))
        if not inner:
            self.not_inner = True
            self.review.append('Merge %s is not an inner join: records without a match continue through the flow (LEFT JOIN); a later shape that assumes a match '
                               'treats them as matched (DF-R3)' % sid)
        self.merges.append({'shape': sid, 'primary': prim_id, 'secondary': sec_id, 'join': 'INNER' if inner else 'LEFT', 'on': on, 'discardedSecondary': sorted(dropped)})
        return out


# --------------------------------------------------------------------------- reading the whole flow
def read(rule, export_dir, columns, review, notes):
    cls = text(rule.get('pxObjClass'))
    if cls.lower() != 'rule-decision-ddf':
        raise ConversionError('pxObjClass is %r, expected Rule-Decision-DDF' % cls)
    name = text(rule.get('pyRuleName'))
    if not name:
        raise ConversionError('the data flow has no name')
    b = Builder(rule, export_dir, columns, review, notes)
    if not b.shapes:
        return None
    kinds = {sid: b.kind(sid) for sid in b.shapes}
    dests = [sid for sid, k in kinds.items() if k == 'destination']
    if len(dests) != 1:
        raise ConversionError('the flow has %d Destination shapes, expected exactly 1 (Branch is not converted)' % len(dests))
    d = b.shapes[dests[0]]
    dtype = text(d.get('pyDestinationType'))
    if dtype.lower() == 'abstract' and all(k in ('source', 'destination') for k in kinds.values()) and len(kinds) <= 2:
        return None
    if dtype.lower() != 'activity':
        raise ConversionError('the destination has the type %r: only an Activity destination has been seen (data set, case, data flow and abstract destinations are not converted)' % dtype)
    act = text(d.get('pyRuleName')) or text(d.get('pyMOName'))
    if not act:
        raise ConversionError('the Activity destination names no activity')
    ins = b.inputs(dests[0])
    if len(ins) != 1:
        raise ConversionError('the destination has %d inputs, expected 1' % len(ins))
    unreachable = []
    rel = b.build(text(ins[0]['pyFrom']))
    used = {s['shape'] for s in b.sources} | {m['shape'] for m in b.merges} | {c['shape'] for c in b.converts} | {dests[0]}
    unreachable = sorted(set(b.shapes) - used)
    if unreachable:
        raise ConversionError('the shapes %s do not lead to the destination: only a flow that ends in one destination is converted' % ', '.join(unreachable))
    return {'name': name, 'id': make_id(name), 'key': rule.get('pzInsKey') or name, 'class': text(rule.get('pyClassName')), 'rel': rel, 'builder': b,
            'activity': act, 'activityProcess': 'Activity_' + make_id(act), 'destClass': text(d.get('pyInputClass'))}


# --------------------------------------------------------------------------- SQL
def build_sql(res):
    rel = res['rel']
    sel = []
    if rel.star:
        sel.append('%s.*' % rel.star)
    for key, (prop, e) in rel.cols.items():
        sel.append('%s AS %s' % (e, ident(prop.lower())))
    if not sel:
        raise ConversionError('the flow selects no column')
    lines = ['SELECT ' + ',\n       '.join(sel)] + list(rel.froms)
    if rel.order:
        lines.append('ORDER BY %s' % rel.order)
    lines.append('LIMIT :batchSize OFFSET :offset')
    return '-- Converted from Pega data flow %s (%s)\n-- Dialect: LIMIT / OFFSET (PostgreSQL, MySQL); adjust for other databases.\n%s;\n' % (res['name'], res['key'], '\n'.join(lines))


# --------------------------------------------------------------------------- BPMN
SIZE = {'start': (36, 36), 'mstart': (36, 36), 'tstart': (36, 36), 'end': (36, 36), 'gateway': (50, 50), 'task': (110, 80), 'service': (110, 80), 'call': (110, 80)}
TAG = {'start': 'startEvent', 'mstart': 'startEvent', 'tstart': 'startEvent', 'end': 'endEvent', 'gateway': 'exclusiveGateway', 'task': 'task',
       'service': 'serviceTask', 'call': 'callActivity', 'sub': 'subProcess'}


def dims(n):
    return (n['w'], n['h']) if n['kind'] == 'sub' else SIZE[n['kind']]


def emit_flow_elements(nodes, flows, L, indent):
    for nid, n in nodes.items():
        inc = ''.join('<bpmn:incoming>%s</bpmn:incoming>' % f['id'] for f in flows if f['dst'] == nid)
        out = ''.join('<bpmn:outgoing>%s</bpmn:outgoing>' % f['id'] for f in flows if f['src'] == nid)
        dflt = next((f['id'] for f in flows if f['src'] == nid and f.get('default')), None)
        attrs = n.get('attrs', '') + (' default=%s' % _q(dflt) if dflt and n['kind'] == 'gateway' else '')
        t = TAG[n['kind']]
        L.append('%s<bpmn:%s id=%s name=%s%s>' % (indent, t, _q(nid), _q(n['name']), attrs))
        if n.get('doc'):
            L.append('%s  <bpmn:documentation>%s</bpmn:documentation>' % (indent, escape(n['doc'])))
        if n.get('ext'):
            L.append('%s  <bpmn:extensionElements>%s</bpmn:extensionElements>' % (indent, n['ext']))
        L.append('%s  %s%s%s' % (indent, inc, out, n.get('inner', '')))
        if n['kind'] == 'sub':
            emit_flow_elements(n['children'], n['child_flows'], L, indent + '  ')
            emit_flows(n['child_flows'], L, indent + '  ')
        L.append('%s</bpmn:%s>' % (indent, t))


def emit_flows(flows, L, indent):
    for f in flows:
        nm = ' name=%s' % _q(f['name']) if f.get('name') else ''
        if f.get('cond'):
            L.append('%s<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">%s'
                     '</bpmn:conditionExpression></bpmn:sequenceFlow>' % (indent, _q(f['id']), _q(f['src']), _q(f['dst']), nm, escape(f['cond'])))
        else:
            L.append('%s<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s/>' % (indent, _q(f['id']), _q(f['src']), _q(f['dst']), nm))


def emit_di(nodes, flows, L, allnodes):
    for nid, n in nodes.items():
        w, h = dims(n)
        L.append('    <bpmndi:BPMNShape id="%s_di" bpmnElement=%s%s><dc:Bounds x="%d" y="%d" width="%d" height="%d"/></bpmndi:BPMNShape>'
                 % (nid, _q(nid), ' isMarkerVisible="true"' if n['kind'] == 'gateway' else ' isExpanded="true"' if n['kind'] == 'sub' else '',
                    n['cx'] - w // 2, n['cy'] - h // 2, w, h))
        if n['kind'] == 'sub':
            emit_di(n['children'], n['child_flows'], L, allnodes)
    for f in flows:
        s, d = allnodes[f['src']], allnodes[f['dst']]
        sw, sh = dims(s)
        dw, dh = dims(d)
        if f.get('route') == 'under':
            lane = f['lane']
            pts = [(s['cx'], s['cy'] + sh // 2), (s['cx'], lane), (d['cx'], lane), (d['cx'], d['cy'] + dh // 2)]
        elif s['cy'] == d['cy']:
            pts = [(s['cx'] + sw // 2, s['cy']), (d['cx'] - dw // 2, d['cy'])]
        else:
            mx = (s['cx'] + sw // 2 + d['cx'] - dw // 2) // 2
            pts = [(s['cx'] + sw // 2, s['cy']), (mx, s['cy']), (mx, d['cy']), (d['cx'] - dw // 2, d['cy'])]
        L.append('    <bpmndi:BPMNEdge id="%s_di" bpmnElement=%s>%s</bpmndi:BPMNEdge>' % (f['id'], _q(f['id']), ''.join('<di:waypoint x="%d" y="%d"/>' % p for p in pts)))


def emit_bpmn(nodes, flows, proc_id, proc_name, ttl, platform_version, messages=()):
    c7 = TARGET == 'camunda7'
    plat, plat_v = PLATFORM[TARGET]
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
         'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
         'xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" '
         'modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"',
            proc_id, _q(plat), _q(platform_version or plat_v))]
    L += ['  <bpmn:message id=%s name=%s/>' % (_q(i), _q(nm)) for i, nm in messages]
    L.append('  <bpmn:process id=%s name=%s isExecutable="true"%s>' % (_q(proc_id), _q(proc_name), ' camunda:historyTimeToLive=%s' % _q(ttl) if c7 and ttl else ''))
    emit_flow_elements(nodes, flows, L, '    ')
    emit_flows(flows, L, '    ')
    L.append('  </bpmn:process>')
    L.append('  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement=%s>' % _q(proc_id))
    allnodes = dict(nodes)
    for n in nodes.values():
        if n['kind'] == 'sub':
            allnodes.update(n['children'])
    emit_di(nodes, flows, L, allnodes)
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
    containers = [root.find(B + 'process')] + list(root.iter(B + 'subProcess'))
    for c in containers:
        flows = {f.get('id'): f for f in c.findall(B + 'sequenceFlow')}
        for f in flows.values():
            for a in ('sourceRef', 'targetRef'):
                if f.get(a) not in ids:
                    problems.append('flow %s: %s does not resolve' % (f.get('id'), a))
        for n in c:
            if not n.get('id') or n.tag == B + 'sequenceFlow' or n.tag in (B + 'documentation', B + 'extensionElements', B + 'multiInstanceLoopCharacteristics'):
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
                    problems.append('gateway %s: it has no default flow' % n.get('id'))
                for o in [o.text for o in n.findall(B + 'outgoing')]:
                    if o != d and flows[o].find(B + 'conditionExpression') is None:
                        problems.append('gateway %s: unconditional non-default flow %s' % (n.get('id'), o))
    di = '{http://www.omg.org/spec/BPMN/20100524/DI}'
    shapes = {e.get('bpmnElement') for e in root.iter(di + 'BPMNShape')}
    for el in root.iter():
        if el.tag in (di + 'BPMNShape', di + 'BPMNEdge') and el.get('bpmnElement') not in ids:
            problems.append('diagram element %s refers to a missing element' % el.get('id'))
    for c in containers:
        for n in c:
            if n.get('id') and n.tag != B + 'sequenceFlow' and n.get('id') not in shapes:
                problems.append('%s has no diagram shape' % n.get('id'))
    return problems


def build_process(res, args, ttl, sql):
    """Return (bpmn text, notes about the connector)."""
    c7 = TARGET == 'camunda7'
    pid = 'Dataflow_' + res['id']
    known = res['builder'].known_props
    rel = res['rel']
    alias_of = {p.lower(): p.lower() for p in known}
    y = 220
    nodes, flows = {}, []
    sql = chr(10).join(l for l in sql.splitlines() if not l.startswith('--')).strip() + chr(10)   # the header comments stay in the .sql file

    def node(nid, kind, name, cx, cy, **kw):
        nodes[nid] = dict(kind=kind, name=name, cx=cx, cy=cy, **kw)

    def flow(src, dst, **kw):
        flows.append(dict(id='Flow_%d' % (len(flows) + 1), src=src, dst=dst, **kw))
    node('Start', 'start', 'Data flow %s called' % res['name'], 80, y)
    node('Start_Message', 'mstart', 'Data flow %s started by message' % res['name'], 80, y - 90,
         inner='<bpmn:messageEventDefinition messageRef="Message_%s"/>' % res['id'])
    starts = ['Start', 'Start_Message']
    if args.timer_cycle:
        node('Start_Timer', 'tstart', 'Data flow %s on schedule' % res['name'], 80, y - 180,
             inner='<bpmn:timerEventDefinition><bpmn:timeCycle xsi:type="bpmn:tFormalExpression">%s</bpmn:timeCycle></bpmn:timerEventDefinition>' % escape(args.timer_cycle))
        starts.append('Start_Timer')
    init_ext = (('<zeebe:ioMapping><zeebe:output source="=0" target="offset"/><zeebe:output source="=%d" target="batchSize"/></zeebe:ioMapping>' % args.batch_size) if not c7 else
                '<camunda:inputOutput><camunda:outputParameter name="offset">${0}</camunda:outputParameter>'
                '<camunda:outputParameter name="batchSize">${%d}</camunda:outputParameter></camunda:inputOutput>' % args.batch_size)
    node('Task_Init', 'task', 'Start at the first page', 250, y, ext=init_ext,
         doc='Sets the paging variables: offset = 0, batchSize = %d. The trigger of the Pega data flow (run options) is not stored in the rule: decide how this process is started.' % args.batch_size)
    if c7:
        qattrs, qext = (' camunda:type="external" camunda:topic=%s' % _q('pega-dataflow-' + res['id']),
                        '<camunda:inputOutput><camunda:inputParameter name="query">%s</camunda:inputParameter><camunda:inputParameter name="batchSize">${batchSize}</camunda:inputParameter>'
                        '<camunda:inputParameter name="offset">${offset}</camunda:inputParameter></camunda:inputOutput>' % escape(sql))
        qdoc = ('Camunda 7 has no official database connector. Implement an external task worker for the topic pega-dataflow-%s that runs the SQL (also in %s.sql) '
                'with batchSize and offset and completes with the variable rows (an array of objects, one per row, keys = the lower-cased column names).' % (res['id'], res['id']))
    else:
        ins = [('database', args.database), ('connection.authType', 'uri'), ('connection.uri', '{{secrets.%s}}' % args.connection_secret), ('data.query', sql.rstrip(';\n') + ';'),
               ('data.variables', '={batchSize: batchSize, offset: offset}'), ('data.returnResults', '=true')]
        qattrs = ''
        qext = ('<zeebe:taskDefinition type="io.camunda:connector-jdbc:1" retries="3"/><zeebe:ioMapping>%s</zeebe:ioMapping>'
                '<zeebe:taskHeaders><zeebe:header key="resultExpression" value=%s/></zeebe:taskHeaders>'
                % (''.join('<zeebe:input source=%s target=%s/>' % (_q(v), _q(k)) for k, v in ins), _q('={rows: response.resultSet}')))
        qdoc = ('SQL connector task (element template "Execute SQL Statement on Database", io.camunda:connector-jdbc:1). Set the database type and create the secret %s with the '
                'JDBC URI. The result expression assumes the connector response variable is named `response` (resultSet = list of row objects); verify in Modeler. '
                'The statement is also in %s.sql.' % (args.connection_secret, res['id']))
    node('Task_Query', 'service', 'Read the next page (SQL)', 420, y, attrs=qattrs, ext=qext, doc=qdoc)
    empty = '${rows == null || rows.size() == 0}' if c7 else '=count(rows) = 0'
    more = '${rows.size() == batchSize}' if c7 else '=count(rows) = batchSize'
    node('Gateway_Rows', 'gateway', 'Any rows?', 580, y)
    # sub-process: one call of the destination process per row
    props = [p.lower() for p in known]
    if c7:
        call_attrs = ' calledElement=%s camunda:calledElementBinding="latest"' % _q(res['activityProcess'])
        call_ext = '<camunda:in sourceExpression="${row}" target="row"/>' + ''.join('<camunda:in sourceExpression="${row.%s}" target=%s/>' % (p, _q(k)) for p, k in zip(props, known))
        mi = ('<bpmn:multiInstanceLoopCharacteristics isSequential="%s" camunda:collection="${rows}" camunda:elementVariable="row"/>' % ('false' if args.parallel else 'true'))
        sub_ext = ''
        sub_inner = mi
    else:
        call_attrs = ''
        call_ext = ('<zeebe:calledElement processId=%s propagateAllChildVariables="false"/><zeebe:ioMapping><zeebe:input source="=row" target="row"/>%s</zeebe:ioMapping>'
                    % (_q(res['activityProcess']), ''.join('<zeebe:input source=%s target=%s/>' % (_q('=row.' + p), _q(k)) for p, k in zip(props, known))))
        mi = ('<bpmn:multiInstanceLoopCharacteristics isSequential="%s"><bpmn:extensionElements><zeebe:loopCharacteristics inputCollection="=rows" inputElement="row"/>'
              '</bpmn:extensionElements></bpmn:multiInstanceLoopCharacteristics>' % ('false' if args.parallel else 'true'))
        sub_ext = ''
        sub_inner = mi
    sx, sw = 790, 420
    child_nodes = {
        'Start_Row': dict(kind='start', name='Row', cx=sx - sw // 2 + 50, cy=y),
        'Call_Destination': dict(kind='call', name=('Call %s for the row' % res['activity'])[:90], cx=sx, cy=y, attrs=call_attrs, ext=call_ext,
                                 doc='Pega destination: the activity %s runs for each record. The process %s is the converted activity (convert it first; no activity converter exists yet). '
                                     'The row is in the variable row (keys = the lower-cased column names); the properties %s are also mapped to variables of the same names.'
                                     % (res['activity'], res['activityProcess'], ', '.join(known) or '(none)')),
        'End_Row': dict(kind='end', name='Row done', cx=sx + sw // 2 - 50, cy=y)}
    child_flows = [dict(id='Flow_s1', src='Start_Row', dst='Call_Destination'), dict(id='Flow_s2', src='Call_Destination', dst='End_Row')]
    # the sub-process element: extension elements go through "inner" (the multi-instance block) so that they stay in schema order
    nodes['SubProcess_Rows'] = dict(kind='sub', name='For each row', cx=sx, cy=y, w=sw, h=190, children=child_nodes, child_flows=child_flows, inner=sub_inner, attrs='')
    node('Task_Next', 'task', 'Next page', 1010 + 100, y, ext=(('<zeebe:ioMapping><zeebe:output source="=offset + batchSize" target="offset"/></zeebe:ioMapping>') if not c7 else
                                                         '<camunda:inputOutput><camunda:outputParameter name="offset">${offset + batchSize}</camunda:outputParameter></camunda:inputOutput>'))
    node('Gateway_More', 'gateway', 'Full page?', 1280, y)
    node('End', 'end', 'Data flow %s done' % res['name'], 1420, y)
    for s in starts:
        flow(s, 'Task_Init')
    flow('Task_Init', 'Task_Query')
    flow('Task_Query', 'Gateway_Rows')
    flow('Gateway_Rows', 'End', name='no rows', cond=empty, route='under', lane=y + 170)
    flow('Gateway_Rows', 'SubProcess_Rows', default=True)
    flow('SubProcess_Rows', 'Task_Next')
    flow('Task_Next', 'Gateway_More')
    flow('Gateway_More', 'Task_Query', name='full page: next', cond=more, route='under', lane=y + 230)
    flow('Gateway_More', 'End', default=True, name='last page')
    return emit_bpmn(nodes, flows, pid, 'Data flow %s' % res['name'], ttl, args.platform_version, messages=[('Message_' + res['id'], pid)])


# --------------------------------------------------------------------------- driver
def load_columns(path):
    if not path:
        return Columns(None)
    try:
        with open(path, encoding='utf-8') as f:
            return Columns(json.load(f))
    except (OSError, ValueError) as e:
        raise ConversionError('cannot read the column map %s: %s' % (path, e))


def convert(rule, export_dir, columns):
    review, notes = [], []
    res = read(rule, export_dir, columns, review, notes)
    return res, review, notes


def summary(folder):
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Decision-DDF', '*.xml'))):
        try:
            res, review, notes = convert(load_rule(path), folder, Columns(None))
            if res is None:
                code, why = 3, []
            else:
                build_sql(res)
                review.append('column names assumed, run mode and trigger unknown, destination activity not converted')
                code, why = 2, review
        except ConversionError as e:
            code, why = 1, [str(e)]
        rows.append({'file': os.path.basename(path)[:120], 'exit': code, 'why': why})
    n = len(rows)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    pct = lambda x: round(100.0 * x / n, 1) if n else None  # noqa: E731
    return {'folder': folder, 'dataFlows': n, 'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1],
            'percentConvertible': pct(cnt[0] + cnt[2]), 'rules': rows,
            'note': 'every conversion needs review at least for the assumed column names and the unknown trigger; "convertible" includes those that need review'}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--column-map')
    ap.add_argument('--batch-size', type=int, default=500)
    ap.add_argument('--parallel', action='store_true')
    ap.add_argument('--timer-cycle')
    ap.add_argument('--database', default='postgresql')
    ap.add_argument('--connection-secret', default='DATAFLOW_DB_URI')
    ap.add_argument('--ack', default='')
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
    ack = set(ACK_GROUPS) if args.ack.strip().lower() == 'all' else {a.strip().lower() for a in args.ack.split(',') if a.strip()}
    bad = ack - set(ACK_GROUPS)
    if bad:
        ap.error('--ack: unknown group(s) %s (use %s or all)' % (', '.join(sorted(bad)), ', '.join(ACK_GROUPS)))
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else args.history_ttl
    report = {'input': args.rule_xml, 'target': TARGET, 'status': None, 'files': {}, 'review': [], 'notes': []}
    review, notes = report['review'], report['notes']

    def finish(code):
        report['exit'] = code
        text_ = json.dumps(report, indent=1, ensure_ascii=False)
        print(text_)
        if args.report:
            with open(args.report, 'w', encoding='utf-8') as f:
                f.write(text_ + '\n')
        return code

    try:
        if args.batch_size < 1:
            raise ConversionError('--batch-size must be at least 1')
        rule = load_rule(args.rule_xml)
        if text(rule.get('pxObjClass')).lower() != 'rule-decision-ddf':
            raise ConversionError('pxObjClass is %r, expected Rule-Decision-DDF' % text(rule.get('pxObjClass')))
        if not args.export_dir:
            raise ConversionError('--export-dir is required: the data sets, properties and references are read from the export folder')
        columns = load_columns(args.column_map)
        res = read(rule, args.export_dir, columns, review, notes)
        if res is None:
            report['status'] = 'empty'
            return finish(3)
        sql = build_sql(res)
        bpmn_text = build_process(res, args, ttl, sql)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    b = res['builder']
    act_found = find_activity(args.export_dir, res['activity']) is not None
    refs = find_references(args.export_dir, res['name'], res['key'])
    pid = 'Dataflow_' + res['id']
    report.update(dataFlow=res['name'], processId=pid, messageName=pid, sources=b.sources, converts=b.converts, merges=b.merges,
                  destination={'type': 'Activity', 'activity': res['activity'], 'processId': res['activityProcess'], 'activityInExport': act_found},
                  knownProperties=b.known_props, references=refs, batchSize=args.batch_size,
                  columnsAssumed=[{'table': t, 'property': p, 'column': p.lower()} for t, p in columns.assumed],
                  processBinding=({'zeebe:calledElement': {'processId': pid, 'propagateAllChildVariables': True}} if TARGET == 'camunda8'
                                  else {'camunda:calledElement': pid, 'camunda:in': 'variables=all', 'camunda:out': 'variables=all'}))
    pending = []
    if columns.assumed and 'columns' not in ack:
        pending.append('column names are assumed for %s (the export has no property-to-column mapping): the lower-cased property name is used; check the table columns or pass --column-map (DF-R1)'
                       % ', '.join('%s.%s' % (t, p) for t, p in columns.assumed))
    if 'run' not in ack:
        pending.append('the run mode and the trigger of the data flow are not stored in the rule (they belong to the run options): decide how %s is started (a timer start with --timer-cycle, '
                       'a message named %s, a call activity or the process-start API), the batch size (%d) and the concurrency (DF-R2)' % (pid, pid, args.batch_size))
        pending.append('no failure threshold is stored: a failing row raises an incident in the call activity (retries and what happens to the rest of the run are your decision) (DF-R7)')
        if not refs:
            pending.append('nothing in the export runs the data flow %s (no activity, scheduler, queue processor, service or flow mentions it) (DF-R8)' % res['name'])
    if 'destination' not in ack:
        pending.append('the destination activity %s must be converted to the process %s%s (no activity converter exists yet) (DF-R4)'
                       % (res['activity'], res['activityProcess'], '' if act_found else ' and it is not in the export'))
    # review items raised while building: join (DF-R3, DF-R5) are acknowledged with "join"; the others stay
    kept = []
    for r in review:
        if ('(DF-R3)' in r or '(DF-R5)' in r) and 'join' in ack:
            continue
        kept.append(r)
    review[:] = kept + pending
    notes.append('the SQL is in %s.sql: it selects every column of the primary table ("%s.*", the Pega auto-copy), the mapped columns as aliases and orders by the first key of the primary data set; '
                 'LIMIT / OFFSET paging assumes PostgreSQL or MySQL' % (res['id'], b.sources[0]['alias']))
    notes.append('the secondary input contributes only its mapped properties and the join keys: other properties that Pega auto-copies from the secondary side are not selected')
    notes.append('paging uses ORDER BY + OFFSET: if the destination changes the rows that the SQL selects (for example a status filter you add later), use keyset paging (WHERE key > :lastKey) instead')
    notes.append('Pega may process a record more than once after a node failure and a run can be repeated: the destination process should be safe to repeat')
    notes.append('rows are held in the variable rows (one page of %d): keep pages small (Camunda 8 limits the size of variables per job; the default limit is 4 MB, to verify for your version)' % args.batch_size)
    if TARGET == 'camunda8':
        notes.append('Camunda 8: the SQL runs in the SQL (JDBC) connector; per-row calls use a multi-instance sub-process (%s); the destination process receives the row in the variable row'
                     % ('parallel' if args.parallel else 'sequential'))
    else:
        notes.append('Camunda 7: the SQL runs in an external task worker (there is no official database connector); per-row calls use a multi-instance sub-process (%s) over the variable rows; '
                     'the rows variable must be a list of maps (for example JSON read with Spin); to verify on your engine version' % ('parallel' if args.parallel else 'sequential'))
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    bpmn = os.path.join(args.output, '%s.bpmn' % pid)
    with open(bpmn, 'w', encoding='utf-8', newline='\n') as f:
        f.write(bpmn_text)
    sqlp = os.path.join(args.output, '%s.sql' % res['id'])
    with open(sqlp, 'w', encoding='utf-8', newline='\n') as f:
        f.write(sql)
    problems = validate_bpmn(bpmn)
    report['files'] = {'bpmn': bpmn, 'sql': sqlp}
    if problems:
        report.update(status='error', error='generated file failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
