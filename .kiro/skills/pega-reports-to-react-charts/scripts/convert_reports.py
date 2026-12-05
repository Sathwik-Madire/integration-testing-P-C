#!/usr/bin/env python3
"""
Pega reports / insights / charts -> React (Recharts) components + SQL + a small report API.

usage:
  python convert_reports.py <xml_dir> <out_dir> [--camunda 7|8|both] [--scope app|all]
                            [--model reporting_model.json]

Reads Rule-Obj-Report-Definition (columns, functions, aggregates, group-by, filters + logic, parameters, sorting,
chart settings), Rule-UI-Insight (Constellation insights), Rule-Declare-Pages (data pages backed by a report) and
Rule-UI-View landing pages (where insights are placed). Writes <out_dir>/reports/:

  specs/<ReportId>.json      chart/table spec (columns with stable keys, chart kind, series, axes, Pega provenance)
  reports.json               all specs + data pages + insights + dashboards (landing pages)
  reports.sql.json           one parameterised SQL statement per report / data page (:param placeholders)
  reporting_model.json       Pega class -> table, property -> column   (EDIT THIS, then re-run; it is read back)
  projection_schema.sql      CREATE TABLE for the reporting tables (types from Rule-Obj-Property)
  react/                     ReportChart.jsx, ReportTable.jsx, ReportView.jsx, Dashboard.jsx, palette.js, useReport.js,
                             reports/index.js (generated registry), dashboards/<Page>.jsx (generated)
  server/                    reportsRouter.mjs (Express + pg), sync-camunda7.mjs, sync-camunda8.mjs (fill the projection)
  issues.json                unsupported functions/operators/chart types, disabled charts, empty insights

EXIT CODES (design principle: never guess silently - flag or stop; every flag names rule, field/method and exact reason)
  0 converted, nothing to review | 1 conversion error / unsupported rule type / unrecognised structure
  2 human review required: NO converted file unless --allow-review (exit code stays 2) | 3 nothing to convert (empty/placeholder rules)
  Flags: <out>/<feature>/issues.json and REVIEW_REQUIRED.md. Catalogue: pega-ui-foundation/references/review-flags.md

CAMUNDA 7 vs 8 (what differs in this feature - details in pega-ui-foundation/references/camunda-7-vs-8.md)
  data sync   C7 History REST (server/sync-camunda7.mjs)  | C8 v2 search APIs (server/sync-camunda8.mjs)
  Specs, SQL, report API and React charts are identical for both. Reporting tables are needed in both engines.
"""
import argparse
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.environ.get('PEGA_UI_FOUNDATION') or os.path.join(HERE, '..', '..', 'pega-ui-foundation', 'scripts')))
import pegaxml as PX  # noqa: E402
import bpmn as BP  # noqa: E402

# ---------------------------------------------------------------- Pega -> chart kind
CHART_KINDS = {
    'column': ('bar', 'vertical'), 'bar': ('bar', 'horizontal'), 'line': ('line', None), 'area': ('area', None),
    'pie': ('pie', None), 'doughnut': ('donut', None), 'donut': ('donut', None), 'funnel': ('funnel', None),
    'pyramid': ('funnel', None), 'gauge': ('gauge', None), 'angulargauge': ('gauge', None), 'cylinder': ('gauge', None),
    'thermometer': ('gauge', None), 'bulb': ('gauge', None), 'led': ('gauge', None), 'combo': ('combo', None),
    'combination': ('combo', None), 'scatter': ('scatter', None), 'bubble': ('bubble', None), 'spark': ('spark', None),
    'sparkline': ('spark', None), 'sparkcolumn': ('spark', None), 'bullet': ('bar', 'horizontal'), 'map': ('table', None),
}
STD_COLUMNS = {'pyID': 'case_id', 'pzInsKey': 'pega_key', 'pyStatusWork': 'status', 'pxCreateDateTime': 'created_at',
               'pxUpdateDateTime': 'updated_at', 'pxCreateOperator': 'created_by', 'pxUpdateOperator': 'updated_by',
               'pyLabel': 'label', 'pyDescription': 'description', 'pxCoverInsKey': 'parent_key', 'pxResolvedTimeStamp': 'resolved_at',
               'pyResolvedUserID': 'resolved_by', 'pxUrgencyWork': 'urgency', 'pyOwnerUserID': 'owner', 'pxAssignedOperatorID': 'assignee',
               'pyGUID': 'guid', 'pxFlowName': 'flow_name', 'pyStageName': 'stage', 'pxCurrentStageLabel': 'stage'}
PROP_SQL_TYPE = {'Text': 'text', 'Identifier': 'text', 'Password': 'text', 'Integer': 'bigint', 'Decimal': 'numeric(18,4)',
                 'Double': 'double precision', 'Date': 'date', 'DateTime': 'timestamptz', 'TimeOfDay': 'time', 'TrueFalse': 'boolean'}
STD_TYPES = {'pxCreateDateTime': 'timestamptz', 'pxUpdateDateTime': 'timestamptz', 'pxResolvedTimeStamp': 'timestamptz', 'pxUrgencyWork': 'numeric'}


def snake(name):
    s = re.sub(r'([A-Z]+)([A-Z][a-z])', r'\1_\2', name.replace('.', '_'))
    s = re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', s)
    return re.sub(r'[^a-z0-9_]', '_', s.lower()).strip('_')


class Model:
    """Pega class -> table, property -> column. Read back from reporting_model.json if the user edited it."""

    def __init__(self, path=None):
        self.data = dict(_doc='Map Pega classes/properties to your reporting store. Edit and re-run convert_reports.py.',
                         classes={})
        if path and os.path.isfile(path):
            self.data = json.load(open(path, encoding='utf-8'))
        self.data.setdefault('reviewed', False)       # set to true after a human confirmed table/column names; see flag reporting-model-assumed
        self.used = {}

    def table(self, cls):
        c = self.data['classes'].setdefault(cls, dict(table=None, columns={}))
        if not c['table']:
            parts = [p for p in re.split(r'-', cls) if p]
            c['table'] = snake('_'.join(parts[-2:]) if len(parts) > 1 else cls)
            if '-WORK-' in cls.upper() or cls.upper().endswith('-WORK'):
                c['table'] = 'case_' + snake(parts[-1])
        return c['table']

    def column(self, cls, prop):
        c = self.data['classes'].setdefault(cls, dict(table=None, columns={}))
        self.table(cls)
        if prop not in c['columns']:
            c['columns'][prop] = STD_COLUMNS.get(prop) or snake(prop)
        self.used.setdefault(cls, set()).add(prop)
        return c['columns'][prop]


# ---------------------------------------------------------------- SQL pieces
FUNCS_PG = {
    'pxday': ("date_trunc('day', {0})::date", 'date'), 'pxdate': ("({0})::date", 'date'),
    'pxweek': ("date_trunc('week', {0})::date", 'date'), 'pxmonth': ("to_char({0}, 'YYYY-MM')", 'text'),
    'pxquarter': ("to_char({0}, 'YYYY-\"Q\"Q')", 'text'), 'pxyear': ("extract(year from {0})::int", 'integer'),
    'pxhour': ("extract(hour from {0})::int", 'integer'), 'pxdayofweek': ("extract(isodow from {0})::int", 'integer'),
    'pxdayofmonth': ("extract(day from {0})::int", 'integer'), 'pxmonthofyear': ("extract(month from {0})::int", 'integer'),
    'pxstartofday': ("date_trunc('day', {0})", 'datetime'), 'pxupper': ("upper({0})", 'text'), 'pxlower': ("lower({0})", 'text'),
    'pxcountdistinct': ("count(distinct {0})", 'integer'),
}
AGG = {'COUNT': 'count({0})', 'SUM': 'sum({0})', 'AVG': 'avg({0})', 'AVERAGE': 'avg({0})', 'MIN': 'min({0})', 'MAX': 'max({0})',
       'COUNT DISTINCT': 'count(distinct {0})', 'COUNTDISTINCT': 'count(distinct {0})', 'DISTINCT COUNT': 'count(distinct {0})',
       'FIRST': 'min({0})', 'LAST': 'max({0})', 'STDDEV': 'stddev({0})'}
REL_DATE = re.compile(r'^(last|next|previous)\s+(\d+)\s+(day|week|month|quarter|year)s?$', re.I)
REL_FIXED = {'today': ("date_trunc('day', now())", "date_trunc('day', now()) + interval '1 day'"),
             'yesterday': ("date_trunc('day', now()) - interval '1 day'", "date_trunc('day', now())"),
             'tomorrow': ("date_trunc('day', now()) + interval '1 day'", "date_trunc('day', now()) + interval '2 day'")}


def rel_range(v):
    """Pega relative date filter value -> (from_sql, to_sql) or None."""
    s = (v or '').strip().lower()
    if s in REL_FIXED:
        return REL_FIXED[s]
    m = REL_DATE.match(s)
    if m:
        d, n, u = m.group(1), int(m.group(2)), m.group(3)
        if d in ('last', 'previous'):
            return ("now() - interval '%d %s'" % (n, u), 'now()')
        return ('now()', "now() + interval '%d %s'" % (n, u))
    m = re.match(r'^(this|current|last|previous|next)\s+(week|month|quarter|year)$', s)
    if m:
        d, u = m.group(1), m.group(2)
        start = "date_trunc('%s', now())" % u
        if d in ('this', 'current'):
            return (start, "%s + interval '1 %s'" % (start, u))
        if d in ('last', 'previous'):
            return ("%s - interval '1 %s'" % (start, u), start)
        return ("%s + interval '1 %s'" % (start, u), "%s + interval '2 %s'" % (start, u))
    return None


class Builder:
    def __init__(self, repo, model, issues):
        self.repo, self.model, self.issues = repo, model, issues

    # -- one Pega field reference (".Prop", "@@pxDay(.Prop)", ".Page.Prop") -> (sql, key, kind)
    def field(self, cls, name, rule):
        n = (name or '').strip()
        m = re.match(r'^@@?(\w+)\((.*)\)$', n)
        if m:
            fn, arg = m.group(1), m.group(2).strip()
            inner, ikey, _ = self.field(cls, arg, rule)
            tpl = FUNCS_PG.get(fn.lower())
            if not tpl:
                self.issues.add('warning', 'sql-function', 'report function @%s has no SQL mapping; the column is emitted as NULL /* TODO */ instead of '
                                'guessing its meaning' % fn, rule, field=n)
                return 'NULL /* TODO function @%s */' % fn, '%s_%s' % (fn.lower().replace('px', ''), ikey), 'function'
            return tpl[0].format(inner), '%s_%s' % (fn.lower().replace('px', ''), ikey), 'function'
        if n.startswith('.'):
            prop = PX.prop_path(n)
            if '.' in prop:
                self.issues.add('warning', 'nested-property-column-assumed', 'the report reads the nested/embedded property %s; it is flattened to a single column '
                                '(%s). Pega may resolve it through an association or embedded page of ANOTHER class - verify the source of the data'
                                % (n, self.model.column(cls, prop)), rule, field=n)
            return self.model.column(cls, prop), prop.replace('.', '_'), 'column'
        if re.match(r'^[A-Za-z_]\w*$', n):
            return self.model.column(cls, n), n, 'column'
        self.issues.add('warning', 'sql-field', 'report field expression %r is not a property or a known function; it is emitted as NULL /* TODO */' % n, rule, field=n)
        return 'NULL', PX.slug(n, '_'), 'unknown'

    def value(self, v, dtype, params):
        s = (v or '').strip()
        if s.lower().startswith('param.'):
            p = s[6:]
            params.append(p)
            return ':%s' % p
        if s.startswith('.'):
            return None      # column-to-column comparison handled by caller
        if s.startswith('"') and s.endswith('"'):
            s = s[1:-1]
        if (dtype or '').lower() in ('integer', 'decimal', 'double', 'number') and re.match(r'^-?\d+(\.\d+)?$', s):
            return s
        if (dtype or '').lower() == 'truefalse':
            return 'true' if s.lower() in ('true', 'yes', '1') else 'false'
        return "'%s'" % s.replace("'", "''")

    def filter_sql(self, cls, f, rule, params):
        col, _, _ = self.field(cls, f['field'], rule)
        op = (f['operator'] or '=').strip()
        low = op.lower().replace(' ', '')
        v = f.get('value')
        if f.get('case_insensitive'):
            col = 'lower(%s)' % col
        rr = rel_range(v) if (f.get('type') or '').lower() in ('datetime', 'date', '') else None
        if rr and low in ('=', 'is', 'isin', 'relative'):
            return '(%s >= %s AND %s < %s)' % (col, rr[0], col, rr[1])
        if low in ('isnull', 'isempty', 'isblank'):
            return '%s IS NULL' % col
        if low in ('isnotnull', 'isnotempty', 'isnotblank'):
            return '%s IS NOT NULL' % col
        if low in ('in', 'notin', 'isin', 'isnotin'):
            vals = [self.value(x.strip(), f.get('type'), params) for x in re.split(r'[,;]', v or '') if x.strip()]
            return '%s %s (%s)' % (col, 'NOT IN' if 'not' in low else 'IN', ', '.join(vals) or 'NULL')
        if low == 'between':
            a_, b_ = (re.split(r'\s+and\s+|,', v or '', flags=re.I) + ['', ''])[:2]
            return '%s BETWEEN %s AND %s' % (col, self.value(a_, f.get('type'), params), self.value(b_, f.get('type'), params))
        if (v or '').strip().startswith('.'):
            rhs, _, _ = self.field(cls, v.strip(), rule)
        else:
            rhs = self.value(v, f.get('type'), params)
        if f.get('case_insensitive') and rhs.startswith("'"):
            rhs = 'lower(%s)' % rhs
        like = {'startswith': ("LIKE", "{} || '%'"), 'notstartswith': ("NOT LIKE", "{} || '%'"),
                'endswith': ("LIKE", "'%' || {}"), 'notendswith': ("NOT LIKE", "'%' || {}"),
                'contains': ("LIKE", "'%' || {} || '%'"), 'notcontains': ("NOT LIKE", "'%' || {} || '%'"),
                'doesnotcontain': ("NOT LIKE", "'%' || {} || '%'"), 'like': ("LIKE", "{}")}
        if low in like:
            o, pat = like[low]
            return '%s %s %s' % (col, o, pat.format(rhs))
        cmp = {'=': '=', '==': '=', 'equals': '=', 'is': '=', '!=': '<>', '<>': '<>', 'notequals': '<>', 'isnot': '<>',
               '>': '>', '<': '<', '>=': '>=', '<=': '<=', 'greaterthan': '>', 'lessthan': '<',
               'greaterthanorequal': '>=', 'lessthanorequal': '<='}
        if low in cmp:
            return '%s %s %s' % (col, cmp[low], rhs)
        self.issues.add('warning', 'sql-operator', 'filter operator %r not mapped - filter left out of SQL' % op, rule, field=f['field'])
        return 'TRUE /* TODO operator %s */' % op.replace('*/', '')

    def where(self, cls, filters, logic, rule, params):
        if not filters:
            return None
        parts = {}
        for i, f in enumerate(filters):
            lab = f.get('logic_label') or chr(65 + i)
            parts[lab] = self.filter_sql(cls, f, rule, params)
        if logic:
            used = set()

            def sub(m):
                lab = m.group(1)
                if lab.upper() in ('AND', 'OR', 'NOT'):
                    return lab.upper()
                if lab in parts:
                    used.add(lab)
                    return '(%s)' % parts[lab]
                return m.group(0)
            tokens = [x for x in re.findall(r'[A-Za-z]+\d*', logic) if x.upper() not in ('AND', 'OR', 'NOT')]
            if tokens and all(x in parts for x in tokens):
                return re.sub(r'\b([A-Za-z]+\d*)\b', sub, logic)
            self.issues.add('warning', 'sql-filter-logic', 'filter logic %r does not match the filter labels %s, so ALL filters were combined with AND '
                            '(a guess) - write the intended logic' % (logic, sorted(parts)), rule, where='filter logic')
        return ' AND '.join('(%s)' % p for p in parts.values())


# ---------------------------------------------------------------- report definition -> spec
def report_spec(r, b):
    t = r.t
    cls = t('pyClassName') or r.applies_to
    spec = dict(id=None, pega_rule=r.ref(), pega_name=r.name, label=t('pyReportTitle') or t('pyLabel') or r.name,
                description=t('pyDescription'), pega_class=cls, kind='list', columns=[], group_by=[], aggregates=[],
                filters=[], filter_logic=t('pyContent/pyFilters/pyFilterLogic'), parameters=[], sort=[],
                max_records=t('pyContent/pyMaxRecords'), page_size=t('pyUI/pyUserInteractions/pyPagingParams/pyPageSize'),
                distinct=t('pyContent/pyGetDistinctRows') == 'true', chart=None)
    ui = r.pages('pyUI/pyBody/pyUIFields')
    for pg in r.pages('pyContent/pyFields/pyGroupBy'):
        g = pg.find('pyGroupByField')
        if g is not None and r.t('pyFieldName', el=g):
            spec['group_by'].append(dict(field=r.t('pyFieldName', el=g), label=r.t('pyFieldLabel', el=g),
                                         sort_order=r.t('pySortOrder', el=g), sort_type=r.t('pySortType', el=g)))
    for pg in r.pages('pyContent/pyFields/pyAggregate'):
        a = pg.find('pyAggregateField')
        spec['aggregates'].append(dict(function=(r.t('pyAggregateFunction', el=pg) or 'COUNT').upper(),
                                       field=r.t('pyFieldName', el=a) if a is not None else None,
                                       label=r.t('pyFieldLabel', el=a) if a is not None else None))
    lf = r.pages('pyContent/pyFields/pyListFields')
    for pg in lf:
        fn = r.t('pyFieldName', el=pg)
        if fn:
            spec['columns'].append(dict(field=fn, label=r.t('pyFieldLabel', el=pg), sort_order=r.t('pySortOrder', el=pg),
                                        sort_type=r.t('pySortType', el=pg), data_type=r.t('pyDataType', el=pg)))
    if not spec['columns'] and not spec['group_by']:
        for pg in ui:     # some reports keep the column list only in the UI section
            fn = r.t('pyFieldName', el=pg)
            if fn and not r.t('pyFunction', el=pg):
                spec['columns'].append(dict(field=fn, label=r.t('pyFieldLabel', el=pg), sort_order=r.t('pySortOrder', el=pg),
                                            sort_type=r.t('pySortType', el=pg), data_type=r.t('pyDataType', el=pg),
                                            hidden=r.t('pyHide', el=pg) == 'true'))
    for pg in r.pages('pyContent/pyFilters/pyFilter'):
        spec['filters'].append(dict(field=r.t('pyFilterName', el=pg), operator=r.t('pyFilterOperation', el=pg),
                                    value=r.t('pyFilterValue', el=pg), caption=r.t('pyFilterUICaption', el=pg),
                                    type=r.t('pyDataType', el=pg), logic_label=r.t('pyLogicLabel', el=pg),
                                    case_insensitive=r.t('pyCaseInsensitive', el=pg) == 'true'))
    for pg in r.pages('pyContent/pyParameters') + r.pages('pyParameters'):
        n = r.t('pyParametersParamName', el=pg) or r.t('pyName', el=pg)
        if n and n not in [p['name'] for p in spec['parameters']]:
            spec['parameters'].append(dict(name=n, type=r.t('pyParametersDataType', el=pg) or r.t('pyDataType', el=pg),
                                           required=r.t('pyParametersRequired', el=pg) == 'true',
                                           description=r.t('pyParametersParamDesc', el=pg)))
    if spec['aggregates'] or r.t('pyReportMetaData/pxIsSummary') == 'true':
        spec['kind'] = 'summary'
    # stable keys
    for c in spec['columns'] + spec['group_by']:
        _, c['key'], _ = b.field(cls, c['field'], r)
        c['label'] = c.get('label') or c['key']
    for i, a in enumerate(spec['aggregates'], 1):
        fk = b.field(cls, a['field'], r)[1] if a.get('field') else None
        a['key'] = '%s_%s' % (a['function'].lower().replace(' ', '_'), fk) if fk else a['function'].lower().replace(' ', '_')
        a['pega_key'] = 'pySummary%s_%d' % (a['function'].title().replace(' ', ''), i)
        a['label'] = a.get('label') or a['function'].title()
    # sort
    cols = spec['group_by'] if spec['kind'] == 'summary' else spec['columns']
    for c in sorted([c for c in cols if c.get('sort_order') and c['sort_order'] not in ('99999', '0')], key=lambda c: int(c['sort_order'])):
        spec['sort'].append(dict(key=c['key'], direction=(c.get('sort_type') or 'ASC').upper()))
    # chart
    ch = r.node('pyUI/pyChart')
    if ch is not None and r.t('pyGraphType', el=ch):
        gt = r.t('pyGraphType', el=ch)
        kind, orient = CHART_KINDS.get(gt.lower().replace(' ', ''), (None, None))
        sub = (r.t('pySubType', el=ch) or '').lower()
        inner = float(r.t('pyPie/pyInnerRadius', el=ch) or 0)
        if kind == 'pie' and inner >= 0.3:
            kind = 'donut'
        data_fields = [r.t('pyFieldName', el=p) for ax in r.pages('pyXY/pyDataAxis', el=ch) for p in r.pages('pyUIDataAxisList', el=ax)]
        series = [a['key'] for a in spec['aggregates']]
        for df in data_fields:          # pySummaryCount_1 -> aggregate 1
            m = re.search(r'_(\d+)$', df or '')
            if m and 0 < int(m.group(1)) <= len(spec['aggregates']):
                k = spec['aggregates'][int(m.group(1)) - 1]['key']
                series = [k] + [s for s in series if s != k]
        spec['chart'] = dict(pega_type=gt, pega_subtype=sub or None, kind=kind or 'table', orientation=orient,
                             stacked=('stack' in sub) or ('segment' in sub and len(spec['group_by']) > 1),
                             percent='percent' in sub or '100' in sub, enabled=r.t('pyEnableChart', el=ch) == 'true',
                             legend=r.t('pyLegendEnable', el=ch) == 'true', legend_position=r.t('pyLegendPlacement', el=ch),
                             title=r.t('pyTitleEnabled', el=ch) != 'false', width=r.t('pyWidth', el=ch), height=r.t('pyHeight', el=ch),
                             category=spec['group_by'][0]['key'] if spec['group_by'] else None,
                             series_by=spec['group_by'][1]['key'] if len(spec['group_by']) > 1 else None,
                             values=series, renderer=('FusionCharts' if r.t('pyUseFusionChart', el=ch) == 'true' else 'Pega'))
        if not kind:
            b.issues.add('warning', 'chart-type', 'Pega chart type %r has no mapping; the report is shown as a table (no chart kind is guessed)' % gt, r, where='chart type')
        if kind == 'table':
            b.issues.add('warning', 'chart-type', 'Pega %s chart has no Recharts equivalent; the report is shown as a table' % gt, r, where='chart type')
        if not spec['chart']['enabled']:
            b.issues.add('info', 'chart-disabled', 'report %s defines a %s chart but it is DISABLED in Pega (pyEnableChart=false); '
                         'React renders it only with chartMode="always"' % (r.name, gt), r)
        if spec['kind'] != 'summary':
            spec['chart']['kind'] = 'table'
    return spec


def sql_for(spec, b, rule):
    cls, params = spec['pega_class'], []
    table = b.model.table(cls)
    sel, grp = [], []
    if spec['kind'] == 'summary':
        for g in spec['group_by']:
            s, k, _ = b.field(cls, g['field'], rule)
            sel.append('%s AS "%s"' % (s, k))
            grp.append(s)
        for a in spec['aggregates']:
            inner = b.field(cls, a['field'], rule)[0] if a.get('field') else '*'
            tpl = AGG.get(a['function'])
            if not tpl:
                b.issues.add('warning', 'sql-aggregate', 'aggregate function %s has no SQL mapping; the column is emitted as NULL /* TODO */' % a['function'], rule,
                             where='aggregate %s of %s' % (a['function'], a.get('field') or '*'))
                tpl = 'NULL /* TODO aggregate %s */' % re.sub(r'[{}*/]', '', a['function'])
            sel.append('%s AS "%s"' % (tpl.format(inner), a['key']))
    else:
        for c in spec['columns']:
            s, k, _ = b.field(cls, c['field'], rule)
            sel.append('%s AS "%s"' % (s, k))
    if not sel:
        sel = ['*']
    where = b.where(cls, spec['filters'], spec['filter_logic'], rule, params)
    sql = 'SELECT %s%s\nFROM %s' % ('DISTINCT ' if spec['distinct'] else '', ',\n       '.join(sel), table)
    if where:
        sql += '\nWHERE %s' % where
    if grp:
        sql += '\nGROUP BY %s' % ', '.join(grp)
    if spec['sort']:
        sql += '\nORDER BY %s' % ', '.join('"%s" %s' % (s['key'], 'DESC' if s['direction'].startswith('DESC') else 'ASC') for s in spec['sort'])
    if spec.get('max_records') and str(spec['max_records']).isdigit() and int(spec['max_records']) > 0:
        sql += '\nLIMIT %d' % int(spec['max_records'])
    return dict(sql=sql, params=sorted(set(params)), table=table)


# ---------------------------------------------------------------- insights (Constellation)
AGG_NAMES = {'count': 'COUNT', 'sum': 'SUM', 'average': 'AVG', 'avg': 'AVG', 'minimum': 'MIN', 'min': 'MIN', 'maximum': 'MAX',
             'max': 'MAX', 'distinctcount': 'COUNT DISTINCT', 'distinct_count': 'COUNT DISTINCT', 'countdistinct': 'COUNT DISTINCT'}
COMPARATORS = {'EQ': '=', 'NEQ': '!=', 'GT': '>', 'GTE': '>=', 'LT': '<', 'LTE': '<=', 'CONTAINS': 'Contains',
               'NOT_CONTAINS': 'NotContains', 'STARTS_WITH': 'StartsWith', 'ENDS_WITH': 'EndsWith', 'IN': 'In', 'NOT_IN': 'NotIn',
               'IS_NULL': 'IsNull', 'IS_NOT_NULL': 'IsNotNull', 'BETWEEN': 'Between'}


def insight_spec(r, b, issues):
    c = r.json('pyContent') or {}
    q = c.get('query') or {}
    cls = c.get('classID') or c.get('className') or r.applies_to
    viz = (c.get('visualization') or {}) if isinstance(c.get('visualization'), dict) else {}
    vtype = (viz.get('type') or c.get('chartType') or r.t('pyInsightType') or c.get('type') or 'table').lower()
    spec = dict(id=None, pega_rule=r.ref(), pega_name=r.t('pyLabel') or r.name, label=r.t('pyLabel') or (c.get('details') or {}).get('title') or r.name,
                pega_class=cls, kind='list', columns=[], group_by=[], aggregates=[], filters=[], filter_logic=None, parameters=[], sort=[],
                max_records=None, distinct=False, insight=True, data_page=c.get('defaultListDataView'), chart=None)
    def fid(x):
        """field id + label from either shape: {name|field:'X'} or {id, field:{fieldID, name}} (newer Constellation)."""
        if isinstance(x, str):
            return x.lstrip('.'), None
        f = x.get('field')
        if isinstance(f, dict):
            return str(f.get('fieldID') or x.get('id') or '').lstrip('.'), x.get('label') or f.get('name')
        return str(x.get('name') or f or x.get('id') or '').lstrip('.'), x.get('label')

    for col in q.get('columns') or []:
        name, label = fid(col)
        fn = AGG_NAMES.get(str(col.get('aggregation') or col.get('function') or '').lower(), '')
        if fn:
            spec['aggregates'].append(dict(function=fn, field='.' + name if name else None, label=label))
        elif name:
            spec['columns'].append(dict(field='.' + name, label=label or name))
    for m in q.get('measures') or []:            # 'agg' insights: measures = aggregates
        name, label = fid(m)
        agg = str(m.get('aggregation') or 'count').lower()
        fn = AGG_NAMES.get(agg)
        if not fn:
            issues.add('warning', 'insight-aggregation', 'insight %s: aggregation %r has no mapping; it is carried as %s and emitted as NULL /* TODO */ '
                       '(no function is guessed)' % (spec['label'], agg, agg.upper()), r, where='measure %s' % (name or '?'))
            fn = agg.upper()
        spec['aggregates'].append(dict(function=fn, field='.' + name if name else None,
                                       label='%s of %s' % (fn.title(), label or name) if fn != 'COUNT' or label else label))
    for g in (q.get('groups') or []) + (q.get('dimensions') or []):
        name, label = fid(g)
        if name:
            spec['group_by'].append(dict(field='.' + name, label=label))
    for f in q.get('filters') or []:
        if not isinstance(f, dict):
            continue
        cond = ((f.get('filter') or {}).get('condition')) or f
        lhs, rhs = cond.get('lhs') or {}, cond.get('rhs') or {}
        field = cond.get('field') or (lhs.get('field') if isinstance(lhs, dict) else None)
        if field:
            spec['filters'].append(dict(field='.' + str(field).lstrip('.'), operator=COMPARATORS.get(str(cond.get('comparator') or cond.get('operator') or '=').upper(),
                                                                                       cond.get('comparator') or '='),
                                        value=str(cond.get('value') if 'value' in cond else rhs.get('value', '')), type=None))
        elif f:
            issues.add('warning', 'insight-filter', 'insight %s: filter shape not understood, the filter is NOT applied: %s' % (spec['label'], json.dumps(f)[:120]), r,
                       where='filters of insight %s' % spec['label'])
    if spec['aggregates'] or spec['group_by']:
        spec['kind'] = 'summary'
        if not spec['aggregates']:
            spec['aggregates'].append(dict(function='COUNT', field=None, label='Count'))
    for x in spec['columns'] + spec['group_by']:
        _, x['key'], _ = b.field(cls, x['field'], r)
        x['label'] = x.get('label') or x['key']
    for i, a in enumerate(spec['aggregates'], 1):
        fk = b.field(cls, a['field'], r)[1] if a.get('field') else None
        base = a['function'].lower().replace(' ', '_')
        key = '%s_%s' % (base, fk) if fk else base
        used = {x.get('key') for x in spec['aggregates'][:i - 1]}
        n = 2
        while key in used:
            key, n = '%s_%d' % (key.rsplit('_', 1)[0] if n > 2 else key, n), n + 1
        a['key'] = key
        a['label'] = a.get('label') or a['function'].title()
    kind = next((v for k, v in CHART_KINDS.items() if k in vtype.replace('_', '')), None)
    if spec['kind'] == 'summary':
        spec['chart'] = dict(pega_type=vtype, kind=kind[0] if kind else 'bar', orientation=kind[1] if kind else 'vertical',
                             enabled=True, legend=True, category=spec['group_by'][0]['key'] if spec['group_by'] else None,
                             series_by=spec['group_by'][1]['key'] if len(spec['group_by']) > 1 else None,
                             values=[a['key'] for a in spec['aggregates']], stacked=False, percent=False, title=True)
    if not spec['columns'] and spec['kind'] == 'list':
        issues.add('warning', 'insight-default-table', 'insight %s defines no columns or groups (Pega shows its default case list). The columns ID, Label, '
                   'Status, Created, Created by were CHOSEN by the converter, they are not in the Pega rule - confirm or replace them' % spec['label'], r,
                   where='columns of insight %s' % spec['label'])
        for f in ('.pyID', '.pyLabel', '.pyStatusWork', '.pxCreateDateTime', '.pxCreateOperator'):
            k = b.field(cls, f, r)[1]
            spec['columns'].append(dict(field=f, key=k, label={'pyID': 'ID', 'pyLabel': 'Label', 'pyStatusWork': 'Status',
                                                                'pxCreateDateTime': 'Created', 'pxCreateOperator': 'Created by'}[k]))
    return spec


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('xml_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--camunda', default='both', choices=['7', '8', 'both'])
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--allow-review', action='store_true', help='write converted files even when human review is required (exit 2) or errors exist (exit 1); the exit code is unchanged')
    ap.add_argument('--chart-lib', default='recharts', choices=['recharts', 'plotly'],
                    help='chart renderer the generated report views use by default (both renderers are always shipped; a <ReportView renderer=...> prop overrides it)')
    ap.add_argument('--model', help='edited reporting_model.json to reuse (default: <out>/reports/reporting_model.json if present)')
    a = ap.parse_args()

    repo = PX.Repo(a.xml_dir, a.scope)
    issues = PX.Issues()
    final = os.path.join(a.out_dir, 'reports')
    out = final + '.staging'            # everything is written here first; PX.finalize() decides what reaches `final`
    model_path = a.model or os.path.join(final, 'reporting_model.json')
    model = Model(model_path)
    shutil.rmtree(PX.longpath(out), ignore_errors=True)
    b = Builder(repo, model, issues)
    specs, sqls, taken = {}, {}, set()

    def rid(name, cls):
        base = PX.ident(name)
        if base in taken:
            base = PX.ident((cls or '').split('-')[-1] + '_' + name)
        n, x = 2, base
        while x in taken:
            x, n = '%s%d' % (base, n), n + 1
        taken.add(x)
        return x

    for r in repo.rules('Rule-Obj-Report-Definition'):
        with PX.guard(issues, r, 'report definition'):
            s = report_spec(r, b)
            s['id'] = rid(r.name, s['pega_class'])
            specs[s['id']] = s
            sqls[s['id']] = sql_for(s, b, r)
    for r in repo.rules('Rule-UI-Insight'):
        with PX.guard(issues, r, 'insight'):
            s = insight_spec(r, b, issues)
            s['id'] = rid('Insight ' + s['label'], s['pega_class'])
            specs[s['id']] = s
            sqls[s['id']] = sql_for(s, b, r)

    # data pages backed by a report definition -> /api/datapages/<D_name>
    datapages = {}
    for r in repo.rules('Rule-Declare-Pages'):
        with PX.guard(issues, r, 'data page'):
            name = r.name.split(' ')[-1]
            src = re.search(r'Report Definition\s*•\s*([^•<]+?)\s*•\s*([^<]+)', r.xml())
            rep = None
            if src:
                rcls, rname = src.group(1).strip(), src.group(2).strip()
                rep = next((sid for sid, s in specs.items() if s['pega_name'].upper() == rname.upper()
                            and s['pega_class'].upper() == rcls.upper()), None) or \
                    next((sid for sid, s in specs.items() if s['pega_name'].upper() == rname.upper()), None)
            params = [r.t('pyParametersParamName', el=p) or r.t('pyName', el=p) for p in r.pages('pyParameters')]
            datapages[name] = dict(rule=r.ref(), structure=r.t('pyStructure'), scope=r.t('pyScope'), report=rep,
                                   parameters=[p for p in params if p], refresh=r.t('pyRefreshStrategy'),
                                   endpoint='/api/datapages/%s' % name, source='report' if rep else 'other (see Pega rule)')
            if not rep:
                issues.add('info', 'datapage-not-report', 'data page %s is not backed by a report definition - implement its endpoint manually' % name, r)

    # dashboards: landing pages that place insights / widgets
    dashboards = {}
    ins_by_guid = {}
    for r in repo.rules('Rule-UI-Insight'):
        ins_by_guid[(r.t('pyGUID') or r.name).upper()] = next((sid for sid, s in specs.items() if s['pega_rule'] == r.ref()), None)
    for r in repo.rules('Rule-UI-View'):
        with PX.guard(issues, r, 'landing page'):
            meta = r.json('pxViewMetadata') or {}
            if (meta.get('config') or {}).get('type') != 'landingpage' and meta.get('type') != 'landingpage':
                continue
            widgets = []

            def walk(n):
                t = n.get('type')
                cfg = n.get('config') or {}
                if t == 'Insight':
                    guid = str(cfg.get('insightID') or cfg.get('id') or cfg.get('name') or '').upper()
                    widgets.append(dict(type='report', report=ins_by_guid.get(guid) or next(iter(v for v in ins_by_guid.values() if v), None),
                                        pega=cfg))
                elif t in ('Todo', 'AppAnnouncement', 'Pulse'):
                    widgets.append(dict(type=t))
                for c in n.get('children') or []:
                    walk(c)
            walk(meta)
            if any(w['type'] == 'report' for w in widgets):
                dashboards[PX.ident(r.name)] = dict(rule=r.ref(), title=r.label, widgets=widgets)

    # statuses (for filters / colour stability)
    statuses = sorted({r.ins_name.split('!', 2)[-1] for r in repo.rules('Rule-Obj-FieldValue') if '!PYSTATUSWORK!' in r.ins_name.upper()})

    if specs and model.data.get('reviewed') is not True:
        issues.add('warning', 'reporting-model-assumed', 'Pega does not define the reporting store. The table names, column names (snake_case of the property '
                   'names), the PostgreSQL dialect and the HTTP routes /api/reports/<id> and /api/datapages/<name> are PROPOSALS of the converter. '
                   'Review reports/reporting_model.json, set "reviewed": true in it and pass it back with --model', 'reports/reporting_model.json (generated)',
                   where='table and column names, SQL dialect, API routes')
    # ---- write (the model was loaded before the output folder was cleared, so user edits survive re-runs)
    for sid, s in specs.items():
        PX.write_json(os.path.join(out, 'specs', sid + '.json'), s)
    PX.write_json(os.path.join(out, 'reports.json'), dict(reports=specs, data_pages=datapages, dashboards=dashboards, case_statuses=statuses))
    PX.write_json(os.path.join(out, 'reports.sql.json'), dict(dialect='postgres', reports=sqls,
                                                              data_pages={k: dict(report=v['report'], **sqls[v['report']]) for k, v in datapages.items() if v['report']}))
    PX.write_json(os.path.join(out, 'reporting_model.json'), model.data)
    PX.write_text(os.path.join(out, 'projection_schema.sql'), schema_sql(repo, model))
    rd = os.path.join(out, 'react')
    shutil.copytree(os.path.join(HERE, '..', 'assets', 'react'), rd)
    shutil.copytree(os.path.join(HERE, '..', 'assets', 'server'), os.path.join(out, 'server'))
    PX.write_text(os.path.join(rd, 'chartLib.js'),
                  "// Which chart renderer the report views use: 'recharts' or 'plotly' (set by convert_reports.py --chart-lib;\n"
                  "// a <ReportView renderer=\"plotly\"/> prop overrides it per widget).\n"
                  "export const CHART_LIB = '%s';\n" % a.chart_lib)
    PX.write_json(os.path.join(rd, 'chart-deps.json'), dict(
        default_renderer=a.chart_lib,
        npm_always=['react', 'react-dom'],
        npm_recharts=['recharts'], npm_plotly=['plotly.js-dist-min', 'react-plotly.js'],
        note='install npm_always plus the list of the renderer(s) you use; Plotly is loaded lazily so Recharts-only apps do not need it'))
    PX.write_text(os.path.join(rd, 'reports', 'index.js'),
                  '// GENERATED registry of migrated Pega reports (spec files in ../../specs)\n' +
                  ''.join("import %s from '../../specs/%s.json';\n" % (sid, sid) for sid in specs) +
                  '\nexport const REPORTS = { %s };\nexport const CASE_STATUSES = %s;\n' % (', '.join(specs), json.dumps(statuses)))
    for did, d in dashboards.items():
        PX.write_text(os.path.join(rd, 'dashboards', did + '.jsx'), dashboard_src(did, d))
    BP.write_notes(out, 'reports', a.camunda)
    PX.report_load_errors(repo, issues)
    code = PX.finalize(issues, final, out, 'reports', a.allow_review, converted=len(specs), keep=['reporting_model.json'])
    charts = sum(1 for s in specs.values() if s.get('chart') and s['chart']['kind'] != 'table')
    print('reports: %d specs (%d charts, %d tables), %d data pages (%d report-backed), %d dashboards | exit %d (%s) | issues %s -> %s' % (
        len(specs), charts, len(specs) - charts, len(datapages), sum(1 for v in datapages.values() if v['report']), len(dashboards),
        code, PX.EXIT_MEANING[code], issues.summary(), final))
    sys.exit(code)


def schema_sql(repo, model):
    lines = ['-- GENERATED reporting projection: one table per Pega class used by a report.',
             '-- Filled from Camunda process variables by server/sync-camunda7.mjs or sync-camunda8.mjs (or your own listener).', '']
    for cls, c in model.data['classes'].items():
        cols = []
        for prop, col in sorted(c['columns'].items(), key=lambda x: x[1]):
            info = repo.prop_info(prop.split('.')[-1], cls)
            typ = STD_TYPES.get(prop) or PROP_SQL_TYPE.get((info or {}).get('type') or 'Text', 'text')
            cols.append('  %s %s%s' % (col, typ, ' PRIMARY KEY' if col == 'case_id' else ''))
        if not any(cl.strip().startswith('case_id ') for cl in cols) and c['table'].startswith('case_'):
            cols.insert(0, '  case_id text PRIMARY KEY')
        cols.append('  process_instance_key text')
        lines.append('-- Pega class %s' % cls)
        lines.append('CREATE TABLE IF NOT EXISTS %s (\n%s\n);\n' % (c['table'], ',\n'.join(cols)))
    return '\n'.join(lines)


def dashboard_src(did, d):
    rows = []
    for w in d['widgets']:
        if w['type'] == 'report' and w['report']:
            rows.append("      <ReportView spec={REPORTS.%s} chartMode=\"pega\" />" % w['report'])
        elif w['type'] == 'Todo':
            rows.append('      {slots.todo || null /* Pega "My work" widget -> portal TaskInbox */}')
        elif w['type'] == 'AppAnnouncement':
            rows.append('      {slots.announcements || null}')
        elif w['type'] == 'Pulse':
            rows.append('      {slots.pulse || null /* Pega Pulse (social feed) is not migrated */}')
    return ("// GENERATED from %s\nimport React from 'react';\nimport Dashboard from '../Dashboard';\nimport ReportView from '../ReportView';\n"
            "import { REPORTS } from '../reports';\n\nexport default function %s({ slots = {} }) {\n  return (\n    <Dashboard title=%s>\n%s\n    </Dashboard>\n  );\n}\n") % (
        d['rule'], did, json.dumps(d['title']), '\n'.join(rows))


if __name__ == '__main__':
    main()
