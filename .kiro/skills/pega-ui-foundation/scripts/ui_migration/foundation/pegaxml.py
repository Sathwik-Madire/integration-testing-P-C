#!/usr/bin/env python3
"""
pegaxml - shared, standard-library-only access layer over the XML written by pega_zip_parser.py.

Used by every converter in the pega-ui-migration skills. It answers four questions so the
feature converters do not have to:

  1. WHICH records?   Repo.rules(cls)  -> current version of every rule of a class, scoped to the
                      application's rulesets (Rule-Application/pyRuleSetList), withdrawn rules dropped.
  2. HOW to read?     Rule.t('a/b'), Rule.pages('a/b'), Rule.items('a'), Rule.json('a'), Rule.find_all(tag)
  3. WHAT does an expression mean?   parse_expr() + to_js()/to_surveyjs()/to_feel()/to_juel()
  4. WHERE does an issue go?         Issues collector (written to <out>/<feature>/issues.json)

XML conventions (from pega_zip_parser.py): <pegaRule class=.. instanceKey=.. ruleSet=.. ruleSetVersion=..>,
each property is an element named after the property; page lists hold <page index="n">; value lists hold
<item>; null="true" means unset; <orphanStrings> carries strings no property references.
"""
import csv
import json
import os
import re
import shutil
import xml.etree.ElementTree as ET
from collections import defaultdict

from identity import slug as _identity_slug

__all__ = ['Repo', 'Rule', 'Issues', 'guard', 'finalize', 'review_markdown', 'report_load_errors', 'EXIT_OK', 'EXIT_ERROR', 'EXIT_REVIEW', 'EXIT_NOTHING', 'EXIT_MEANING', 'parse_expr', 'to_js', 'to_surveyjs', 'to_feel', 'to_juel',
           'translate', 'slug', 'ident', 'write_json', 'write_text', 'longpath', 'prop_path']


# ----------------------------------------------------------------------------- filesystem helpers
def longpath(path):
    """Windows long-path form (extractor file names can exceed 260 chars)."""
    path = os.path.abspath(path)
    if os.name == 'nt' and not path.startswith('\\\\?\\'):
        return '\\\\?\\' + path
    return path


def write_json(path, data):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
        fh.write('\n')


def write_text(path, text):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(text)


def slug(s, sep='-'):
    """'Maker@hsbc' -> 'maker-hsbc' (Camunda group ids, route paths, file names)."""
    return _identity_slug(s, sep)  # one rule for every Camunda id, shared with integration_migration (see identity.py)


def ident(s):
    """Safe JS/React identifier in PascalCase: 'details mismatch' -> 'DetailsMismatch'."""
    parts = re.split(r'[^A-Za-z0-9]+', s or '')
    out = ''.join(p[:1].upper() + p[1:] for p in parts if p)
    if not out:
        out = 'Unnamed'
    if out[0].isdigit():
        out = 'X' + out
    return out


def prop_path(ref):
    """'.Customer.Address(1).City' -> 'Customer.Address.0.City'   ('@P .X' and 'Param.X' handled)."""
    if ref is None:
        return None
    r = ref.strip()
    for p in ('@P ', '@FL ', '@ASSOCIATED '):
        if r.startswith(p):
            r = r[len(p):]
    r = r.lstrip('.')
    r = re.sub(r'\((\d+)\)', lambda m: '.%d' % (int(m.group(1)) - 1), r)
    r = re.sub(r'\(([A-Za-z_]\w*)\)', r'.\1', r)       # page group subscripts
    return r


# ----------------------------------------------------------------------------- one rule
class Rule:
    """Thin wrapper over one <pegaRule> element."""

    def __init__(self, el, path=None, meta=None):
        self.el = el
        self.path = path
        self.cls = el.get('class')
        self.key = el.get('instanceKey') or ''
        self.ruleset = el.get('ruleSet') or ''
        self.version = el.get('ruleSetVersion') or ''
        self.meta = meta or {}

    # -- identity
    @property
    def ins_name(self):
        return self.t('pxInsName') or re.sub(r'\s+#\S+.*$', '', self.key.split(' ', 1)[-1])

    @property
    def applies_to(self):
        return self.t('pyClassName') or self.t('pyClassname') or ''

    @property
    def name(self):
        for tag in ('pyRuleName', 'pyStreamName', 'pyActivityName', 'pyActionName'):
            v = self.t(tag)
            if v:
                return v
        parts = self.ins_name.split('!')
        nm = parts[1] if len(parts) > 1 else parts[0]
        return nm or self.t('pyPurpose') or self.t('pyLabel') or ''

    @property
    def label(self):
        return self.t('pyLabel') or self.name

    @property
    def updated(self):
        return self.t('pxUpdateDateTime') or ''

    @property
    def available(self):
        return (self.t('pyRuleAvailable') or 'Yes').lower() not in ('no', 'withdrawn')

    # -- reading
    def node(self, path):
        return self.el.find(path) if path else self.el

    def t(self, path, default=None, el=None):
        """Scalar text at path (relative to el or the rule). None when unset / not a scalar."""
        base = el if el is not None else self.el
        e = base.find(path) if path else base
        if e is None or e.get('null') == 'true' or e.get('empty') == 'true' or len(e):
            return default
        txt = e.text or ''
        if e.get('encoding') == 'utf16be-hex':
            txt = bytes.fromhex(txt).decode('utf-16-be', 'surrogatepass')
        return txt if txt.strip() != '' else default

    def raw_text(self, path, el=None):
        """Like t() but keeps leading/trailing whitespace exactly (template bodies)."""
        base = el if el is not None else self.el
        e = base.find(path)
        if e is None or e.get('null') == 'true' or len(e):
            return None
        if e.get('encoding') == 'utf16be-hex':
            return bytes.fromhex(e.text or '').decode('utf-16-be', 'surrogatepass')
        return e.text or ''

    def pages(self, path, el=None):
        """Children of a page list / page group as a list (never None)."""
        base = el if el is not None else self.el
        e = base.find(path)
        return list(e) if e is not None else []

    def items(self, path, el=None):
        base = el if el is not None else self.el
        e = base.find(path)
        if e is None:
            return []
        out = [(i.text or '') for i in e if i.tag == 'item' and i.get('null') != 'true']
        # the Pega-to-XML export keeps items stored after the declared count in <slack> (e.g. the last role of an access
        # group); they are list items. Only when every slack entry is a string (else it is unread capacity, not items).
        slack = e.find('slack')
        if slack is not None and all(i.tag == 'item' and i.get('null') != 'true' for i in slack):
            out += [(i.text or '') for i in slack]
        return out

    def json(self, path, el=None):
        v = self.t(path, el=el)
        if not v:
            return None
        try:
            return json.loads(v)
        except ValueError:
            return None

    def find_all(self, tag, el=None):
        base = el if el is not None else self.el
        return [e for e in base.iter(tag)]

    def scalars(self, el=None):
        """{tag: text} of the scalar children of el (one level)."""
        base = el if el is not None else self.el
        out = {}
        for c in base:
            if len(c) == 0 and c.get('null') != 'true' and (c.text or '').strip():
                out[c.tag if c.tag != 'prop' else c.get('name')] = c.text
        return out

    def orphans(self):
        return [(s.text or '') for s in self.el.iterfind('orphanStrings/s')]

    def xml(self):
        return ET.tostring(self.el, encoding='unicode')

    def ref(self):
        """Short provenance string used in every generated artifact."""
        return '%s %s (%s %s)' % (self.cls, self.ins_name, self.ruleset or '-', self.version or '-')

    def __repr__(self):
        return '<Rule %s>' % self.ref()


# ----------------------------------------------------------------------------- the repository
def _ver_tuple(v):
    return tuple(int(x) for x in re.findall(r'\d+', v or '')) or (0,)


class Repo:
    """
    Repo(xml_dir, scope='app')       scope='app' (default) keeps the application's rulesets + data instances;
                                     scope='all' keeps everything (platform / other apps too).
    rules(cls)                       current versions only (highest ruleset version, then latest update),
                                     withdrawn rules dropped, History-Rule never returned.
    """

    def __init__(self, xml_dir, scope='app', rulesets=None):
        self.root = os.path.abspath(xml_dir)
        if not os.path.isdir(os.path.join(self.root, 'other')):
            raise SystemExit('FAILED: %s has no other/ folder - pass the pipeline\'s xml folder (<output>/xml)' % self.root)
        self.scope = scope
        self.load_errors = []
        self._index = self._read_index()
        self._cache = {}
        self.application = None
        self.rulesets = set(rulesets or [])
        if not self.rulesets:
            self._detect_application()

    # -- index (manifest.csv when present, else directory walk)
    def _read_index(self):
        idx = defaultdict(list)
        man = os.path.join(self.root, 'manifest.csv')
        if os.path.isfile(man):
            with open(man, encoding='utf-8') as fh:
                for row in csv.DictReader(fh):
                    idx[row['class']].append(dict(file=row['file'], key=row['instanceKey'],
                                                  ruleset=row.get('ruleSet', ''), version=row.get('ruleSetVersion', '')))
            return idx
        oth = os.path.join(self.root, 'other')
        for d in os.listdir(longpath(oth)):
            for f in os.listdir(longpath(os.path.join(oth, d))):
                if f.endswith('.xml'):
                    idx[d].append(dict(file='other/%s/%s' % (d, f), key=None, ruleset=None, version=None))
        for sub, cls in (('decision_tables', 'Rule-Declare-DecisionTable'), ('decision_trees', 'Rule-Declare-DecisionTree')):
            p = os.path.join(self.root, sub)
            if os.path.isdir(p):
                for f in os.listdir(longpath(p)):
                    idx[cls].append(dict(file='%s/%s' % (sub, f), key=None, ruleset=None, version=None))
        return idx

    def classes(self):
        return sorted(self._index)

    def count(self, cls):
        return len(self._index.get(cls, []))

    def _load(self, entry):
        """Parse one XML file; an unreadable file is recorded in self.load_errors and skipped (returns None)."""
        p = os.path.join(self.root, entry['file'])
        try:
            el = ET.parse(longpath(p)).getroot()
        except (ET.ParseError, OSError, ValueError) as ex:
            self.load_errors.append(dict(file=entry['file'], error=str(ex)))
            return None
        return Rule(el, p)

    def _detect_application(self):
        apps = [self._load(e) for e in self._index.get('Rule-Application', [])]
        apps = [a for a in apps if a is not None and a.items('pyRuleSetList')]
        if apps:
            # the application whose own ruleset owns the most records = the exported app
            counts = defaultdict(int)
            for lst in self._index.values():
                for e in lst:
                    counts[e.get('ruleset') or ''] += 1
            apps.sort(key=lambda a: -counts.get(a.ruleset, 0))
            self.application = apps[0]
            self.rulesets = {x.split(':')[0] for x in apps[0].items('pyRuleSetList')}
            if apps[0].ruleset:
                self.rulesets.add(apps[0].ruleset)

    def in_scope(self, rule):
        if self.scope == 'all' or not self.rulesets:
            return True
        # data instances (operators, access groups, work baskets...) carry no ruleset
        return (rule.ruleset or '') in self.rulesets or not rule.ruleset

    def rules(self, cls, include_unavailable=False):
        """Current version of each rule of the class, in scope."""
        ck = (cls, include_unavailable)
        if ck in self._cache:
            return self._cache[ck]
        best = {}
        for e in self._index.get(cls, []):
            r = self._load(e)
            if r is None or not self.in_scope(r):
                continue
            if not include_unavailable and not r.available:
                continue
            ident_ = (r.cls, r.ins_name.upper())
            cur = best.get(ident_)
            if cur is None or (_ver_tuple(r.version), r.updated) > (_ver_tuple(cur.version), cur.updated):
                best[ident_] = r
        out = sorted(best.values(), key=lambda r: r.ins_name)
        self._cache[ck] = out
        return out

    def all_versions(self, cls):
        return [r for r in (self._load(e) for e in self._index.get(cls, [])) if r is not None]

    def find(self, cls, name, applies_to=None):
        """Rule by name (case-insensitive), preferring an exact applies-to class, then any class."""
        n = (name or '').upper()
        hits = [r for r in self.rules(cls) if r.name.upper() == n or r.ins_name.upper().split('!')[-1] == n
                or (len(r.ins_name.split('!')) > 1 and r.ins_name.upper().split('!')[1] == n)]
        if applies_to:
            exact = [r for r in hits if r.applies_to.upper() == applies_to.upper()]
            if exact:
                return exact[0]
        return hits[0] if hits else None

    # -- property metadata (Rule-Obj-Property) with simple class inheritance by prefix
    def properties(self):
        if '_props' not in self._cache:
            d = {}
            for r in self.rules('Rule-Obj-Property'):
                nm = r.t('pyPropertyName') or r.name
                d.setdefault(nm.upper(), []).append(r)
            self._cache['_props'] = d
        return self._cache['_props']

    def prop(self, name, cls=None):
        if not name:
            return None
        cands = self.properties().get(name.split('.')[-1].upper(), [])
        if not cands:
            return None
        if cls:
            # longest applies-to prefix of cls wins (Pega pattern inheritance)
            ranked = sorted(cands, key=lambda r: -len(r.applies_to) if cls.upper().startswith(r.applies_to.upper()) else 0)
            return ranked[0]
        return cands[0]

    def prop_info(self, name, cls=None):
        """Label, type, picklist, validation for a property - everything a form field needs."""
        r = self.prop(name, cls)
        if r is None:
            return None
        picks = []
        for pg in r.pages('pyPromptTableList'):
            v = r.t('pyStandardValue', el=pg)
            if v is not None:
                picks.append(dict(value=v, label=r.t('pyLocalizedValue', el=pg) or r.t('pyPromptValue', el=pg) or v))
        # table source: DataPage -> pyTableAggregate (+ pyDOParamList params), ClassKeyValue -> pyTableClass
        opt = r.t('pyTableOption') or ''
        dp_params = {}
        for pg in r.pages('pyDOParamList'):
            n, v = r.t('pyName', el=pg), r.t('pyValue', el=pg)
            if n and v is not None:
                dp_params[n] = v
        table_source = None
        if opt == 'DataPage' and r.t('pyTableAggregate'):
            table_source = dict(kind='datapage', name=r.t('pyTableAggregate'), params=dp_params,
                                value=prop_path(r.t('pyTableProperty') or '') or None,
                                text=prop_path(r.t('pyTableDisplayProperty') or r.t('pyTablePromptProperty') or '') or None)
        elif opt == 'ClassKeyValue' and r.t('pyTableClass'):
            table_source = dict(kind='class', name=r.t('pyTableClass'), params={},
                                value=prop_path(r.t('pyTableProperty') or '') or None, text=None)
        return dict(rule=r.ref(), name=r.t('pyPropertyName') or r.name, label=r.t('pyLabel'), table_source=table_source,
                    mode=r.t('pyPropertyMode'), type=r.t('pyStringType') or r.t('pyPropertyModeLabel'),
                    page_class=r.t('pyPageClass'), control=r.t('pyStreamName') or r.t('pyEditInput'),
                    maxLength=r.t('pyMaxLength'), validate=r.t('pyEditValidate'), required=r.t('pyRequired'),
                    tableOption=r.t('pyTableOption'), picklist=picks or None,
                    fieldValueSource=r.t('pyTableFieldValue') or r.t('pyFieldValueFieldName'),
                    dataPage=r.t('pyTableDataPage') or r.t('pyDataPageName'),
                    help=r.t('pyAdditionalInformation') or r.t('pyUsage'))

    def when_rules(self):
        """{NAME_UPPER: {'name', 'expression', 'rule'}} from Rule-Obj-When."""
        if '_whens' not in self._cache:
            d = {}
            for r in self.rules('Rule-Obj-When'):
                conds = {}
                for pg in r.pages('pyCondition'):
                    lab = r.t('pyConditionLabel', el=pg) or str(len(conds) + 1)
                    conds[lab] = r.t('pyConditionValue1String', el=pg) or r.t('pyConditionValue1', el=pg)
                logic = r.t('pyLogicString') or r.t('pyConditionLogic')
                if not logic and conds:
                    logic = ' AND '.join(conds)
                expr = logic
                if logic:
                    expr = re.sub(r'\b([A-Za-z]?\d+)\b', lambda m: '(%s)' % conds[m.group(1)].strip()
                                  if m.group(1) in conds and conds[m.group(1)] else m.group(0), logic)
                nm = r.name.split(' ')[-1]
                d[nm.upper()] = dict(name=nm, expression=(expr or '').strip() or None, rule=r.ref(), applies_to=r.applies_to)
            self._cache['_whens'] = d
        return self._cache['_whens']


# ----------------------------------------------------------------------------- issues
# ----------------------------------------------------------------------------- DESIGN PRINCIPLE: never guess silently
# When a converter meets something it cannot map with certainty it must STOP or FLAG it. It never fabricates business
# logic, API contracts, configuration or dependencies. Every flag names the affected rule, the field/method, and the
# exact reason. Exit codes (every converter and run_ui_migration.py):
EXIT_OK = 0          # converted; nothing to review
EXIT_ERROR = 1       # conversion error, unsupported rule type, or unrecognised Pega structure
EXIT_REVIEW = 2      # human review required: NO converted file is written unless --allow-review is passed
EXIT_NOTHING = 3     # nothing to convert: empty or placeholder Pega rule(s), or the app has none of this feature
EXIT_MEANING = {0: 'converted, nothing to review', 1: 'conversion error / unsupported / unrecognised structure',
                2: 'human review required', 3: 'nothing to convert (empty or placeholder rules)'}

# severity -> action:  error -> exit 1 | defect, warning -> exit 2 (review) | info -> recorded only
SEVERITY_ACTION = {'error': 'error', 'defect': 'review', 'warning': 'review', 'info': 'info'}
# the keyword arguments that say WHERE inside the rule the problem is (first one present is used as `where`)
WHERE_KEYS = ('where', 'field', 'method', 'step', 'send', 'shape', 'flow', 'activity', 'template', 'form', 'property', 'column')


class Issues:
    """
    Collects findings. severity: 'error' (exit 1) | 'defect' (bug in the Pega source) and 'warning' (assumption) -> both
    need human review (exit 2) | 'info' (recorded only).
    Every non-info flag carries: rule (what), where (field / method / step inside it) and reason (the exact why) - see add().
    """

    def __init__(self):
        self.items = []
        self._seen = set()

    def add(self, severity, kind, message, rule=None, **extra):
        sig = (severity, kind, message)
        if sig in self._seen:
            return None
        self._seen.add(sig)
        d = dict(severity=severity, kind=kind, action=SEVERITY_ACTION.get(severity, 'review'), message=message, reason=message)
        if rule is not None:
            d['rule'] = rule.ref() if isinstance(rule, Rule) else rule
        d.update({k: v for k, v in extra.items() if v is not None})
        if d['action'] != 'info':
            if 'rule' not in d:                       # a flag nobody can trace is itself a bug: mark it so the tests catch it
                d['rule'] = '(not attributed)'
                d['incomplete'] = True
            if 'where' not in d:
                w = next((extra[k] for k in WHERE_KEYS if extra.get(k) is not None), None)
                d['where'] = str(w) if w is not None else '(rule as a whole)'
        self.items.append(d)
        return d

    def summary(self):
        s = defaultdict(int)
        for i in self.items:
            s[i['severity']] += 1
        return dict(s)

    def errors(self):
        return [i for i in self.items if i['action'] == 'error']

    def reviews(self):
        return [i for i in self.items if i['action'] == 'review']

    def exit_class(self, converted=1):
        """1 if any error, else 2 if any review flag, else 3 when nothing was converted, else 0."""
        if self.errors():
            return EXIT_ERROR
        if self.reviews():
            return EXIT_REVIEW
        return EXIT_OK if converted else EXIT_NOTHING


def review_markdown(feature, issues, code, written, allow_review):
    L = ['# %s - %s' % (feature, EXIT_MEANING[code]), '', 'Exit code **%d**. ' % code +
         ('Converted files were written (--allow-review). Review every flag below before using them.' if written else
          'NO converted file was written. Resolve or accept each flag, then re-run%s.' %
          ('' if allow_review else ' with --allow-review to write the files for inspection (the exit code stays %d)' % code)), '']
    for action, title in (('error', 'Errors - could not convert (exit 1)'), ('review', 'Needs human review (exit 2)')):
        items = [i for i in issues.items if i['action'] == action]
        if items:
            L += ['## %s' % title, '', '| # | flag | rule | field / method | exact reason |', '|---|---|---|---|---|']
            for n, i in enumerate(items, 1):
                esc = lambda x: str(x).replace('|', '/').replace('\n', ' ')
                L.append('| %d | `%s` | %s | %s | %s |' % (n, i['kind'], esc(i['rule']), esc(i['where']), esc(i['reason'])))
            L.append('')
    info = [i for i in issues.items if i['action'] == 'info']
    if info:
        L += ['## Recorded only (no action needed)', ''] + ['- `%s` %s%s' % (i['kind'], i['message'], (' (%s)' % i['rule']) if i.get('rule') else '') for i in info] + ['']
    L += ['Flag catalogue and how to resolve each kind: `pega-ui-foundation/references/review-flags.md`.']
    return '\n'.join(L) + '\n'


def report_load_errors(repo, issues):
    """XML files the repository could not parse -> error flags (unrecognised structure, exit 1)."""
    for e in repo.load_errors:
        issues.add('error', 'xml-unreadable', 'file could not be parsed: %s' % e['error'], e['file'], where='whole file')


def finalize(issues, final_dir, staging_dir, feature, allow_review=False, converted=1, keep=()):
    """
    The gate. Converters write everything into `staging_dir`; this decides what reaches `final_dir`:
      exit 0  clean                 -> staged files are moved to final_dir
      exit 2  review required       -> files are written ONLY with --allow-review; otherwise only issues.json + REVIEW_REQUIRED.md
      exit 1  error                 -> same as 2 (partial output only with --allow-review; the exit code stays 1)
      exit 3  nothing to convert    -> no files, only issues.json
    issues.json and REVIEW_REQUIRED.md are always written. Returns the exit code.
    """
    code = issues.exit_class(converted)
    write_files = code == EXIT_OK or (allow_review and code in (EXIT_REVIEW, EXIT_ERROR))
    kept = {}
    for rel in keep:      # review artefacts the human needs in order to resolve a flag (e.g. the proposed reporting_model.json)
        f = os.path.join(staging_dir, rel)
        if os.path.isfile(f):
            kept[rel] = open(f, 'rb').read()
    shutil.rmtree(longpath(final_dir), ignore_errors=True)          # never leave stale output from an earlier run
    if write_files and os.path.isdir(staging_dir):
        os.replace(staging_dir, final_dir)
    else:
        shutil.rmtree(longpath(staging_dir), ignore_errors=True)
    os.makedirs(final_dir, exist_ok=True)
    for rel, data in kept.items():
        with open(os.path.join(final_dir, rel), 'wb') as fh:
            fh.write(data)
    write_json(os.path.join(final_dir, 'issues.json'), dict(exit_code=code, meaning=EXIT_MEANING[code], files_written=write_files,
                                                            summary=issues.summary(), items=issues.items))
    if issues.errors() or issues.reviews():
        write_text(os.path.join(final_dir, 'REVIEW_REQUIRED.md'), review_markdown(feature, issues, code, write_files, allow_review))
    return code


class guard:
    """
    with PX.guard(issues, rule, 'what'):   ...convert one rule...
    Any unexpected exception (an unusual rule shape in some export) is reported as an 'error' issue with the
    exception text and the converter moves on to the next rule - one odd rule never stops a whole migration.
    Set PEGA_UI_STRICT=1 to re-raise (debugging).
    """

    def __init__(self, issues, rule, what):
        self.issues, self.rule, self.what = issues, rule, what

    def __enter__(self):
        return self

    def __exit__(self, et, ev, tb):
        if et is None or et in (KeyboardInterrupt, SystemExit):
            return False
        if os.environ.get('PEGA_UI_STRICT') == '1':
            return False
        import traceback
        where = traceback.extract_tb(tb)[-1]
        self.issues.add('error', 'rule-not-converted', '%s failed on an unexpected rule shape: %s: %s (at %s:%d) - rule skipped, '
                        'please send this rule XML to the skill owner' % (self.what, et.__name__, ev, os.path.basename(where.filename),
                                                                          where.lineno), self.rule)
        return True


# ----------------------------------------------------------------------------- expressions
# Pega expressions appear as: Constellation "@E .A == 'x' && .B != 'y'", When rules
# ".A EQUALS \"x\"", function forms "@(Pega-RULES:ExpressionEvaluators).compareTwoStrings(.A, \"EQUALS\", \"x\")",
# "@isBlank(.A)", "@String.contains(.A, \"x\")". parse_expr() turns all of them into a tiny AST:
#   ('or', a, b) ('and', a, b) ('not', a) ('cmp', op, left, right) ('ref', 'A.B') ('lit', value) ('fn', name, [args])
# op in {'=','!=','>','<','>=','<=','contains','startswith','endswith','notcontains','notstartswith','notendswith'}
_WORD_OPS = [
    (r'NOT\s+EQUALS|DOES\s+NOT\s+EQUAL|IS\s+NOT\s+EQUAL\s+TO|NOTEQUALS', '!='),
    (r'EQUALS|IS\s+EQUAL\s+TO', '='),
    (r'DOES\s+NOT\s+CONTAIN|NOT\s+CONTAINS|NOTCONTAINS', 'notcontains'),
    (r'CONTAINS', 'contains'),
    (r'DOES\s+NOT\s+START\s+WITH|NOT\s+STARTS\s+WITH|NOTSTARTSWITH', 'notstartswith'),
    (r'STARTS\s+WITH|STARTSWITH|BEGINS\s+WITH', 'startswith'),
    (r'DOES\s+NOT\s+END\s+WITH|NOTENDSWITH', 'notendswith'),
    (r'ENDS\s+WITH|ENDSWITH', 'endswith'),
    (r'IS\s+GREATER\s+THAN\s+OR\s+EQUAL\s+TO|GREATER\s+THAN\s+OR\s+EQUAL', '>='),
    (r'IS\s+LESS\s+THAN\s+OR\s+EQUAL\s+TO|LESS\s+THAN\s+OR\s+EQUAL', '<='),
    (r'IS\s+GREATER\s+THAN|GREATER\s+THAN', '>'),
    (r'IS\s+LESS\s+THAN|LESS\s+THAN', '<'),
]
_TOKEN = re.compile(r'''
    (?P<ws>\s+)
  | (?P<str>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')
  | (?P<num>-?\d+(?:\.\d+)?(?![\w.]))
  | (?P<op>==|!=|>=|<=|&&|\|\||[=<>!(),])
  | (?P<ref>(?:Param\.|\$this\.|\$THIS\.|\.)?[A-Za-z_@$][\w$]*(?:\(\d+\)|\([A-Za-z_]\w*\))?(?:\.[A-Za-z_][\w]*(?:\(\d+\)|\([A-Za-z_]\w*\))?)*)
  | (?P<ref2>\.[A-Za-z_][\w]*(?:\(\d+\))?(?:\.[A-Za-z_]\w*(?:\(\d+\))?)*)
''', re.X)


class ExprError(ValueError):
    pass


_STR = re.compile(r'"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'')


def _normalise(src):
    s = src.strip()
    if re.search(r'IGNORE\s*CASE', re.sub(r'"(?:[^"\\]|\\.)*"|\'(?:[^\'\\]|\\.)*\'', '', s), re.I):
        # a case-insensitive comparison cannot be expressed exactly in every target: refuse instead of silently making it case-sensitive
        raise ExprError('case-insensitive comparison (IGNORE CASE) cannot be expressed exactly in SurveyJS/FEEL/JUEL/JS')
    if s.startswith('@E '):
        s = s[3:]
    # function form used by When rules:  compareTwoStrings(.A, "NOT EQUALS", "x")  ->  .A §!=§ "x"
    def c2s(m):
        op = m.group(2).strip()
        for pat, sym in _WORD_OPS:
            if re.fullmatch(pat, op, flags=re.I):
                return '(%s §%s§ %s)' % (m.group(1), sym, m.group(3))
        return m.group(0)
    s = re.sub(r'@\(Pega-RULES:ExpressionEvaluators\)\.compareTwoStrings\(\s*([^,]+?)\s*,\s*"([^"]+)"\s*,\s*'
               r'("(?:[^"\\]|\\.)*"|[^),]+?)\s*\)', c2s, s)
    s = re.sub(r'@\(Pega-RULES:[A-Za-z]+\)\.', '@', s)
    s = re.sub(r'@String\.', '@', s)
    # protect string literals, then rewrite word operators outside them
    lits = []
    s = _STR.sub(lambda m: lits.append(m.group(0)) or '\x01%d\x01' % (len(lits) - 1), s)
    for pat, op in _WORD_OPS:
        s = re.sub(r'(?<![\w])(?:%s)(?![\w])' % pat, ' §%s§ ' % op, s, flags=re.I)
    s = re.sub(r'(?<![\w.])AND(?![\w])', ' && ', s, flags=re.I)
    s = re.sub(r'(?<![\w.])OR(?![\w])', ' || ', s, flags=re.I)
    s = re.sub(r'(?<![\w.])NOT(?![\w])', ' ! ', s, flags=re.I)
    return re.sub('\x01(\\d+)\x01', lambda m: lits[int(m.group(1))], s)


def _tokens(s):
    out, pos = [], 0
    while pos < len(s):
        if s[pos] == '§':
            end = s.index('§', pos + 1)
            out.append(('op', s[pos + 1:end]))
            pos = end + 1
            continue
        m = _TOKEN.match(s, pos)
        if not m:
            raise ExprError('cannot read expression at %r' % s[pos:pos + 20])
        pos = m.end()
        kind = m.lastgroup
        if kind == 'ws':
            continue
        v = m.group(kind)
        out.append(('ref' if kind == 'ref2' else kind, v))
    return out


def parse_expr(src):
    """Parse a Pega condition/expression into the AST described above. Raises ExprError."""
    if src is None:
        raise ExprError('empty expression')
    toks = _tokens(_normalise(src))
    pos = [0]

    def peek():
        return toks[pos[0]] if pos[0] < len(toks) else (None, None)

    def take(v=None):
        t = peek()
        if v is not None and t[1] != v:
            raise ExprError('expected %s, found %s' % (v, t[1]))
        pos[0] += 1
        return t

    def p_or():
        a = p_and()
        while peek()[1] == '||':
            take()
            a = ('or', a, p_and())
        return a

    def p_and():
        a = p_not()
        while peek()[1] == '&&':
            take()
            a = ('and', a, p_not())
        return a

    def p_not():
        if peek()[1] == '!':
            take()
            return ('not', p_not())
        return p_cmp()

    def p_cmp():
        a = p_primary()
        t = peek()
        if t[0] == 'op' and t[1] in ('==', '=', '!=', '>', '<', '>=', '<=', 'contains', 'startswith', 'endswith',
                                      'notcontains', 'notstartswith', 'notendswith'):
            take()
            b = p_primary()
            return ('cmp', '=' if t[1] == '==' else t[1], a, b)
        return a

    def p_primary():
        t = take()
        if t[0] is None:
            raise ExprError('unexpected end of expression')
        if t[1] == '(':
            e = p_or()
            take(')')
            return e
        if t[0] == 'str':
            return ('lit', bytes(t[1][1:-1], 'utf-8').decode('unicode_escape') if '\\' in t[1] else t[1][1:-1])
        if t[0] == 'num':
            return ('lit', float(t[1]) if '.' in t[1] else int(t[1]))
        if t[0] == 'ref':
            v = t[1]
            if v.lower() in ('true', 'false'):
                return ('lit', v.lower() == 'true')
            if v.startswith('@'):                        # function call
                name = v[1:]
                args = []
                take('(')
                if peek()[1] != ')':
                    args.append(p_or())
                    while peek()[1] == ',':
                        take()
                        args.append(p_or())
                take(')')
                return ('fn', name, args)
            if v.startswith('.') or v.lower().startswith('param.') or v.lower().startswith('$this.'):
                return ('ref', v)
            # bare identifier: Pega treats it as a property only in some contexts - keep it as a ref
            return ('ref', '.' + v)
        raise ExprError('unexpected token %r' % (t[1],))

    tree = p_or()
    if pos[0] != len(toks):
        raise ExprError('unexpected trailing text near %r' % (toks[pos[0]][1],))
    return tree


def _fn_cmp(name, args):
    """Map common Pega functions onto comparison nodes so every emitter supports them."""
    n = name.lower()
    if n in ('isblank', 'isempty') and len(args) == 1:
        return ('blank', args[0])
    if n in ('isnotblank',) and len(args) == 1:
        return ('not', ('blank', args[0]))
    table = {'contains': 'contains', 'startswith': 'startswith', 'endswith': 'endswith',
             'equals': '=', 'equalsignorecase': '=', 'notequals': '!='}
    if n in table and len(args) == 2:
        return ('cmp', table[n], args[0], args[1])
    return None


def _ref_name(v, scope=None):
    if v.lower().startswith('param.'):
        return ('param', v[6:])
    if v.lower().startswith('$this.'):
        return ('this', prop_path(v[6:]))
    return ('data', prop_path(v))


class _Untranslatable(Exception):
    pass


def to_js(tree, data='d', params='params', item='item'):
    """JavaScript boolean expression. Property access through get(d,'A.B') (see _runtime.js / helpers)."""
    def lit(v):
        return json.dumps(v)

    def e(n):
        k = n[0]
        if k == 'or':
            return '(%s || %s)' % (e(n[1]), e(n[2]))
        if k == 'and':
            return '(%s && %s)' % (e(n[1]), e(n[2]))
        if k == 'not':
            return '!(%s)' % e(n[1])
        if k == 'lit':
            return lit(n[1])
        if k == 'ref':
            where, path = _ref_name(n[1])
            base = {'param': params, 'this': item, 'data': data}[where]
            return 'get(%s, %s)' % (base, json.dumps(path))
        if k == 'blank':
            return 'isBlank(%s)' % e(n[1])
        if k == 'fn':
            c = _fn_cmp(n[1], n[2])
            if c:
                return e(c)
            raise _Untranslatable('function @%s' % n[1])
        if k == 'cmp':
            op = n[1]

            def s_(x):           # string view of an operand; literals are emitted as-is
                return json.dumps(str(x[1])) if x[0] == 'lit' else 'String(%s ?? "")' % e(x)

            def n_(x):
                return json.dumps(x[1]) if x[0] == 'lit' and isinstance(x[1], (int, float)) else 'Number(%s)' % e(x)
            a, b = n[2], n[3]
            if op == '=':
                return '(%s === %s)' % (s_(a), s_(b))
            if op == '!=':
                return '(%s !== %s)' % (s_(a), s_(b))
            if op in ('>', '<', '>=', '<='):
                return '(%s %s %s)' % (n_(a), op, n_(b))
            neg = op.startswith('not')
            base = op[3:] if neg else op
            fn = {'contains': 'includes', 'startswith': 'startsWith', 'endswith': 'endsWith'}[base]
            s = '%s.%s(%s)' % (s_(a), fn, s_(b))
            return '!' + s if neg else s
        raise _Untranslatable(k)
    return e(tree)


def _boolify(tree):
    """Pega stores TrueFalse values as the strings "true"/"false": compare them as booleans in typed targets."""
    if not isinstance(tree, tuple):
        return tree
    if tree[0] == 'cmp' and tree[1] in ('=', '!='):
        a, b = tree[2], tree[3]
        fix = lambda x: ('lit', x[1].lower() == 'true') if x[0] == 'lit' and isinstance(x[1], str) and x[1].lower() in ('true', 'false') else x
        return ('cmp', tree[1], fix(a), fix(b))
    return tuple(_boolify(c) if isinstance(c, tuple) else ([_boolify(x) for x in c] if isinstance(c, list) else c) for c in tree)


def to_surveyjs(tree):
    """SurveyJS expression ({Q} = 'x' and ...). Raises _Untranslatable for starts/ends-with & functions."""
    def lit(v):
        if isinstance(v, bool):
            return 'true' if v else 'false'
        if isinstance(v, (int, float)):
            return str(v)
        return "'%s'" % str(v).replace("'", "\\'")

    def e(n):
        k = n[0]
        if k == 'or':
            return '(%s or %s)' % (e(n[1]), e(n[2]))
        if k == 'and':
            return '(%s and %s)' % (e(n[1]), e(n[2]))
        if k == 'not':
            return '!(%s)' % e(n[1])
        if k == 'lit':
            return lit(n[1])
        if k == 'ref':
            where, path = _ref_name(n[1])
            if where == 'param':
                raise _Untranslatable('Param reference')
            return '{%s}' % (path if where == 'data' else 'panel.' + path)
        if k == 'blank':
            return '%s empty' % e(n[1])
        if k == 'fn':
            c = _fn_cmp(n[1], n[2])
            if c:
                return e(c)
            raise _Untranslatable('function @%s' % n[1])
        if k == 'cmp':
            op = n[1]
            m = {'=': '=', '!=': '!=', '>': '>', '<': '<', '>=': '>=', '<=': '<=',
                 'contains': 'contains', 'notcontains': 'notcontains'}
            if op in m:
                return '%s %s %s' % (e(n[2]), m[op], e(n[3]))
            # startsWith / endsWith are custom functions registered by assets/react/surveyRuntime.js
            neg = op.startswith('not')
            fn = {'startswith': 'pegaStartsWith', 'endswith': 'pegaEndsWith'}[op[3:] if neg else op]
            s = '%s(%s, %s)' % (fn, e(n[2]), e(n[3]))
            return '!(%s)' % s if neg else s
        raise _Untranslatable(k)
    return e(tree)


def to_feel(tree):
    """Camunda 8 FEEL (without the leading '='). Nested properties use FEEL path access."""
    def lit(v):
        if isinstance(v, bool):
            return 'true' if v else 'false'
        if isinstance(v, (int, float)):
            return str(v)
        return json.dumps(str(v))

    def e(n):
        k = n[0]
        if k == 'or':
            return '(%s or %s)' % (e(n[1]), e(n[2]))
        if k == 'and':
            return '(%s and %s)' % (e(n[1]), e(n[2]))
        if k == 'not':
            return 'not(%s)' % e(n[1])
        if k == 'lit':
            return lit(n[1])
        if k == 'ref':
            where, path = _ref_name(n[1])
            if where != 'data':
                raise _Untranslatable('%s reference' % where)
            return re.sub(r'\.(\d+)', lambda m: '[%d]' % (int(m.group(1)) + 1), path)
        if k == 'blank':
            v = e(n[1])
            return '(%s = null or string(%s) = "")' % (v, v)
        if k == 'fn':
            c = _fn_cmp(n[1], n[2])
            if c:
                return e(c)
            raise _Untranslatable('function @%s' % n[1])
        if k == 'cmp':
            op, a, b = n[1], e(n[2]), e(n[3])
            if op in ('=', '!=', '>', '<', '>=', '<='):
                return '%s %s %s' % (a, op, b)
            neg = op.startswith('not')
            base = op[3:] if neg else op
            f = {'contains': 'contains', 'startswith': 'starts with', 'endswith': 'ends with'}[base]
            s = '%s(string(%s), %s)' % (f, a, b)
            return 'not(%s)' % s if neg else s
        raise _Untranslatable(k)
    return e(tree)


def to_juel(tree):
    """Camunda 7 JUEL body (without ${ }). Nested JSON properties via Spin: S(Page).prop("X")."""
    def lit(v):
        if isinstance(v, bool):
            return 'true' if v else 'false'
        if isinstance(v, (int, float)):
            return str(v)
        return "'%s'" % str(v).replace("'", "\\'")

    def ref(path):
        parts = path.split('.')
        if len(parts) == 1:
            return parts[0]
        s = 'S(%s)' % parts[0]
        for p in parts[1:]:
            s += '.elements().get(%s)' % p if p.isdigit() else '.prop("%s")' % p
        return s + '.value()'

    def e(n):
        k = n[0]
        if k == 'or':
            return '(%s || %s)' % (e(n[1]), e(n[2]))
        if k == 'and':
            return '(%s && %s)' % (e(n[1]), e(n[2]))
        if k == 'not':
            return '!(%s)' % e(n[1])
        if k == 'lit':
            return lit(n[1])
        if k == 'ref':
            where, path = _ref_name(n[1])
            if where != 'data':
                raise _Untranslatable('%s reference' % where)
            return ref(path)
        if k == 'blank':
            return 'empty %s' % e(n[1])
        if k == 'fn':
            c = _fn_cmp(n[1], n[2])
            if c:
                return e(c)
            raise _Untranslatable('function @%s' % n[1])
        if k == 'cmp':
            op, a, b = n[1], e(n[2]), e(n[3])
            if op in ('=', '!='):
                return '%s %s %s' % (a, '==' if op == '=' else '!=', b)
            if op in ('>', '<', '>=', '<='):
                return '%s %s %s' % (a, op, b)
            neg = op.startswith('not')
            base = op[3:] if neg else op
            f = {'contains': 'contains', 'startswith': 'startsWith', 'endswith': 'endsWith'}[base]
            s = '%s.toString().%s(%s)' % (a, f, b)
            return '!(%s)' % s if neg else s
        raise _Untranslatable(k)
    return e(tree)


def translate(src, whens=None):
    """
    One call for converters: returns dict(source, js, surveyjs, feel, juel, refs, error).
    A bare When-rule name (e.g. 'Valid') is resolved through whens (Repo.when_rules()).
    Targets that cannot express the condition are None, with the reason in 'untranslated'.
    """
    out = dict(source=src, js=None, surveyjs=None, feel=None, juel=None, refs=[], untranslated={}, error=None)
    if not src:
        out['error'] = 'empty'
        return out
    expr = src
    if whens and re.match(r'^[A-Za-z_]\w*$', src.strip()) and src.strip().upper() in whens:
        w = whens[src.strip().upper()]
        out['when_rule'] = w['name']
        expr = w['expression']
        if not expr:
            out['error'] = 'When rule %s has no readable condition' % src
            return out
        out['expanded'] = expr
    try:
        tree = parse_expr(expr)
    except ExprError as ex:
        out['error'] = str(ex)
        return out
    refs = []

    def walk(n):
        if n[0] == 'ref':
            refs.append(_ref_name(n[1])[1])
        for c in n[1:]:
            if isinstance(c, tuple):
                walk(c)
            elif isinstance(c, list):
                for x in c:
                    if isinstance(x, tuple):
                        walk(x)
    walk(tree)
    out['refs'] = sorted(set(refs))
    for name, fn in (('js', to_js), ('surveyjs', to_surveyjs), ('feel', to_feel), ('juel', to_juel)):
        try:
            out[name] = fn(tree if name == 'js' else _boolify(tree))
        except _Untranslatable as ex:
            out['untranslated'][name] = str(ex)
    if not out['untranslated']:
        del out['untranslated']
    return out


# ----------------------------------------------------------------------------- CLI: quick look
if __name__ == '__main__':
    import argparse
    ap = argparse.ArgumentParser(description='Inspect an pega_zip_parser.py output folder')
    ap.add_argument('xml_dir')
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--expr', help='translate one Pega expression and exit')
    a = ap.parse_args()
    if a.expr:
        print(json.dumps(translate(a.expr), indent=2))
        raise SystemExit(0)
    repo = Repo(a.xml_dir, a.scope)
    print('application:', repo.application.ref() if repo.application else '(none found)')
    print('rulesets   :', sorted(repo.rulesets))
    for c in repo.classes():
        if c != 'History-Rule':
            print('%5d %4d  %s' % (repo.count(c), len(repo.rules(c)), c))
