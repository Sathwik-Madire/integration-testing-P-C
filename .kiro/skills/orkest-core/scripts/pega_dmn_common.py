#!/usr/bin/env python3
"""
Shared helpers for converting Pega decision rules to Camunda DMN 1.3.

This is the one shared copy. The Pega decision table, decision tree, scorecard, case match, collection, data page and declare
converters (the -camunda7 and -camunda8 skills) import it from .claude/skills/orkest-core/scripts.

Contents
  load_rule(path)          -> normalized dict of a Pega rule (accepts both XML formats, see below)
  FEEL helpers             -> property refs, literals, unary tests, expression translation
  pega_type_to_feel(t)     -> DMN typeRef
  write_dmn(ir, path)      -> DMN 1.3 XML with DRD (DMNDI) for Camunda Modeler
  validate_dmn(path)       -> list of problems (empty = valid)

Accepted input formats
  1. Pega "View XML" (<pagedata> with REPEATINGTYPE / rowdata). A leading browser banner line
     ("This XML file does not appear to have any style information...") is ignored.
  2. The output of pega_zip_parser.py (<pegaRule> with pegaType attributes).

CLI
  python pega_dmn_common.py inspect <rule.xml>     # outline of the decision-relevant properties
  python pega_dmn_common.py validate <file.dmn> [--target camunda7|camunda8] [--no-ttl-check]
                                                   # structural checks (exit 1 on problems); the target is
                                                   # detected from modeler:executionPlatform when omitted
"""
import copy
import json
import re
import sys
import xml.etree.ElementTree as ET

# --------------------------------------------------------------------------- loading
DMN_NS = 'https://www.omg.org/spec/DMN/20191111/MODEL/'
DMNDI_NS = 'https://www.omg.org/spec/DMN/20191111/DMNDI/'
DC_NS = 'http://www.omg.org/spec/DMN/20180521/DC/'
DI_NS = 'http://www.omg.org/spec/DMN/20180521/DI/'

MODELER_NS = 'http://camunda.org/schema/modeler/1.0'
CAMUNDA_NS = 'http://camunda.org/schema/1.0/dmn'

# Hit policies: Camunda 8 and Camunda 7.21 docs both list exactly these five.
CAMUNDA8_HIT_POLICIES = ('UNIQUE', 'FIRST', 'ANY', 'RULE ORDER', 'COLLECT')
CAMUNDA7_HIT_POLICIES = CAMUNDA8_HIT_POLICIES
AGGREGATIONS = ('SUM', 'MIN', 'MAX', 'COUNT')

# Everything that differs between the two targets lives here.
PROFILES = {
    'camunda8': {
        'label': 'Camunda 8',
        'platform': 'Camunda Cloud', 'platform_version': '8.6.0',
        'hit_policies': CAMUNDA8_HIT_POLICIES,
        'type_refs': ('string', 'number', 'boolean', 'date', 'time', 'dateTime', 'dayTimeDuration',
                      'yearMonthDuration', 'Any'),
    },
    'camunda7': {
        'label': 'Camunda 7',
        'platform': 'Camunda Platform', 'platform_version': '7.20.0',
        'hit_policies': CAMUNDA7_HIT_POLICIES,
        'type_refs': ('string', 'boolean', 'integer', 'long', 'double', 'date'),
    },
}


class ConversionError(Exception):
    """Input cannot be converted (wrong rule type, unreadable XML ...)."""


def _read_xml_text(path):
    with open(path, encoding='utf-8-sig') as f:
        text = f.read()
    m = re.search(r'<(\?xml|pagedata|pegaRule)\b', text)
    if not m:
        raise ConversionError('%s: no <pagedata> or <pegaRule> root found' % path)
    return text[m.start():]


def load_rule(path):
    """Return the rule as nested Python data:
       page -> dict, page list -> list[dict], value list -> list[str|None],
       page/value group -> dict[key -> dict|str], scalar -> str, unset/empty -> None."""
    try:
        root = ET.fromstring(_read_xml_text(path))
    except ET.ParseError as e:
        raise ConversionError('%s: XML parse error: %s' % (path, e))
    if root.tag == 'pegaRule':
        return _from_extractor(root)
    if root.tag == 'pagedata':
        return _from_pagedata(root)
    raise ConversionError('%s: unsupported root element <%s>' % (path, root.tag))


def _from_pagedata(el):
    out = {}
    for c in el:
        rt = c.get('REPEATINGTYPE')
        rows = [r for r in c if r.tag == 'rowdata']
        if rt == 'PageList':
            out[c.tag] = [_from_pagedata(r) for r in rows]
        elif rt == 'PropertyList':
            out[c.tag] = [_blank_to_none(r.text) for r in rows]
        elif rt == 'PageGroup':
            out[c.tag] = {r.get('REPEATINGINDEX'): _from_pagedata(r) for r in rows}
        elif rt == 'PropertyGroup':
            out[c.tag] = {r.get('REPEATINGINDEX'): _blank_to_none(r.text) for r in rows}
        elif len(c):
            out[c.tag] = _from_pagedata(c)
        else:
            out[c.tag] = _blank_to_none(c.text)
    return out


def _from_extractor(el):
    out = {}
    for c in el:
        if c.tag in ('pegaPageRef', 'orphanStrings'):
            continue
        name = c.get('name') if c.tag == 'prop' else c.tag
        typ = c.get('pegaType') or '@Z:s'
        mode = typ[3:4]
        if c.get('null') == 'true' or c.get('empty') == 'true' or c.get('encoding') == 'base64':
            out[name] = None
        elif mode == 'l':
            out[name] = [None if i.get('null') == 'true' else (i.text or '') for i in c]
        elif mode == 'L':
            out[name] = [_from_extractor(p) for p in c]
        elif mode in 'gGS':
            out[name] = _from_extractor(c)
        else:
            out[name] = c.text or ''
    return out


def _blank_to_none(t):
    return None if t is None or t == '' else t


def blank(v):
    return v is None or (isinstance(v, str) and v.strip() == '')


def as_list(v):
    if v is None:
        return []
    return v if isinstance(v, list) else [v]


def first_page(group):
    """First page of a page group (e.g. pyDelegatedRestrictions['default'])."""
    if isinstance(group, dict):
        if 'default' in group and isinstance(group['default'], dict):
            return group['default']
        for v in group.values():
            if isinstance(v, dict):
                return v
    return {}


def truthy(v):
    return isinstance(v, str) and v.strip().lower() in ('true', 'yes', 'y', '1')


# --------------------------------------------------------------------------- FEEL helpers
NUMBER_RE = re.compile(r'^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$')
OP_RE = re.compile(r'^\s*(<=|>=|!=|<>|==|=|<|>)\s*(.*)$', re.S)
STRING_LIT_RE = re.compile(r'"(?:[^"\\]|\\.)*"')
PEGA_REF_RE = re.compile(r'^\s*(?:(?:[Pp]aram|[Pp]rimary)\.|\.)?([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*$')
FEEL_KEYWORDS = {'true', 'false', 'null', 'and', 'or', 'not', 'in', 'between', 'if', 'then', 'else',
                 'for', 'return', 'some', 'every', 'satisfies', 'instance', 'of', 'function'}


def is_property_ref(s):
    s = s.strip()
    return bool(re.match(r'^(\.|[Pp]aram\.|[Pp]rimary\.)[A-Za-z_]', s)) and bool(PEGA_REF_RE.match(s))


def ref_to_feel(ref):
    """'.Amount' -> 'Amount', '.Customer.Age' -> 'Customer.Age', 'Param.name' -> 'name'."""
    m = PEGA_REF_RE.match(ref)
    if not m:
        raise ValueError('not a property reference: %r' % ref)
    return m.group(1)


def _split_strings(expr):
    """Yield (is_string_literal, text) chunks so rewrites never touch string literals."""
    pos = 0
    for m in STRING_LIT_RE.finditer(expr):
        if m.start() > pos:
            yield False, expr[pos:m.start()]
        yield True, m.group(0)
        pos = m.end()
    if pos < len(expr):
        yield False, expr[pos:]


def translate_expression(expr):
    """Translate a simple Pega (Java-like) expression to FEEL.
    Returns (feel, problems). problems is empty when the translation is mechanical and safe."""
    problems = []
    parts = []
    for is_str, chunk in _split_strings(expr):
        if is_str:
            parts.append(chunk)
            continue
        c = chunk
        if '@' in c:
            problems.append('Pega function call (@...) has no automatic FEEL equivalent')
        if re.search(r'\?|(?<![<>!=]):(?!=)', c):
            problems.append('ternary / ":" operator needs manual translation (use if-then-else)')
        if re.search(r'\b(?:[Pp]aram|[Pp]rimary)\.', c):
            c = re.sub(r'\b(?:[Pp]aram|[Pp]rimary)\.([A-Za-z_])', r'\1', c)
        c = re.sub(r'(?<![\w\]\)])\.(?=[A-Za-z_])', '', c)              # .Prop -> Prop
        c = c.replace('&&', ' and ').replace('||', ' or ').replace('==', '=')
        c = re.sub(r'!(?!=)\s*\(', 'not(', c)                              # !(a) -> not(a)
        c = re.sub(r'!(?!=)\s*([A-Za-z_][\w.]*)', r'not(\1)', c)           # !a   -> not(a)
        names = [n for n in re.findall(r'([A-Za-z_][\w.]*)\s*\(', c) if n != 'not']
        if names:
            problems.append('function call(s) %s must be mapped to FEEL functions' % sorted(set(names)))
        parts.append(c)
    feel = re.sub(r'\s+', ' ', ''.join(parts)).strip()
    return feel, problems


def looks_like_expression(v):
    """True for Pega expressions; False for bare text such as 'Pre-Approved' or 'Gold Customer'."""
    return bool('"' in v or '@' in v or '(' in v
                or re.search(r'(^|[\s(+\-*/<>=!&|])(\.|[Pp]aram\.|[Pp]rimary\.)[A-Za-z_]', v)
                or re.search(r'\s[+\-*/%]\s|&&|\|\||==|!=|<=|>=', v))


def feel_string(s):
    return '"' + s.replace('\\', '\\\\').replace('"', '\\"') + '"'


def literal(value, type_ref):
    """Translate one Pega value (cell, result, property-set value) to a FEEL expression.
    Returns (feel, problems)."""
    if blank(value):
        return '', []
    v = value.strip()
    low = v.lower()
    if low == 'null':
        return 'null', []
    if low in ('true', 'false') and type_ref in ('boolean', 'Any', 'string', None):
        return (low if type_ref != 'string' else feel_string(v)), []
    if v.startswith('"') and STRING_LIT_RE.fullmatch(v):
        return v, []
    if type_ref == 'date' and re.fullmatch(r'\d{8}', v):                    # Pega yyyymmdd
        return 'date("%s-%s-%s")' % (v[:4], v[4:6], v[6:]), []
    if type_ref == 'dateTime' and re.fullmatch(r'\d{8}T\d{6}(\.\d+)?( GMT)?', v):
        return 'date and time("%s-%s-%sT%s:%s:%s")' % (v[:4], v[4:6], v[6:8], v[9:11], v[11:13], v[13:15]), []
    if NUMBER_RE.match(v):
        if type_ref == 'string':
            return feel_string(v), []
        return v, []
    if is_property_ref(v):
        return ref_to_feel(v), []
    if looks_like_expression(v):
        return translate_expression(v)
    # bare word: Pega lets users type text values without quotes
    if type_ref in ('number', 'boolean', 'date', 'dateTime', 'time'):
        return feel_string(v), ['bare text %r used where a %s is expected' % (v, type_ref)]
    return feel_string(v), []


def unary_test(cell, default_op, type_ref):
    """One Pega condition cell -> FEEL unary test. Returns (test, problems).
    Cell may carry its own operator prefix (overrides the column operator)."""
    if blank(cell):
        return '-', []
    m = OP_RE.match(cell)
    op, value = (m.group(1), m.group(2)) if m else ((default_op or '=').strip() or '=', cell)
    if op == '==':
        op = '='
    if op == '<>':
        op = '!='
    lit, problems = literal(value, type_ref)
    if lit == '':
        return '-', problems
    if op == '=':
        return lit, problems
    if op == '!=':
        return 'not(%s)' % lit, problems
    return '%s %s' % (op, lit), problems


def range_test(start, end, start_op, end_op, type_ref):
    """Pega 'Use range' cell -> FEEL range. start_op is '<' or '<=' (start < value),
    end_op is '>' or '>=' (end > value)."""
    problems = []
    s, p1 = literal(start, type_ref) if not blank(start) else ('', [])
    e, p2 = literal(end, type_ref) if not blank(end) else ('', [])
    problems += p1 + p2
    if s and e:
        return '%s%s..%s%s' % ('(' if start_op == '<' else '[', s, e, ')' if end_op == '>' else ']'), problems
    if s:
        return ('> %s' if start_op == '<' else '>= %s') % s, problems
    if e:
        return ('< %s' if end_op == '>' else '<= %s') % e, problems
    return '-', problems


def join_tests(tests):
    """OR-combine unary tests (FEEL comma list). Any '-' makes the cell match everything."""
    tests = [t for t in tests if t]
    if not tests:
        return '-'
    if '-' in tests:
        return '-'
    return ', '.join(tests)


# --------------------------------------------------------------------------- types
_TYPE_MAP = {
    'text': 'string', 'string': 'string', 'identifier': 'string', 'password': 'string', 'textarea': 'string',
    'integer': 'number', 'decimal': 'number', 'double': 'number', 'number': 'number', 'numeric': 'number',
    'truefalse': 'boolean', 'boolean': 'boolean',
    'date': 'date', 'datetime': 'dateTime', 'date time': 'dateTime',
    'timeofday': 'time', 'time': 'time', 'time of day': 'time',
}


def pega_type_to_feel(t):
    if blank(t):
        return None
    return _TYPE_MAP.get(t.strip().lower(), 'Any')


def infer_type(values):
    vals = [v.strip() for v in values if not blank(v)]
    if not vals:
        return 'string'
    if all(NUMBER_RE.match(v) for v in vals):
        return 'number'
    if all(v.lower() in ('true', 'false') for v in vals):
        return 'boolean'
    return 'string'


# --------------------------------------------------------------------------- ids
def make_id(name, prefix='id'):
    s = re.sub(r'[^A-Za-z0-9_]', '_', name or '').strip('_')
    s = re.sub(r'_+', '_', s)
    if not s or not re.match(r'[A-Za-z_]', s):
        s = prefix + '_' + s
    return s


class IdGen:
    def __init__(self):
        self.used = set()

    def __call__(self, base):
        b = make_id(base)
        i, cand = 1, b
        while cand in self.used:
            i += 1
            cand = '%s_%d' % (b, i)
        self.used.add(cand)
        return cand


# --------------------------------------------------------------------------- DMN writing
def _x(s):
    return (str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;'))


INT_RE = re.compile(r'^[+-]?\d+$')
DATE_LIT_RE = re.compile(r'date\("(\d{4}-\d{2}-\d{2})"\)')


def _c7_input_type(type_ref):
    return {'number': 'double', 'dateTime': 'date'}.get(type_ref, type_ref if type_ref in PROFILES['camunda7']['type_refs'] else None)


def _c7_output_type(type_ref, entries):
    """Camunda 7 has no 'number': pick integer / long / double from the literal entries."""
    if type_ref != 'number':
        return _c7_input_type(type_ref)
    vals = [e.strip() for e in entries if e.strip()]
    if vals and all(INT_RE.match(v) for v in vals):
        return 'integer' if all(abs(int(v)) < 2 ** 31 for v in vals) else 'long'
    return 'double'


def adapt_ir(ir, target):
    """Apply the target-specific changes to the intermediate model. Returns (new_ir, notes).
    Camunda 8 needs none. Camunda 7: typeRefs (no number/time/dateTime/duration), date literals."""
    if target == 'camunda8':
        return ir, []
    ir = copy.deepcopy(ir)
    changed = set()
    for inp in ir['inputs']:
        old = inp.get('typeRef')
        new = _c7_input_type(old)
        if old and new != old:
            changed.add((old, new))
        inp['typeRef'] = new
    for k, out in enumerate(ir['outputs']):
        old = out.get('typeRef')
        new = _c7_output_type(old, [r['outputs'][k] for r in ir['rules']])
        if old and new != old:
            changed.add((old, new))
        out['typeRef'] = new
    notes = []
    for old, new in sorted(changed, key=str):
        notes.append('Camunda 7 has no typeRef %r: used %s' % (old, repr(new) if new else 'no typeRef (untyped value)'))
    rewritten = [0]

    def date_fix(chunk):
        def one(m):
            rewritten[0] += 1
            return 'date and time("%sT00:00:00")' % m.group(1)
        return DATE_LIT_RE.sub(one, chunk)
    for rule in ir['rules']:
        # a date(...) inside a FEEL string literal would carry escaped quotes, so it cannot match here
        rule['inputs'] = [date_fix(x) for x in rule['inputs']]
        rule['outputs'] = [date_fix(x) for x in rule['outputs']]
    if rewritten[0]:
        notes.append('Camunda 7 typeRef "date" holds date AND time: %d date literal(s) rewritten as date and time("...T00:00:00"); '
                     'verify date comparisons against real process data' % rewritten[0])
    notes.append('Camunda 7 evaluates output entries as JUEL by default: every output entry is marked expressionLanguage="feel"')
    if ir.get('requiredDecisions'):
        notes.append('Camunda 7 docs do not say how a required decision result is read by the requiring decision; '
                     'entries use the required decision id, verify this on a Camunda 7 engine')
    return ir, notes


def process_binding(ir, target):
    """How the BPMN Business Rule Task must reference this decision, and the shape of the result."""
    hp, n_out, did = ir['hitPolicy'], len(ir['outputs']), ir['decision']['id']
    many = hp in ('COLLECT', 'RULE ORDER') and not ir.get('aggregation')
    if target == 'camunda7':
        if many:
            mapper = 'collectEntries' if n_out == 1 else 'resultList'
        else:
            mapper = 'singleEntry' if n_out == 1 else 'singleResult'
        return {'camunda:decisionRef': did, 'camunda:resultVariable': 'result', 'camunda:mapDecisionResult': mapper}
    if ir.get('aggregation'):
        shape = 'a number'
    elif many:
        shape = 'a list of values' if n_out == 1 else 'a list of objects keyed by output name'
    else:
        shape = 'a single value' if n_out == 1 else 'an object keyed by output name'
    return {'zeebe:calledDecision': {'decisionId': did, 'resultVariable': 'result'}, 'resultVariableHolds': shape}


def write_dmn(ir, path, target='camunda8', history_ttl=None, platform_version=None):
    """ir keys: decision{id,name,description}, hitPolicy, aggregation, inputs[{label,expression,typeRef}],
    outputs[{label,name,typeRef,allowedValues}], rules[{inputs[],outputs[],description}],
    requiredDecisions[{id,name}], knowledgeSource{name,description}, inputData(bool)."""
    prof = PROFILES[target]
    ir, _ = adapt_ir(ir, target)
    c7 = target == 'camunda7'
    feel = ' expressionLanguage="feel"' if c7 else ''          # Camunda 7 defaults output entries to JUEL
    ttl = ' camunda:historyTimeToLive="%s"' % history_ttl if c7 and history_ttl not in (None, '') else ''
    ids = IdGen()
    d = ir['decision']
    dec_id = ids(d['id'])
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<definitions xmlns="%s" xmlns:dmndi="%s" xmlns:dc="%s" xmlns:di="%s" xmlns:modeler="%s"%s id="%s" name="%s" '
         'namespace="http://camunda.org/schema/1.0/dmn" modeler:executionPlatform="%s" modeler:executionPlatformVersion="%s">'
         % (DMN_NS, DMNDI_NS, DC_NS, DI_NS, MODELER_NS, ' xmlns:camunda="%s"' % CAMUNDA_NS if c7 else '',
            ids('Definitions_' + dec_id), _x(d['name']), prof['platform'], platform_version or prof['platform_version'])]
    hp = ir.get('hitPolicy', 'FIRST')
    agg = ir.get('aggregation')
    inputs_data, edges = [], []
    L.append('  <decision id="%s" name="%s"%s>' % (dec_id, _x(d['name']), ttl))
    if d.get('description'):
        L.append('    <description>%s</description>' % _x(d['description']))
    if ir.get('inputData', True):
        for inp in ir['inputs']:
            var = inp['expression']
            if re.fullmatch(r'[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)*', var or '') and var not in [i[1] for i in inputs_data]:
                inputs_data.append((ids('InputData_' + var), var, inp.get('typeRef')))
        for iid, var, _t in inputs_data:
            rid = ids('InformationRequirement_' + iid)
            L.append('    <informationRequirement id="%s"><requiredInput href="#%s"/></informationRequirement>' % (rid, iid))
            edges.append((rid, iid))
    req_dec = []
    for rd in ir.get('requiredDecisions', []):
        rid_dec = ids(rd['id'])
        req_dec.append((rid_dec, rd['name']))
        rid = ids('InformationRequirement_' + rid_dec)
        L.append('    <informationRequirement id="%s"><requiredDecision href="#%s"/></informationRequirement>' % (rid, rid_dec))
        edges.append((rid, rid_dec))
    ks = ir.get('knowledgeSource')
    ks_id = None
    if ks:
        ks_id = ids('KnowledgeSource_' + dec_id)
        rid = ids('AuthorityRequirement_' + dec_id)
        L.append('    <authorityRequirement id="%s"><requiredAuthority href="#%s"/></authorityRequirement>' % (rid, ks_id))
        edges.append((rid, ks_id))
    dt_attr = ' hitPolicy="%s"' % hp
    if hp == 'COLLECT' and agg:
        dt_attr += ' aggregation="%s"' % agg
    L.append('    <decisionTable id="%s"%s>' % (ids('DecisionTable_' + dec_id), dt_attr))
    for inp in ir['inputs']:
        iid = ids('Input_' + inp['label'])
        t = ' typeRef="%s"' % inp['typeRef'] if inp.get('typeRef') else ''
        L.append('      <input id="%s" label="%s">' % (iid, _x(inp['label'])))
        L.append('        <inputExpression id="%s"%s><text>%s</text></inputExpression>' % (ids('InputExpression_' + iid), t, _x(inp['expression'])))
        L.append('      </input>')
    for out in ir['outputs']:
        oid = ids('Output_' + out['name'])
        t = ' typeRef="%s"' % out['typeRef'] if out.get('typeRef') else ''
        av = out.get('allowedValues')
        if av:
            L.append('      <output id="%s" label="%s" name="%s"%s>' % (oid, _x(out['label']), _x(out['name']), t))
            L.append('        <outputValues id="%s"><text>%s</text></outputValues>' % (ids('OutputValues_' + oid), _x(', '.join(av))))
            L.append('      </output>')
        else:
            L.append('      <output id="%s" label="%s" name="%s"%s/>' % (oid, _x(out['label']), _x(out['name']), t))
    for n, rule in enumerate(ir['rules'], 1):
        rid = ids('Rule_%d' % n)
        L.append('      <rule id="%s">' % rid)
        if rule.get('description'):
            L.append('        <description>%s</description>' % _x(rule['description']))
        for k, e in enumerate(rule['inputs']):
            text = '' if e in ('-', '') else e
            L.append('        <inputEntry id="%s"><text>%s</text></inputEntry>' % (ids('%s_in%d' % (rid, k + 1)), _x(text)))
        for k, e in enumerate(rule['outputs']):
            L.append('        <outputEntry id="%s"%s><text>%s</text></outputEntry>' % (ids('%s_out%d' % (rid, k + 1)), feel, _x(e)))
        L.append('      </rule>')
    L.append('    </decisionTable>')
    L.append('  </decision>')
    for rid_dec, name in req_dec:
        L.append('  <decision id="%s" name="%s"%s>' % (rid_dec, _x(name), ttl))
        L.append('    <description>PLACEHOLDER: Pega rule called via "Call"; replace with its converted decision.</description>')
        L.append('    <variable id="%s" name="%s"/>' % (ids('Variable_' + rid_dec), _x(rid_dec)))
        L.append('    <literalExpression id="%s"%s><text>null</text></literalExpression>' % (ids('LiteralExpression_' + rid_dec), feel))
        L.append('  </decision>')
    for iid, var, t in inputs_data:
        tt = ' typeRef="%s"' % t if t else ''
        L.append('  <inputData id="%s" name="%s"><variable id="%s" name="%s"%s/></inputData>' % (iid, _x(var), ids('Variable_' + iid), _x(var), tt))
    if ks:
        L.append('  <knowledgeSource id="%s" name="%s">' % (ks_id, _x(ks['name'])))
        if ks.get('description'):
            L.append('    <description>%s</description>' % _x(ks['description']))
        L.append('  </knowledgeSource>')
    # ---- DRD diagram
    pos = {dec_id: (400, 100, 180, 80)}
    for i, (rid_dec, _n) in enumerate(req_dec):
        pos[rid_dec] = (400 + 240 * (i + 1), 100, 180, 80)
    for i, (iid, _v, _t) in enumerate(inputs_data):
        pos[iid] = (160 + 220 * i, 320, 160, 45)
    if ks_id:
        pos[ks_id] = (130, 90, 140, 63)
    L.append('  <dmndi:DMNDI>')
    L.append('    <dmndi:DMNDiagram id="%s">' % ids('DMNDiagram_' + dec_id))
    for el, (x, y, w, h) in pos.items():
        L.append('      <dmndi:DMNShape id="%s" dmnElementRef="%s"><dc:Bounds height="%d" width="%d" x="%d" y="%d"/></dmndi:DMNShape>'
                 % (ids('DMNShape_' + el), el, h, w, x, y))
    dx, dy, dw, dh = pos[dec_id]
    for rid, src in edges:
        sx, sy, sw, sh = pos[src]
        if sy > dy:      # below the decision
            a, b = (sx + sw // 2, sy), (dx + dw // 2, dy + dh)
        elif sx < dx:    # left of the decision
            a, b = (sx + sw, sy + sh // 2), (dx, dy + dh // 2)
        else:            # right of the decision
            a, b = (sx, sy + sh // 2), (dx + dw, dy + dh // 2)
        L.append('      <dmndi:DMNEdge id="%s" dmnElementRef="%s"><di:waypoint x="%d" y="%d"/><di:waypoint x="%d" y="%d"/></dmndi:DMNEdge>'
                 % (ids('DMNEdge_' + rid), rid, a[0], a[1], b[0], b[1]))
    L.append('    </dmndi:DMNDiagram>')
    L.append('  </dmndi:DMNDI>')
    L.append('</definitions>')
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(L) + '\n')


def write_dmn_multi(decisions, path, target='camunda8', history_ttl=None, platform_version=None,
                    input_data=(), knowledge_source=None):
    """Write a DRD with several linked decisions. Returns the list of target notes.
    decisions: [{id, name, description, requires: [decision ids], inputData: [names],
                 kind: 'table', hitPolicy, aggregation, inputs[{label,expression,typeRef}],
                        outputs[{label,name,typeRef}], rules[{inputs,outputs,description}]
              or kind: 'literal', expression, typeRef}]
    input_data: [{name, typeRef}]   knowledge_source: {name, description} (linked to the last decision)"""
    prof = PROFILES[target]
    c7 = target == 'camunda7'
    feel = ' expressionLanguage="feel"' if c7 else ''
    ttl = ' camunda:historyTimeToLive="%s"' % history_ttl if c7 and history_ttl not in (None, '') else ''
    notes = []
    work = []
    for d in decisions:
        d = copy.deepcopy(d)
        if d['kind'] == 'table':
            ir, n = adapt_ir({'inputs': d['inputs'], 'outputs': d['outputs'], 'rules': d['rules'], 'requiredDecisions': []}, target)
            d.update(inputs=ir['inputs'], outputs=ir['outputs'], rules=ir['rules'])
            notes += [x for x in n if x not in notes]
        elif c7:
            d['typeRef'] = _c7_input_type(d.get('typeRef'))
        work.append(d)
    ids = IdGen()
    dec_ids = {d['id']: ids(d['id']) for d in work}
    in_ids = {i['name']: ids('InputData_' + i['name']) for i in input_data}
    ks_id = ids('KnowledgeSource_' + work[-1]['id']) if knowledge_source else None
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<definitions xmlns="%s" xmlns:dmndi="%s" xmlns:dc="%s" xmlns:di="%s" xmlns:modeler="%s"%s id="%s" name="%s" '
         'namespace="http://camunda.org/schema/1.0/dmn" modeler:executionPlatform="%s" modeler:executionPlatformVersion="%s">'
         % (DMN_NS, DMNDI_NS, DC_NS, DI_NS, MODELER_NS, ' xmlns:camunda="%s"' % CAMUNDA_NS if c7 else '',
            ids('Definitions_' + work[-1]['id']), _x(work[-1]['name']), prof['platform'], platform_version or prof['platform_version'])]
    edges = []
    for d in work:
        did = dec_ids[d['id']]
        L.append('  <decision id="%s" name="%s"%s>' % (did, _x(d['name']), ttl))
        if d.get('description'):
            L.append('    <description>%s</description>' % _x(d['description']))
        if d['kind'] == 'literal':
            L.append('    <variable id="%s" name="%s"%s/>' % (ids('Variable_' + did), _x(did),
                                                              ' typeRef="%s"' % d['typeRef'] if d.get('typeRef') else ''))
        for nm in d.get('inputData', []):
            rid = ids('InformationRequirement_%s_%s' % (did, nm))
            L.append('    <informationRequirement id="%s"><requiredInput href="#%s"/></informationRequirement>' % (rid, in_ids[nm]))
            edges.append((rid, in_ids[nm], did))
        for rq in d.get('requires', []):
            rid = ids('InformationRequirement_%s_%s' % (did, rq))
            L.append('    <informationRequirement id="%s"><requiredDecision href="#%s"/></informationRequirement>' % (rid, dec_ids[rq]))
            edges.append((rid, dec_ids[rq], did))
        if ks_id and d is work[-1]:
            rid = ids('AuthorityRequirement_' + did)
            L.append('    <authorityRequirement id="%s"><requiredAuthority href="#%s"/></authorityRequirement>' % (rid, ks_id))
            edges.append((rid, ks_id, did))
        if d['kind'] == 'literal':
            L.append('    <literalExpression id="%s"%s><text>%s</text></literalExpression>'
                     % (ids('LiteralExpression_' + did), feel, _x(d['expression'])))
        else:
            attr = ' hitPolicy="%s"' % d['hitPolicy']
            if d['hitPolicy'] == 'COLLECT' and d.get('aggregation'):
                attr += ' aggregation="%s"' % d['aggregation']
            L.append('    <decisionTable id="%s"%s>' % (ids('DecisionTable_' + did), attr))
            for inp in d['inputs']:
                iid = ids('Input_%s_%s' % (did, inp['label']))
                t = ' typeRef="%s"' % inp['typeRef'] if inp.get('typeRef') else ''
                L.append('      <input id="%s" label="%s">' % (iid, _x(inp['label'])))
                L.append('        <inputExpression id="%s"%s><text>%s</text></inputExpression>' % (ids('InputExpression_' + iid), t, _x(inp['expression'])))
                L.append('      </input>')
            for out in d['outputs']:
                oid = ids('Output_%s_%s' % (did, out['name']))
                t = ' typeRef="%s"' % out['typeRef'] if out.get('typeRef') else ''
                L.append('      <output id="%s" label="%s" name="%s"%s/>' % (oid, _x(out['label']), _x(out['name']), t))
            for n, rule in enumerate(d['rules'], 1):
                rid = ids('%s_Rule_%d' % (did, n))
                L.append('      <rule id="%s">' % rid)
                if rule.get('description'):
                    L.append('        <description>%s</description>' % _x(rule['description']))
                for k, e in enumerate(rule['inputs']):
                    L.append('        <inputEntry id="%s"><text>%s</text></inputEntry>' % (ids('%s_in%d' % (rid, k + 1)), _x('' if e in ('-', '') else e)))
                for k, e in enumerate(rule['outputs']):
                    L.append('        <outputEntry id="%s"%s><text>%s</text></outputEntry>' % (ids('%s_out%d' % (rid, k + 1)), feel, _x(e)))
                L.append('      </rule>')
            L.append('    </decisionTable>')
        L.append('  </decision>')
    for i in input_data:
        iid = in_ids[i['name']]
        t = ' typeRef="%s"' % i['typeRef'] if i.get('typeRef') and (not c7 or i['typeRef'] in prof['type_refs']) else ''
        L.append('  <inputData id="%s" name="%s"><variable id="%s" name="%s"%s/></inputData>'
                 % (iid, _x(i['name']), ids('Variable_' + iid), _x(i['name']), t))
    if knowledge_source:
        L.append('  <knowledgeSource id="%s" name="%s">' % (ks_id, _x(knowledge_source['name'])))
        if knowledge_source.get('description'):
            L.append('    <description>%s</description>' % _x(knowledge_source['description']))
        L.append('  </knowledgeSource>')
    # ---- DRD layout: decisions in columns by dependency depth, input data below, knowledge source left
    level = {}

    def depth(did):
        if did not in level:
            d = next(x for x in work if x['id'] == did)
            level[did] = 0 if not d.get('requires') else 1 + max(depth(r) for r in d['requires'])
        return level[did]
    cols = {}
    for d in work:
        cols.setdefault(depth(d['id']), []).append(d['id'])
    pos = {}
    for lv, members in cols.items():
        for r, did in enumerate(members):
            pos[dec_ids[did]] = (260 + 280 * lv, 60 + 130 * r, 180, 80)
    base_y = 60 + 130 * max(len(m) for m in cols.values()) + 60
    for k, i in enumerate(input_data):
        pos[in_ids[i['name']]] = (260 + 200 * k, base_y, 160, 45)
    if ks_id:
        pos[ks_id] = (40, 60, 140, 63)
    L.append('  <dmndi:DMNDI>')
    L.append('    <dmndi:DMNDiagram id="%s">' % ids('DMNDiagram_' + work[-1]['id']))
    for el, (x, y, w, h) in pos.items():
        L.append('      <dmndi:DMNShape id="%s" dmnElementRef="%s"><dc:Bounds height="%d" width="%d" x="%d" y="%d"/></dmndi:DMNShape>'
                 % (ids('DMNShape_' + el), el, h, w, x, y))
    for rid, src, dst in edges:
        sx, sy, sw, sh = pos[src]
        dx, dy, dw, dh = pos[dst]
        if sy > dy + dh:
            a, b = (sx + sw // 2, sy), (dx + dw // 2, dy + dh)
        elif sx + sw <= dx:
            a, b = (sx + sw, sy + sh // 2), (dx, dy + dh // 2)
        else:
            a, b = (sx + sw // 2, sy + sh), (dx + dw // 2, dy)
        L.append('      <dmndi:DMNEdge id="%s" dmnElementRef="%s"><di:waypoint x="%d" y="%d"/><di:waypoint x="%d" y="%d"/></dmndi:DMNEdge>'
                 % (ids('DMNEdge_' + rid), rid, a[0], a[1], b[0], b[1]))
    L.append('    </dmndi:DMNDiagram>')
    L.append('  </dmndi:DMNDI>')
    L.append('</definitions>')
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(L) + '\n')
    return notes


# --------------------------------------------------------------------------- validation
def detect_target(path):
    """camunda7 / camunda8 from modeler:executionPlatform, default camunda8."""
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError:
        return 'camunda8'
    plat = root.get('{%s}executionPlatform' % MODELER_NS, '')
    return 'camunda7' if plat == 'Camunda Platform' else 'camunda8'


def validate_dmn(path, target=None, require_ttl=True):
    """Structural checks. target None = detect from the file. For camunda7, require_ttl demands
    camunda:historyTimeToLive on every decision (mandatory for new deployments since 7.20)."""
    problems = []
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as e:
        return ['not well-formed XML: %s' % e]
    q = lambda t: '{%s}%s' % (DMN_NS, t)
    if root.tag != q('definitions'):
        return ['root is %s, expected DMN 1.3 definitions (%s)' % (root.tag, DMN_NS)]
    target = target or detect_target(path)
    prof = PROFILES[target]
    all_ids = {}
    for el in root.iter():
        i = el.get('id')
        if i is not None:
            if i in all_ids:
                problems.append('duplicate id %r' % i)
            all_ids[i] = el
    for el in root.iter():
        h = el.get('href')
        if h is not None and h.lstrip('#') not in all_ids:
            problems.append('href %r does not resolve' % h)
    for tag in ('inputExpression', 'output'):
        for el in root.iter(q(tag)):
            t = el.get('typeRef')
            if t and t not in prof['type_refs']:
                problems.append('%s %s: typeRef %r is not valid for %s (use %s)'
                                % (tag, el.get('id'), t, prof['label'], ', '.join(prof['type_refs'])))
    if target == 'camunda7':
        for oe in root.iter(q('outputEntry')):
            txt = oe.find(q('text'))
            if txt is not None and (txt.text or '').strip() and oe.get('expressionLanguage') != 'feel':
                problems.append('outputEntry %s: Camunda 7 evaluates output entries as JUEL unless expressionLanguage="feel"' % oe.get('id'))
        if require_ttl:
            for dec in root.iter(q('decision')):
                if dec.get('{%s}historyTimeToLive' % CAMUNDA_NS) is None:
                    problems.append('decision %s: missing camunda:historyTimeToLive (mandatory for new deployments since 7.20 '
                                    'unless the engine sets enforceHistoryTimeToLive=false)' % dec.get('id'))
    for dec in root.iter(q('decision')):
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', dec.get('id', '')):
            problems.append('decision id %r: only letters, digits and _ are allowed' % dec.get('id'))
        for dt in dec.iter(q('decisionTable')):
            hp = dt.get('hitPolicy', 'UNIQUE')
            if hp not in prof['hit_policies']:
                problems.append('decision %s: hit policy %r is not supported by %s' % (dec.get('id'), hp, prof['label']))
            agg = dt.get('aggregation')
            outs = dt.findall(q('output'))
            ins = dt.findall(q('input'))
            if agg:
                if hp != 'COLLECT':
                    problems.append('decision %s: aggregation needs hitPolicy COLLECT' % dec.get('id'))
                if agg not in AGGREGATIONS:
                    problems.append('decision %s: unknown aggregation %r' % (dec.get('id'), agg))
                if len(outs) != 1:
                    problems.append('decision %s: an aggregation allows exactly one output' % dec.get('id'))
            if not outs:
                problems.append('decision %s: decision table has no output' % dec.get('id'))
            names = [o.get('name') for o in outs]
            if len(outs) > 1:
                for n in names:
                    if not n or not re.fullmatch(r'[A-Za-z0-9_]+', n):
                        problems.append('decision %s: output name %r must be alphanumeric/_' % (dec.get('id'), n))
                if len(set(names)) != len(names):
                    problems.append('decision %s: output names are not unique' % dec.get('id'))
            for r in dt.findall(q('rule')):
                ni, no = len(r.findall(q('inputEntry'))), len(r.findall(q('outputEntry')))
                if ni != len(ins) or no != len(outs):
                    problems.append('rule %s: %d input / %d output entries, table has %d / %d'
                                    % (r.get('id'), ni, no, len(ins), len(outs)))
    return problems


# --------------------------------------------------------------------------- inspect
DECISION_KEYS = ('pxObjClass', 'pyRuleName', 'pyClassName', 'pyRuleSet', 'pyRuleSetVersion', 'pyDescription',
                 'pyUsage', 'pyColumns', 'pyPropertyColumns', 'pyResults', 'pyDefaultResult', 'pyDefaultResultPropSet',
                 'pyDefaultAction', 'pyAllowedValues', 'pyAllowedResultsProperty', 'pyInitialPropSet',
                 'pyDelegatedRestrictions', 'pyLogic', 'pyDefaultReturn', 'pyDefaultReturnPropSet',
                 'pyDefaultProperty', 'pyInputType', 'pyInputLabel', 'pyDefaultFunction', 'pyParameters')
NOISE = ('pyFunctionData', 'pyUIParameters', 'pyColumnRestrictions', 'pyExpressionGadget')


def _strip(v, depth=0):
    if isinstance(v, dict):
        return {k: _strip(x, depth + 1) for k, x in v.items() if k not in NOISE and not blank_deep(x)}
    if isinstance(v, list):
        return [_strip(x, depth + 1) for x in v]
    return v


def blank_deep(v):
    if isinstance(v, dict):
        return all(blank_deep(x) for x in v.values())
    if isinstance(v, list):
        return all(blank_deep(x) for x in v)
    return blank(v)


def inspect(path):
    rule = load_rule(path)
    return {k: _strip(rule[k]) for k in DECISION_KEYS if k in rule and not blank_deep(rule[k])}


def main(argv):
    ttl_check, target = True, None
    argv = list(argv)
    if '--no-ttl-check' in argv:
        argv.remove('--no-ttl-check')
        ttl_check = False
    if '--target' in argv:
        k = argv.index('--target')
        target = argv[k + 1] if k + 1 < len(argv) else None
        del argv[k:k + 2]
        if target not in PROFILES:
            print('--target must be camunda7 or camunda8', file=sys.stderr)
            return 1
    if len(argv) != 3 or argv[1] not in ('inspect', 'validate'):
        print(__doc__.strip(), file=sys.stderr)
        return 1
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if argv[1] == 'inspect':
        try:
            print(json.dumps(inspect(argv[2]), indent=1, ensure_ascii=False))
        except ConversionError as e:
            print('error: %s' % e, file=sys.stderr)
            return 1
        return 0
    target = target or detect_target(argv[2])
    probs = validate_dmn(argv[2], target, ttl_check)
    print(json.dumps({'file': argv[2], 'target': target, 'valid': not probs, 'problems': probs}, indent=1))
    return 1 if probs else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
