#!/usr/bin/env python3
"""
Convert a Pega Case Match rule (Rule-Declare-CaseMatch, duplicate search) into Camunda BPMN and, when the
rule needs it, a DMN. Which of the two is produced is decided by the routing class (route_casematch.py).

Usage
  python convert_casematch.py RULE.xml -o OUTDIR [options]

Input : Pega "View XML" (<pagedata>) or extract_pega_rap.py output (<pegaRule>).
Output: OUTDIR/<Rule>.bpmn always (unless nothing to emit), OUTDIR/<Rule>.dmn for the DMN classes, and a JSON
        report on stdout.

Routing classes (decided from the XML)
  BPMN_ONLY                      BPMN only: the database query decides
  BPMN_PLUS_DMN_SCORE            BPMN + DMN (Score, CaseMatch)
  BPMN_PLUS_DMN_GATE             BPMN + DMN (MustMatch, CaseMatch)
  BPMN_PLUS_DMN_GATE_AND_SCORE   BPMN + DMN (MustMatch, Score, CaseMatch)
  NEVER_FIRES                    nothing emitted, exit 2
  EMPTY                          nothing emitted, exit 3

Options
  -o, --output DIR          output folder (required)
  --report FILE             also write the JSON report to FILE
  --export-dir DIR          folder written by extract_pega_rap.py: report where the rule is configured/called
  --table NAME              database table holding the cases (default CASE_TABLE: adjust to your schema)
  --case-type-column COL    add "AND COL = :caseType" to the query (cases of several types share a table)
  --database TYPE           Camunda 8 only: MARIADB | MSSQL | MYSQL | POSTGRESQL | ORACLE (default POSTGRESQL)
  --connection-secret NAME  Camunda 8 only: secret holding the JDBC URI (default CASEMATCH_DB_URI)
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the files
  --allow-review            write the files even if some items need manual review

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review), or the rule can never fire
  3  nothing to convert (no conditions)
  1  error (wrong rule type, unmapped operation, bad logic/threshold/weight, invalid output)
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from pega_dmn_common import PROFILES, ConversionError, literal, load_rule, make_id, validate_dmn, write_dmn_multi  # noqa: E402
import casematch_bpmn as BP  # noqa: E402
import route_casematch as RC  # noqa: E402

# The ONLY difference between the Camunda 7 and Camunda 8 copies of this script is this line.
TARGET = 'camunda7'
PROFILE = PROFILES[TARGET]

COMPARATORS = {'=': '=', '==': '=', '!=': '!=', '<>': '!=', '>': '>', '>=': '>=', '<': '<', '<=': '<='}
FEEL_OPS = {'AND': '(%s and %s)', 'OR': '(%s or %s)', 'NOT': 'not(%s)'}
SQL_OPS = {'AND': '(%s AND %s)', 'OR': '(%s OR %s)', 'NOT': 'NOT (%s)'}


# --------------------------------------------------------------------------- logic and operands
def parse_logic(text, leaf, ops):
    """Parse a Pega filter logic string (labels, AND, OR, NOT, parentheses; NOT > AND > OR)."""
    toks = RC.tokenize_logic(text)
    pos = [0]

    def peek():
        return toks[pos[0]] if pos[0] < len(toks) else None

    def eat():
        t = peek()
        pos[0] += 1
        return t

    def parse_or():
        left = parse_and()
        while peek() == 'OR':
            eat()
            left = ops['OR'] % (left, parse_and())
        return left

    def parse_and():
        left = parse_not()
        while peek() == 'AND':
            eat()
            left = ops['AND'] % (left, parse_not())
        return left

    def parse_not():
        if peek() == 'NOT':
            eat()
            return ops['NOT'] % parse_not()
        if peek() == '(':
            eat()
            e = parse_or()
            if eat() != ')':
                raise ConversionError('filter logic %r: missing )' % text)
            return e
        t = eat()
        if t is None or t in ('AND', 'OR', ')'):
            raise ConversionError('filter logic %r is not valid' % text)
        return leaf(t)
    out = parse_or()
    if pos[0] != len(toks):
        raise ConversionError('filter logic %r is not valid' % text)
    return out


def operand_feel(text, review, where):
    """Pega operand -> FEEL: '.P' -> candidate.P, 'Primary.Q' -> current.Q, anything else is a literal."""
    t = (text or '').strip()
    if re.search(r'\w\(\s*\d+\s*\)', t):
        review.append('%s: page-list index in %r; decide how the list is passed in and rewrite' % (where, t))
    if t.startswith('Primary.'):
        return 'current.' + t[len('Primary.'):]
    if t.startswith('.'):
        return 'candidate.' + t[1:]
    feel, probs = literal(t, None)
    review.extend('%s: %s' % (where, p) for p in probs)
    return feel


def lower(e, on):
    return 'lower case(%s)' % e if on else e


def must_expr(c):
    p = c['property']
    return '%s = %s' % (lower('candidate.' + p, c['ignoreCase']), lower('current.' + p, c['ignoreCase']))


def weighted_expr(w, review):
    if not w.get('simple'):
        return 'false'                                    # placeholder; the rule description carries the Pega text
    op = COMPARATORS.get((w['comparator'] or '').strip())
    if not op:
        raise ConversionError('weighted condition %d uses comparator %r, which is not mapped yet' % (w['index'], w['comparator']))
    where = 'weighted condition %d' % w['index']
    left = lower(operand_feel(w['left'], review, where), w['ignoreCase'])
    right = lower(operand_feel(w['right'], review, where), w['ignoreCase'])
    return 'not(%s = %s)' % (left, right) if op == '!=' else '%s %s %s' % (left, op, right)


# --------------------------------------------------------------------------- candidate query
def build_query(result, args, candidate_props=()):
    q = result['routing']['query']
    by_label = {f['label']: f for f in q['filters']}
    params = {}

    def leaf(label):
        f = by_label[label]
        col, par = f['column'].replace('.', '_'), make_id(f['column'])
        params[par] = 'current.' + f['column']
        return '%s %s :%s' % (col, f['op'], par)
    where = None
    if q['filters']:
        if q['logic']:
            where = parse_logic(q['logic'], leaf, SQL_OPS)
        else:
            where = ' AND '.join(leaf(f['label']) for f in q['filters'])
    clauses = [where] if where else []
    if args.case_type_column:
        clauses.append('%s = :caseType' % args.case_type_column)
        params['caseType'] = '"%s"' % (q['caseType'] or '')
    # Databases such as PostgreSQL lower-case unquoted column names, but the DMN reads candidate.Amount: when a DMN
    # reads candidate fields, select them explicitly with quoted aliases that keep the Pega property case.
    cols = ', '.join('%s AS "%s"' % (p.replace('.', '_'), p) for p in candidate_props) or '*'
    sql = 'SELECT %s FROM %s%s' % (cols, args.table, (' WHERE ' + ' AND '.join(clauses)) if clauses else '')
    return {'caseType': q['caseType'], 'table': args.table, 'sql': sql, 'params': params, 'filters': q['filters'],
            'logic': q['logic'], 'unbounded': q['unbounded']}


# --------------------------------------------------------------------------- DMN decisions
def build_decisions(result, rule, review):
    routing = result['routing']
    dmn = routing['dmn']
    rid = make_id(result['rule'])
    key = rule.get('pzInsKey') or result['rule']
    prov = 'Converted from Pega %s (Case Match).' % key
    decisions = []
    gate, score = 'MustMatch' in dmn['decisions'], 'Score' in dmn['decisions']
    mm_id, sc_id = rid + '_MustMatch', rid + '_Score'
    must = {c['label']: c for c in result['mustMatch']}
    if gate:
        labels = dmn['mustMatchConditions']
        if result['logic']['pureAnd']:
            ins = [{'label': '%s %s' % (l, must[l]['property']), 'expression': must_expr(must[l]), 'typeRef': 'boolean'} for l in labels]
            decisions.append({
                'id': mm_id, 'name': '%s must match' % result['rule'], 'kind': 'table', 'hitPolicy': 'FIRST',
                'description': 'Must-match conditions the database query cannot express. ' + prov,
                'inputs': ins, 'outputs': [{'label': 'mustMatch', 'name': mm_id, 'typeRef': 'boolean'}],   # named after the decision id, see Camunda 7 note
                'rules': [{'inputs': ['true'] * len(ins), 'outputs': ['true'], 'description': 'all conditions hold (' + result['logic']['text'] + ')'},
                          {'inputs': ['-'] * len(ins), 'outputs': ['false'], 'description': 'otherwise'}],
                'requires': [], 'inputData': ['current', 'candidate']})
        else:
            expr = parse_logic(result['logic']['text'], lambda l: '(%s)' % must_expr(must[l]), FEEL_OPS)
            decisions.append({'id': mm_id, 'name': '%s must match' % result['rule'], 'kind': 'literal', 'typeRef': 'boolean',
                              'description': 'Filter logic %s re-checked in full. %s' % (result['logic']['text'], prov),
                              'expression': expr, 'requires': [], 'inputData': ['current', 'candidate']})
    if score:
        wanted = set(dmn['weighted'])
        ws = [w for w in result['weighted'] if w['index'] in wanted]
        ins, rules = [], []
        for k, w in enumerate(ws):
            ins.append({'label': 'Condition %d' % w['index'], 'expression': weighted_expr(w, review), 'typeRef': 'boolean'})
        for k, w in enumerate(ws):
            row = ['-'] * len(ws)
            row[k] = 'true'
            desc = 'Pega weighted condition %d (weight %d)' % (w['index'], w['weight'])
            if not w.get('simple'):
                desc += ' REVIEW: not a plain compare-two-values; condition is false until written by hand. Pega text: ' + (w['display'] or w['purpose'])
            rules.append({'inputs': row, 'outputs': [str(w['weight'])], 'description': desc})
        decisions.append({'id': sc_id, 'name': '%s score' % result['rule'], 'kind': 'table', 'hitPolicy': 'COLLECT', 'aggregation': 'SUM',
                          'description': 'Sum of the weights of the weighted conditions that are true (Pega pxMatchScore). ' + prov,
                          'inputs': ins, 'outputs': [{'label': 'score', 'name': sc_id, 'typeRef': 'number'}],
                          'rules': rules, 'requires': [], 'inputData': ['current', 'candidate']})
    ins, row1, row2, req = [], [], [], []
    outs = [{'label': 'isDuplicate', 'name': 'isDuplicate', 'typeRef': 'boolean'}]
    if gate:
        ins.append({'label': 'Must match', 'expression': mm_id, 'typeRef': 'boolean'})
        row1.append('true')
        row2.append('-')
        req.append(mm_id)
    if score:
        ins.append({'label': 'Score', 'expression': sc_id, 'typeRef': 'number'})
        row1.append('>= %d' % dmn['threshold'])
        row2.append('-')
        req.append(sc_id)
        outs.append({'label': 'score', 'name': 'score', 'typeRef': 'number'})
    tail = [sc_id] if score else []
    desc = 'Duplicate when %s%s. %s' % ('must match holds' if gate else '', (' and ' if gate else '') + 'score >= %d' % dmn['threshold'] if score else '', prov)
    if score and dmn['threshold'] != dmn['originalThreshold']:
        desc += ' Threshold lowered from %d to %d: the database query already guarantees %d weight.' % (
            dmn['originalThreshold'], dmn['threshold'], dmn['originalThreshold'] - dmn['threshold'])
    decisions.append({'id': rid, 'name': result['rule'], 'kind': 'table', 'hitPolicy': 'FIRST', 'description': desc,
                      'inputs': ins, 'outputs': outs,
                      'rules': [{'inputs': row1, 'outputs': ['true'] + tail, 'description': 'duplicate'},
                                {'inputs': row2, 'outputs': ['false'] + tail, 'description': 'otherwise'}],
                      'requires': req, 'inputData': []})
    return decisions


# --------------------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml')
    ap.add_argument('-o', '--output', required=True)
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--table', default='CASE_TABLE')
    ap.add_argument('--case-type-column')
    ap.add_argument('--platform-version', default=PROFILE['platform_version'])
    if TARGET == 'camunda8':
        ap.add_argument('--database', default='POSTGRESQL', type=str.upper, choices=('MARIADB', 'MSSQL', 'MYSQL', 'POSTGRESQL', 'ORACLE'))
        ap.add_argument('--connection-secret', default='CASEMATCH_DB_URI')
    else:
        ap.add_argument('--history-ttl', default='180', help='days; "none" omits the attribute')
    ap.add_argument('--allow-review', action='store_true')
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else args.history_ttl
    report = {'input': args.rule_xml, 'target': TARGET, 'status': None, 'files': {}}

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
        refs = RC.find_references(args.export_dir, rule.get('pyRuleName') or '', rule.get('pyClassName')) if args.export_dir else None
        result, code = RC.classify(rule, refs)
        report.update(rule=result['rule'], routing=result['routing'], references=refs, review=list(result['review']),
                      notes=list(result['notes']))
        klass = result['routing']['class']
        if klass == 'EMPTY':
            report['status'] = 'empty'
            return finish(3)
        if klass == 'NEVER_FIRES':
            report['status'] = 'never_fires'
            return finish(2)
        review = report['review']
        decisions = build_decisions(result, rule, review) if result['routing']['dmn'] else []
        props = []
        for d in decisions:
            for text in [d.get('expression', '')] + [i['expression'] for i in d.get('inputs', [])]:
                for p in re.findall(r'candidate\.([A-Za-z_][\w.]*)', text or ''):
                    if p not in props:
                        props.append(p)
        query = build_query(result, args, props)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)

    rid = make_id(result['rule'])
    has_dmn = bool(decisions)
    notes = report['notes']
    notes.append('table and column names in the candidate query are assumptions (Pega property names); adjust them to the '
                 'database schema where the cases are stored (%s)' % args.table)
    notes.append('in Pega the new case is temporary until Persist Case, so the search does not see it; keep that order in the process '
                 '(search first, persist after) or exclude the current case in the query')
    if decisions:
        notes.append('the query selects the fields the DMN reads with quoted aliases (for example amount AS "Amount") so the row keys '
                     'keep the Pega property case; aliases of embedded-page properties contain a dot and will not resolve as nested '
                     'FEEL paths: flatten those fields or adjust the expressions')
    if any('.' in f['column'] for f in query['filters']):
        notes.append('embedded-page properties were turned into column names with "_"; confirm the real column names')
    report['query'] = query
    report['processContract'] = {
        'startsWith': 'variable `current`: the new case as an object holding the same fields as the Pega case',
        'findCandidatesReturns': 'variable `candidates`: list of existing case objects',
        'evaluationReturns': ('variable `matches`: one item per candidate, {case, isDuplicate%s}' % (
            ', score' if any(o['name'] == 'score' for o in decisions[-1]['outputs']) else '')) if has_dmn else None,
        'reviewTaskReceives': 'variable `duplicates`: ' + ('the matches that are duplicates (each carries the case)' if has_dmn else 'the candidates'),
        'userTaskSets': 'variable `resolution` = "duplicate" | "notDuplicate"',
        'decision': {'id': rid, 'returns': 'isDuplicate' + (', score' if any(o['name'] == 'score' for o in decisions[-1]['outputs']) else '')} if has_dmn else None}
    if has_dmn and TARGET == 'camunda7':
        notes.append('Camunda 7 docs do not say how a requiring decision reads a required decision\'s result; the CaseMatch decision '
                     'uses the required decision ids, and each required table\'s output is named after its decision id so the DRD '
                     'works whether Camunda 7 resolves by decision id or by output name; verify this on a Camunda 7 engine')
    if TARGET == 'camunda7' and ttl is None:
        notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)

    os.makedirs(args.output, exist_ok=True)
    problems = []
    if has_dmn:
        dmn_path = os.path.join(args.output, rid + '.dmn')
        ks = {'name': 'Pega %s' % (rule.get('pyRuleSet') or 'ruleset') + (' %s' % rule['pyRuleSetVersion'] if rule.get('pyRuleSetVersion') else ''),
              'description': 'Source rule: %s (class %s)' % (rule.get('pzInsKey') or result['rule'], rule.get('pyClassName') or '?')}
        notes += [n for n in write_dmn_multi(decisions, dmn_path, TARGET, history_ttl=ttl, platform_version=args.platform_version,
                                             input_data=[{'name': 'current', 'typeRef': 'Any'}, {'name': 'candidate', 'typeRef': 'Any'}],
                                             knowledge_source=ks) if n not in notes]
        problems += validate_dmn(dmn_path, TARGET, require_ttl=ttl is not None)
        report['files']['dmn'] = dmn_path
    bpmn_path = os.path.join(args.output, rid + '.bpmn')
    kw = {'database': args.database, 'connection_secret': args.connection_secret} if TARGET == 'camunda8' else {}
    with open(bpmn_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(BP.build_bpmn(TARGET, 'CaseMatch_' + rid, 'Duplicate search: %s' % result['rule'], query, has_dmn, rid,
                              platform_version=args.platform_version, history_ttl=ttl,
                              decision_outputs=[o['name'] for o in decisions[-1]['outputs']] if has_dmn else ('isDuplicate',), **kw))
    problems += BP.validate_bpmn(bpmn_path)
    report['files']['bpmn'] = bpmn_path
    if problems:
        report.update(status='error', error='generated files failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
