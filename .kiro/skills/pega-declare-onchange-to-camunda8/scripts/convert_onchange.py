#!/usr/bin/env python3
"""
Convert a Pega Declare OnChange rule (Rule-Declare-OnChange) into a Camunda BPMN process.

A Declare OnChange says "when this property changes (and this condition holds), run this activity". Camunda has no
property-level reactive engine, so the rule becomes a small process  OnChange_<Rule>  that is CALLED (call activity) at
every point where the watched property can change:

  Start -> changed? (prop vs prop_prev) -> [condition] -> action tasks (the OnChange activity) / else tasks
        -> remember (prop_prev = prop) -> End

The script reads the rule, its when rule and its activity from an export folder, writes the process, and scans the
export for the CANDIDATE change points (activity Set Property steps, data transforms, flow actions / views / sections,
Declare Expression targets). It writes only what a real export has shown and stops rather than guess.

Usage
  python convert_onchange.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER [options]
  python convert_onchange.py --summary EXTRACTED_FOLDER        # classify every OnChange rule of an export

Options
  -o, --output DIR          output folder (required unless --summary)
  --export-dir DIR          folder written by extract_pega_rap.py (needed: the when rule and activity are read from it,
                            and the change points are scanned there)
  --report FILE             also write the JSON report to FILE
  --condition auto|apply|ignore
                            what to do with a stored when rule whose "condition enabled" flag is false:
                            auto (default) applies it and raises a review item; apply confirms it (no review item);
                            ignore drops the condition (the activity runs on every change)
  --ack-call-points         the call points have been placed: do not raise the review item about them
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the file
  --allow-review            write the file even if some items need manual review
  --summary DIR             classify every Rule-Declare-OnChange in DIR/other

Exit codes
  0  converted, nothing to review
  2  needs manual review (file written only with --allow-review)
  3  nothing to convert (no watched property and no action)
  1  error (wrong rule type, a feature never seen in a real export, rule not found in the export, invalid output)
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
from pega_dmn_common import (NUMBER_RE, PROFILES, STRING_LIT_RE, ConversionError, as_list, blank, literal,  # noqa: E402
                             load_rule, make_id)

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda8'
PROFILE = PROFILES[TARGET]

BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
PLATFORM = {'camunda8': ('Camunda Cloud', '8.6.0'), 'camunda7': ('Camunda Platform', '7.20.0')}
SET_METHOD = 'property-set'
# Comparator words of the when rule (Embed-ExpectedResults.pyComparator). ONLY words seen in a real export are listed;
# any other word stops the script (exit 1). Add a word here together with a test once an export shows it.
COMPARATORS = {'DOES NOT EQUAL': '!=', 'EQUALS': '=='}
COMPARE_CALL_RE = re.compile(r'compareTwoStrings\(\s*\.?([A-Za-z_]\w*)\s*,\s*"([^"]+)"\s*,\s*(.+?)\s*\)\s*$')


def _q(s):
    return quoteattr(str(s))


def has_content(v):
    if isinstance(v, dict):
        return any(has_content(x) for k, x in v.items() if not k.startswith(('px', 'pz')))
    if isinstance(v, list):
        return any(has_content(x) for x in v)
    return not blank(v)


def pages(value):
    return [p for p in as_list(value) if isinstance(p, dict) and has_content(p)]


def text(v):
    return (v or '').strip() if isinstance(v, str) or v is None else ''


def prop_var(name):
    n = (name or '').strip()
    n = re.sub(r'^(?:param|primary)\.', '', n, flags=re.I).lstrip('.')
    return make_id(n.replace('.', '_'))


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


def value_expr(raw, review, where):
    """Set Property value -> (target expression, kind)."""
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


# --------------------------------------------------------------------------- export lookups
def find_rule(export_dir, rule_class, name, class_name=None):
    """Find a rule by name (case-insensitive) in DIR/other/<rule_class>/; prefer the same Apply-to class, then the newest key."""
    hits = []
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', rule_class, '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if (r.get('pyRuleName') or '').strip().lower() == name.lower():
            same = (r.get('pyClassName') or '').strip().lower() == (class_name or '').lower()
            hits.append((same, path, r))
    if not hits:
        return None
    hits.sort(key=lambda h: (h[0], h[1]))
    return hits[-1][2]


# --------------------------------------------------------------------------- reading
def has_loop(rd):
    """A step loop definition holds a non-blank scalar other than Pega's px*/pz* stamps (those are written on every edited step)."""
    return isinstance(rd, dict) and any(isinstance(v, str) and not blank(v) for k, v in rd.items() if not k.startswith(('px', 'pz')))


def read_when(rule_name, export_dir, class_name):
    """The when rule -> {'prop', 'op', 'value', 'text'}. Only a single simple comparison with a seen comparator word is supported."""
    w = find_rule(export_dir, 'Rule-Obj-When', rule_name, class_name)
    if w is None:
        raise ConversionError('the when rule %r is not in the export folder: export it (or run the export again) and convert it first' % rule_name)
    rows = pages(w.get('pyUserFriendlyWhenRows'))
    if not rows:
        raise ConversionError('the when rule %r has no condition rows (pyUserFriendlyWhenRows): only the simple condition layout has been seen in a real export' % rule_name)
    if len(rows) > 1:
        raise ConversionError('the when rule %r has %d condition rows: combining rows with AND/OR/NOT has not been seen in a real export' % (rule_name, len(rows)))
    if text(w.get('pySimpleCondition')).lower() == 'false':
        raise ConversionError('the when rule %r is not a simple condition' % rule_name)
    r = rows[0]
    if text(r.get('pyIgnoreCase')).lower() == 'true':
        raise ConversionError('the when rule %r ignores case: not seen in a real export' % rule_name)
    comp = text(r.get('pyComparator'))
    if comp.upper() not in COMPARATORS:
        raise ConversionError('the when rule %r uses the comparator %r: only %s has been seen in a real export' % (rule_name, comp, ', '.join(sorted(COMPARATORS))))
    prop = text(r.get('pyActualValue'))
    expected = text(r.get('pyExpectedValue'))
    if not prop or not expected:
        raise ConversionError('the when rule %r has an empty property or value' % rule_name)
    if not re.fullmatch(r'[A-Za-z_]\w*', prop.lstrip('.')):
        raise ConversionError('the when rule %r tests %r: only a plain top-level property has been seen' % (rule_name, prop))
    if not (STRING_LIT_RE.fullmatch(expected) or NUMBER_RE.match(expected)):
        raise ConversionError('the when rule %r compares with %r: only a string or number constant has been seen (not a property or expression)' % (rule_name, expected))
    return {'name': rule_name, 'prop': prop_var(prop), 'op': COMPARATORS[comp.upper()], 'comparator': comp, 'value': expected,
            'text': '%s %s %s' % (prop.lstrip('.'), comp, expected)}


def read_activity(act_name, export_dir, class_name, review, what):
    """An OnChange activity -> list of action steps: {'type': 'set', 'sets': [...]} or {'type': 'other', 'method': ...}."""
    a = find_rule(export_dir, 'Rule-Obj-Activity', act_name, class_name)
    if a is None:
        raise ConversionError('the %s %r is not in the export folder: export it and convert it first' % (what, act_name))
    if text(a.get('pyActivityType')).upper() != 'ONCHANGE':
        raise ConversionError('the %s %r has the activity type %r, not ONCHANGE' % (what, act_name, a.get('pyActivityType')))
    steps = []
    for n, s in enumerate(pages(a.get('pySteps')), 1):
        method = text(s.get('pyStepsActivityName'))
        if not method:
            continue
        where = '%s %s step %d' % (what, act_name, n)
        pre = [p for p in pages(s.get('pyStepsPreCondParams')) if not blank(p.get('pyStepsPreCondParamsWhen'))]
        if pre:
            raise ConversionError('%s has a step condition: step conditions have not been seen in a real export' % where)
        if has_loop(s.get('pyStepsRepeatDef')):
            raise ConversionError('%s has a loop definition: not seen in a real export' % where)
        if method.lower() == SET_METHOD:
            if not blank(s.get('pyStepsObjectName')):
                raise ConversionError('%s sets properties on another page (%r): not seen in a real export' % (where, s.get('pyStepsObjectName')))
            sets = []
            for p in as_list(s.get('pyParamArray')):
                if isinstance(p, dict) and not blank(p.get('PropertiesName')):
                    val, kind = value_expr(p.get('PropertiesValue'), review, where)
                    sets.append({'prop': prop_var(p['PropertiesName']), 'raw': p['PropertiesName'].strip(), 'value': val, 'kind': kind,
                                 'text': (p.get('PropertiesValue') or '').strip()})
            if not sets:
                raise ConversionError('%s sets no property' % where)
            steps.append({'type': 'set', 'sets': sets, 'n': n})
        else:
            steps.append({'type': 'other', 'method': method, 'n': n, 'activity': act_name})
    return steps


def read(rule, export_dir, review, notes, condition_mode):
    cls = text(rule.get('pxObjClass'))
    if cls.lower() != 'rule-declare-onchange':
        raise ConversionError('pxObjClass is %r, expected Rule-Declare-OnChange' % cls)
    name = text(rule.get('pyRuleName'))
    if not name:
        raise ConversionError('the OnChange rule has no name')
    klass = text(rule.get('pyClassName'))
    watched = []
    for p in pages(rule.get('pyOnChanges')):
        pr = text(p.get('pyOnChangeProperty'))
        if pr:
            watched.append(pr)
    act_name = text(rule.get('pyActivityName'))
    else_name = text(rule.get('pyElseActivityName'))
    if not watched and not act_name and not else_name:
        return None
    if not watched:
        raise ConversionError('the rule has an action but no watched property (pyOnChanges is empty)')
    action = text(rule.get('pyAction'))
    if action.upper() != 'ACTIVITY':
        raise ConversionError('pyAction is %r: only ACTIVITY (Call Activity) has been seen; the stored value for Suspend Work Object has not been seen in a real export' % action)
    if not act_name:
        raise ConversionError('the action is a Call Activity but no activity is named (pyActivityName is empty)')
    if not blank(rule.get('pyPageContext')) or not blank(rule.get('pyPageContextClass')):
        raise ConversionError('a Page Context is set (%r): watching properties on a Page List / Group has not been seen in a real export' % rule.get('pyPageContext'))
    for d in as_list((rule.get('pyDefaultExpression') or {}).get('pyWhenChange') if isinstance(rule.get('pyDefaultExpression'), dict) else None):
        if isinstance(d, dict) and text(d.get('pyAddPageContext')).lower() == 'true':
            raise ConversionError('a watched property has "add page context" set: Page Context watching has not been seen in a real export')
    boundary = text(rule.get('pyEvaluationBoundary'))
    if boundary and boundary.lower() != 'step':
        raise ConversionError('pyEvaluationBoundary is %r: only Step has been seen' % boundary)
    props = []
    for w in watched:
        n = w.lstrip('.')
        if not re.fullmatch(r'[A-Za-z_]\w*', n):
            raise ConversionError('the watched property %r is not a plain top-level property: nested / page properties have not been seen in a real export' % w)
        props.append({'raw': w, 'var': prop_var(n)})
    if len(props) > 1:
        review.append('several watched properties (%s): the activity runs once when any of them changed (Pega: once per step); confirm this is intended'
                      % ', '.join(p['var'] for p in props))
    when_name = text(rule.get('pyOnChangeWhen'))
    enabled = text(rule.get('pyConditionEnabled')).lower() == 'true'
    cond = None
    cond_state = 'none'
    if when_name:
        if not enabled and condition_mode == 'ignore':
            cond_state = 'ignored'
            notes.append('--condition ignore: the stored when rule %s is ignored; the activity runs on every change' % when_name)
        else:
            cond = read_when(when_name, export_dir, klass)
            cond_state = 'applied'
            if not enabled and condition_mode == 'auto':
                review.append('the condition is stored with the flag "condition enabled" = false while the when rule %s is named: it is APPLIED here (the evident intent); '
                              'if Pega ignores it, re-run with --condition ignore. Settle it with one test in Pega (change the property to a value that fails the condition)'
                              % when_name)
    elif enabled:
        raise ConversionError('the condition is enabled but no when rule is named: an inline condition has not been seen in a real export')
    if else_name and cond is None:
        raise ConversionError('a "When False Run" activity is named but the rule has no applied condition: an else branch needs a condition')
    steps = read_activity(act_name, export_dir, klass, review, 'activity')
    else_steps = []
    if else_name:
        else_steps = read_activity(else_name, export_dir, klass, review, 'else activity')
        review.append('a "When False Run" activity (%s) is present: check the "no" branch of the condition' % else_name)
    if not steps and not else_steps:
        return None
    others = [s for s in steps + else_steps if s['type'] == 'other']
    if others:
        review.append('the activity has steps other than Property-Set (%s): placeholders (%s) are generated; migrate them with the matching converter or by hand'
                      % (', '.join(sorted({s['method'] for s in others})), 'job worker' if TARGET == 'camunda8' else 'external task'))
    written = {p['prop'] for s in steps + else_steps if s['type'] == 'set' for p in s['sets']}
    loop = [p['var'] for p in props if p['var'] in written]
    if loop:
        review.append('the activity writes the watched property %s (Pega warns that this loops): the previous-value bookkeeping prevents a loop here, but check the intent' % ', '.join(loop))
    if text(rule.get('pyCircumstanceType')) not in ('', 'None'):
        review.append('the rule is circumstanced: circumstancing is not converted; convert each version separately')
    params = {k: v for k, v in (rule.get('pyActivityCallParams') or {}).items() if isinstance(rule.get('pyActivityCallParams'), dict) and not blank(v) and not k.startswith(('px', 'pz'))}
    if params:
        review.append('the activity is called with parameters %s: parameters are not converted; set them as variables before the action' % sorted(params))
    return {'name': name, 'id': make_id(name), 'key': rule.get('pzInsKey') or name, 'class': klass, 'props': props, 'cond': cond, 'cond_state': cond_state,
            'when_name': when_name, 'activity': act_name, 'else_activity': else_name, 'steps': steps, 'else_steps': else_steps}


# --------------------------------------------------------------------------- change-point scan
SCAN_TEXT = (('Rule-Obj-FlowAction', 'flow action (the user edits the property: becomes the user task)'),
             ('Rule-UI-View', 'view (the user may edit the property: becomes the user task form)'),
             ('Rule-HTML-Section', 'section (the user may edit the property: becomes the user task form)'),
             ('Rule-Obj-Model', 'data transform (becomes a task that sets it)'))
SKIP_TOP = ('pxRuleReferences', 'pzIndex', 'pxCreate', 'pxUpdate', 'pxSave', 'pxCommit', 'pyRuleName', 'pyLabel')


def scan_change_points(export_dir, prop, own_key):
    """Candidate places where the property is set. Deterministic text/structure scan; it cannot say which places Pega really fires on."""
    out = []
    if not export_dir:
        return out
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-Activity', '*.xml'))):
        try:
            a = load_rule(path)
        except ConversionError:
            continue
        for n, s in enumerate(pages(a.get('pySteps')), 1):
            if text(s.get('pyStepsActivityName')).lower() == SET_METHOD:
                for p in as_list(s.get('pyParamArray')):
                    if isinstance(p, dict) and prop_var(p.get('PropertiesName') or '') == prop:
                        out.append({'kind': 'activity Property-Set', 'rule': a.get('pyRuleName'), 'step': n,
                                    'becomes': 'the task that replaces this step: call OnChange after it'})
    for cls, becomes in SCAN_TEXT:
        pat = re.compile(r'(?<![\w.])\.?%s(?!\w)' % re.escape(prop))
        for path in sorted(glob.glob(os.path.join(export_dir, 'other', cls, '*.xml'))):
            try:
                root = ET.parse(path).getroot()
            except ET.ParseError:
                continue
            fields = set()

            def walk(el, skip):
                for c in el:
                    s2 = skip or c.tag.startswith(SKIP_TOP)
                    if len(c) == 0:
                        if not s2 and c.text and pat.search(c.text):
                            fields.add(c.tag)
                    else:
                        walk(c, s2)
            walk(root, False)
            if fields:
                nm = ''
                for c in root:
                    if c.tag == 'pyRuleName':
                        nm = (c.text or '').strip()
                out.append({'kind': cls, 'rule': nm or os.path.basename(path), 'fields': sorted(fields), 'becomes': becomes})
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Declare-Expressions', '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if prop_var(r.get('pyTargetProperty') or '') == prop and r.get('pyTargetProperty'):
            out.append({'kind': 'Declare Expression target', 'rule': r.get('pyRuleName'), 'becomes': 'the task that calls the converted decision'})
    return out


# --------------------------------------------------------------------------- expressions of the process
def changed_expr(props):
    if TARGET == 'camunda8':
        return '=' + ' or '.join('(if is defined(%s) then (not(is defined(%s_prev)) or not(%s = %s_prev)) else false)' % (p['var'], p['var'], p['var'], p['var'])
                                 if len(props) > 1 else
                                 'if is defined(%s) then (not(is defined(%s_prev)) or not(%s = %s_prev)) else false' % (p['var'], p['var'], p['var'], p['var'])
                                 for p in props)
    return '${%s}' % ' || '.join("execution.getVariable('%s') != execution.getVariable('%s_prev')" % (p['var'], p['var']) for p in props)


def cond_expr(c):
    if TARGET == 'camunda8':
        eq = '%s = %s' % (c['prop'], c['value'])
        return '=not(%s)' % eq if c['op'] == '!=' else '=' + eq
    return "${execution.getVariable('%s') %s %s}" % (c['prop'], c['op'], c['value'])


def set_ext(sets):
    if TARGET == 'camunda8':
        return '<zeebe:ioMapping>%s</zeebe:ioMapping>' % ''.join('<zeebe:output source=%s target=%s/>' % (_q(s['value']), _q(s['prop'])) for s in sets)
    return '<camunda:inputOutput>%s</camunda:inputOutput>' % ''.join('<camunda:outputParameter name=%s>%s</camunda:outputParameter>' % (_q(s['prop']), escape(s['value'])) for s in sets)


def remember_sets(props):
    return [{'prop': p['var'] + '_prev', 'value': ('=%s' % p['var']) if TARGET == 'camunda8' else "${execution.getVariable('%s')}" % p['var']} for p in props]


# --------------------------------------------------------------------------- BPMN
SIZE = {'start': (36, 36), 'mstart': (36, 36), 'end': (36, 36), 'gateway': (50, 50), 'task': (110, 80), 'service': (110, 80), 'call': (110, 80)}
TAG = {'start': 'startEvent', 'mstart': 'startEvent', 'end': 'endEvent', 'gateway': 'exclusiveGateway', 'task': 'task', 'service': 'serviceTask', 'call': 'callActivity'}


def emit_bpmn(nodes, flows, proc_id, proc_name, ttl, platform_version, messages=()):
    c7 = TARGET == 'camunda7'
    plat, plat_v = PLATFORM[TARGET]
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
         'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
         'xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" '
         'modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"',
            proc_id, _q(plat), _q(platform_version or plat_v)),
         ] + ['  <bpmn:message id=%s name=%s/>' % (_q(i), _q(nm)) for i, nm in messages] + [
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
        L.append('      %s%s%s' % (inc, out, n.get('inner', '')))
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


def action_nodes(steps, prefix, res):
    """Activity steps -> list of (id, node) in order."""
    out = []
    for s in steps:
        nid = '%s_%d' % (prefix, s['n'])
        if s['type'] == 'set':
            out.append((nid, {'kind': 'task', 'name': ('%s step %d: set %s' % (prefix, s['n'], ', '.join(p['prop'] for p in s['sets'])))[:90], 'ext': set_ext(s['sets']),
                              'doc': 'Sets %s (Pega Property-Set).' % ', '.join('%s = %s' % (p['raw'], p['text']) for p in s['sets'])}))
        else:
            job = 'pega-' + re.sub(r'[^a-z0-9]+', '-', s['method'].lower()).strip('-')
            if TARGET == 'camunda8':
                node = {'kind': 'service', 'ext': '<zeebe:taskDefinition type=%s/>' % _q(job), 'attrs': ''}
            else:
                node = {'kind': 'service', 'attrs': ' camunda:type="external" camunda:topic=%s' % _q(job)}
            node.update(name=('%s step %d: %s' % (prefix, s['n'], s['method']))[:90],
                        doc='PLACEHOLDER for the Pega step %s of the activity %s. A worker with %s %s must do what the step did; or migrate it with the matching skill.'
                            % (s['method'], s['activity'], 'job type' if TARGET == 'camunda8' else 'topic', job))
            out.append((nid, node))
    return out


def build_process(res, ttl, pv):
    nodes, flows = {}, []
    y, y2 = 140, 300

    def node(nid, kind, name, cx, cy, **kw):
        nodes[nid] = dict(kind=kind, name=name, cx=cx, cy=cy, **kw)

    def flow(src, dst, **kw):
        flows.append(dict(id='Flow_%d' % (len(flows) + 1), src=src, dst=dst, **kw))
    pn = ', '.join(p['var'] for p in res['props'])
    node('Start', 'start', 'OnChange %s called' % res['name'], 80, y)
    node('Gateway_Changed', 'gateway', ('Changed? %s' % pn)[:90], 220, y,
         doc='True when a watched property differs from its remembered previous value (%s_prev). The first value (no previous value) counts as a change.' % res['props'][0]['var'])
    flow('Start', 'Gateway_Changed')
    x = 220
    last = 'Gateway_Changed'
    last_cond = changed_expr(res['props'])
    last_name = 'yes'
    first_yes = None
    chain_main = action_nodes(res['steps'], 'Action', res)
    chain_else = action_nodes(res['else_steps'], 'Else', res)
    cond_gw = None
    if res['cond']:
        x += 160
        cond_gw = 'Gateway_Condition'
        node(cond_gw, 'gateway', ('Condition: %s' % res['cond']['text'])[:90], x, y,
             doc='The when rule %s: %s' % (res['cond']['name'], res['cond']['text']))
        flow('Gateway_Changed', cond_gw, name='yes', cond=last_cond)
        yes_src, yes_cond, yes_name = cond_gw, cond_expr(res['cond']), 'yes'
    else:
        yes_src, yes_cond, yes_name = 'Gateway_Changed', last_cond, 'yes'
    xa = x
    prev_id, prev_cond, prev_name = yes_src, yes_cond, yes_name
    first = True
    for nid, n in chain_main:
        xa += 170
        node(nid, n.pop('kind'), n.pop('name'), xa, y, **n)
        if first and not cond_gw:
            flow(prev_id, nid, name='yes', cond=prev_cond)     # replaces the plain "yes" flow of the changed gateway
        else:
            flow(prev_id, nid, name=prev_name if first else None, cond=prev_cond if first else None)
        first = False
        prev_id, prev_cond, prev_name = nid, None, None
    main_tail = prev_id
    xe = x
    else_tail = None
    if chain_else:
        eprev = cond_gw
        efirst = True
        for nid, n in chain_else:
            xe += 170
            node(nid, n.pop('kind'), n.pop('name'), xe, y2, **n)
            flow(eprev, nid, name='no' if efirst else None, default=efirst)
            efirst = False
            eprev = nid
        else_tail = eprev
    xr = max(xa, xe) + 170
    node('Task_Remember', 'task', ('Remember previous: %s' % ', '.join(p['var'] + '_prev' for p in res['props']))[:90], xr, y, ext=set_ext(remember_sets(res['props'])),
         doc='Stores the current value of each watched property so the same value does not fire the rule again.')
    # changed gateway with no condition and no steps cannot happen (steps or else steps exist); with no main steps the yes flow goes to "remember"
    if main_tail == yes_src:
        flow(yes_src, 'Task_Remember', name='yes', cond=yes_cond)
    else:
        flow(main_tail, 'Task_Remember')
    if cond_gw:
        if else_tail:
            flow(else_tail, 'Task_Remember')
        else:
            flow(cond_gw, 'Task_Remember', name='no', default=True, route='under', lane=y + 110)
    node('End', 'end', 'OnChange %s done' % res['name'], xr + 170, y)
    flow('Task_Remember', 'End')
    # unchanged: straight to the end under the process
    flow('Gateway_Changed', 'End', name='no', default=True, route='under', lane=y + 200 if not chain_else else y2 + 120)
    return emit_bpmn(nodes, flows, 'OnChange_' + res['id'], 'OnChange %s' % res['name'], ttl, pv)


# --------------------------------------------------------------------------- conversion driver
def convert(rule, export_dir, condition_mode='auto'):
    review, notes = [], []
    res = read(rule, export_dir, review, notes, condition_mode)
    return res, review, notes


def call_activity_xml(res):
    if TARGET == 'camunda8':
        return ('<bpmn:callActivity id="Call_%s" name="OnChange %s"><bpmn:extensionElements><zeebe:calledElement processId="OnChange_%s" propagateAllChildVariables="true"/>'
                '</bpmn:extensionElements></bpmn:callActivity>' % (res['id'], res['name'], res['id']))
    return ('<bpmn:callActivity id="Call_%s" name="OnChange %s" calledElement="OnChange_%s" camunda:calledElementBinding="latest"><bpmn:extensionElements>'
            '<camunda:in variables="all"/><camunda:out variables="all"/></bpmn:extensionElements></bpmn:callActivity>' % (res['id'], res['name'], res['id']))


def summary(folder):
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Declare-OnChange', '*.xml'))):
        try:
            res, review, notes = convert(load_rule(path), folder)
            if res is None:
                code, why = 3, []
            else:
                build_process(res, None, None)
                cps = sum(len(scan_change_points(folder, p['var'], res['key'])) for p in res['props'])
                if not cps:
                    review.append('no change point was found for the watched property: it is set by something this scan cannot see')
                review.append('call points must be placed (%d candidate(s))' % cps)
                code, why = 2, review
        except ConversionError as e:
            code, why = 1, [str(e)]
        rows.append({'file': os.path.basename(path), 'exit': code, 'why': why})
    n = len(rows)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    pct = lambda x: round(100.0 * x / n, 1) if n else None  # noqa: E731
    return {'folder': folder, 'onchangeRules': n, 'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1],
            'percentConvertible': pct(cnt[0] + cnt[2]), 'rules': rows,
            'note': 'every conversion needs review at least for the call points; "convertible" includes those that need review'}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--condition', choices=('auto', 'apply', 'ignore'), default='auto')
    ap.add_argument('--ack-call-points', action='store_true')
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
        rule = load_rule(args.rule_xml)
        if text(rule.get('pxObjClass')).lower() != 'rule-declare-onchange':
            raise ConversionError('pxObjClass is %r, expected Rule-Declare-OnChange' % text(rule.get('pxObjClass')))
        if not args.export_dir:
            # an empty rule needs no export; anything else needs the when rule and the activity from the export
            if (rule.get('pyOnChanges') and pages(rule.get('pyOnChanges'))) or not blank(rule.get('pyActivityName')) or not blank(rule.get('pyElseActivityName')):
                raise ConversionError('--export-dir is required: the when rule and the activity of the OnChange are read from the export folder')
        res = read(rule, args.export_dir, review, notes, args.condition)
        if res is None:
            report['status'] = 'empty'
            return finish(3)
        bpmn_text = build_process(res, ttl, args.platform_version)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    points = {p['var']: scan_change_points(args.export_dir, p['var'], res['key']) for p in res['props']}
    total = sum(len(v) for v in points.values())
    report.update(onchange=res['name'], processId='OnChange_' + res['id'], watched=[p['var'] for p in res['props']],
                  condition={'state': res['cond_state'], 'whenRule': res['when_name'] or None, 'expression': cond_expr(res['cond']) if res['cond'] else None},
                  activity=res['activity'], elseActivity=res['else_activity'] or None,
                  actions=[{'activity': 'else' if s in res['else_steps'] else 'main', 'step': s['n'], 'type': s['type'],
                            **({'sets': {p['prop']: p['value'] for p in s['sets']}} if s['type'] == 'set' else {'method': s['method']})} for s in res['steps'] + res['else_steps']],
                  changePoints=points,
                  processBinding=({'zeebe:calledElement': {'processId': 'OnChange_' + res['id'], 'propagateAllChildVariables': True}} if TARGET == 'camunda8'
                                  else {'camunda:calledElement': 'OnChange_' + res['id'], 'camunda:in': 'variables=all', 'camunda:out': 'variables=all'}),
                  callActivityXml=call_activity_xml(res))
    if not args.ack_call_points:
        if total:
            review.append('call points must be placed: add a call activity to OnChange_%s after each of the %d candidate(s) in "changePoints" (the report cannot say which ones '
                          'Pega really fires on); re-run with --ack-call-points once done' % (res['id'], total))
        else:
            review.append('no change point was found for %s in the export: it is set by something this scan cannot see (a database load, Java step, data page or another application); '
                          'decide where OnChange_%s is called, then re-run with --ack-call-points' % (', '.join(points), res['id']))
    notes.append('first value: when %s_prev does not exist yet, the first set counts as a change (Pega does not document this either way)' % res['props'][0]['var'])
    notes.append('the process remembers the previous value in %s: every call must run in the same process instance (or the variables must be passed along)'
                 % ', '.join(p['var'] + '_prev' for p in res['props']))
    notes.append('not equivalent to a decision table: OnChange acts only when the value changes, while a decision is evaluated on the current value (it would wipe values typed later)')
    if TARGET == 'camunda8':
        notes.append('Camunda 8 has no conditional trigger on a variable, so the call activity at the change points is required; the changed test uses is defined(...) (to verify on your engine version)')
        notes.append('Set Property steps are plain tasks with output mappings (an undefined BPMN task passes through); check this in Modeler for your Camunda 8 version')
    else:
        notes.append('Camunda 7: a non-interrupting conditional event sub-process on the variable could replace the call points (not generated, attribute names to verify); '
                     'Set Property steps are plain tasks with camunda:inputOutput output parameters; conditions use JUEL (a missing variable is null)')
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    bpmn = os.path.join(args.output, 'OnChange_%s.bpmn' % res['id'])
    with open(bpmn, 'w', encoding='utf-8', newline='\n') as f:
        f.write(bpmn_text)
    problems = validate_bpmn(bpmn)
    report['files']['bpmn'] = bpmn
    if problems:
        report.update(status='error', error='generated file failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
