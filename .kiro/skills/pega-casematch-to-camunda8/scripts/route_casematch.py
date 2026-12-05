#!/usr/bin/env python3
"""
Decide what a Pega Case Match rule (Rule-Declare-CaseMatch) needs in Camunda: BPMN only, or BPMN + a DMN.

Every Case Match needs BPMN (find candidates in the database, review them, resolve as duplicate). The
question answered here is whether a DMN is needed too, and which part of the rule goes into it. The answer
is derived only from the rule XML; nothing is judged by hand.

Usage
  python tools/route_casematch.py RULE.xml [--export-dir EXTRACTED_FOLDER]

  RULE.xml        Case Match rule: Pega "View XML" or extract_pega_rap.py output
  --export-dir    folder written by extract_pega_rap.py; used to report where the rule is referenced
                  (case type Track duplicates list, flows, activities)

Output: JSON on stdout.   Exit codes (same contract as the converters)
  0  routed, nothing to review
  2  routed, but a person must review (see "review") or the rule can never fire
  3  nothing to route (no conditions at all)
  1  error (wrong rule type, unreadable, operation not yet mapped, bad logic or threshold)
"""
import argparse
import glob
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', '.claude', 'skills', 'pega-decision-table-to-dmn-camunda8', 'scripts'))
sys.path.insert(0, HERE)      # inside a skill, pega_dmn_common.py sits next to this file
from pega_dmn_common import ConversionError, as_list, blank, load_rule, truthy  # noqa: E402

# Must-match operations whose storage has been seen in a real export, and how a database query expresses them.
KNOWN_MUST_OPS = {'issame': '='}
COMPARE_RE = re.compile(r'compareTwoValues\(\s*(.*?)\s*,\s*"(.*?)"\s*,\s*(.*)\)\s*$', re.S)
PROP_RE = re.compile(r'^\s*(?:(Primary)\.|\.)?([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*$')

CLASSES = {
    'EMPTY': 'nothing to route',
    'NEVER_FIRES': 'the weights can never reach the threshold',
    'BPMN_ONLY': 'the database query decides; no DMN needed',
    'BPMN_PLUS_DMN_SCORE': 'query narrows candidates; a DMN scores the weighted conditions that are not already in the query',
    'BPMN_PLUS_DMN_GATE': 'part of the must-match logic cannot go into the query; a DMN re-checks it',
    'BPMN_PLUS_DMN_GATE_AND_SCORE': 'a DMN re-checks the must-match logic that the query cannot express, and scores the rest',
}


def tokenize_logic(text):
    toks = re.findall(r'\(|\)|[A-Za-z0-9_]+|&&|\|\||!', text or '')
    out = []
    for t in toks:
        u = t.upper()
        out.append({'&&': 'AND', '||': 'OR', '!': 'NOT'}.get(t, u if u in ('AND', 'OR', 'NOT') else t))
    return out


def real_pages(value):
    """Pages of a page list, without Pega's empty placeholder pages (only pxObjClass / pxSubscript)."""
    return [p for p in as_list(value) if isinstance(p, dict)
            and any(not blank(v) for k, v in p.items() if k not in ('pxObjClass', 'pxSubscript'))]


def read_must(rule, notes, review):
    pages = real_pages(rule.get('pyMustConditions'))
    friendly = real_pages(rule.get('pyUserFriendlyMustConditions'))
    if friendly and len(friendly) != len(pages):
        review.append('pyMustConditions (%d) and pyUserFriendlyMustConditions (%d) differ in length; ignore-case '
                      'flags cannot be matched reliably' % (len(pages), len(friendly)))
    conds = []
    for i, p in enumerate(pages):
        label = (p.get('pyLogicLabel') or '').strip() or 'C%d' % (i + 1)
        prop = (p.get('pyFilterName') or '').strip()
        op = (p.get('pyFilterOperation') or '').strip()
        if blank(prop):
            raise ConversionError('must-match condition %s has no property' % label)
        if op.lower() not in KNOWN_MUST_OPS:
            raise ConversionError('must-match condition %s uses operation %r, which has not been seen in a real '
                                  'export and is not mapped yet' % (label, op))
        ic = truthy(friendly[i].get('pyIgnoreCase')) if i < len(friendly) and len(friendly) == len(pages) else False
        m = PROP_RE.match(prop)
        conds.append({'label': label, 'property': m.group(2) if m else prop, 'operation': op,
                      'ignoreCase': ic, 'pushable': not ic, 'dataType': (p.get('pyDataType') or '').strip()})
        if ic and conds[-1]['dataType'] and conds[-1]['dataType'].lower() not in ('text', 'string', 'identifier'):
            review.append('condition %s ignores case on a %s property; confirm the intent' % (label, conds[-1]['dataType']))
    return conds


def read_weighted(rule, review):
    pages = real_pages(rule.get('pyCondition'))
    friendly = real_pages(rule.get('pyUserFriendlyWeightedConditions'))
    if friendly and len(friendly) != len(pages):
        review.append('pyCondition (%d) and pyUserFriendlyWeightedConditions (%d) differ in length' % (len(pages), len(friendly)))
    out = []
    for i, p in enumerate(pages, 1):
        raw = p.get('pyScore')
        try:
            weight = int(float(str(raw).strip()))
        except (TypeError, ValueError):
            raise ConversionError('weighted condition %d has no usable weight (%r)' % (i, raw))
        if not 1 <= weight <= 100:
            raise ConversionError('weighted condition %d: weight %d is outside 1..100' % (i, weight))
        purpose = (p.get('pyConditionValue1Purpose') or '').strip()
        fd = p.get('pyFunctionData') if isinstance(p.get('pyFunctionData'), dict) else {}
        vals = {}
        for q in as_list(fd.get('pyParameters')):
            if isinstance(q, dict):
                vals[(q.get('pyParametersParamName') or '').strip()] = (q.get('pyParametersParamValue') or '').strip()
        if not vals:
            m = COMPARE_RE.search(p.get('pyConditionValue1') or '')
            if m:
                vals = {'lValue': m.group(1), 'comparator': m.group(2), 'rValue': m.group(3)}
        cond = {'index': i, 'weight': weight, 'purpose': purpose or '?', 'display': (p.get('pyConditionValue1String') or '').strip(),
                'simple': False, 'ignoreCase': truthy(friendly[i - 1].get('pyIgnoreCase')) if i <= len(friendly) else False}
        if purpose == 'CompareTwoValues' and {'lValue', 'comparator', 'rValue'} <= set(vals):
            cond.update(simple=True, comparator=vals['comparator'], left=vals['lValue'], right=vals['rValue'])
        else:
            review.append('weighted condition %d (%s) is not a plain compare-two-values; its FEEL must be written or '
                          'checked by hand' % (i, purpose or 'unknown function'))
        out.append(cond)
    return out


def same_property(cond):
    """For 'X = Primary.X' (either order) return X, else None. Left/right are Pega references."""
    if not cond.get('simple') or cond.get('comparator') != '=':
        return None
    a, b = PROP_RE.match(cond['left'] or ''), PROP_RE.match(cond['right'] or '')
    if not a or not b or a.group(2) != b.group(2):
        return None
    if bool(a.group(1)) == bool(b.group(1)):         # exactly one side must be Primary (the current case)
        return None
    return a.group(2)


def classify(rule, references=None):
    cls = (rule.get('pxObjClass') or '').strip()
    if cls.lower() != 'rule-declare-casematch':
        raise ConversionError('pxObjClass is %r, expected Rule-Declare-CaseMatch' % cls)
    name = rule.get('pyRuleName') or rule.get('pyLabel') or 'CaseMatch'
    notes, review, reasons = [], [], []
    stored_must = real_pages(rule.get('pyMustConditions'))
    toggle = rule.get('pyConfigureMustMatch')
    use_must = bool(stored_must) if blank(toggle) else truthy(toggle)
    if stored_must and not use_must:
        review.append('"Configure must match" is off but %d must-match condition(s) are still stored; they were ignored. '
                      'Confirm in Pega whether the search is really unfiltered' % len(stored_must))
    must = read_must(rule, notes, review) if use_must else []
    weighted = read_weighted(rule, review)
    result = {'rule': name, 'class': cls, 'matchingType': rule.get('pyCaseType') or '?', 'caseType': rule.get('pyClassName'),
              'mustMatch': must, 'weighted': weighted, 'references': references}
    if not must and not weighted:
        result['routing'] = {'class': 'EMPTY', 'bpmn': False, 'dmn': None, 'meaning': CLASSES['EMPTY']}
        result.update(reasons=['no must-match and no weighted conditions'], review=review, notes=notes)
        return result, 3
    try:
        threshold = int(float(str(rule.get('pyDefaultCuttoff')).strip()))
    except (TypeError, ValueError):
        raise ConversionError('threshold (pyDefaultCuttoff) is missing or not a number: %r' % rule.get('pyDefaultCuttoff'))
    if not 1 <= threshold <= 100:
        raise ConversionError('threshold %d is outside 1..100' % threshold)
    if (rule.get('pyCaseType') or 'SeekCases') != 'SeekCases':
        review.append('matching type %s: the process must stop at the first duplicate in the legacy sort order'
                      % rule.get('pyCaseType'))

    # ---- must-match logic
    labels = [c['label'] for c in must]
    logic_text = (rule.get('pyFilterLogic') or '').strip() or ' AND '.join(labels)
    toks = tokenize_logic(logic_text)
    unknown = [t for t in toks if t not in ('AND', 'OR', 'NOT', '(', ')') and t not in labels]
    if must and (unknown or sorted(set(t for t in toks if t in labels)) != sorted(labels)):
        raise ConversionError('filter logic %r does not match the condition labels %s' % (logic_text, labels))
    pure_and = bool(must) and not any(t in ('OR', 'NOT') for t in toks)

    # ---- what the database query can take
    if not must:
        pushed, residual, query_logic = [], [], None
        notes.append('no must-match conditions: the query can only filter on the case type, so every case of the type '
                     'is a candidate (Pega advises at least one must-match condition)')
    elif pure_and:
        pushed = [c for c in must if c['pushable']]
        residual = [c for c in must if not c['pushable']]
        query_logic = ' AND '.join(c['label'] for c in pushed) or None
    elif all(c['pushable'] for c in must):
        pushed, residual, query_logic = list(must), [], logic_text
    else:
        pushed, residual, query_logic = [], list(must), None
        reasons.append('the must-match logic uses OR/NOT and a condition the query cannot express (ignore case), so '
                       'none of it is pushed into the query (pushing part of an OR would drop matches)')
    for c in residual:
        if c['ignoreCase']:
            reasons.append('condition %s ignores case; the query cannot do that, so the DMN re-checks it' % c['label'])

    # ---- weighted conditions already guaranteed by the query
    covered, remaining = [], []
    pushed_props = {c['property']: c for c in pushed}
    for w in weighted:
        prop = same_property(w)
        c = pushed_props.get(prop) if prop else None
        if c and pure_and and c['operation'].lower() == 'issame' and c['ignoreCase'] == w['ignoreCase']:
            covered.append(w)
            w['coveredBy'] = c['label']
        else:
            remaining.append(w)
    adjusted = threshold - sum(w['weight'] for w in covered)
    total = sum(w['weight'] for w in weighted)

    # ---- class
    if total < threshold:
        klass = 'NEVER_FIRES'
        reasons.append('all weights add up to %d, below the threshold %d: no case can be a duplicate' % (total, threshold))
        review.append('the rule can never flag a duplicate (weights %d < threshold %d); confirm the intent' % (total, threshold))
    elif adjusted <= 0:
        klass = 'BPMN_PLUS_DMN_GATE' if residual else 'BPMN_ONLY'
        reasons.append('weighted conditions already guaranteed by the query add up to %d (threshold %d): every candidate '
                       'that passes the query is a duplicate' % (sum(w['weight'] for w in covered), threshold))
        if remaining:
            notes.append('%d other weighted condition(s) cannot change the outcome; add a DMN only if the match score '
                         'must be shown or used for ranking' % len(remaining))
    else:
        klass = 'BPMN_PLUS_DMN_GATE_AND_SCORE' if residual else 'BPMN_PLUS_DMN_SCORE'
        reasons.append('after the query, the remaining weighted conditions must reach %d of the %d threshold' % (adjusted, threshold))
    if covered:
        reasons.append('weighted condition(s) %s only repeat a must-match condition and are already guaranteed by the query'
                       % ', '.join(str(w['index']) for w in covered))
    result['logic'] = {'text': logic_text, 'pureAnd': pure_and}
    result['routing'] = {
        'class': klass, 'meaning': CLASSES[klass], 'bpmn': True,
        'bpmnSteps': ['find candidates (query)', 'any candidates?', 'review potential duplicates (user task)',
                      'resolve as duplicate / continue'],
        'query': {'caseType': rule.get('pyClassName'), 'filters': [{'label': c['label'], 'column': c['property'], 'op': KNOWN_MUST_OPS[c['operation'].lower()],
                                                                   'value': 'current.' + c['property']} for c in pushed],
                  'logic': query_logic, 'unbounded': not must},
        'dmn': None if klass in ('BPMN_ONLY', 'NEVER_FIRES') else {
            'decisions': (['MustMatch'] if residual else []) + (['Score', 'CaseMatch'] if klass.endswith('SCORE') else []),
            'mustMatchConditions': [c['label'] for c in residual] if pure_and else labels if residual else [],
            'weighted': [w['index'] for w in remaining], 'threshold': adjusted if klass.endswith('SCORE') else None,
            'originalThreshold': threshold},
        'threshold': threshold, 'weightsTotal': total, 'coveredWeight': threshold - adjusted if covered else 0}
    result.update(reasons=reasons, review=review, notes=notes)
    return result, 2 if review else 0


def find_references(export_dir, rule_name, class_name=None):
    """Where the rule is configured and where it might be called.
    configured : a case type of the SAME class lists the rule (Track duplicates, pyCaseMatchList)
    callers    : flows/activities that mention this rule's name (the name is generic, e.g. pyDefaultCaseMatch,
                 so this is evidence, not proof)
    signals    : other mentions of duplicate search anywhere (case types, flows, activities); they show that a
                 duplicate search exists somewhere, not that this rule is invoked"""
    refs = {'caseTypeLists': [], 'callers': [], 'signals': []}
    name = (rule_name or '').lower()
    cls = (class_name or '').upper()
    signal_words = ('duplicatesearch', 'seekcases', 'seekfirstcase', 'duplicate')
    for sub in ('Rule-Obj-CaseType', 'Rule-Obj-Flow', 'Rule-Obj-Activity'):
        for path in glob.glob(os.path.join(export_dir, 'other', sub, '*.xml')):
            base = os.path.basename(path)
            with open(path, encoding='utf-8') as f:
                text = f.read().lower()
            if sub == 'Rule-Obj-CaseType':
                if name and re.search(r'<pycasematchname[^>]*>%s<' % re.escape(name), text) and (not cls or cls in base.upper()):
                    refs['caseTypeLists'].append(base)
                    continue
            elif name and name in text:
                refs['callers'].append(base)
                continue
            if any(w in text for w in signal_words):
                refs['signals'].append(base)
    refs['configured'] = bool(refs['caseTypeLists'])
    refs['invokedInExport'] = bool(refs['callers'])
    return refs


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml')
    ap.add_argument('--export-dir')
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    try:
        rule = load_rule(args.rule_xml)
        refs = find_references(args.export_dir, rule.get('pyRuleName') or '', rule.get('pyClassName')) if args.export_dir else None
        result, code = classify(rule, refs)
        if refs is not None and refs['configured'] and not refs['invokedInExport']:
            result['notes'].append('the rule is listed in a case type (Track duplicates) but no flow or activity in this '
                                   'export mentions it by name%s: there may be nothing to migrate yet'
                                   % ('' if not refs['signals'] else '; other duplicate-search mentions exist, see references.signals'))
    except ConversionError as e:
        result, code = {'input': args.rule_xml, 'status': 'error', 'error': str(e)}, 1
    result['exit'] = code
    print(json.dumps(result, indent=1, ensure_ascii=False))
    return code


if __name__ == '__main__':
    sys.exit(main())
