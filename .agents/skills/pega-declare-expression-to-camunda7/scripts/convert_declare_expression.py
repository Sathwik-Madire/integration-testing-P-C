#!/usr/bin/env python3
"""
Convert a Pega Declare Expression (Rule-Declare-Expressions) into Camunda artifacts.

A declare expression computes one target property from other properties. In Camunda the computation is a DECISION:
  * expression type Decision Table / Decision Tree / Map Value  -> the decision already exists as a DMN (converted by the
    decision-table / decision-tree skills): this script writes a small BPMN process "Recompute_<target>" that calls it
  * free-form expression                                         -> a DMN with one literal expression (FEEL) + the same process
When the process must call it (after the inputs change, before the target is used ...) is a design choice described in
docs/pega-declare-expression-to-camunda.md; the report lists the trigger properties.

Usage
  python convert_declare_expression.py RULE.xml -o OUTDIR [options]
  python convert_declare_expression.py --summary EXTRACTED_FOLDER        # how many declare expressions convert

Input : Pega "View XML" (<pagedata>) or extract_pega_rap.py output (<pegaRule>).
Output: OUTDIR/Recompute_<target>.bpmn (+ OUTDIR/<Decision>.dmn for free-form expressions) and a JSON report.

Options
  -o, --output DIR          output folder (required unless --summary)
  --report FILE             also write the JSON report to FILE
  --export-dir DIR          folder written by extract_pega_rap.py: look up the called decision table/tree and report its inputs
  --summary DIR             classify every Rule-Declare-Expressions in DIR/other and print the convertible percentage
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the files
  --allow-review            write the files even if some items need manual review

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review)
  3  nothing to convert (no expression)
  1  error (wrong rule type, unmapped expression type, conditions or layout not seen, invalid output)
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
from pega_dmn_common import (PROFILES, ConversionError, as_list, blank, is_property_ref, load_rule, make_id,  # noqa: E402
                             pega_type_to_feel, ref_to_feel, translate_expression, validate_dmn, write_dmn_multi)

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda7'
PROFILE = PROFILES[TARGET]

# expression type -> seen in a real export? (DECISIONTABLE is the stored value of "Result of Decision Table"; the other two
# names are assumed from it and reported for review until a real export shows them)
DECISION_TYPES = {'DECISIONTABLE': True, 'DECISIONTREE': False, 'MAPVALUE': False}
BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'


def _q(s):
    return quoteattr(str(s))


def real_pages(value, ignore=('pxObjClass', 'pxSubscript')):
    return [p for p in as_list(value) if isinstance(p, dict) and any(not blank(v) for k, v in p.items() if k not in ignore)]


def prop_var(prop):
    """'.pxUrgencyWork' -> 'pxUrgencyWork'; '.Customer.Age' -> 'Customer_Age' (a process variable name)."""
    p = prop.strip()
    return make_id(ref_to_feel(p) if is_property_ref(p) else p.lstrip('.')).replace('.', '_')


def property_names(expr):
    e = (expr or '').strip()
    if is_property_ref(e):
        return [ref_to_feel(e)]
    return list(dict.fromkeys(re.findall(r'(?<![\w)\]"])\.([A-Za-z_]\w*)', e)))


# --------------------------------------------------------------------------- reading
def read(rule, review, notes, export_dir=None):
    cls = (rule.get('pxObjClass') or '').strip()
    if cls.lower() != 'rule-declare-expressions':
        raise ConversionError('pxObjClass is %r, expected Rule-Declare-Expressions' % cls)
    de = rule.get('pyDefaultExpression')
    if not isinstance(de, dict):
        raise ConversionError('no pyDefaultExpression page: the layout of this declare expression has not been seen')
    # Pega stores an empty placeholder page (only px* metadata, an AND operator, a blank pyConditionString) when there are no rows;
    # a real "If" row would carry a non-blank py* field other than the operator.
    if [p for p in as_list((rule.get('pyConditionViewer') or {}).get('pyNestedConditions')) if isinstance(p, dict)
            and any(not blank(v) for k, v in p.items() if k.startswith('py') and k != 'pyLogicalOperator')]:
        raise ConversionError('the expression has "If" condition rows; their storage has not been seen in a real export, so they are not '
                              'converted (export one and add it to the tests)')
    target = (de.get('pyTargetProperty') or '').strip()
    etype = (de.get('pyExpressionType') or '').strip().upper()
    expr = (de.get('pyExpression') or '').strip()
    text = (de.get('pyExpressionString') or '').strip()
    if blank(etype) and blank(expr) and blank(text):
        return None
    if blank(target):
        raise ConversionError('the declare expression has no target property')
    res = {'target': target, 'var': prop_var(target), 'type': etype or 'FREE_FORM', 'class': (rule.get('pyClassName') or '').strip(),
           'key': rule.get('pzInsKey') or target, 'inputs': [], 'target_type': pega_type_to_feel(rule.get('pyTargetPropertyType')
                                                                                              or de.get('pyTargetPropertyType'))}
    if blank(etype):
        if blank(text):
            raise ConversionError('free-form expression with no text')
        feel, probs = translate_expression(text)
        review.extend('free-form expression: %s' % p for p in probs)
        review.append('free-form expressions: the storage of the expression text (pyExpressionString) has not been seen in a real '
                      'export, so the converted FEEL must be checked')
        res.update(kind='FREE_FORM', feel=feel, inputs=property_names(text), source=text)
    elif etype in DECISION_TYPES:
        if blank(expr):
            raise ConversionError('%s expression without a rule name' % etype)
        if not DECISION_TYPES[etype]:
            review.append('expression type %s: the stored type name is assumed (only DECISIONTABLE has been seen in a real export)' % etype)
        res.update(kind='DECISION_CALL', decision=expr, decision_id=make_id(expr))
        found = find_decision(export_dir, expr, res['class'], etype) if export_dir else None
        if export_dir and not found:
            review.append('the called %s %r was not found in the export: convert it first (same decision id %s)' % (etype.lower(), expr, res['decision_id']))
        elif found:
            # Pega rule names are case-insensitive: the decision id must be the called rule's own name, which is what its
            # converted DMN is called, not the spelling stored in this expression.
            res['decision'], res['inputs'] = found[0], found[1]
            res['decision_id'] = make_id(found[0])
            notes.append('triggerProperties are the called %s\'s own %s (inferred: the Pega help does not say that a decision expression '
                         'tracks them, and this rule\'s pyWillChange lists only the target)%s'
                         % (etype.lower(), 'condition columns' if etype != 'DECISIONTREE' else 'evaluated property',
                            '; the list may be incomplete: properties tested in nested branches are not included' if etype == 'DECISIONTREE' else ''))
        else:
            notes.append('--export-dir not given: the inputs of the called decision are unknown; read them from the decision rule')
    else:
        raise ConversionError('expression type %r is not mapped yet (seen in a real export: DECISIONTABLE)' % etype)
    notes.append('this rule form stores no "Calculate Value" option (simplified declare expression, Pega 8.3+): Pega\'s default is forward '
                 'chaining, recompute when an input changes; pySkipBackwardChaining = %s' % (de.get('pySkipBackwardChaining') or rule.get('pySkipBackwardChaining')))
    return res


def find_decision(export_dir, name, cls, etype):
    sub = 'decision_trees' if etype == 'DECISIONTREE' else 'decision_tables'
    for path in glob.glob(os.path.join(export_dir, sub, '*.xml')):
        r = load_rule(path)
        if (r.get('pyRuleName') or '').lower() == name.lower() and (not cls or (r.get('pyClassName') or '').lower() == cls.lower()):
            real_name = r.get('pyRuleName') or name
            if sub == 'decision_tables':
                return real_name, [ref_to_feel(c['pyProperty'].strip()) if is_property_ref(c['pyProperty'].strip()) else c['pyProperty'].strip()
                                   for c in real_pages(r.get('pyColumns')) if not blank(c.get('pyProperty'))]
            return real_name, ([ref_to_feel(r['pyDefaultProperty'].strip())] if not blank(r.get('pyDefaultProperty')) else [])
    return None


# --------------------------------------------------------------------------- BPMN: one business rule task
def build_bpmn(target, proc_id, name, decision_id, var, trigger, platform_version=None, ttl=None):
    c7 = target == 'camunda7'
    plat, plat_v = PLATFORM[target]
    if c7:
        attrs = ' camunda:decisionRef=%s camunda:resultVariable=%s camunda:mapDecisionResult="singleEntry"' % (_q(decision_id), _q(var))
        ext = ''
    else:
        attrs = ''
        ext = '<bpmn:extensionElements><zeebe:calledDecision decisionId=%s resultVariable=%s/></bpmn:extensionElements>' % (_q(decision_id), _q(var))
    doc = ('Recomputes %s. %s Call this process (call activity) where Pega would recompute the property: %s' % (var, 'Result variable: %s.' % var, trigger))
    return '\n'.join([
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
        'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" '
        'targetNamespace="http://bpmn.io/schema/bpmn" modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
        % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"',
           proc_id, _q(plat), _q(platform_version or plat_v)),
        '  <bpmn:process id=%s name=%s isExecutable="true"%s>' % (_q(proc_id), _q(name), ' camunda:historyTimeToLive=%s' % _q(ttl) if c7 and ttl else ''),
        '    <bpmn:startEvent id="StartEvent_1" name="Inputs changed / target needed"><bpmn:outgoing>Flow_1</bpmn:outgoing></bpmn:startEvent>',
        '    <bpmn:businessRuleTask id="Task_Compute" name=%s%s>' % (_q('Compute ' + var), attrs),
        '      <bpmn:documentation>%s</bpmn:documentation>' % escape(doc),
        ] + (['      ' + ext] if ext else []) + [
        '      <bpmn:incoming>Flow_1</bpmn:incoming><bpmn:outgoing>Flow_2</bpmn:outgoing>',
        '    </bpmn:businessRuleTask>',
        '    <bpmn:endEvent id="EndEvent_1" name=%s><bpmn:incoming>Flow_2</bpmn:incoming></bpmn:endEvent>' % _q(var + ' computed'),
        '    <bpmn:sequenceFlow id="Flow_1" sourceRef="StartEvent_1" targetRef="Task_Compute"/>',
        '    <bpmn:sequenceFlow id="Flow_2" sourceRef="Task_Compute" targetRef="EndEvent_1"/>',
        '  </bpmn:process>',
        '  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement=%s>' % _q(proc_id),
        '    <bpmndi:BPMNShape id="StartEvent_1_di" bpmnElement="StartEvent_1"><dc:Bounds x="152" y="102" width="36" height="36"/></bpmndi:BPMNShape>',
        '    <bpmndi:BPMNShape id="Task_Compute_di" bpmnElement="Task_Compute"><dc:Bounds x="240" y="80" width="110" height="80"/></bpmndi:BPMNShape>',
        '    <bpmndi:BPMNShape id="EndEvent_1_di" bpmnElement="EndEvent_1"><dc:Bounds x="402" y="102" width="36" height="36"/></bpmndi:BPMNShape>',
        '    <bpmndi:BPMNEdge id="Flow_1_di" bpmnElement="Flow_1"><di:waypoint x="188" y="120"/><di:waypoint x="240" y="120"/></bpmndi:BPMNEdge>',
        '    <bpmndi:BPMNEdge id="Flow_2_di" bpmnElement="Flow_2"><di:waypoint x="350" y="120"/><di:waypoint x="402" y="120"/></bpmndi:BPMNEdge>',
        '  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>',
        '</bpmn:definitions>', ''])


PLATFORM = {'camunda8': ('Camunda Cloud', '8.6.0'), 'camunda7': ('Camunda Platform', '7.20.0')}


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
    for f in proc.findall('{%s}sequenceFlow' % BPMN_NS):
        for a in ('sourceRef', 'targetRef'):
            if f.get(a) not in ids:
                problems.append('flow %s: %s does not resolve' % (f.get('id'), a))
    di = '{http://www.omg.org/spec/BPMN/20100524/DI}'
    for el in root.iter():
        if el.tag in (di + 'BPMNShape', di + 'BPMNEdge') and el.get('bpmnElement') not in ids:
            problems.append('diagram element %s refers to a missing element' % el.get('id'))
    return problems


# --------------------------------------------------------------------------- summary
def summary(folder):
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Declare-Expressions', '*.xml'))):
        review, notes = [], []
        try:
            res = read(load_rule(path), review, notes, export_dir=folder)
            code = 3 if res is None else 2 if review else 0
            label = None if res is None else '%s -> %s' % (res['type'], res['target'])
            why = review
        except ConversionError as e:
            code, label, why = 1, None, [str(e)]
        rows.append({'file': os.path.basename(path), 'exit': code, 'expression': label, 'why': why})
    n = len(rows)
    count = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    pct = lambda x: round(100.0 * x / n, 1) if n else None  # noqa: E731
    return {'folder': folder, 'declareExpressions': n, 'exit0_clean': count[0], 'exit2_needs_review': count[2], 'exit3_nothing': count[3],
            'exit1_not_convertible_yet': count[1], 'percentConvertedClean': pct(count[0]), 'percentConvertedWithReview': pct(count[2]),
            'percentConvertible': pct(count[0] + count[2]), 'rules': rows,
            'note': 'percentages count the rules in this export; they are not a statement about other applications'}


# --------------------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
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
        res = read(rule, review, notes, args.export_dir)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    if res is None:
        report['status'] = 'empty'
        return finish(3)
    var = res['var']
    decision_id = res['decision_id'] if res['kind'] == 'DECISION_CALL' else make_id('Declare_' + var)
    trigger = ('after any task that can change %s' % ', '.join(res['inputs']) if res['inputs'] else
               'after any task that can change the inputs of the decision') + \
              ' (forward chaining), or just before a task that reads %s (lazy evaluation)' % var
    report.update(rule=res['key'], expressionType=res['type'], kind=res['kind'], targetProperty=res['target'], resultVariable=var,
                  decisionId=decision_id, triggerProperties=res['inputs'],
                  processBinding=({'zeebe:calledElement': {'processId': 'Recompute_' + var}} if TARGET == 'camunda8'
                                  else {'camunda:calledElement': 'Recompute_' + var}),
                  evaluation={'pega': 'forward chaining when an input changes (default; this rule form stores no Calculate Value option)',
                              'camunda': trigger})
    if TARGET == 'camunda7':
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
        if res['kind'] == 'FREE_FORM':
            notes.append('Camunda 7: the literal expression is evaluated as FEEL (expressionLanguage="feel") by the DMN engine')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    problems = []
    if res['kind'] == 'FREE_FORM':
        dmn = os.path.join(args.output, decision_id + '.dmn')
        ks = {'name': 'Pega %s' % (rule.get('pyRuleSet') or 'ruleset'), 'description': 'Source rule: %s (class %s)' % (res['key'], res['class'] or '?')}
        dec = {'id': decision_id, 'name': 'Declare expression %s' % res['target'], 'kind': 'literal', 'typeRef': res['target_type'] or 'number',
               'description': 'Converted from Pega %s. Source expression: %s' % (res['key'], res['source']),
               'expression': res['feel'], 'requires': [], 'inputData': res['inputs']}
        notes += [n for n in write_dmn_multi([dec], dmn, TARGET, history_ttl=ttl, platform_version=args.platform_version,
                                             input_data=[{'name': n, 'typeRef': None} for n in res['inputs']], knowledge_source=ks) if n not in notes]
        problems += validate_dmn(dmn, TARGET, require_ttl=ttl is not None)
        report['files']['dmn'] = dmn
    bpmn = os.path.join(args.output, 'Recompute_%s.bpmn' % var)
    with open(bpmn, 'w', encoding='utf-8', newline='\n') as f:
        f.write(build_bpmn(TARGET, 'Recompute_' + var, 'Recompute %s' % res['target'], decision_id, var, trigger,
                           platform_version=args.platform_version, ttl=ttl))
    problems += validate_bpmn(bpmn)
    report['files']['bpmn'] = bpmn
    if problems:
        report.update(status='error', error='generated files failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
