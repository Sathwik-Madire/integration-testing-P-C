#!/usr/bin/env python3
"""
Convert a Pega decision table (Rule-Declare-DecisionTable) into a Camunda 7 / Camunda 8 DMN 1.3 file.

Usage
  python convert_decision_table.py RULE.xml -o OUT.dmn [options]

Input : Pega "View XML" (<pagedata>) or pega_zip_parser.py output (<pegaRule>).
Output: OUT.dmn (decision table + DRD) and a JSON report on stdout.

Options
  -o, --output FILE        DMN file to write (required)
  --report FILE            also write the JSON report to FILE
  --output-name NAME       name of the result output column (default: Pega allowed-results
                           property if set, else "result")
  --hit-policy POLICY      override: UNIQUE | FIRST | ANY | "RULE ORDER" | COLLECT
  --aggregation AGG        SUM | MIN | MAX | COUNT (only with --hit-policy COLLECT)
  --or-row-base N          row numbering used by pyOrConditions.pyRowNum (default 1)
  --range-end-property P   column property that holds the range end values (only needed when
                           a "Use range" column has more than one candidate list)
  --no-input-data          do not add DRD Input Data nodes
  --allow-review           write the DMN even if some cells need manual review

Exit codes
  0  converted, nothing to review
  2  needs manual review (see report "review"); DMN written only with --allow-review
  3  nothing to convert (blank / stub table)
  1  error (bad input, wrong rule type, invalid result)
"""
import argparse
import json
import re
import sys

from .common import (PROFILES, AGGREGATIONS, ConversionError, adapt_ir, process_binding, as_list, blank, first_page,
                     infer_type, join_tests, literal, load_rule, make_id, pega_type_to_feel, range_test,
                     ref_to_feel, is_property_ref, truthy, unary_test, validate_dmn, write_dmn, OP_RE)

# Merged copy: the two originals differed only by a TARGET constant; it is now the `target` argument.
DEFAULT_TARGET = 'camunda7'

KNOWN_COLUMN_KEYS = {'pxObjClass', 'pyProperty', 'pyPropertyLabel', 'pyCondition', 'pyColumnDataType',
                     'pyDefaultOperator', 'pyUseRange', 'pyUseRangeMax', 'pyOrConditions', 'pyColumnRestrictions',
                     'pyHasAccess', 'pxSubscript'}
SHORTHAND_RE = re.compile(r'^\s*([+\-*/%])=\s*(.*)$')
CALL_RE = re.compile(r'^\s*call\s+(\S+)\s*$', re.I)


class Converter:
    def __init__(self, rule, args, target=DEFAULT_TARGET):
        self.rule, self.args = rule, args
        self.profile = PROFILES[target]
        self.review, self.notes = [], []

    def flag(self, where, problems):
        for p in problems:
            self.review.append({'where': where, 'problem': p})

    # ------------------------------------------------------------------ columns
    def condition_columns(self):
        cols = []
        for i, c in enumerate(as_list(self.rule.get('pyColumns')), 1):
            if not isinstance(c, dict):
                continue
            prop = c.get('pyProperty')
            cells = as_list(c.get('pyCondition'))
            if blank(prop):
                if any(not blank(x) for x in cells):
                    raise ConversionError('condition column %d has cell values but no property/expression' % i)
                self.notes.append('condition column %d is empty and was dropped' % i)
                continue
            unknown = [k for k, v in c.items() if k not in KNOWN_COLUMN_KEYS and isinstance(v, list)
                       and any(not blank(x) for x in v if not isinstance(x, dict))]
            col = {'index': i, 'page': c, 'prop': prop.strip(), 'cells': cells,
                   'label': c.get('pyPropertyLabel') or prop.strip().lstrip('.'),
                   'type': pega_type_to_feel(c.get('pyColumnDataType')) or 'Any',
                   'op': (c.get('pyDefaultOperator') or '=').strip() or '=',
                   'range': truthy(c.get('pyUseRange')), 'ends': None, 'ors': {}}
            if (c.get('pyColumnDataType') or '').strip() and col['type'] == 'Any':
                self.notes.append('column %r: Pega data type %r mapped to Any' % (col['label'], c.get('pyColumnDataType')))
            if col['range']:
                cands = [k for k in unknown] if not self.args.range_end_property else [self.args.range_end_property]
                if len(cands) != 1:
                    raise ConversionError('column %r uses "Use range" but the range-end list cannot be identified '
                                          '(candidates: %s); pass --range-end-property' % (col['label'], cands))
                col['ends'] = as_list(c.get(cands[0]))
                unknown = [k for k in unknown if k != cands[0]]
                self.notes.append('column %r: range end values read from %s; inclusive bounds assumed unless the '
                                  'cell carries < or > (unverified storage format)' % (col['label'], cands[0]))
            for k in unknown:
                self.flag('column %r' % col['label'], ['unknown per-row list %s in the column; its meaning is not '
                                                       'mapped (format not verified)' % k])
            for orp in as_list(c.get('pyOrConditions')):
                if not isinstance(orp, dict):
                    continue
                try:
                    rn = int(str(orp.get('pyRowNum')).strip())
                except ValueError:
                    continue
                vals = [v for v in as_list(orp.get('pyOrCondition')) if not blank(v)]
                if rn < 0 or not vals:
                    continue
                col['ors'].setdefault(rn - self.args.or_row_base, []).extend(vals)
            if col['ors']:
                self.notes.append('column %r: OR conditions mapped with pyRowNum base %d (unverified, check rows)'
                                  % (col['label'], self.args.or_row_base))
            expr = col['prop']
            if '<current-value>' in expr:
                self.flag('column %r' % col['label'], ['header uses <current-value>; rewrite as a FEEL unary test '
                                                       'using ? for the cell value'])
                col['expr'] = expr
            elif is_property_ref(expr):
                col['expr'] = ref_to_feel(expr)
            else:
                feel, probs = literal(expr, None)
                col['expr'] = feel
                self.flag('column %r header' % col['label'], probs)
            cols.append(col)
        return cols

    def action_columns(self):
        acts = []
        for i, p in enumerate(as_list(self.rule.get('pyPropertyColumns')), 1):
            if not isinstance(p, dict):
                continue
            prop = p.get('pyProperty')
            vals = as_list(p.get('pyPropertyValues'))
            if blank(prop):
                if any(not blank(x) for x in vals):
                    raise ConversionError('property-set column %d has values but no target property' % i)
                self.notes.append('property-set (action) column %d is empty and was dropped' % i)
                continue
            acts.append({'prop': prop.strip(), 'values': vals, 'label': p.get('pyPropertyLabel') or prop.strip()})
        return acts

    # ------------------------------------------------------------------ main
    def convert(self):
        r = self.rule
        cls = (r.get('pxObjClass') or '').strip()
        if cls.lower() != 'rule-declare-decisiontable':
            raise ConversionError('pxObjClass is %r, expected Rule-Declare-DecisionTable' % cls)
        name = r.get('pyRuleName') or r.get('pyLabel') or 'DecisionTable'
        restr = first_page(r.get('pyDelegatedRestrictions'))
        eval_all = truthy(r.get('pyEvaluateAllRows')) or truthy(restr.get('pyEvaluateAllRows'))
        returns = not (str(restr.get('pyAllowedToReturnValues', 'yes')).strip().lower() in ('no', 'false')) and not eval_all

        cols = self.condition_columns()
        acts = self.action_columns()
        results = as_list(r.get('pyResults'))
        n = max([len(c['cells']) for c in cols] + [len(c['ends'] or []) for c in cols]
                + [len(results)] + [len(a['values']) for a in acts] + [0])

        # allowed results -> output values + per-result property sets
        allowed, result_sets = [], {}
        for av in as_list(r.get('pyAllowedValues')):
            if isinstance(av, dict) and not blank(av.get('pyAllowedValue')):
                allowed.append(av['pyAllowedValue'].strip())
                sets = [(ps.get('pyPropertiesName'), ps.get('pyPropertiesValue')) for ps in as_list(av.get('pyPropertySet'))
                        if isinstance(ps, dict) and not blank(ps.get('pyPropertiesName'))]
                if sets:
                    result_sets[av['pyAllowedValue'].strip()] = sets
        presets = [(p.get('pyPropertiesName'), p.get('pyPropertiesValue')) for p in as_list(r.get('pyInitialPropSet'))
                   if isinstance(p, dict) and not blank(p.get('pyPropertiesName'))]
        default_sets = [(p.get('pyPropertiesName'), p.get('pyPropertiesValue')) for p in as_list(r.get('pyDefaultResultPropSet'))
                        if isinstance(p, dict) and not blank(p.get('pyPropertiesName'))]
        default_result = r.get('pyDefaultResult')

        # output columns: result first, then every property that can be set
        set_props = []
        for a in acts:
            set_props.append(a['prop'])
        for sets in list(result_sets.values()) + [default_sets, presets]:
            for p, _ in sets:
                if p.strip() not in set_props:
                    set_props.append(p.strip())

        # rows
        raw_rows = []
        for i in range(n):
            cells = [(c['cells'][i] if i < len(c['cells']) else None) for c in cols]
            ends = [((c['ends'] or [])[i] if i < len(c['ends'] or []) else None) for c in cols]
            res = results[i] if i < len(results) else None
            avals = [(a['values'][i] if i < len(a['values']) else None) for a in acts]
            ors = [c['ors'].get(i) for c in cols]
            if all(blank(x) for x in cells + ends + avals + [res]) and not any(ors):
                self.notes.append('row %d is blank (Pega ignores blank rows) and was dropped' % (i + 1))
                continue
            raw_rows.append((i + 1, cells, ends, res, avals, ors))

        has_default = not blank(default_result) or any(not blank(v) for _, v in default_sets)
        if not raw_rows and not has_default:          # no logic at all (e.g. an out-of-the-box stub)
            return None

        # types
        result_vals = [x[3] for x in raw_rows] + [default_result] + allowed
        res_name = self.args.output_name or (ref_to_feel(r['pyAllowedResultsProperty'])
                                             if is_property_ref(r.get('pyAllowedResultsProperty') or '') else 'result')
        res_type = infer_type([v for v in result_vals if not blank(v) and not CALL_RE.match(v)
                               and not is_property_ref(v)])
        prop_types = {}
        for p in set_props:
            vals = []
            for k, a in enumerate(acts):
                if a['prop'] == p:
                    vals += a['values']
            for sets in list(result_sets.values()) + [default_sets, presets]:
                vals += [v for q, v in sets if q.strip() == p]
            prop_types[p] = infer_type([v for v in vals if not blank(v) and not SHORTHAND_RE.match(v) and not is_property_ref(v)])

        outputs, out_index = [], {}
        if returns:
            outputs.append({'label': 'Return' if res_name == 'result' else res_name, 'name': make_id(res_name),
                            'typeRef': res_type,
                            'allowedValues': [literal(v, res_type)[0] for v in allowed] if allowed else None})
        for p in set_props:
            out_index[p] = len(outputs)
            outputs.append({'label': p, 'name': make_id(p.lstrip('.').replace('.', '_')), 'typeRef': prop_types[p]})
        if not outputs:
            raise ConversionError('table returns no value and sets no property: nothing to output')
        names = [o['name'] for o in outputs]
        if len(set(names)) != len(names):
            raise ConversionError('output names collide after sanitizing: %s (use --output-name)' % names)

        required = []
        preset_vals = {p.strip(): v for p, v in presets}

        def out_entry(where, value, type_ref, prop=None):
            if blank(value):
                if prop is not None and prop in preset_vals:
                    value = preset_vals[prop]
                else:
                    return ''
            v = value.strip()
            m = CALL_RE.match(v)
            if m:
                target = m.group(1)
                if target not in [x['name'] for x in required]:
                    required.append({'id': make_id(target), 'name': target})
                self.flag(where, ['"Call %s": result comes from another decision table; convert it and keep the '
                                  'DRD requirement (placeholder decision added)' % target])
                return make_id(target)
            sm = SHORTHAND_RE.match(v)
            if sm and prop is not None:
                rhs, probs = literal(sm.group(2), type_ref)
                self.flag(where, probs + ['shorthand %r updates the current value of %s; emitted as "%s %s %s" '
                                          'and the current value must be supplied as input'
                                          % (v, prop, ref_to_feel(prop) if is_property_ref(prop) else prop, sm.group(1), rhs)])
                return '%s %s %s' % (ref_to_feel(prop) if is_property_ref(prop) else make_id(prop), sm.group(1), rhs)
            feel, probs = literal(v, type_ref)
            self.flag(where, probs)
            return feel

        rules = []
        for rownum, cells, ends, res, avals, ors in raw_rows:
            where = 'row %d' % rownum
            ins = []
            for c, cell, end, extra in zip(cols, cells, ends, ors):
                if c['range']:
                    sm = OP_RE.match(cell or '')
                    em = OP_RE.match(end or '')
                    s_op = sm.group(1) if sm and sm.group(1) in ('<', '<=') else '<='
                    e_op = em.group(1) if em and em.group(1) in ('>', '>=') else '>='
                    t, probs = range_test(sm.group(2) if sm else cell, em.group(2) if em else end, s_op, e_op, c['type'])
                    tests = [t]
                else:
                    t, probs = unary_test(cell, c['op'], c['type'])
                    tests = [t]
                for alt in extra or []:
                    t2, p2 = unary_test(alt, c['op'], c['type'])
                    tests.append(t2)
                    probs = probs + p2
                self.flag('%s, column %r' % (where, c['label']), probs)
                ins.append(join_tests(tests))
            outs = [''] * len(outputs)
            if returns:
                outs[0] = out_entry('%s Return' % where, res, res_type)
            for a, v in zip(acts, avals):
                outs[out_index[a['prop']]] = out_entry('%s set %s' % (where, a['prop']), v, prop_types[a['prop']], a['prop'])
            if returns and not blank(res) and res.strip() in result_sets:
                for p, v in result_sets[res.strip()]:
                    k = out_index[p.strip()]
                    if outs[k] == '':
                        outs[k] = out_entry('%s result property set %s' % (where, p), v, prop_types[p.strip()], p.strip())
            for p in set_props:                       # presets apply when the row leaves the property untouched
                k = out_index[p]
                if outs[k] == '' and p in preset_vals:
                    outs[k] = out_entry('%s preset %s' % (where, p), None, prop_types[p], p)
            rules.append({'inputs': ins, 'outputs': outs, 'description': 'Pega row %d' % rownum})

        if has_default:
            outs = [''] * len(outputs)
            if returns:
                outs[0] = out_entry('Otherwise', default_result, res_type)
            for p, v in default_sets:
                outs[out_index[p.strip()]] = out_entry('Otherwise set %s' % p, v, prop_types[p.strip()], p.strip())
            rules.append({'inputs': ['-'] * len(cols), 'outputs': outs, 'description': 'Pega Otherwise row'})
        else:
            self.notes.append('no Otherwise value: when no row matches, Pega returns null and DMN returns null')

        if not cols:                                   # DMN needs at least one input to be useful in Camunda Modeler
            cols = [{'expr': 'true', 'label': 'always', 'type': 'boolean'}]
            for rl in rules:
                rl['inputs'] = ['-']
            self.notes.append('table has no condition columns; a dummy input "always" was added')

        hit = 'RULE ORDER' if eval_all else 'FIRST'
        agg = None
        if eval_all:
            self.notes.append('"Evaluate all rows": every matching row applies its property sets in row order '
                              '-> RULE ORDER (later rows overwrite earlier values in Pega: take the last list element)')
        if self.args.hit_policy:
            hit = self.args.hit_policy
            if hit not in self.profile['hit_policies']:
                raise ConversionError('hit policy %r not supported by %s (use one of %s)'
                                      % (hit, self.profile['label'], self.profile['hit_policies']))
            if hit in ('UNIQUE', 'ANY'):
                self.notes.append('hit policy %s requested: only equivalent to Pega if rows never overlap (UNIQUE) '
                                  'or overlapping rows give equal outputs (ANY)' % hit)
        if self.args.aggregation:
            if hit != 'COLLECT':
                raise ConversionError('--aggregation needs --hit-policy COLLECT')
            if len(outputs) != 1:
                raise ConversionError('--aggregation needs exactly one output, table has %d' % len(outputs))
            agg = self.args.aggregation

        key = r.get('pzInsKey') or ''
        desc = ' '.join(x for x in [r.get('pyDescription') or '', r.get('pyUsage') or ''] if x).strip()
        ir = {
            'decision': {'id': make_id(name), 'name': name,
                         'description': (desc + ' ' if desc else '') + 'Converted from Pega %s.' % (key or name)},
            'hitPolicy': hit, 'aggregation': agg,
            'inputs': [{'label': c['label'], 'expression': c['expr'], 'typeRef': c['type'] if c['type'] != 'Any' else None}
                       for c in cols],
            'outputs': outputs, 'rules': rules, 'requiredDecisions': required,
            'knowledgeSource': {'name': 'Pega %s' % (r.get('pyRuleSet') or 'ruleset') + (' %s' % r['pyRuleSetVersion'] if r.get('pyRuleSetVersion') else ''),
                                'description': 'Source rule: %s (class %s)' % (key or name, r.get('pyClassName') or '?')},
            'inputData': not self.args.no_input_data,
        }
        return ir


def add_arguments(ap, target):
    ap.add_argument('rule_xml')
    ap.add_argument('-o', '--output', required=True)
    ap.add_argument('--report')
    ap.add_argument('--output-name')
    ap.add_argument('--hit-policy', type=lambda s: s.upper().replace('_', ' '))
    ap.add_argument('--aggregation', type=str.upper, choices=AGGREGATIONS)
    ap.add_argument('--or-row-base', type=int, default=1)
    ap.add_argument('--range-end-property')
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
        conv = Converter(load_rule(args.rule_xml), args, target)
        ir = conv.convert()
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return report, 1
    report.update(review=conv.review, notes=conv.notes)
    if ir is None:
        report['status'] = 'empty'
        return report, 3
    report.update(target=target, decision=ir['decision']['name'], hitPolicy=ir['hitPolicy'], aggregation=ir['aggregation'],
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
