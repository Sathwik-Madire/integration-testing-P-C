#!/usr/bin/env python3
"""
Convert a Pega Scorecard (Rule-Decision-Scorecard) into a Camunda DMN with a DRD.

Design (one DMN file)
  <Rule>_<Predictor>   one decision table per predictor, hit policy FIRST: Pega rows in order, Otherwise last
  <Rule>_Score         FEEL literal expression: weights and combiner (SUM / AVERAGE / MIN / MAX)
  <Rule>               decision table FIRST: segment from the score cutoffs; outputs segment and score
A scorecard needs no BPMN: the process calls decision <Rule> from a business rule task.

Usage
  python convert_scorecard.py RULE.xml -o OUT.dmn [options]

Input : Pega "View XML" (<pagedata>) or extract_pega_rap.py output (<pegaRule>).
Output: OUT.dmn and a JSON report on stdout (decisions, cross-check against Pega's stored min/max score,
        review items, notes, how to call the decision from a process).

Options
  -o, --output FILE       DMN file to write (required)
  --report FILE           also write the JSON report to FILE
  --history-ttl DAYS      Camunda 7 only: camunda:historyTimeToLive on every decision (default 180, "none" to omit)
  --platform-version V    modeler:executionPlatformVersion written to the file
  --allow-review          write the DMN even if some items need manual review

Exit codes
  0  converted, nothing to review
  2  needs manual review (DMN written only with --allow-review)
  3  nothing to convert (no predictors)
  1  error (wrong rule type, unknown combiner or operator, bad weight/score/cutoffs, invalid output)
"""
import argparse
import json
import math
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from pega_dmn_common import (NUMBER_RE, PROFILES, ConversionError, as_list, blank, feel_string, is_property_ref,  # noqa: E402
                             literal, load_rule, make_id, ref_to_feel, translate_expression, truthy, validate_dmn,
                             write_dmn_multi)

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda7'
PROFILE = PROFILES[TARGET]

# Numeric-row operators whose stored name has been seen in a real export. Any other name stops the conversion.
OPERATORS = {'IS LESS OR EQUAL TO': '<='}
COMBINERS = ('SUM', 'AVERAGE', 'MIN', 'MAX')
TOLERANCE = 1e-9


def real_pages(value):
    """Pages of a page list, without Pega's empty placeholder pages (only pxObjClass / pxSubscript)."""
    return [p for p in as_list(value) if isinstance(p, dict)
            and any(not blank(v) for k, v in p.items() if k not in ('pxObjClass', 'pxSubscript'))]


def number(text, what):
    try:
        x = float(str(text).strip())
    except (TypeError, ValueError):
        raise ConversionError('%s is not a number: %r' % (what, text))
    if math.isnan(x) or math.isinf(x):
        raise ConversionError('%s is not a finite number: %r' % (what, text))
    return x


def fmt(x):
    return str(int(x)) if float(x).is_integer() else repr(float(x))


def to_feel(text, type_ref, review, where):
    feel, probs = literal(text, type_ref)
    review.extend('%s: %s' % (where, p) for p in probs)
    return feel


def property_names(expr):
    e = (expr or '').strip()
    if is_property_ref(e):
        return [ref_to_feel(e)]
    return list(dict.fromkeys(re.findall(r'(?<![\w)\]"])\.([A-Za-z_]\w*)', e)))


# --------------------------------------------------------------------------- predictors
def read_predictor(p, index, review, notes):
    expr = (p.get('pyPredictorExpression') or '').strip()
    where = 'predictor %d' % index
    if not expr:
        raise ConversionError('%s has no predictor expression' % where)
    where = 'predictor %s' % expr
    numeric = truthy(p.get('pyIsNumeric'))
    weight = number(p.get('pyPropertyWeight'), '%s: weight' % where)
    if is_property_ref(expr):
        feel_expr = ref_to_feel(expr)
    else:
        feel_expr, probs = translate_expression(expr)
        review.extend('%s: %s' % (where, x) for x in probs)
    rows = []
    for k, r in enumerate(real_pages(p.get('pyScoreValues')), 1):
        rwhere = '%s row %d' % (where, k)
        value = r.get('pyValue')
        if blank(value):
            raise ConversionError('%s has no value' % rwhere)
        if numeric:
            op = OPERATORS.get((r.get('pyOperator') or '').strip().upper())
            if not op:
                raise ConversionError('%s uses operator %r, which has not been seen in a real export and is not mapped yet'
                                      % (rwhere, r.get('pyOperator')))
            test = '%s %s' % (op, to_feel(value, 'number', review, rwhere))
        else:
            test = to_feel(value, None, review, rwhere)
        score = r.get('pyScoreExpression')
        if blank(score):
            if blank(r.get('pyScore')):
                raise ConversionError('%s has no score (pyScoreExpression and pyScore are blank)' % rwhere)
            score = r.get('pyScore')
            review.append('%s: no pyScoreExpression; fell back to pyScore %s (older Pega rule?)' % (rwhere, score))
        rows.append({'test': test, 'score': score.strip(), 'n': k})
    default = p.get('pyDefaultScoreExpression')
    has_default = True
    if blank(default):
        if not blank(p.get('pyDefaultScore')) and number(p.get('pyDefaultScore'), where + ': default score') != 0:
            default = p.get('pyDefaultScore')
            review.append('%s: no pyDefaultScoreExpression; fell back to pyDefaultScore %s (older Pega rule?)' % (where, default))
        else:
            default, has_default = '0', False
            review.append('%s: no Otherwise score; a value matching no row scores 0 here, confirm' % where)
    return {'expr': expr, 'feel': feel_expr, 'numeric': numeric, 'weight': weight, 'rows': rows,
            'default': default.strip(), 'has_default': has_default, 'names': property_names(expr),
            'min': p.get('pyMinScore'), 'max': p.get('pyMaxScore')}


def score_feel(score, review, where):
    feel = to_feel(score, 'number', review, where)
    names = [] if NUMBER_RE.match(score.strip()) else property_names(score)
    if names or not NUMBER_RE.match(score.strip()):
        review.append('%s: score %r is a property or expression, so the table reads %s as input' % (where, score.strip(), names or 'its variables'))
    return feel, names


def predictor_decision(rid, pid, pr, review):
    names = list(pr['names'])
    rules = []
    for r in pr['rows']:
        feel, extra = score_feel(r['score'], review, '%s row %d' % (pr['expr'], r['n']))
        names += [n for n in extra if n not in names]
        rules.append({'inputs': [r['test']], 'outputs': [feel], 'description': 'Pega row %d' % r['n']})
    feel, extra = score_feel(pr['default'], review, '%s Otherwise' % pr['expr'])
    names += [n for n in extra if n not in names]
    rules.append({'inputs': ['-'], 'outputs': [feel], 'description': 'Pega Otherwise' if pr['has_default'] else 'no Otherwise in Pega: scores 0'})
    quoted = not pr['numeric'] and pr['rows'] and all(x['test'].startswith('"') for x in pr['rows'])
    return {'id': pid, 'name': '%s %s' % (rid, pr['expr'].lstrip('.')), 'kind': 'table', 'hitPolicy': 'FIRST',
            'description': 'Score of predictor %s: rows in Pega order, first match wins. %s' % (pr['expr'], pr['prov']),
            'inputs': [{'label': pr['expr'].lstrip('.'), 'expression': pr['feel'],
                        'typeRef': 'number' if pr['numeric'] else 'string' if quoted else None}],
            # The output is NAMED after the decision id: the combiner reads this decision by its id (Camunda 8 documents that).
            # How Camunda 7 resolves a required decision is not documented; naming the output after the id also works if it
            # resolves by output name, where every predictor table calling its output `score` would collide.
            'outputs': [{'label': 'score', 'name': pid, 'typeRef': 'number'}],
            'rules': rules, 'requires': [], 'inputData': names}, names


# --------------------------------------------------------------------------- results (segments)
def read_results(rule, review):
    pages = real_pages(rule.get('pyActionMappings'))
    n = len(pages)
    cuts = []
    for i, r in enumerate(pages):
        cut = (r.get('pyIntervalTo') or '').strip()
        if blank(r.get('pyActionName')):
            raise ConversionError('result %d has no name' % (i + 1))
        last = i == n - 1
        if last and cut.lower() == 'otherwise':
            cuts.append(None)
        elif NUMBER_RE.match(cut):
            cuts.append(number(cut, 'cutoff of result %s' % r['pyActionName']))
            if last:
                review.append('the last result %r has a numeric cutoff instead of Otherwise: scores at or above %s get no segment'
                              % (r['pyActionName'], cut))
        else:
            raise ConversionError('cutoff of result %r is %r: expected a number%s' % (r['pyActionName'], cut, ' or Otherwise' if last else ''))
    nums = [c for c in cuts if c is not None]
    if any(b <= a for a, b in zip(nums, nums[1:])):
        raise ConversionError('result cutoffs are not strictly ascending: %s' % nums)
    out, lower = [], None
    for i, r in enumerate(pages):
        upper = cuts[i]
        if lower is None and upper is None:
            test = '-'
        elif lower is None:
            test = '< %s' % fmt(upper)
        elif upper is None:
            test = '>= %s' % fmt(lower)
        else:
            test = '[%s..%s)' % (fmt(lower), fmt(upper))
        shown = (r.get('pyRange') or '').replace(' ', '')
        if shown and test != '-' and shown != test.replace(' ', '').replace('..', ';'):
            review.append('result %s: pyRange %r disagrees with the cutoffs (converted as %s)' % (r['pyActionName'], r.get('pyRange'), test))
        out.append({'name': r['pyActionName'].strip(), 'test': test})
        lower = upper
    return out


# --------------------------------------------------------------------------- cross-check against Pega's stored values
def cross_check(preds, combiner, rule, review):
    rows, ok = [], True
    mins, maxs, comparable = [], [], True
    for pr in preds:
        scores = [x['score'] for x in pr['rows']] + [pr['default']]
        if not all(NUMBER_RE.match(s.strip()) for s in scores):
            comparable = False
            rows.append({'predictor': pr['expr'], 'result': 'skipped (non-constant score)'})
            continue
        vals = [float(s) for s in scores]
        lo, hi = min(vals) * pr['weight'], max(vals) * pr['weight']
        mins.append(lo)
        maxs.append(hi)
        if pr['weight'] == 1:
            for label, got, stored in (('min', lo, pr['min']), ('max', hi, pr['max'])):
                if not blank(stored):
                    same = abs(got - number(stored, 'stored %s of %s' % (label, pr['expr']))) < TOLERANCE
                    ok &= same
                    rows.append({'predictor': pr['expr'], 'check': label, 'converted': got, 'stored': float(stored),
                                 'result': 'match' if same else 'MISMATCH'})
    if comparable and mins:
        agg = {'SUM': (sum(mins), sum(maxs)), 'AVERAGE': (sum(mins) / len(mins), sum(maxs) / len(maxs)),
               'MIN': (min(mins), min(maxs)), 'MAX': (max(mins), max(maxs))}[combiner]
        for label, got, stored in (('min', agg[0], rule.get('pxMinScore')), ('max', agg[1], rule.get('pxMaxScore'))):
            if not blank(stored):
                same = abs(got - number(stored, 'stored total %s' % label)) < TOLERANCE
                ok &= same
                rows.append({'predictor': 'total', 'check': label, 'converted': got, 'stored': float(stored),
                             'result': 'match' if same else 'MISMATCH'})
    if not ok:
        review.append('the converted min/max score differs from the values Pega stored (see crossCheck): the semantics were '
                      'not fully understood; compare a few cases in Pega')
    return rows


# --------------------------------------------------------------------------- main
def convert(rule, review, notes):
    cls = (rule.get('pxObjClass') or '').strip()
    if cls.lower() != 'rule-decision-scorecard':
        raise ConversionError('pxObjClass is %r, expected Rule-Decision-Scorecard' % cls)
    raw = real_pages(rule.get('pyPredictors'))
    if not raw:
        return None
    combiner = (rule.get('pyCombinerFunction') or '').strip().upper()
    if combiner not in COMBINERS:
        raise ConversionError('combiner function %r is not mapped (known: %s)' % (rule.get('pyCombinerFunction'), ', '.join(COMBINERS)))
    name = rule.get('pyRuleName') or rule.get('pyLabel') or 'Scorecard'
    rid = make_id(name)
    key = rule.get('pzInsKey') or name
    prov = 'Converted from Pega %s (Scorecard).' % key
    preds = [read_predictor(p, i, review, notes) for i, p in enumerate(raw, 1)]
    segments = read_results(rule, review)
    decisions, used, input_names = [], set(), []
    for pr in preds:
        pr['prov'] = prov
        base = rid + '_' + make_id(pr['expr'].lstrip('.').replace('.', '_'))
        pid, k = base, 1
        while pid in used:
            k += 1
            pid = '%s_%d' % (base, k)
        used.add(pid)
        d, names = predictor_decision(name, pid, pr, review)
        decisions.append(d)
        pr['id'] = pid
        input_names += [n for n in names if n not in input_names]
    terms = ['%s * %s' % (pr['id'], fmt(pr['weight'])) if pr['weight'] != 1 else pr['id'] for pr in preds]
    lst = '[%s]' % ', '.join(terms)
    expr = {'SUM': 'sum(%s)' % lst, 'AVERAGE': 'sum(%s) / %d' % (lst, len(preds)), 'MIN': 'min(%s)' % lst, 'MAX': 'max(%s)' % lst}[combiner]
    if combiner == 'AVERAGE':
        review.append('combiner AVERAGE: weights are applied before averaging (assumed); confirm in Pega')
    score_id = rid + '_Score' if segments else rid
    decisions.append({'id': score_id, 'name': '%s score' % name if segments else name, 'kind': 'literal', 'typeRef': 'number',
                      'description': 'Combiner %s over the predictor scores%s. %s' % (combiner, ' (weights applied)' if any(p['weight'] != 1 for p in preds) else '', prov),
                      'expression': expr, 'requires': [p['id'] for p in preds], 'inputData': []})
    if segments:
        decisions.append({'id': rid, 'name': name, 'kind': 'table', 'hitPolicy': 'FIRST',
                          'description': 'Segment from the score cutoffs. ' + prov,
                          'inputs': [{'label': 'Score', 'expression': score_id, 'typeRef': 'number'}],
                          'outputs': [{'label': 'segment', 'name': 'segment', 'typeRef': 'string'},
                                      {'label': 'score', 'name': 'score', 'typeRef': 'number'}],
                          'rules': [{'inputs': [s['test']], 'outputs': [feel_string(s['name']), score_id], 'description': 'Pega result %s' % s['name']}
                                    for s in segments],
                          'requires': [score_id], 'inputData': []})
    else:
        review.append('the scorecard has no results (segments): the decision returns only the score; confirm that no segment is needed')
    check = cross_check(preds, combiner, rule, review)
    notes.append('rows within a predictor are evaluated top-down and the first match wins (inferred from the data, not stated in the '
                 'Pega help); run a case in Pega that satisfies two numeric rows to confirm (see docs/pega-scorecard-to-dmn.md section 3.2)')
    notes.append('pyScoreExpression / pyDefaultScoreExpression are used as the scores; pyScore / pyDefaultScore are ignored when those exist')
    return {'rid': rid, 'name': name, 'key': key, 'combiner': combiner, 'preds': preds, 'segments': segments,
            'decisions': decisions, 'inputs': input_names, 'check': check}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml')
    ap.add_argument('-o', '--output', required=True)
    ap.add_argument('--report')
    ap.add_argument('--platform-version', default=PROFILE['platform_version'])
    if TARGET == 'camunda7':
        ap.add_argument('--history-ttl', default='180', help='days; "none" omits the attribute')
    ap.add_argument('--allow-review', action='store_true')
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else args.history_ttl
    review, notes = [], []
    report = {'input': args.rule_xml, 'target': TARGET, 'output': None, 'status': None, 'review': review, 'notes': notes}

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
        res = convert(rule, review, notes)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    if res is None:
        report['status'] = 'empty'
        return finish(3)
    segs = bool(res['segments'])
    report.update(decision=res['name'], combiner=res['combiner'], inputs=res['inputs'],
                  predictors=[{'expression': p['expr'], 'numeric': p['numeric'], 'weight': p['weight'], 'rows': len(p['rows'])} for p in res['preds']],
                  segments=[s['name'] for s in res['segments']], crossCheck=res['check'],
                  decisions=[d['id'] for d in res['decisions']])
    if TARGET == 'camunda8':
        report['processBinding'] = {'zeebe:calledDecision': {'decisionId': res['rid'], 'resultVariable': 'scorecard'},
                                    'resultVariableHolds': 'an object {segment, score}' if segs else 'a number (the score)'}
    else:
        report['processBinding'] = {'camunda:decisionRef': res['rid'], 'camunda:resultVariable': 'scorecard',
                                    'camunda:mapDecisionResult': 'singleResult' if segs else 'singleEntry'}
        notes.append('Camunda 7 docs do not say how a requiring decision reads a required decision\'s result; the combiner and segment '
                     'decisions use the required decision ids, and each required table\'s output is named after its decision id so the '
                     'DRD works whether Camunda 7 resolves by decision id or by output name; verify this on a Camunda 7 engine')
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    ks = {'name': 'Pega %s' % (rule.get('pyRuleSet') or 'ruleset') + (' %s' % rule['pyRuleSetVersion'] if rule.get('pyRuleSetVersion') else ''),
          'description': 'Source rule: %s (class %s)' % (res['key'], rule.get('pyClassName') or '?')}
    out_dir = os.path.dirname(os.path.abspath(args.output))
    os.makedirs(out_dir, exist_ok=True)
    notes += [n for n in write_dmn_multi(res['decisions'], args.output, TARGET, history_ttl=ttl, platform_version=args.platform_version,
                                         input_data=[{'name': n, 'typeRef': None} for n in res['inputs']], knowledge_source=ks) if n not in notes]
    problems = validate_dmn(args.output, TARGET, require_ttl=ttl is not None)
    if problems:
        report.update(status='error', error='generated DMN failed validation', problems=problems)
        return finish(1)
    report.update(output=args.output, status='needs_review' if review else 'ok')
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
