#!/usr/bin/env python3
"""
Convert the SPIN-OFFS of a Pega flow (Rule-Obj-Flow) into Camunda BPMN fragments, pinned to Camunda 7.24 and Camunda 8.9.

A Pega spin-off is a subprocess shape of a flow with the Spin-off option: the parent flow starts another flow and carries on
without waiting. In the XML it is a shape with pySpinOff = true AND the class Data-MO-Activity-SubProcess-Spinoff. A Camunda call
activity always waits, so the script chooses by a fixed rule between two ways:

  Option I  (separate process instance)  the spin-off becomes a SIGNAL throw event in the parent flow's process and the spun-off
            flow's process starts with a SIGNAL start event. Chosen when the spun-off flow (and the flows it calls) has no
            assignment and no approval (automation only).
  Option P  (parallel branch)            the spin-off becomes a parallel gateway: one branch continues the parent, the other runs
            the spun-off flow as a call activity (no join). Chosen when the spun-off flow contains an assignment or an approval.

The flows themselves are not converted by this script: it writes ONE file with the BPMN fragments to put into the process of the
parent flow and of the spun-off flow (Spinoff_<Flow>.fragments.xml), and the same fragments in the JSON report. Only settings seen
in a real export are converted; anything else stops with exit 1.

Usage
  python convert_spinoff.py FLOW.xml -o OUTDIR --export-dir EXTRACTED_FOLDER [options]
  python convert_spinoff.py --summary EXTRACTED_FOLDER        # every flow of an export: how many spin-offs, which option, exit code

Options
  -o, --output DIR          output folder (required unless --summary)
  --export-dir DIR          folder written by extract_pega_rap.py (required: the spun-off flows are read from it)
  --report FILE             also write the JSON report to FILE
  --spinoff-mode i|p        force Option I or Option P for every spin-off (default: the rule above)
  --variables LIST          variables passed to the spun-off process, comma separated (default: caseId on Camunda 8.9, all on Camunda 7.24)
  --ack LIST                acknowledged review groups, comma separated: behaviour, data, signal, variables, flows, failure, lifetime (or all)
  --history-ttl DAYS        Camunda 7.24 only: stated in the notes (the fragments do not contain a process element)
  --platform-version V      stated in the notes
  --allow-review            write the file even if some items need manual review
  --summary DIR             classify every flow in DIR/other/Rule-Obj-Flow

Exit codes
  0  converted, nothing to review
  2  needs manual review (the file is written only with --allow-review)
  3  nothing to convert (no spin-off shape in the flow)
  1  error (a spin-off setting never seen in a real export, a spin-off-like shape, a missing spun-off flow, invalid output)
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
from pega_dmn_common import ConversionError, load_rule, make_id  # noqa: E402

# The ONLY difference between the Camunda 7.24 and Camunda 8.9 copies of this script is this line.
TARGET = 'camunda8'
VERSIONS = {'camunda8': '8.9.0', 'camunda7': '7.24.0'}
BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
ACK_GROUPS = ('behaviour', 'data', 'signal', 'variables', 'flows', 'failure', 'lifetime')
SPIN_CLASS = 'Data-MO-Activity-SubProcess-Spinoff'
VAR_RE = re.compile(r'^[A-Za-z_]\w*$')


def _q(s):
    return quoteattr(str(s))


def text(v):
    return (v or '').strip() if isinstance(v, str) or v is None else ''


def is_true(v):
    return text(v).lower() == 'true'


# --------------------------------------------------------------------------- export lookups
class Export:
    def __init__(self, folder):
        self.flows = {}
        for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-Flow', '*.xml'))):
            try:
                r = load_rule(path)
            except ConversionError:
                continue
            if text(r.get('pxObjClass')).lower() == 'rule-obj-flow' and text(r.get('pyRuleName')):
                self.flows.setdefault(text(r['pyRuleName']).lower(), []).append(r)

    def flow(self, name, klass):
        rules = self.flows.get(name.lower()) or []
        for r in rules:
            if text(r.get('pyClassName')) == klass:
                return r
        return rules[0] if rules else None


def find_key_values(v, key, out):
    if isinstance(v, dict):
        for k, x in v.items():
            if k == key and isinstance(x, str) and x.strip():
                out.append(x.strip())
            find_key_values(x, key, out)
    elif isinstance(v, list):
        for x in v:
            find_key_values(x, key, out)
    return out


def shapes_of(rule):
    m = rule.get('pyModelProcess')
    if isinstance(m, dict) and isinstance(m.get('pyShapes'), dict):
        return {k: v for k, v in m['pyShapes'].items() if isinstance(v, dict)}
    return {}


def connectors_of(rule):
    m = rule.get('pyModelProcess')
    if isinstance(m, dict) and isinstance(m.get('pyConnectors'), dict):
        return [c for c in m['pyConnectors'].values() if isinstance(c, dict)]
    return []


def has_values(d):
    """A parameter page holds a value other than Pega's own px* / pz* stamps."""
    return isinstance(d, dict) and any(isinstance(v, str) and v.strip() for k, v in d.items() if not k.startswith(('px', 'pz')))


# --------------------------------------------------------------------------- reading
def analyse_callee(name, klass, export, seen=None):
    """The spun-off flow and every flow it calls: assignments, approvals, nested spin-offs. -> dict or None if the flow is not in the export."""
    seen = seen if seen is not None else set()
    rule = export.flow(name, klass)
    if rule is None:
        return None
    key = text(rule.get('pyRuleName')).lower()
    out = {'flows': [text(rule.get('pyRuleName'))], 'assignments': 0, 'approvals': 0, 'spinoffs': 0, 'missing': []}
    if key in seen:
        return out
    seen.add(key)
    for sid, s in shapes_of(rule).items():
        cls = text(s.get('pxObjClass'))
        if cls.startswith('Data-MO-Activity-Assignment'):
            out['assignments'] += 1
        if cls.startswith('Data-MO-Activity-SubProcess') and text(s.get('pyImplementation')) == 'pxApproval':
            out['approvals'] += 1
        if is_true(s.get('pySpinOff')):
            out['spinoffs'] += 1
        called = []
        for v in find_key_values(s, 'pyImplementation', []) + find_key_values(s, 'pyFlowName', []):
            if v.lower() in export.flows and v.lower() != key and v not in called:
                called.append(v)
        for c in called:
            sub = analyse_callee(c, klass, export, seen)
            if sub:
                for k in ('assignments', 'approvals', 'spinoffs'):
                    out[k] += sub[k]
                out['flows'] += [f for f in sub['flows'] if f not in out['flows']]
    return out


def on_cycle(sid, conns):
    nxt = {}
    for c in conns:
        nxt.setdefault(text(c.get('pyFrom')), []).append(text(c.get('pyTo')))
    seen, stack = set(), list(nxt.get(sid, []))
    while stack:
        n = stack.pop()
        if n == sid:
            return True
        if n in seen:
            continue
        seen.add(n)
        stack.extend(nxt.get(n, []))
    return False


def read_flow(rule, export, mode):
    """-> {'name', 'spinoffs': [...]} (spinoffs empty if the flow has none)."""
    if text(rule.get('pxObjClass')).lower() != 'rule-obj-flow':
        raise ConversionError('pxObjClass is %r, expected Rule-Obj-Flow' % text(rule.get('pxObjClass')))
    name = text(rule.get('pyRuleName'))
    klass = text(rule.get('pyClassName'))
    shapes = shapes_of(rule)
    conns = connectors_of(rule)
    by_id = {sid: text(s.get('pyMOName')) or sid for sid, s in shapes.items()}
    notes = []
    spinoffs = []
    for sid, s in shapes.items():
        cls = text(s.get('pxObjClass'))
        flag = is_true(s.get('pySpinOff'))
        is_class = cls.lower().endswith('-spinoff')
        if flag != is_class:
            raise ConversionError('the shape %r (%s) has pySpinOff = %r but the class %r: a spin-off has both pySpinOff = true and the class %s; this is a spin-off-like shape and is not converted'
                                  % (by_id[sid], sid, text(s.get('pySpinOff')), cls, SPIN_CLASS))
        if not flag:
            if 'splitforeach' in cls.lower().replace('-', ''):
                notes.append('the flow has a Split For Each shape (%s): a spin-off inside it would start many instances; none is converted if the spin-off is on its path' % sid)
            continue
        if cls != SPIN_CLASS:
            raise ConversionError('the shape %r has the class %r: only %s has been seen in a real export' % (by_id[sid], cls, SPIN_CLASS))
        where = 'spin-off %r (%s)' % (by_id[sid], sid)
        callee = text(s.get('pyImplementation'))
        if not callee:
            raise ConversionError('%s names no flow (pyImplementation)' % where)
        if (text(s.get('pyDefineFlowOn')) or 'Current') != 'Current':
            raise ConversionError('%s has pyDefineFlowOn %r: only Current has been seen in a real export (a spin-off on another case or page is designed, not converted)' % (where, text(s.get('pyDefineFlowOn'))))
        for k in ('pyOtherWorkClass', 'pyPageRef'):
            if text(s.get(k)):
                raise ConversionError('%s sets %s = %r: not seen in a real export' % (where, k, text(s.get(k))))
        if has_values(s.get('pyCallParams')) or has_values(s.get('pzRuleParamsHolder')):
            raise ConversionError('%s passes parameters (pyCallParams / pzRuleParamsHolder): not seen in a real export' % where)
        if text(s.get('pyWorkStatus')):
            raise ConversionError('%s sets a work status (pyWorkStatus = %r): not seen in a real export' % (where, text(s.get('pyWorkStatus'))))
        info = analyse_callee(callee, klass, export)
        if info is None:
            raise ConversionError('%s starts the flow %r, which is not in the export folder: export it' % (where, callee))
        if on_cycle(sid, conns):
            raise ConversionError('%s lies on a cycle of the flow: a spin-off that can run many times has not been seen in a real export (a signal would start every subscriber each time)' % where)
        outs = [c for c in conns if text(c.get('pyFrom')) == sid]
        if len(outs) != 1:
            raise ConversionError('%s has %d outgoing connectors: exactly one has been seen' % (where, len(outs)))
        ins = [{'from': by_id.get(text(c.get('pyFrom')), text(c.get('pyFrom'))), 'fromShape': text(c.get('pyFrom')),
                'when': text(c.get('pyExpression')) or text(c.get('pyMOName'))} for c in conns if text(c.get('pyTo')) == sid]
        succ = text(outs[0].get('pyTo'))
        user_work = info['assignments'] + info['approvals']
        if mode:
            option, why = mode.upper(), 'forced by --spinoff-mode'
        elif user_work:
            option, why = 'P', 'the spun-off flow (with the flows it calls) contains %d assignment(s) and %d approval(s): user work stays in the same process instance' % (info['assignments'], info['approvals'])
        else:
            option, why = 'I', 'the spun-off flow (with the flows it calls) contains no assignment and no approval: automation only'
        spinoffs.append({'shape': sid, 'name': by_id[sid], 'callee': callee, 'calleeProcessId': 'Flow_%s' % make_id(callee), 'calledFlows': info['flows'],
                         'assignments': info['assignments'], 'approvals': info['approvals'], 'nestedSpinoffs': info['spinoffs'],
                         'option': option, 'why': why, 'predecessors': ins, 'successor': by_id.get(succ, succ), 'successorShape': succ,
                         'successorWhen': text(outs[0].get('pyExpression'))})
    return {'name': name, 'class': klass, 'spinoffs': spinoffs, 'notes': notes}


# --------------------------------------------------------------------------- fragments
def in_mapping(variables):
    """The variables passed to the started instance."""
    if TARGET == 'camunda8':
        names = variables or ['caseId']
        return '<bpmn:extensionElements><zeebe:ioMapping>%s</zeebe:ioMapping></bpmn:extensionElements>' % ''.join(
            '<zeebe:input source=%s target=%s />' % (_q('=' + v), _q(v)) for v in names)
    if not variables:
        return '<bpmn:extensionElements><camunda:in variables="all" /></bpmn:extensionElements>'
    return '<bpmn:extensionElements>%s</bpmn:extensionElements>' % ''.join('<camunda:in source=%s target=%s />' % (_q(v), _q(v)) for v in variables)


def build_fragments(sp, variables):
    sid = make_id(sp['shape'])
    cid = make_id(sp['callee'])
    nm = 'Spin off %s' % sp['callee']
    f = {'definitions': '', 'parent': '', 'callee': ''}
    if sp['option'] == 'I':
        sig = 'Signal_SpinOff_%s' % cid
        f['definitions'] = '<bpmn:signal id=%s name=%s />' % (_q(sig), _q('SpinOff_%s' % cid))
        if TARGET == 'camunda8':
            f['parent'] = ('<bpmn:intermediateThrowEvent id=%s name=%s>%s<bpmn:signalEventDefinition id=%s signalRef=%s /></bpmn:intermediateThrowEvent>'
                           % (_q('SpinOff_%s' % sid), _q(nm), in_mapping(variables), _q('SpinOff_%s_def' % sid), _q(sig)))
        else:
            f['parent'] = ('<bpmn:intermediateThrowEvent id=%s name=%s camunda:asyncBefore="true"><bpmn:signalEventDefinition id=%s signalRef=%s>%s</bpmn:signalEventDefinition></bpmn:intermediateThrowEvent>'
                           % (_q('SpinOff_%s' % sid), _q(nm), _q('SpinOff_%s_def' % sid), _q(sig), in_mapping(variables)))
        f['callee'] = ('<bpmn:startEvent id=%s name=%s><bpmn:signalEventDefinition id=%s signalRef=%s /></bpmn:startEvent>'
                       % (_q('Start_%s' % cid), _q('Signal SpinOff_%s' % cid), _q('Start_%s_def' % cid), _q(sig)))
        return f
    split, run, end = 'SpinOff_%s_Split' % sid, 'Run_%s' % sid, 'End_%s_Spin' % sid
    if TARGET == 'camunda8':
        call = ('<bpmn:callActivity id=%s name=%s><bpmn:extensionElements><zeebe:calledElement processId=%s propagateAllChildVariables="false" /></bpmn:extensionElements></bpmn:callActivity>'
                % (_q(run), _q(sp['callee']), _q(sp['calleeProcessId'])))
    else:
        call = ('<bpmn:callActivity id=%s name=%s calledElement=%s camunda:calledElementBinding="latest" camunda:asyncBefore="true"><bpmn:extensionElements><camunda:in variables="all" /></bpmn:extensionElements></bpmn:callActivity>'
                % (_q(run), _q(sp['callee']), _q(sp['calleeProcessId'])))
    f['parent'] = ('<bpmn:parallelGateway id=%s name=%s />%s<bpmn:endEvent id=%s name="Spin-off done" />'
                   '<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s />'
                   '<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s />'
                   '<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s />'
                   % (_q(split), _q(nm), call, _q(end), _q('%s_ToCall' % split), _q(split), _q(run), _q('%s_Done' % run), _q(run), _q(end),
                      _q('%s_Continue' % split), _q(split), _q('REF_%s' % make_id(sp['successorShape']))))
    return f


NS_DECL = {'camunda8': 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"', 'camunda7': 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"'}


def fragments_file(flow, items):
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<!-- BPMN fragments for the spin-offs of the Pega flow %s, Camunda %s. Copy each fragment into the process named in "into"; ids starting with REF_ stand for the converted shape named in "replace". -->'
         % (escape(flow), VERSIONS[TARGET]),
         '<spinoffFragments xmlns:bpmn="%s" %s flow=%s>' % (BPMN_NS, NS_DECL[TARGET], _q(flow))]
    done = set()
    for sp, fr in items:
        if (sp['callee'], sp['option']) in done:
            fr = dict(fr, definitions='', callee='')          # the signal and its start event are written once per spun-off flow
        done.add((sp['callee'], sp['option']))
        L.append('  <spinoff shape=%s callee=%s option=%s>' % (_q(sp['shape']), _q(sp['callee']), _q(sp['option'])))
        if fr['definitions']:
            L.append('    <definitions into="the definitions element of both processes (or its file)">%s</definitions>' % fr['definitions'])
        L.append('    <parentFlow into=%s replace=%s predecessors=%s successor=%s>%s</parentFlow>'
                 % (_q('the process of the flow %s' % flow), _q('the shape %s (%s)' % (sp['name'], sp['shape'])),
                    _q('; '.join('%s [%s]' % (p['from'], p['when']) for p in sp['predecessors']) or 'none'), _q(sp['successor']), fr['parent']))
        if fr['callee']:
            L.append('    <calleeProcess into=%s>%s</calleeProcess>' % (_q('the process %s: its start event' % sp['calleeProcessId']), fr['callee']))
        L.append('  </spinoff>')
    L.append('</spinoffFragments>')
    return '\n'.join(L) + '\n'


def validate_fragments(path, expect):
    """Structure of the written file. expect: [(shape id, callee, option)]."""
    problems = []
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as e:
        return ['not well-formed XML: %s' % e]
    B = '{%s}' % BPMN_NS
    ids = {}
    for el in root.iter():
        i = el.get('id')
        if i:
            if i in ids:
                problems.append('duplicate id %r' % i)
            ids[i] = el
    signals = {e.get('id'): e.get('name') for e in root.iter(B + 'signal')}
    names = list(signals.values())
    for n in set(names):
        if names.count(n) > 1 and len({k for k, v in signals.items() if v == n}) > 1:
            problems.append('the signal name %r is defined twice' % n)
    got = [(e.get('shape'), e.get('callee'), e.get('option')) for e in root.iter('spinoff')]
    if sorted(got) != sorted(expect):
        problems.append('the spin-offs written %s do not match the spin-offs read %s' % (got, expect))
    starts = {}
    for st in root.iter(B + 'startEvent'):
        d = st.find(B + 'signalEventDefinition')
        if d is not None:
            starts.setdefault(d.get('signalRef'), []).append(st.get('id'))
    for ref, v in starts.items():
        if ref not in signals:
            problems.append('signal start event %s: signalRef %r does not resolve' % (v[0], ref))
    for sp in root.iter('spinoff'):
        opt = sp.get('option')
        pf = sp.find('parentFlow')
        if opt == 'I':
            throws = [t for t in pf.iter(B + 'intermediateThrowEvent')]
            if len(throws) != 1:
                problems.append('spin-off %s: expected one signal throw event, found %d' % (sp.get('shape'), len(throws)))
                continue
            d = throws[0].find(B + 'signalEventDefinition')
            ref = d.get('signalRef') if d is not None else None
            if ref not in signals:
                problems.append('spin-off %s: the throw event has no resolvable signal' % sp.get('shape'))
            elif ref not in starts:
                problems.append('spin-off %s: the signal %s has no signal start event' % (sp.get('shape'), ref))
        else:
            gws = list(pf.iter(B + 'parallelGateway'))
            flows = list(pf.iter(B + 'sequenceFlow'))
            if len(gws) != 1 or sum(1 for f in flows if f.get('sourceRef') == gws[0].get('id')) != 2:
                problems.append('spin-off %s: expected one parallel gateway with two outgoing flows' % sp.get('shape'))
            if len(list(pf.iter(B + 'callActivity'))) != 1:
                problems.append('spin-off %s: expected one call activity' % sp.get('shape'))
            local = {e.get('id') for e in pf.iter() if e.get('id')}
            for f in flows:
                for a in ('sourceRef', 'targetRef'):
                    if f.get(a) not in local and not f.get(a, '').startswith('REF_'):
                        problems.append('spin-off %s: flow %s %s %r does not resolve' % (sp.get('shape'), f.get('id'), a, f.get(a)))
    return problems


# --------------------------------------------------------------------------- driver
def summary(folder):
    export = Export(folder)
    rows = []
    n_by = {'I': 0, 'P': 0}
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-Flow', '*.xml'))):
        row = {'file': os.path.basename(path)[:110]}
        try:
            r = read_flow(load_rule(path), export, None)
            if not r['spinoffs']:
                row.update(exit=3, spinoffs=0)
            else:
                for s in r['spinoffs']:
                    n_by[s['option']] += 1
                row.update(exit=2, spinoffs=len(r['spinoffs']), options=[s['option'] for s in r['spinoffs']], callees=[s['callee'] for s in r['spinoffs']])
        except ConversionError as e:
            row.update(exit=1, spinoffs=0, why=str(e))
        rows.append(row)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    return {'folder': folder, 'flows': len(rows), 'flowsWithSpinoffs': cnt[2], 'spinoffs': sum(r['spinoffs'] for r in rows), 'optionI': n_by['I'], 'optionP': n_by['P'],
            'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1], 'rules': rows,
            'note': 'every spin-off needs review at least for the Pega behaviour not in the export; flows without a spin-off give exit 3'}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--ack', default='')
    ap.add_argument('--spinoff-mode', choices=['i', 'p', 'I', 'P'])
    ap.add_argument('--variables', default='')
    ap.add_argument('--platform-version')
    if TARGET == 'camunda7':
        ap.add_argument('--history-ttl', default='180', help='stated in the notes')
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
    variables = [v.strip() for v in args.variables.split(',') if v.strip()]
    for v in variables:
        if not VAR_RE.match(v):
            ap.error('--variables: %r is not a variable name' % v)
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
            raise ConversionError('--export-dir is required: the spun-off flows are read from the export folder')
        export = Export(args.export_dir)
        res = read_flow(rule, export, args.spinoff_mode)
        if not res['spinoffs']:
            report.update(status='empty', spinoffs=[])
            return finish(3)
        items = []
        for sp in res['spinoffs']:
            fr = build_fragments(sp, variables)
            items.append((sp, fr))
        content = fragments_file(res['name'], items)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    fname = 'Spinoff_%s.fragments.xml' % make_id(res['name'])
    report.update(flow=res['name'], spinoffs=[dict(sp, fragments=fr) for sp, fr in items])
    pend = []

    def add(group, rid, msg):
        if group not in ack:
            pend.append('%s (%s)' % (msg, rid))
    callees = ', '.join(sorted({sp['callee'] for sp, _ in items}))
    add('behaviour', 'SP-R1', 'the Pega behaviour of a spin-off is not in the export: confirm in Pega that the parent does not wait, what happens to the spun-off flow when the parent ends, the case is resolved or the stage changes, and that a failure does not reach the parent (tests S1 to S8 of the design document)')
    for sp, _ in items:
        if sp['option'] == 'I':
            add('data', 'SP-R2', 'spin-off %s: the spun-off flow %s runs in a separate process instance on a COPY of the data: nothing it writes returns to the case (Pega: the same case)' % (sp['shape'], sp['callee']))
            add('signal', 'SP-R3', 'spin-off %s: the signal SpinOff_%s is a broadcast: its name must be unique in the cluster, no other catch event may use it, and the process %s must start with the signal start event (one signal start event per signal name per process)'
                % (sp['shape'], make_id(sp['callee']), sp['calleeProcessId']))
            add('variables', 'SP-R4', 'spin-off %s: %s; the export does not show which variables the spun-off flow needs (--variables)'
                % (sp['shape'], ('the variables %s are passed' % ', '.join(variables)) if variables else ('only caseId is passed (Camunda 8.9 passes only the local variables of the throw event)' if TARGET == 'camunda8' else 'all variables are copied')))
            add('failure', 'SP-R6', 'spin-off %s: %s' % (sp['shape'], 'the throw event is asyncBefore: a failure in the started instance does not fail the parent (not verified)' if TARGET == 'camunda7'
                                                           else 'a failure in the started instance is an incident of that instance and does not affect the parent (not verified)'))
            add('lifetime', 'SP-R7', 'spin-off %s: the started instance is not cancelled when the parent ends or a stage changes' % sp['shape'])
        else:
            add('lifetime', 'SP-R7', 'spin-off %s: the spun-off flow %s runs as a branch of the same process instance: the instance (and a stage that runs this flow) stays open until it ends, and a change of stage cancels it'
                % (sp['shape'], sp['callee']))
            add('failure', 'SP-R6', 'spin-off %s: %s' % (sp['shape'], 'the call activity is asyncBefore so a failure does not roll back the parent (not verified)' if TARGET == 'camunda7' else 'a failure is an incident on the call activity (not verified)'))
            add('variables', 'SP-R4', 'spin-off %s: %s' % (sp['shape'], 'the variables are copied in, nothing is copied back (no camunda:out)' if TARGET == 'camunda7' else 'propagateAllChildVariables is false: nothing is copied back to the parent'))
    add('flows', 'SP-R5', 'the processes of the flows (%s) are not written by this skill: convert them (approvals with the approval skill) with the process ids %s and put the fragments of the file into the parent and spun-off processes'
        % (', '.join(sorted({res['name']} | {sp['callee'] for sp, _ in items})), ', '.join(sorted({sp['calleeProcessId'] for sp, _ in items}))))
    review[:] = pend
    notes.append('deterministic: the same flow always gives the same fragments; a spin-off is a shape with pySpinOff = true AND the class %s' % SPIN_CLASS)
    for sp, _ in items:
        notes.append('spin-off %s (%s -> %s): Option %s: %s' % (sp['shape'], res['name'], sp['callee'], sp['option'], sp['why']))
    notes.extend(res['notes'])
    notes.append('Camunda %s: %s' % (VERSIONS[TARGET], 'signal throw / start events and call activities with zeebe:calledElement; ids and fragments only, the processes of the flows are not written' if TARGET == 'camunda8' else
                                      'signal throw (asyncBefore) / start events and call activities with camunda:in; add camunda:historyTimeToLive %s to every process you write' % getattr(args, 'history_ttl', '180')))
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    path = os.path.join(args.output, fname)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(content)
    report['files'][fname] = path
    problems = validate_fragments(path, [(sp['shape'], sp['callee'], sp['option']) for sp, _ in items])
    if problems:
        report.update(status='error', error='generated file failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
