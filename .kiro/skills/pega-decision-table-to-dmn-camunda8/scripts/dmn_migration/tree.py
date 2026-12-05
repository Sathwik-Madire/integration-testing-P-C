#!/usr/bin/env python3
"""
Convert a Pega decision tree (Rule-Declare-DecisionTree) into a Camunda 7 / Camunda 8 DMN 1.3 decision table.

The tree is flattened: every root-to-leaf path becomes one rule, kept in Pega's top-down order,
with hit policy FIRST. This reproduces Pega's "evaluate rows top-down until a Return" semantics.

Usage
  python convert_decision_tree.py RULE.xml -o OUT.dmn [options]

Input : Pega "View XML" (<pagedata>) or pega_zip_parser.py output (<pegaRule>).
Output: OUT.dmn (decision table + DRD) and a JSON report on stdout.

Options
  -o, --output FILE      DMN file to write (required)
  --report FILE          also write the JSON report to FILE
  --output-name NAME     name of the result output column (default "result")
  --input-name NAME      variable name used when the tree evaluates its method parameter
                         (default "DecisionTreeInput", Pega's parameter name)
  --max-rules N          stop if flattening produces more than N rules (default 500)
  --no-input-data        do not add DRD Input Data nodes
  --allow-review         write the DMN even if some nodes need manual review

Exit codes
  0  converted, nothing to review
  2  needs manual review (see report "review"); DMN written only with --allow-review
  3  nothing to convert (tree has no branches and no Otherwise value)
  1  error (bad input, wrong rule type, unknown action, too many rules)
"""
import argparse
import json
import re
import sys

from .common import (PROFILES, ConversionError, adapt_ir, process_binding, as_list, blank, infer_type, is_property_ref, literal, load_rule,
                     make_id, pega_type_to_feel, ref_to_feel, translate_expression, unary_test,
                     validate_dmn, write_dmn)

# Merged copy: the two originals differed only by a TARGET constant; it is now the `target` argument.
DEFAULT_TARGET = 'camunda7'

CALL_ACTIONS = re.compile(r'^CALL', re.I)
TAKE_ACTIONS = {'TAKEACTION', 'TAKE ACTION', 'TAKE_ACTION'}
PARAM_INPUT = 'DecisionTreeInput'


class Converter:
    def __init__(self, rule, args):
        self.rule, self.args = rule, args
        self.review, self.notes = [], []
        self.columns = []          # [{'key','expr','label','type'}]
        self.col_index = {}
        self.leaves = []           # [(path, result, propsets, description)]
        self.required = []

    def flag(self, where, problems):
        for p in problems:
            self.review.append({'where': where, 'problem': p})

    # ------------------------------------------------------------------ columns
    def column(self, key, expr, label, type_ref, path):
        """Return a column key for this path; a second test on the same column in one path gets a copy."""
        n = 1
        k = key
        while k in [p[0] for p in path]:
            n += 1
            k = '%s#%d' % (key, n)
        if k not in self.col_index:
            self.col_index[k] = len(self.columns)
            self.columns.append({'key': k, 'expr': expr, 'label': label if n == 1 else '%s (%d)' % (label, n),
                                 'type': type_ref})
        return k

    def subject_for(self, prop):
        if blank(prop):
            t = pega_type_to_feel(self.rule.get('pyInputType')) or 'Any'
            label = self.rule.get('pyInputLabel') or 'Decision tree input'
            return {'expr': self.args.input_name, 'label': label, 'type': t}
        p = prop.strip()
        if is_property_ref(p):
            return {'expr': ref_to_feel(p), 'label': p.lstrip('.'), 'type': 'Any'}
        feel, probs = translate_expression(p)
        self.flag('evaluate %r' % p, probs)
        return {'expr': feel, 'label': p, 'type': 'Any'}

    # ------------------------------------------------------------------ conditions
    def condition(self, node, subject, path, where):
        expr = node.get('pyExpression')
        purpose = (node.get('pyExpressionPurpose') or '').strip()
        if blank(expr) and blank(node.get('pyExpressionString')):
            return None
        if purpose in ('', 'LocalEvaluateProperty') and not blank(expr):
            test, probs = unary_test(expr, '=', subject['type'] if subject['type'] != 'Any' else None)
            self.flag(where, probs)
            k = self.column('subj:' + subject['expr'], subject['expr'], subject['label'], subject['type'], path)
            return (k, test)
        # any other condition kind (function from the allowed-functions list, when rule, comparison of
        # two values ...): becomes a boolean input column holding the translated expression
        src = node.get('pyExpressionString') or expr
        fn = (node.get('pyFunctionData') or {}).get('pyName') if isinstance(node.get('pyFunctionData'), dict) else None
        feel, probs = translate_expression(src)
        self.flag(where, probs + ['condition of kind %r (function %r) was translated from its display text %r; '
                                  'verify the FEEL expression' % (purpose or '?', fn, src.strip())])
        k = self.column('bool:' + feel, feel, src.strip(), 'boolean', path)
        return (k, 'true')

    # ------------------------------------------------------------------ results
    def propsets(self, pages, where):
        out = []
        for p in as_list(pages):
            if not isinstance(p, dict):
                continue
            name = p.get('pyPropertiesName') or p.get('pyPropertyName') or p.get('pyProperty')
            val = p.get('pyPropertiesValue') if 'pyPropertiesValue' in p else p.get('pyValue')
            if blank(name):
                if any(not blank(v) for k, v in p.items() if k not in ('pxObjClass', 'pxSubscript')):
                    self.flag(where, ['property-set entry with unknown layout: %s' % sorted(p)])
                continue
            out.append((name.strip(), val))
        return out

    # ------------------------------------------------------------------ flatten
    def walk(self, nodes, subject, path, depth, prefix=''):
        if depth > 50:
            raise ConversionError('tree nesting deeper than 50 levels')
        for i, node in enumerate(as_list(nodes), 1):
            if not isinstance(node, dict):
                continue
            num = '%s%d' % (prefix, i)
            where = 'node ' + num
            action = (node.get('pyAction') or '').strip().upper()
            if action == 'OTHERWISE':
                cond = None
            else:
                cond = self.condition(node, subject, path, where)
            here = path + ([(cond[0], cond[1], i)] if cond else [])
            if action == 'RETURN':
                self.leaf(here, node.get('pyResult'), self.propsets(node.get('pyPropertySets'), where), where)
            elif action == 'OTHERWISE':
                self.leaf(path, node.get('pyResult'), self.propsets(node.get('pyPropertySets'), where), where + ' (branch Otherwise)')
            elif action == 'CONTINUE':
                self.walk(node.get('pyLogic'), subject, here, depth + 1, num + '.')
            elif action == 'EVALUATE':
                target = node.get('pyPropRef') or node.get('pyResult')
                if blank(target):
                    raise ConversionError('%s: Evaluate action without a property' % where)
                self.walk(node.get('pyLogic'), self.subject_for(target), here, depth + 1, num + '.')
            elif CALL_ACTIONS.match(action):
                target = (node.get('pyResult') or node.get('pyPropRef') or '').strip().strip('"')
                if blank(target):
                    raise ConversionError('%s: %s without a target rule' % (where, action))
                if target not in [d['name'] for d in self.required]:
                    self.required.append({'id': make_id(target), 'name': target})
                self.flag(where, ['%s %s: result comes from another Pega rule; convert it and keep the DRD '
                                  'requirement (placeholder decision added)' % (action, target)])
                self.leaf(here, None, self.propsets(node.get('pyPropertySets'), where), where, call=make_id(target))
            elif action in TAKE_ACTIONS:
                self.leaf(here, '""', self.propsets(node.get('pyPropertySets'), where), where + ' (Take Action)')
            elif action == '' and blank(node.get('pyExpression')) and not node.get('pyLogic'):
                self.notes.append('%s is empty and was skipped' % where)
            else:
                raise ConversionError('%s: unsupported decision tree action %r' % (where, action))
            if len(self.leaves) > self.args.max_rules:
                raise ConversionError('flattening produced more than %d rules; split the tree into several '
                                      'decisions (DRD) or raise --max-rules' % self.args.max_rules)

    def leaf(self, path, result, propsets, where, call=None):
        self.leaves.append({'path': path, 'result': result, 'props': propsets, 'where': where, 'call': call})

    # ------------------------------------------------------------------ main
    def convert(self):
        r = self.rule
        cls = (r.get('pxObjClass') or '').strip()
        if cls.lower() != 'rule-declare-decisiontree':
            raise ConversionError('pxObjClass is %r, expected Rule-Declare-DecisionTree' % cls)
        name = r.get('pyRuleName') or r.get('pyDecisionTreeName') or r.get('pyLabel') or 'DecisionTree'
        root_subject = self.subject_for(r.get('pyDefaultProperty'))
        # the evaluated subject is always the first column, even when only the default applies
        self.column('subj:' + root_subject['expr'], root_subject['expr'], root_subject['label'], root_subject['type'], [])
        self.walk(r.get('pyLogic'), root_subject, [], 0)

        default_action = (r.get('pyDefaultAction') or 'RETURN').strip().upper()
        default_props = self.propsets(r.get('pyDefaultReturnPropSet'), 'Otherwise')
        default_result = '""' if default_action in TAKE_ACTIONS else r.get('pyDefaultReturn')
        if not blank(default_result) or any(not blank(v) for _, v in default_props):
            self.leaf([], default_result, default_props, 'Otherwise' + (' (Take Action)' if default_action in TAKE_ACTIONS else ''))
        else:
            self.notes.append('no Otherwise value: when nothing returns, Pega returns null and DMN returns null')
        if not self.leaves:
            return None
        if not blank(r.get('pyDefaultFunction')):
            self.flag('tree', ['pyDefaultFunction %r is set; its effect is not mapped' % r['pyDefaultFunction']])

        # outputs
        res_vals = [l['result'] for l in self.leaves if l['call'] is None and not blank(l['result'])]
        plain = [v for v in res_vals if not (v.strip().startswith('"')) and not is_property_ref(v)]
        res_type = 'string' if any(v.strip().startswith('"') for v in res_vals) else infer_type(plain)
        props = []
        for l in self.leaves:
            for p, _ in l['props']:
                if p not in props:
                    props.append(p)
        outputs = [{'label': 'Return', 'name': make_id(self.args.output_name), 'typeRef': res_type}]
        ptypes = {}
        for p in props:
            vals = [v for l in self.leaves for q, v in l['props'] if q == p and not blank(v)]
            ptypes[p] = infer_type([v for v in vals if not is_property_ref(v)])
            outputs.append({'label': p, 'name': make_id(p.lstrip('.').replace('.', '_')), 'typeRef': ptypes[p]})
        names = [o['name'] for o in outputs]
        if len(set(names)) != len(names):
            raise ConversionError('output names collide after sanitizing: %s (use --output-name)' % names)

        rules = []
        for l in self.leaves:
            ins = ['-'] * len(self.columns)
            for k, test, _ in l['path']:
                ins[self.col_index[k]] = test
            outs = [''] * len(outputs)
            if l['call']:
                outs[0] = l['call']
            elif not blank(l['result']):
                feel, probs = literal(l['result'], res_type)
                self.flag(l['where'] + ' result', probs)
                outs[0] = feel
            for p, v in l['props']:
                feel, probs = literal(v, ptypes[p]) if not blank(v) else ('', [])
                self.flag('%s set %s' % (l['where'], p), probs)
                outs[1 + props.index(p)] = feel
            rules.append({'inputs': ins, 'outputs': outs, 'description': 'Pega ' + l['where']})

        key = r.get('pzInsKey') or ''
        desc = ' '.join(x for x in [r.get('pyDescription') or '', r.get('pyUsage') or ''] if x).strip()
        return {
            'decision': {'id': make_id(name), 'name': name,
                         'description': (desc + ' ' if desc else '') + 'Converted from Pega %s (tree flattened, '
                                        'rules in Pega top-down order).' % (key or name)},
            'hitPolicy': 'FIRST', 'aggregation': None,
            'inputs': [{'label': c['label'], 'expression': c['expr'], 'typeRef': c['type'] if c['type'] != 'Any' else None}
                       for c in self.columns],
            'outputs': outputs, 'rules': rules, 'requiredDecisions': self.required,
            'knowledgeSource': {'name': 'Pega %s' % (r.get('pyRuleSet') or 'ruleset') + (' %s' % r['pyRuleSetVersion'] if r.get('pyRuleSetVersion') else ''),
                                'description': 'Source rule: %s (class %s)' % (key or name, r.get('pyClassName') or '?')},
            'inputData': not self.args.no_input_data,
        }


def add_arguments(ap, target):
    ap.add_argument('rule_xml')
    ap.add_argument('-o', '--output', required=True)
    ap.add_argument('--report')
    ap.add_argument('--output-name', default='result')
    ap.add_argument('--input-name', default=PARAM_INPUT)
    ap.add_argument('--max-rules', type=int, default=500)
    ap.add_argument('--platform-version', default=PROFILES[target]['platform_version'])
    if target == 'camunda7':
        ap.add_argument('--history-ttl', default='180', help='days; "none" omits the attribute')
    ap.add_argument('--no-input-data', action='store_true')
    ap.add_argument('--allow-review', action='store_true')


def default_args(target, **opts):
    """The argparse defaults, for calling convert() without a command line."""
    ap = argparse.ArgumentParser()
    add_arguments(ap, target)
    args = ap.parse_args(['-', '-o', '-'])
    for k, v in opts.items():
        setattr(args, k, v)
    return args


def convert(args, target):
    """Convert args.rule_xml to args.output. Returns (report, exit_code); never prints, never raises for a rule problem."""
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else args.history_ttl
    report = {'input': args.rule_xml, 'output': None, 'status': None}
    try:
        conv = Converter(load_rule(args.rule_xml), args)
        ir = conv.convert()
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return report, 1
    report.update(review=conv.review, notes=conv.notes)
    if ir is None:
        report['status'] = 'empty'
        return report, 3
    report.update(target=target, decision=ir['decision']['name'], hitPolicy=ir['hitPolicy'],
                  inputs=[i['label'] for i in ir['inputs']], outputs=[o['name'] for o in ir['outputs']],
                  rules=len(ir['rules']), calls=[d['name'] for d in ir['requiredDecisions']],
                  processBinding=process_binding(ir, target))
    report['notes'] += adapt_ir(ir, target)[1]
    if target == 'camunda7' and ttl is None:
        report['notes'].append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if conv.review and not args.allow_review:
        report['status'] = 'needs_review'
        return report, 2
    write_dmn(ir, args.output, target, history_ttl=ttl, platform_version=args.platform_version)
    problems = validate_dmn(args.output, target, require_ttl=ttl is not None)
    if problems:
        report.update(status='error', error='generated DMN failed validation', problems=problems)
        return report, 1
    report.update(output=args.output, status='needs_review' if conv.review else 'ok')
    return report, 2 if conv.review else 0


def main(argv=None, target=DEFAULT_TARGET):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    add_arguments(ap, target)
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    report, code = convert(args, target)
    return _finish(report, args, code)


def _finish(report, args, code):
    text = json.dumps(report, indent=1, ensure_ascii=False)
    print(text)
    if args.report:
        with open(args.report, 'w', encoding='utf-8') as f:
            f.write(text + '\n')
    return code
