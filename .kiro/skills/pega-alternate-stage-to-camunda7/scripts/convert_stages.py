#!/usr/bin/env python3
"""
Convert the STAGES of a Pega case type (Rule-Obj-CaseType) - the primary stages (pyStages) and the ALTERNATE stages
(pyAlternateStages) - into one Camunda BPMN case process, pinned to Camunda 7.24 and Camunda 8.9.

Camunda has no stages. The script writes:
  * every stage as an embedded subprocess named after the stage (the stage indicator in Cockpit / Operate): the entry status,
    one call activity per stage process (a Pega flow), the resolution status;
  * a "change stage" step of a flow (Utility shape pxChangeToSpecifiedStage, goto) as an ERROR end event in the flow's process
    (report: flowFragments) and an interrupting ERROR boundary event on the stage that runs the flow, leading to the target stage.
    The boundary cancels everything the stage was running, like a Pega stage change withdraws the work of the stage it leaves.
  * Pattern A (the case type of the real export): every change goes to a terminal alternate stage -> the boundary leads straight to it.
    Pattern B (a dispatcher loop): a change goes to a stage that is not a terminal alternate stage, or an alternate stage is not terminal.
  * an alternate stage that no flow enters is reported, not wired (--wire-message adds an interrupting message event subprocess).

Everything is read from named fields of the rule; a setting never seen in a real export stops with exit 1 (nothing is guessed).
The same input always gives the same files.

Usage
  python convert_stages.py CASETYPE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER [options]
  python convert_stages.py --summary EXTRACTED_FOLDER        # every case type of an export: stages, entries, pattern, exit code

Options
  -o, --output DIR          output folder (required unless --summary)
  --export-dir DIR          folder written by extract_pega_rap.py (required: the flows of the stages, the SLA rules, the activities)
  --report FILE             also write the JSON report to FILE
  --ack LIST                acknowledged review groups, comma separated: behaviour, entry, cleanup, children, status, stage-options,
                            reentry, reopen, flows (or all)
  --wire-message            wire an alternate stage that no flow enters as an interrupting message event subprocess
  --correlation-key EXPR    Camunda 8.9 only: correlation key of that message (default =caseId)
  --history-ttl DAYS        Camunda 7.24 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion (default 7.24.0 / 8.9.0)
  --allow-review            write the files even if some items need manual review
  --summary DIR             classify every case type in DIR/other/Rule-Obj-CaseType

Exit codes
  0  converted, nothing to review
  2  needs manual review (files written only with --allow-review)
  3  nothing to convert (the case type has no stages)
  1  error (a setting never seen in a real export, a dangling stage, a stage change that cannot be wired, invalid output)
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
from pega_dmn_common import STRING_LIT_RE, ConversionError, as_list, load_rule, make_id, translate_expression  # noqa: E402

# The ONLY difference between the Camunda 7.24 and Camunda 8.9 copies of this script is this line.
TARGET = 'camunda7'
VERSIONS = {'camunda8': '8.9.0', 'camunda7': '7.24.0'}
PLATFORM = {'camunda8': 'Camunda Cloud', 'camunda7': 'Camunda Platform'}
BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL'
BPMNDI = '{http://www.omg.org/spec/BPMN/20100524/DI}'
ACK_GROUPS = ('behaviour', 'entry', 'cleanup', 'children', 'status', 'stage-options', 'reentry', 'reopen', 'flows')
CHANGE_IMPL = 'pxChangeToSpecifiedStage'
PREV_IMPL = 'pxChangeToPreviousStage'
PREV_CODE = 'PREVIOUS'
CONTEXT = '@Utilities.pxGetStepPageReference()'
STATUS_RE = re.compile(r"^[\w .,:;@#%&()/+\-]+$")
STAGE_ID_RE = re.compile(r'^[A-Za-z][A-Za-z0-9_]*$')
CHANGE_LIKE_RE = re.compile(r'change.*stage|stage.*change|goto.*stage', re.I)


def _q(s):
    return quoteattr(str(s))


def text(v):
    return (v or '').strip() if isinstance(v, str) or v is None else ''


def is_true(v):
    return text(v).lower() == 'true'


def to_juel(expr):
    """Pega expression -> JUEL: property references become execution.getVariable('P'); string literals are kept."""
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


def iso_duration(days, hours, minutes, seconds):
    d, h, m, s = (int(x or 0) for x in (days, hours, minutes, seconds))
    if not (d or h or m or s):
        return None
    date = 'P%dD' % d if d else 'P'
    time = ('%dH' % h if h else '') + ('%dM' % m if m else '') + ('%dS' % s if s else '')
    return date + ('T' + time if time else '')


def status_value(v, where):
    v = text(v)
    if v and not STATUS_RE.match(v):
        raise ConversionError('%s: the status %r contains characters that are not written into an expression (allowed: letters, digits, space and . , : ; @ # %% & ( ) / + -)' % (where, v))
    return v


# --------------------------------------------------------------------------- export lookups
class Export:
    """The flows, SLA rules and activities of an export folder (read once)."""

    def __init__(self, folder):
        self.folder = folder
        self.flows = {}
        for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-Flow', '*.xml'))):
            try:
                r = load_rule(path)
            except ConversionError:
                continue
            if text(r.get('pxObjClass')).lower() == 'rule-obj-flow' and text(r.get('pyRuleName')):
                self.flows.setdefault(text(r['pyRuleName']).lower(), []).append(r)
        self._sla = {}
        for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-ServiceLevel', '*.xml'))):
            try:
                r = load_rule(path)
            except ConversionError:
                continue
            self._sla.setdefault(text(r.get('pyRuleName')).lower(), r)
        self.activities = []
        for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-Activity', '*.xml'))):
            try:
                with open(path, encoding='utf-8-sig', errors='replace') as f:
                    raw = f.read()
            except OSError:
                continue
            if re.search(r'ChangeStage|ChangeToSpecifiedStage|pxChangeTo', raw):
                try:
                    self.activities.append(text(load_rule(path).get('pyRuleName')) or os.path.basename(path))
                except ConversionError:
                    self.activities.append(os.path.basename(path))

    def flow(self, name, klass):
        rules = self.flows.get(name.lower()) or []
        for r in rules:
            if text(r.get('pyClassName')) == klass:
                return r
        return rules[0] if rules else None

    def sla(self, name):
        return self._sla.get(name.lower())


def find_key_values(v, key, out):
    if isinstance(v, dict):
        for k, x in v.items():
            if k == key and isinstance(x, str) and x.strip():
                out.append(x.strip())
            find_key_values(x, key, out)
    elif isinstance(v, list):
        for x in v:
            find_key_values(x, key, out)
    return out


def shapes_of(rule):
    m = rule.get('pyModelProcess')
    if isinstance(m, dict) and isinstance(m.get('pyShapes'), dict):
        return {k: v for k, v in m['pyShapes'].items() if isinstance(v, dict)}
    return {}


def connectors_of(rule):
    m = rule.get('pyModelProcess')
    if isinstance(m, dict) and isinstance(m.get('pyConnectors'), dict):
        return [c for c in m['pyConnectors'].values() if isinstance(c, dict)]
    return []


# --------------------------------------------------------------------------- when rules
COMPARATORS = ('EQUALS', 'DOES NOT EQUAL')


def find_when(export, name, klass):
    hits = []
    for path in sorted(glob.glob(os.path.join(export.folder, 'other', 'Rule-Obj-When', '*.xml'))):
        try:
            r = load_rule(path)
        except ConversionError:
            continue
        if text(r.get('pyRuleName')).lower() == name.lower():
            hits.append((text(r.get('pyClassName')) == klass, path, r))
    hits.sort(key=lambda h: (h[0], h[1]))
    return hits[-1][2] if hits else None


def feel_cmp(var, op, lit, ignore_case):
    neg = op == 'DOES NOT EQUAL'
    if lit == '':
        return '(%s != null and %s != "")' % (var, var) if neg else '(%s = null or %s = "")' % (var, var)
    if ignore_case:
        return 'lower case(%s) %s "%s"' % (var, '!=' if neg else '=', lit.lower())
    return '%s %s "%s"' % (var, '!=' if neg else '=', lit)


def juel_cmp(var, op, lit, ignore_case):
    neg = op == 'DOES NOT EQUAL'
    g = "execution.getVariable('%s')" % var
    if lit == '':
        return ('not empty %s' % g) if neg else ('empty %s' % g)
    if ignore_case:
        if neg:
            return "(empty %s or %s.toLowerCase() != '%s')" % (g, g, lit.lower())
        return "(not empty %s and %s.toLowerCase() == '%s')" % (g, g, lit.lower())
    return "%s %s '%s'" % (g, '!=' if neg else '==', lit)


def read_when(name, export, klass, where):
    """A when rule of simple rows (property EQUALS / DOES NOT EQUAL a string constant, joined by one logical operator) -> {'feel', 'juel', 'text'}."""
    w = find_when(export, name, klass)
    if w is None:
        return None
    rows = [r for r in as_list(w.get('pyUserFriendlyWhenRows')) if isinstance(r, dict)]
    if not rows or text(w.get('pySimpleCondition')).lower() == 'false':
        raise ConversionError('%s: the when rule %s has no simple condition rows: only the simple layout has been seen in a real export' % (where, name))
    ops = {text(r.get('pyLogicalOperator')).upper() for r in rows[1:]}
    if len(rows) > 1 and (len(ops) != 1 or not ops <= {'AND', 'OR'}):
        raise ConversionError('%s: the when rule %s mixes logical operators %s: only one of AND / OR has been seen' % (where, name, sorted(ops)))
    group = text(w.get('pyGroupConditionsBy')).upper()
    if len(rows) > 1 and group not in ('GROUP' + sorted(ops)[0], ''):
        raise ConversionError('%s: the when rule %s groups its conditions by %r but joins them with %s' % (where, name, group, sorted(ops)[0]))
    feel, juel, txt = [], [], []
    for r in rows:
        comp = text(r.get('pyComparator')).upper()
        prop = text(r.get('pyActualValue')).lstrip('.')
        lit = text(r.get('pyExpectedValue'))
        if comp not in COMPARATORS:
            raise ConversionError('%s: the when rule %s uses the comparator %r: only %s have been seen' % (where, name, text(r.get('pyComparator')), ' and '.join(COMPARATORS)))
        if not re.fullmatch(r'[A-Za-z_]\w*', prop):
            raise ConversionError('%s: the when rule %s tests %r: only a plain top-level property has been seen' % (where, name, prop))
        if not (len(lit) >= 2 and lit[0] == '"' and lit[-1] == '"' and '"' not in lit[1:-1] and '\\' not in lit and "'" not in lit):
            raise ConversionError('%s: the when rule %s compares with %r: only a plain string constant has been seen' % (where, name, lit))
        ic = text(r.get('pyIgnoreCase')).lower() == 'true'
        feel.append(feel_cmp(prop, comp, lit[1:-1], ic))
        juel.append(juel_cmp(prop, comp, lit[1:-1], ic))
        txt.append('%s %s %s%s' % (prop, comp.lower(), lit, ' (ignore case)' if ic else ''))
    joiner = sorted(ops)[0].lower() if rows[1:] else 'and'
    return {'feel': (' %s ' % joiner).join(feel), 'juel': (' %s ' % ('&&' if joiner == 'and' else '||')).join(juel), 'text': (' %s ' % joiner).join(txt), 'rule': name}


# --------------------------------------------------------------------------- reading the flows
def read_flow(rule, export):
    """-> {'name', 'class', 'calls': [flow names], 'changes': [entry], 'approvals': n}. A change entry carries 'problems' if it cannot be converted."""
    name = text(rule.get('pyRuleName'))
    shapes = shapes_of(rule)
    conns = connectors_of(rule)
    by_id = {sid: text(s.get('pyMOName')) or sid for sid, s in shapes.items()}
    changes, calls, approvals = [], [], 0
    for sid, s in shapes.items():
        cls = text(s.get('pxObjClass'))
        impl = text(s.get('pyImplementation'))
        if cls.startswith('Data-MO-Activity-SubProcess') and impl == 'pxApproval':
            approvals += 1
        for v in find_key_values(s, 'pyImplementation', []) + find_key_values(s, 'pyFlowName', []):
            if v.lower() in export.flows and v.lower() != name.lower() and v not in calls:
                calls.append(v)
        if not cls.startswith('Data-MO-Activity'):
            continue
        if not (impl == CHANGE_IMPL or CHANGE_LIKE_RE.search(impl) or CHANGE_LIKE_RE.search(text(s.get('pyUseCaseName')))):
            continue
        holder = s.get('pzRuleParamsHolder') if isinstance(s.get('pzRuleParamsHolder'), dict) else {}
        call = s.get('pyCallParams') if isinstance(s.get('pyCallParams'), dict) else {}
        goto, other = text(holder.get('pyGotoStage')), text(holder.get('pyGotoStageOther'))
        option, ctx, tgt = text(holder.get('pyChangeStagesOption')), text(call.get('Context')), text(call.get('TargetStage'))
        problems = []
        if impl == PREV_IMPL:
            consider = text(holder.get('pyConsiderPreviousAlternateStage')) or text(call.get('ConsiderPreviousAlternateStage'))
            if consider.lower() != 'false':
                problems.append('the step %r has ConsiderPreviousAlternateStage %r: only false has been seen in a real export' % (by_id[sid], consider))
            for k in ('CleanUpProcesses', 'NewStageLabel', 'NewStage'):
                if text(call.get(k)):
                    problems.append('the step %r sets the parameter %s: not seen in a real export' % (by_id[sid], k))
            if ctx != CONTEXT:
                problems.append('the step %r changes the stage of %r instead of the step page (%s): not seen in a real export' % (by_id[sid], ctx, CONTEXT))
            goto = PREV_CODE
        elif impl != CHANGE_IMPL:
            problems.append('the step %r uses %r: only %s and %s have been seen in a real export' % (by_id[sid], impl, CHANGE_IMPL, PREV_IMPL))
        else:
            if option != 'goto':
                problems.append('the step %r has pyChangeStagesOption %r: only goto has been seen in a real export' % (by_id[sid], option))
            if not goto or goto != other:
                problems.append('the step %r has pyGotoStage %r and pyGotoStageOther %r: they must name the same stage' % (by_id[sid], goto, other))
            if tgt and tgt != goto:
                problems.append('the step %r has the parameter TargetStage %r but pyGotoStage %r' % (by_id[sid], tgt, goto))
            if ctx != CONTEXT:
                problems.append('the step %r changes the stage of %r instead of the step page (%s): a change of another case has not been seen in a real export' % (by_id[sid], ctx, CONTEXT))
        incoming = []
        for c in conns:
            if text(c.get('pyTo')) == sid:
                frm = text(c.get('pyFrom'))
                incoming.append({'from': '%s (%s, %s)' % (by_id.get(frm, frm), frm, text(shapes.get(frm, {}).get('pyImplementation'))), 'when': text(c.get('pyExpression')) or text(c.get('pyMOName')), 'conditionType': text(c.get('pyConditionType'))})
        changes.append({'flow': name, 'shape': by_id[sid], 'shapeId': sid, 'target': goto, 'incoming': incoming, 'problems': problems})
    return {'name': name, 'class': text(rule.get('pyClassName')), 'calls': calls, 'changes': changes, 'approvals': approvals}


# --------------------------------------------------------------------------- reading the case type
def read_process(p, where, export, klass, notes):
    if text(p.get('pxObjClass')) != 'Embed-StageProcess':
        raise ConversionError('%s: a stage process of class %r: only Embed-StageProcess is known' % (where, text(p.get('pxObjClass'))))
    flow = text(p.get('pyFlowName'))
    if not flow:
        raise ConversionError('%s: a stage process without pyFlowName' % where)
    start = text(p.get('pyStartType'))
    if start not in ('PARALLEL', 'SEQUENTIAL'):
        raise ConversionError('%s: the process %s has pyStartType %r: only PARALLEL and SEQUENTIAL have been seen' % (where, flow, start))
    skip = text(p.get('pySkipOrAllowType')) or 'always'
    cond = None
    if skip == 'when':
        wname = text(p.get('pyStartWhen')) or text(p.get('pyWhenToSkip'))
        expr = text(p.get('pyExpressionToSkipOrAllow'))
        cond = read_when(wname, export, klass, '%s, process %s' % (where, flow)) if wname else None
        stored = None
        if expr:
            f, probs = translate_expression(expr)
            stored = {'feel': f, 'juel': to_juel(expr), 'text': expr, 'rule': '', 'problems': probs}
        if cond is None and stored is None:
            raise ConversionError('%s: the process %s runs only when %r, but the when rule is not in the export and the rule stores no expression: export the when rule' % (where, flow, wname))
        if cond is None:
            cond = stored
            notes.append('%s: the process %s uses the stored expression %s (the when rule %s is not in the export)' % (where, flow, expr, wname))
            notes.extend('%s: %s' % (where, pr) for pr in stored['problems'])
        elif stored and stored['feel'].replace(' ', '') != cond['feel'].replace(' ', ''):
            notes.append('%s: the process %s stores the expression %s, which differs from the when rule %s (%s): the when rule is used' % (where, flow, expr, wname, cond['text']))
    elif skip != 'always':
        raise ConversionError('%s: the process %s has pySkipOrAllowType %r: only always and when have been seen' % (where, flow, skip))
    params = p.get('pyCallParams')
    return {'flow': flow, 'label': text(p.get('pyLabel')) or flow, 'start': start, 'skipOrAllow': skip, 'when': text(p.get('pyStartWhen')), 'condition': cond,
            'stepSLA': text(p.get('pyStepSLA')), 'reentry': text(p.get('pyLaunchOnReentry')).lower() != 'false',
            'hasParams': isinstance(params, dict) and any(v not in (None, '') for v in params.values())}


def read_stage(page, kind, export, klass, notes):
    sid = text(page.get('pyStageID'))
    if not STAGE_ID_RE.match(sid):
        raise ConversionError('a %s stage has the stage ID %r (pyStageID must be a letter followed by letters, digits or underscores)' % (kind, sid))
    where = 'stage %s' % sid
    if text(page.get('pxObjClass')) != 'Embed-Stage':
        raise ConversionError('%s: pxObjClass %r, expected Embed-Stage' % (where, text(page.get('pxObjClass'))))
    name = text(page.get('pyStageName'))
    if not name:
        raise ConversionError('%s has no name (pyStageName)' % where)
    transition = text(page.get('pyStageTransition'))
    if transition not in ('automatic', 'resolution'):
        raise ConversionError('%s has pyStageTransition %r: only automatic and resolution have been seen in a real export' % (where, transition))
    terminal = is_true(page.get('pyIsTerminalStage'))
    if terminal != (transition == 'resolution'):
        raise ConversionError('%s: pyIsTerminalStage (%s) and pyStageTransition (%s) disagree' % (where, text(page.get('pyIsTerminalStage')), transition))
    if (text(page.get('pySkipOrAllowType')) or 'never') != 'never':
        raise ConversionError('%s has pySkipOrAllowType %r: only never has been seen on a stage' % (where, text(page.get('pySkipOrAllowType'))))
    sla_type = text(page.get('pySLAType')) or 'Never'
    if sla_type not in ('Never', 'Use existing'):
        raise ConversionError('%s has pySLAType %r: only Never and Use existing have been seen' % (where, sla_type))
    procs = [read_process(p, where, export, klass, notes) for p in as_list(page.get('pyProcesses')) if isinstance(p, dict)]
    st = {'id': sid, 'name': name, 'kind': kind, 'terminal': terminal, 'transition': transition, 'initialization': is_true(page.get('pyIsInitializationStage')),
          'entryStatus': status_value(page.get('pyStageEntryStatus'), where), 'workStatus': status_value(page.get('pyStageWorkStatus'), where),
          'childStatus': text(page.get('pyChildCaseStatus')), 'resolveChildren': is_true(page.get('pyResolveChildCases')),
          'cleanup': is_true(page.get('pyCleanupProcess')), 'processes': procs,
          'sla': {'type': sla_type, 'name': text(page.get('pyStageSLA'))},
          'localActions': bool(as_list(page.get('pyLocalActions'))), 'optionalProcesses': bool(as_list(page.get('pyOptionalProcesses'))),
          'requiredCategories': bool(as_list(page.get('pyRequiredCategories')))}
    if sla_type == 'Use existing' and st['sla']['name']:
        rule = export.sla(st['sla']['name'])
        if rule is not None:
            esc = rule.get('pyEscalations') if isinstance(rule.get('pyEscalations'), dict) else {}
            for k in ('Goal', 'Deadline'):
                e = esc.get(k)
                if isinstance(e, dict):
                    st['sla'][k.lower()] = iso_duration(e.get('pyDays'), e.get('pyHours'), e.get('pyMinutes'), e.get('pySeconds'))
        else:
            st['sla']['missing'] = True
    return st


def read_case_type(rule, export):
    if text(rule.get('pxObjClass')).lower() != 'rule-obj-casetype':
        raise ConversionError('pxObjClass is %r, expected Rule-Obj-CaseType' % text(rule.get('pxObjClass')))
    klass = text(rule.get('pyClassName'))
    if not klass:
        raise ConversionError('the case type has no class (pyClassName)')
    notes = []
    primary = [read_stage(p, 'primary', export, klass, notes) for p in as_list(rule.get('pyStages')) if isinstance(p, dict)]
    alternate = [read_stage(p, 'alternate', export, klass, notes) for p in as_list(rule.get('pyAlternateStages')) if isinstance(p, dict)]
    if alternate and not primary:
        raise ConversionError('the case type has alternate stages but no primary stage (pyStages)')
    ids = [s['id'] for s in primary + alternate]
    if any(i.upper() == PREV_CODE for i in ids):
        raise ConversionError('a stage has the ID %s, which this script reserves for the change to the previously visited stage: rename it' % PREV_CODE)
    dup = sorted({i for i in ids if ids.count(i) > 1})
    if dup:
        raise ConversionError('duplicate stage ID(s): %s' % ', '.join(dup))
    actions = [text(a.get('pyActionName')) for a in as_list(rule.get('pyCaseWideLocalActions')) if isinstance(a, dict)]
    return {'class': klass, 'short': klass.split('-')[-1], 'primary': primary, 'alternate': alternate, 'actions': actions, 'readNotes': notes,
            'key': text(rule.get('pzInsKey')) or klass}


def reach(flow_name, klass, export, memo, stack=()):
    """Every flow reachable from a flow (itself included): {flow name: read_flow result}."""
    key = flow_name.lower()
    if key in memo:
        return memo[key]
    rule = export.flow(flow_name, klass)
    out = {}
    if rule is not None:
        info = read_flow(rule, export)
        out[key] = info
        if key not in stack:
            for c in info['calls']:
                out.update(reach(c, klass, export, memo, stack + (key,)))
    memo[key] = out
    return out


# --------------------------------------------------------------------------- the BPMN model
class Node:
    def __init__(self, nid, kind, name, parent, **kw):
        self.id, self.kind, self.name, self.parent = nid, kind, name, parent
        self.attrs, self.ext, self.doc = kw.get('attrs', ''), kw.get('ext', ''), kw.get('doc', '')
        self.error = kw.get('error')
        self.host = kw.get('host')
        self.default = None
        self.nodes, self.flows = {}, []
        self.x = self.y = self.w = self.h = 0
        self.row = self.layer = None


class Model:
    def __init__(self, proc_id, name):
        self.root = Node(proc_id, 'process', name, None)
        self.errors = {}      # id -> code
        self.messages = {}    # id -> name
        self.count = 0

    def add(self, scope, nid, kind, name, **kw):
        if nid in self.all_ids():
            raise ConversionError('internal error: duplicate id %s' % nid)
        n = Node(nid, kind, name, scope, **kw)
        scope.nodes[nid] = n
        return n

    def all_ids(self):
        out = set()

        def walk(s):
            for n in s.nodes.values():
                out.add(n.id)
                walk(n)
        walk(self.root)
        for s in self.root.flows:
            out.add(s['id'])
        return out

    def flow(self, scope, src, dst, **kw):
        self.count += 1
        scope.flows.append(dict(id='Flow_%d' % self.count, src=src, dst=dst, **kw))

    def error(self, target):
        eid = 'Error_%s' % make_id(target)
        self.errors[eid] = target
        return eid


SIZE = {'start': (36, 36), 'end': (36, 36), 'enderror': (36, 36), 'boundary': (36, 36), 'gateway': (50, 50), 'parallel': (50, 50),
        'task': (110, 80), 'call': (110, 80)}
TAG = {'start': 'startEvent', 'end': 'endEvent', 'enderror': 'endEvent', 'boundary': 'boundaryEvent', 'gateway': 'exclusiveGateway',
       'parallel': 'parallelGateway', 'task': 'serviceTask', 'call': 'callActivity', 'sub': 'subProcess', 'eventsub': 'subProcess'}


def set_task(m, scope, nid, name, var, value, doc=''):
    if TARGET == 'camunda8':
        m.add(scope, nid, 'task', name, ext='<zeebe:script expression=%s resultVariable=%s />' % (_q('="%s"' % value), _q(var)), doc=doc)
    else:
        m.add(scope, nid, 'task', name, attrs=' camunda:expression=%s' % _q("${execution.setVariable('%s', '%s')}" % (var, value)), doc=doc)


def eq_cond(var, value):
    return '= %s = "%s"' % (var, value) if TARGET == 'camunda8' else "${%s == '%s'}" % (var, value)


def call_activity(m, scope, nid, name, process_id):
    if TARGET == 'camunda8':
        m.add(scope, nid, 'call', name, ext='<zeebe:calledElement processId=%s propagateAllChildVariables="true" />' % _q(process_id))
    else:
        m.add(scope, nid, 'call', name, attrs=' calledElement=%s camunda:calledElementBinding="latest"' % _q(process_id), ext='<camunda:in variables="all" /><camunda:out variables="all" />')


def flow_process_id(flow):
    return 'Flow_%s' % make_id(flow)


def build_stage_content(m, scope, st, targets_of, review, inline_status=False):
    """Fill a subprocess (or event subprocess) with the content of stage `st`: the stage processes (call activities). Returns the segments (first id, last id).
    The statuses are written by tasks of the PROCESS scope around a stage subprocess (the variables then live at the process instance); an event subprocess writes them inside."""
    sid = make_id(st['id'])
    segs = []
    if inline_status and st['entryStatus']:
        set_task(m, scope, 'Task_Entry_%s' % sid, 'Status %s' % st['entryStatus'], 'caseStatus', st['entryStatus'],
                 doc='Pega pyStageEntryStatus of the stage %s: the case status when the stage is entered.' % st['id'])
        segs.append(('Task_Entry_%s' % sid, 'Task_Entry_%s' % sid))
    # groups of processes: a SEQUENTIAL process starts a new group, a PARALLEL one joins the group of the previous process
    groups = []
    for p in st['processes']:
        if not groups or p['start'] == 'SEQUENTIAL':
            groups.append([])
        groups[-1].append(p)
    n = 0
    for gi, grp in enumerate(groups):
        branch = []
        for p in grp:
            n += 1
            pid = '%s_%d' % (sid, n)
            call_id = 'Run_%s' % pid
            call_activity(m, scope, call_id, p['label'], flow_process_id(p['flow']))
            scope.nodes[call_id].doc = 'Pega stage process %s (pyStartType %s%s).' % (p['flow'], p['start'], ', only when ' + p['when'] if p['when'] else '')
            for target in targets_of.get(p['flow'].lower(), []):
                bid = 'Relay_%s_%s' % (pid, make_id(target))
                eid = m.error(target)
                m.add(scope, bid, 'boundary', 'Change stage to %s' % target, host=call_id, error=eid)
                m.add(scope, bid + '_End', 'enderror', 'Change stage to %s' % target, error=eid)
                m.flow(scope, bid, bid + '_End')
            if p['skipOrAllow'] == 'when':
                gw, mg = 'Gateway_Allow_%s' % pid, 'Gateway_Merge_%s' % pid
                m.add(scope, gw, 'gateway', '%s?' % p['label'])
                m.add(scope, mg, 'gateway', '')
                m.flow(scope, gw, call_id, name='run', cond=('= ' + p['condition']['feel']) if TARGET == 'camunda8' else '${%s}' % p['condition']['juel'])
                m.flow(scope, gw, mg, name='skip', default=True)
                m.flow(scope, call_id, mg)
                branch.append((gw, mg))
            else:
                branch.append((call_id, call_id))
        if len(branch) == 1:
            segs.append(branch[0])
        else:
            sp, jn = 'Parallel_Split_%s_%d' % (sid, gi + 1), 'Parallel_Join_%s_%d' % (sid, gi + 1)
            m.add(scope, sp, 'parallel', 'start together')
            m.add(scope, jn, 'parallel', 'all done')
            for x, y in branch:
                m.flow(scope, sp, x)
                m.flow(scope, y, jn)
            segs.append((sp, jn))
    if inline_status and st['terminal'] and st['workStatus']:
        set_task(m, scope, 'Task_Resolve_%s' % sid, st['workStatus'], 'resolutionStatus', st['workStatus'],
                 doc='Pega pyStageWorkStatus of the terminal stage %s: the status when the stage resolves the case.' % st['id'])
        segs.append(('Task_Resolve_%s' % sid, 'Task_Resolve_%s' % sid))
    return segs


def link(m, scope, segs):
    for (a, ai), (b, bi) in zip(segs, segs[1:]):
        m.flow(scope, ai, b)


def stage_subprocess(m, parent, st, targets_of, review):
    """The stage subprocess and, in the process scope around it, the entry status task (before) and the resolution status task (after).
    Returns (subprocess node, id where the stage is entered, id where the stage is left)."""
    sid = make_id(st['id'])
    sub = m.add(parent, 'Stage_%s' % sid, 'sub', st['name'],
                doc='Pega %s stage %s (%s)%s.' % (st['kind'], st['id'], st['name'], ', terminal (resolution)' if st['terminal'] else ''))
    start, end = '%s_Start' % sub.id, '%s_End' % sub.id
    m.add(sub, start, 'start', 'Stage %s' % st['name'])
    m.add(sub, end, 'end', 'Stage done')
    segs = [(start, start)] + build_stage_content(m, sub, st, targets_of, review) + [(end, end)]
    link(m, sub, segs)
    enter, leave = sub.id, sub.id
    if st['entryStatus']:
        enter = 'Task_Entry_%s' % sid
        set_task(m, parent, enter, 'Status %s' % st['entryStatus'], 'caseStatus', st['entryStatus'],
                 doc='Pega pyStageEntryStatus of the stage %s: the case status when the stage is entered.' % st['id'])
        m.flow(parent, enter, sub.id)
    if st['terminal'] and st['workStatus']:
        leave = 'Task_Resolve_%s' % sid
        set_task(m, parent, leave, st['workStatus'], 'resolutionStatus', st['workStatus'],
                 doc='Pega pyStageWorkStatus of the terminal stage %s: the status when the stage resolves the case.' % st['id'])
        m.flow(parent, sub.id, leave)
    return sub, enter, leave


def build_case(case, plan, ttl, pv, wire_message, corr_key, review):
    """plan: {'pattern', 'stages' (the stages to write, ordered), 'targets_of' {stage id: {flow: [codes]}}, 'boundaries' {stage id: [(code, target stage)]}, 'message_stages': [stage]}"""
    m = Model('Case_%s' % make_id(case['short']), 'Case %s' % case['short'])
    root = m.root
    pattern = plan['pattern']
    stages = plan['stages']
    by_id = {s['id']: s for s in stages}
    subs, enter, leave = {}, {}, {}
    m.add(root, 'Start', 'start', 'Case created')
    if pattern == 'B':
        first = stages[0]['id']
        set_task(m, root, 'Task_Init', 'First stage %s' % first, 'currentStage', first, doc='The dispatcher starts at the first stage of pyStages.')
        m.add(root, 'Gateway_Dispatch', 'gateway', 'Which stage?')
        m.add(root, 'End_NoStage', 'end', 'No such stage')
        m.flow(root, 'Start', 'Task_Init')
        m.flow(root, 'Task_Init', 'Gateway_Dispatch')
    for st in stages:
        subs[st['id']], enter[st['id']], leave[st['id']] = stage_subprocess(m, root, st, plan['targets_of'].get(st['id'], {}), review)
    if pattern == 'A':
        prev = 'Start'
        for st in plan['primary']:
            m.flow(root, prev, enter[st['id']])
            prev = leave[st['id']]
            if st['terminal'] or st is plan['primary'][-1]:
                m.add(root, 'End_%s' % make_id(st['id']), 'end', st['workStatus'] or 'End of the life cycle')
                m.flow(root, prev, 'End_%s' % make_id(st['id']))
                break
        for st in stages:
            if st['kind'] == 'alternate':
                m.add(root, 'End_%s' % make_id(st['id']), 'end', st['workStatus'] or 'End of the life cycle')
                m.flow(root, leave[st['id']], 'End_%s' % make_id(st['id']))
    else:
        for st in stages:
            m.flow(root, 'Gateway_Dispatch', enter[st['id']], name=st['name'], cond=eq_cond('currentStage', st['id']))
        m.flow(root, 'Gateway_Dispatch', 'End_NoStage', name='default', default=True)
        for st in stages:
            sid = make_id(st['id'])
            if st['terminal']:
                m.add(root, 'End_%s' % sid, 'end', st['workStatus'] or 'End of the life cycle')
                m.flow(root, leave[st['id']], 'End_%s' % sid)
            else:
                nxt = plan['next'].get(st['id'])
                if nxt:
                    set_task(m, root, 'Task_Next_%s' % sid, 'Next stage %s' % nxt, 'currentStage', nxt, doc='The next stage in the Pega order (stage %s).' % nxt)
                    m.flow(root, leave[st['id']], 'Task_Next_%s' % sid)
                    m.flow(root, 'Task_Next_%s' % sid, 'Gateway_Dispatch', back=True)
                else:
                    m.add(root, 'End_%s' % sid, 'end', 'End of the life cycle')
                    m.flow(root, leave[st['id']], 'End_%s' % sid)
    # change-stage boundaries on the stages
    for sid_, targets in plan['boundaries'].items():
        for code, t in targets:
            eid = m.error(code)
            bid = 'Enter_%s_from_%s' % (make_id(code), make_id(sid_))
            m.add(root, bid, 'boundary', by_id[t]['name'] if code == t else 'Previous stage: %s' % by_id[t]['name'], host=subs[sid_].id, error=eid)
            if pattern == 'A':
                m.flow(root, bid, enter[t])
            else:
                gid = 'Task_Goto_%s' % make_id(t)
                if gid not in root.nodes:
                    set_task(m, root, gid, 'Go to stage %s' % by_id[t]['name'], 'currentStage', t, doc='Pega change of stage to %s.' % t)
                    m.flow(root, gid, 'Gateway_Dispatch', back=True)
                m.flow(root, bid, gid)
    # alternate stages that no flow enters, wired by a message
    for st in plan['message_stages']:
        sid = make_id(st['id'])
        mid = 'Message_ChangeStage_%s' % sid
        m.messages[mid] = 'ChangeStage_%s' % st['id']
        ev = m.add(root, 'Stage_%s' % sid, 'eventsub', st['name'], doc='Pega alternate stage %s, started by the message ChangeStage_%s (no flow of the export enters it).' % (st['id'], st['id']))
        m.add(ev, '%s_Start' % ev.id, 'start', 'Message ChangeStage_%s' % st['id'], error=mid)
        m.add(ev, '%s_End' % ev.id, 'end', 'Stage done')
        segs = [('%s_Start' % ev.id, '%s_Start' % ev.id)] + build_stage_content(m, ev, st, {}, review, inline_status=True) + [('%s_End' % ev.id, '%s_End' % ev.id)]
        link(m, ev, segs)
    return m


# --------------------------------------------------------------------------- layout
GAP_X, GAP_Y, PAD = 60, 50, 30


def layout(scope):
    """Sets scope.w/h (content size) and a relative position (x, y = top-left, inside the scope) on every child."""
    kids = [n for n in scope.nodes.values() if n.kind != 'boundary']
    for n in kids:
        if n.kind in ('sub', 'eventsub'):
            layout(n)
            n.w, n.h = n.w + 2 * PAD, n.h + 2 * PAD + 20
        else:
            n.w, n.h = SIZE[n.kind]
    host_of = {n.id: n.host for n in scope.nodes.values() if n.kind == 'boundary'}
    edges, back = [], []
    for f in scope.flows:
        s = host_of.get(f['src'], f['src'])
        (back if f.get('back') else edges).append((s, f['dst'], f['src'] in host_of))
    ids = [n.id for n in kids]
    succ = {i: [] for i in ids}
    pred = {i: 0 for i in ids}
    for s, d, via_b in edges:
        if s in succ and d in succ:
            succ[s].append((d, via_b))
            pred[d] += 1
    layer = {i: 0 for i in ids}
    indeg = dict(pred)
    queue = [i for i in ids if indeg[i] == 0]
    seen = 0
    while queue:
        i = queue.pop(0)
        seen += 1
        for d, _ in succ[i]:
            layer[d] = max(layer[d], layer[i] + 1)
            indeg[d] -= 1
            if indeg[d] == 0:
                queue.append(d)
    row, counter = {}, [0]

    def assign(i, r):
        if i in row:
            return
        row[i] = r
        first = True
        for d, via_b in succ[i]:
            if d in row:
                continue
            if first and not via_b:
                assign(d, r)
                first = False
            else:
                counter[0] += 1
                assign(d, counter[0])
    for i in ids:
        if pred[i] == 0 and i not in row:
            if row:
                counter[0] += 1
            assign(i, counter[0])
    for i in ids:
        if i not in row:
            counter[0] += 1
            assign(i, counter[0])
    nl = (max(layer.values()) + 1) if layer else 1
    nr = (max(row.values()) + 1) if row else 1
    colw = [0] * nl
    rowh = [0] * nr
    for n in kids:
        colw[layer[n.id]] = max(colw[layer[n.id]], n.w)
        rowh[row[n.id]] = max(rowh[row[n.id]], n.h)
    xs, x = [], 0
    for w in colw:
        xs.append(x)
        x += w + GAP_X
    ys, y = [], 0
    for h in rowh:
        ys.append(y)
        y += h + GAP_Y
    for n in kids:
        n.x = xs[layer[n.id]] + (colw[layer[n.id]] - n.w) // 2
        n.y = ys[row[n.id]] + (rowh[row[n.id]] - n.h) // 2
    scope.w = max(x - GAP_X, 0)
    scope.h = max(y - GAP_Y, 0)
    scope.lane_extra = 25 * max(1, len(back))


def place(scope, ox, oy):
    """Turn the relative positions into absolute ones."""
    for n in scope.nodes.values():
        if n.kind == 'boundary':
            continue
        n.x += ox
        n.y += oy
        if n.kind in ('sub', 'eventsub'):
            place(n, n.x + PAD, n.y + PAD + 20)
    by_host = {}
    for n in scope.nodes.values():
        if n.kind == 'boundary':
            by_host.setdefault(n.host, []).append(n)
    for host, bs in by_host.items():
        h = scope.nodes[host]
        for k, b in enumerate(bs):
            b.w, b.h = 36, 36
            b.x = h.x + (h.w * (k + 1)) // (len(bs) + 1) - 18
            b.y = h.y + h.h - 18


def all_scopes(scope):
    yield scope
    for n in scope.nodes.values():
        if n.kind in ('sub', 'eventsub'):
            yield from all_scopes(n)


def edge_points(scope, f, lane):
    s, d = scope.nodes[f['src']], scope.nodes[f['dst']]
    if f.get('back'):
        return [(s.x + s.w // 2, s.y + s.h), (s.x + s.w // 2, lane), (d.x + d.w // 2, lane), (d.x + d.w // 2, d.y + d.h)]
    if s.kind == 'boundary':
        return [(s.x + 18, s.y + 36), (s.x + 18, d.y + d.h // 2), (d.x, d.y + d.h // 2)]
    sy, dy = s.y + s.h // 2, d.y + d.h // 2
    if sy == dy:
        return [(s.x + s.w, sy), (d.x, dy)]
    mx = (s.x + s.w + d.x) // 2
    return [(s.x + s.w, sy), (mx, sy), (mx, dy), (d.x, dy)]


# --------------------------------------------------------------------------- XML
def emit_node(n, ind, L):
    pad = ' ' * ind
    scope = n.parent
    inc = ''.join('<bpmn:incoming>%s</bpmn:incoming>' % f['id'] for f in scope.flows if f['dst'] == n.id)
    out = ''.join('<bpmn:outgoing>%s</bpmn:outgoing>' % f['id'] for f in scope.flows if f['src'] == n.id)
    tag = TAG[n.kind]
    attrs = n.attrs
    if n.kind in ('gateway',):
        dflt = next((f['id'] for f in scope.flows if f['src'] == n.id and f.get('default')), None)
        if dflt:
            attrs += ' default=%s' % _q(dflt)
    if n.kind == 'task' and TARGET == 'camunda8':
        tag = 'scriptTask'
    if n.kind == 'eventsub':
        attrs += ' triggeredByEvent="true"'
    if n.kind == 'boundary':
        attrs += ' attachedToRef=%s cancelActivity="true"' % _q(n.host)
    if n.kind == 'start' and n.error and n.error.startswith('Message_'):
        attrs += ' isInterrupting="true"'
    L.append('%s<bpmn:%s id=%s name=%s%s>' % (pad, tag, _q(n.id), _q(n.name), attrs))
    if n.doc:
        L.append('%s  <bpmn:documentation>%s</bpmn:documentation>' % (pad, escape(n.doc)))
    if n.ext:
        L.append('%s  <bpmn:extensionElements>%s</bpmn:extensionElements>' % (pad, n.ext))
    if inc or out:
        L.append('%s  %s%s' % (pad, inc, out))
    if n.kind in ('enderror', 'boundary'):
        L.append('%s  <bpmn:errorEventDefinition id=%s errorRef=%s />' % (pad, _q('%s_def' % n.id), _q(n.error)))
    if n.kind == 'start' and n.error and n.error.startswith('Message_'):
        L.append('%s  <bpmn:messageEventDefinition id=%s messageRef=%s />' % (pad, _q('%s_def' % n.id), _q(n.error)))
    if n.kind in ('sub', 'eventsub'):
        emit_scope_body(n, ind + 2, L)
    L.append('%s</bpmn:%s>' % (pad, tag))


def emit_scope_body(scope, ind, L):
    pad = ' ' * ind
    for n in scope.nodes.values():
        emit_node(n, ind, L)
    for f in scope.flows:
        nm = ' name=%s' % _q(f['name']) if f.get('name') else ''
        if f.get('cond'):
            L.append('%s<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">%s</bpmn:conditionExpression></bpmn:sequenceFlow>'
                     % (pad, _q(f['id']), _q(f['src']), _q(f['dst']), nm, escape(f['cond'])))
        else:
            L.append('%s<bpmn:sequenceFlow id=%s sourceRef=%s targetRef=%s%s />' % (pad, _q(f['id']), _q(f['src']), _q(f['dst']), nm))


def emit_bpmn(m, ttl, pv, corr_key):
    c7 = TARGET == 'camunda7'
    layout(m.root)
    place(m.root, 40, 40)
    pid = m.root.id
    L = ['<?xml version="1.0" encoding="UTF-8"?>',
         '<bpmn:definitions xmlns:bpmn="%s" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" '
         'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
         'xmlns:modeler="http://camunda.org/schema/modeler/1.0" %s id="Definitions_%s" targetNamespace="http://bpmn.io/schema/bpmn" '
         'modeler:executionPlatform=%s modeler:executionPlatformVersion=%s>'
         % (BPMN_NS, 'xmlns:camunda="http://camunda.org/schema/1.0/bpmn"' if c7 else 'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"', pid,
            _q(PLATFORM[TARGET]), _q(pv or VERSIONS[TARGET]))]
    for eid, code in sorted(m.errors.items()):
        L.append('  <bpmn:error id=%s name=%s errorCode=%s />' % (_q(eid), _q(code), _q(code)))
    for mid, name in sorted(m.messages.items()):
        if c7:
            L.append('  <bpmn:message id=%s name=%s />' % (_q(mid), _q(name)))
        else:
            L.append('  <bpmn:message id=%s name=%s><bpmn:extensionElements><zeebe:subscription correlationKey=%s /></bpmn:extensionElements></bpmn:message>' % (_q(mid), _q(name), _q(corr_key)))
    L.append('  <bpmn:process id=%s name=%s isExecutable="true"%s>' % (_q(pid), _q(m.root.name), ' camunda:historyTimeToLive=%s' % _q(ttl) if c7 and ttl else ''))
    emit_scope_body(m.root, 4, L)
    L.append('  </bpmn:process>')
    L.append('  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement=%s>' % _q(pid))
    for sc in all_scopes(m.root):
        for n in sc.nodes.values():
            exp = ' isExpanded="true"' if n.kind in ('sub', 'eventsub') else ''
            mk = ' isMarkerVisible="true"' if n.kind in ('gateway', 'parallel') else ''
            L.append('    <bpmndi:BPMNShape id="%s_di" bpmnElement=%s%s%s><dc:Bounds x="%d" y="%d" width="%d" height="%d"/></bpmndi:BPMNShape>'
                     % (n.id, _q(n.id), exp, mk, n.x, n.y, n.w, n.h))
        lane = (max([n.y + n.h for n in sc.nodes.values() if n.kind != 'boundary'] + [0])) + 30
        k = 0
        for f in sc.flows:
            if f.get('back'):
                k += 1
            pts = edge_points(sc, f, lane + 20 * k if f.get('back') else lane)
            L.append('    <bpmndi:BPMNEdge id="%s_di" bpmnElement=%s>%s</bpmndi:BPMNEdge>' % (f['id'], _q(f['id']), ''.join('<di:waypoint x="%d" y="%d"/>' % p for p in pts)))
    L.append('  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>')
    L.append('</bpmn:definitions>')
    return '\n'.join(L) + '\n'


# --------------------------------------------------------------------------- validation (structure of the written file)
def validate_bpmn(path, expect_stage_ids=(), expect_errors=()):
    problems = []
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as e:
        return ['not well-formed XML: %s' % e]
    B = '{%s}' % BPMN_NS
    ids = {}
    for el in root.iter():
        i = el.get('id')
        if i:
            if i in ids:
                problems.append('duplicate id %r' % i)
            ids[i] = el
    errors = {e.get('id'): e for e in root.findall(B + 'error')}
    messages = {e.get('id') for e in root.findall(B + 'message')}
    for e in errors.values():
        if not e.get('errorCode'):
            problems.append('error %s has no errorCode' % e.get('id'))
    proc = root.find(B + 'process')

    def check_scope(scope, enclosing_boundaries):
        nodes = [c for c in scope if c.get('id') and c.tag not in (B + 'sequenceFlow', B + 'documentation', B + 'extensionElements')]
        flows = [c for c in scope if c.tag == B + 'sequenceFlow']
        flow_ids = {f.get('id') for f in flows}
        node_ids = {n.get('id') for n in nodes}
        for f in flows:
            for a in ('sourceRef', 'targetRef'):
                if f.get(a) not in node_ids:
                    problems.append('flow %s: %s %r is not in the same scope' % (f.get('id'), a, f.get(a)))
        bnd = {}
        for n in nodes:
            nid = n.get('id')
            tag = n.tag.replace(B, '')
            has_in = any(f.get('targetRef') == nid for f in flows)
            has_out = any(f.get('sourceRef') == nid for f in flows)
            is_event_sub = n.get('triggeredByEvent') == 'true'
            if tag == 'boundaryEvent':
                if n.get('attachedToRef') not in node_ids:
                    problems.append('boundary event %s is not attached to an activity of its scope' % nid)
                d = n.find(B + 'errorEventDefinition')
                if d is None or d.get('errorRef') not in errors:
                    problems.append('boundary event %s has no resolvable error' % nid)
                else:
                    bnd.setdefault(n.get('attachedToRef'), []).append(d.get('errorRef'))
                if not has_out:
                    problems.append('boundary event %s has no outgoing flow' % nid)
                continue
            if tag != 'startEvent' and not is_event_sub and not has_in:
                problems.append('%s has no incoming flow' % nid)
            if tag != 'endEvent' and not is_event_sub and not has_out:
                problems.append('%s has no outgoing flow' % nid)
            outs = [f for f in flows if f.get('sourceRef') == nid]
            if tag == 'exclusiveGateway' and len(outs) > 1:
                d = n.get('default')
                if d not in flow_ids:
                    problems.append('gateway %s has no default flow' % nid)
                for f in flows:
                    if f.get('sourceRef') == nid and f.get('id') != d and f.find(B + 'conditionExpression') is None:
                        problems.append('gateway %s: unconditional non-default flow %s' % (nid, f.get('id')))
            if tag == 'endEvent':
                d = n.find(B + 'errorEventDefinition')
                if d is not None and d.get('errorRef') not in errors:
                    problems.append('error end event %s: error does not resolve' % nid)
            if tag == 'startEvent':
                d = n.find(B + 'messageEventDefinition')
                if d is not None and d.get('messageRef') not in messages:
                    problems.append('message start event %s: message does not resolve' % nid)
        for n in nodes:
            if n.tag == B + 'subProcess':
                check_scope(n, enclosing_boundaries + bnd.get(n.get('id'), []))
            # an error end event of the case process must be caught by a boundary event of an enclosing scope (the relay rule)
            if n.tag == B + 'endEvent':
                d = n.find(B + 'errorEventDefinition')
                if d is not None and d.get('errorRef') not in enclosing_boundaries:
                    problems.append('error end event %s: no boundary event for %s on an enclosing activity' % (n.get('id'), d.get('errorRef')))
    check_scope(proc, [])
    shapes = {e.get('bpmnElement') for e in root.iter(BPMNDI + 'BPMNShape')}
    edges = {e.get('bpmnElement') for e in root.iter(BPMNDI + 'BPMNEdge')}
    for el in proc.iter():
        if el is proc:
            continue
        if el.get('id') and el.tag.startswith(B) and el.tag not in (B + 'documentation', B + 'extensionElements', B + 'incoming', B + 'outgoing', B + 'conditionExpression') \
                and 'EventDefinition' not in el.tag:
            if el.tag == B + 'sequenceFlow':
                if el.get('id') not in edges:
                    problems.append('flow %s has no diagram edge' % el.get('id'))
            elif el.get('id') not in shapes:
                problems.append('%s has no diagram shape' % el.get('id'))
    for sid in expect_stage_ids:
        n = sum(1 for el in proc.iter(B + 'subProcess') if el.get('id') == 'Stage_%s' % make_id(sid))
        if n != 1:
            problems.append('stage %s appears %d times (expected once)' % (sid, n))
    codes = {e.get('errorCode') for e in errors.values()}
    for t in expect_errors:
        if t not in codes:
            problems.append('the change of stage to %s has no error definition' % t)
    return problems


# --------------------------------------------------------------------------- the plan
def make_plan(case, export, wire_message, review):
    primary, alternate = case['primary'], case['alternate']
    allst = primary + alternate
    ids = {s['id']: s for s in allst}
    klass = case['class']
    memo = {}
    stage_reach, entries, fragments = {}, [], []
    seen_shapes = set()
    for st in allst:
        stage_reach[st['id']] = {}
        for p in st['processes']:
            r = reach(p['flow'], klass, export, memo)
            if p['flow'].lower() not in r:
                review.append(('flows', 'stage %s: the flow %s is not in the export: its process cannot be checked for a change of stage (AS-R10)' % (st['id'], p['flow'])))
            stage_reach[st['id']][p['flow'].lower()] = r
    # targets
    targets_of = {}        # stage id -> {process flow (lower): [targets]}
    boundaries = {}        # stage id -> [targets]
    for st in allst:
        for p in st['processes']:
            r = stage_reach[st['id']][p['flow'].lower()]
            ts = []
            for fname, info in r.items():
                for ch in info['changes']:
                    if ch['problems']:
                        raise ConversionError('; '.join(ch['problems']) + ' (flow %s, reached from the stage %s)' % (ch['flow'], st['id']))
                    code = ch['target']
                    if code == PREV_CODE:
                        if st['kind'] != 'primary':
                            raise ConversionError('the step %r of the flow %s (change to the previously visited stage) runs in the alternate stage %s: not seen in a real export' % (ch['shape'], ch['flow'], st['id']))
                        idx = primary.index(st)
                        if idx == 0:
                            raise ConversionError('the step %r of the flow %s changes to the previously visited stage, but it runs in the first stage %s' % (ch['shape'], ch['flow'], st['id']))
                        resolved = primary[idx - 1]['id']
                    else:
                        if code not in ids:
                            raise ConversionError('the step %r of the flow %s changes to the stage %r, which is not a stage of this case type' % (ch['shape'], ch['flow'], code))
                        if code == st['id']:
                            raise ConversionError('the step %r of the flow %s changes to the stage %s it runs in: a change to the same stage has not been seen in a real export' % (ch['shape'], ch['flow'], st['id']))
                        resolved = code
                    if code not in ts:
                        ts.append(code)
                    pair = (code, resolved)
                    boundaries.setdefault(st['id'], [])
                    if pair not in boundaries[st['id']]:
                        boundaries[st['id']].append(pair)
            if ts:
                targets_of.setdefault(st['id'], {})[p['flow'].lower()] = ts
    uses_prev = any(code == PREV_CODE for lst in boundaries.values() for code, _ in lst)
    if uses_prev and any(code != PREV_CODE and resolved in {x['id'] for x in primary} for lst in boundaries.values() for code, resolved in lst):
        raise ConversionError('a flow changes to the previously visited stage and another flow jumps to a primary stage: the previously visited stage then depends on the history of the case, which has not been seen in a real export')
    # entry points (all flows reached from any stage) and fragments
    reached = {}
    for st in allst:
        for r in stage_reach[st['id']].values():
            for k, info in r.items():
                reached.setdefault(k, info)
    def label(t):
        return 'the previously visited stage' if t == PREV_CODE else ids[t]['name']
    for k, info in sorted(reached.items()):
        stages_running = sorted({st['id'] for st in allst for r in stage_reach[st['id']].values() if k in r})
        for ch in info['changes']:
            err = 'Error_%s' % make_id(ch['target'])
            resolved_to = {sid_: res for sid_, lst in boundaries.items() for code, res in lst if code == ch['target'] and sid_ in stages_running} if ch['target'] == PREV_CODE else {}
            entries.append({'flow': info['name'], 'shape': ch['shape'], 'target': ch['target'], 'resolvedTo': resolved_to, 'runsInStages': stages_running, 'incoming': ch['incoming']})
            fragments.append({'type': 'throw', 'flow': info['name'], 'replaces': ch['shape'], 'target': ch['target'], 'errorCode': ch['target'],
                              'bpmn': '<bpmn:endEvent id="ChangeStage_%s" name="Change stage to %s"><bpmn:errorEventDefinition id="ChangeStage_%s_def" errorRef="%s" /></bpmn:endEvent>'
                                      % (make_id(ch['target']), escape(label(ch['target'])), make_id(ch['target']), err),
                              'note': 'put this end event in the process of the flow %s instead of the shape %r; its incoming connector(s): %s. Define <bpmn:error id="%s" name="%s" errorCode="%s" /> in the definitions of that file.'
                                      % (info['name'], ch['shape'], ', '.join('%s [%s]' % (i['from'], i['when']) for i in ch['incoming']) or 'none', err, ch['target'], ch['target'])})
        for c in info['calls']:
            sub = reach(c, klass, export, memo)
            for tfl, tinfo in sub.items():
                for ch in tinfo['changes']:
                    if tfl != k and not any(f['type'] == 'relay' and f['flow'] == info['name'] and f['calls'] == c and f['target'] == ch['target'] for f in fragments):
                        err = 'Error_%s' % make_id(ch['target'])
                        fragments.append({'type': 'relay', 'flow': info['name'], 'calls': c, 'target': ch['target'], 'errorCode': ch['target'],
                                          'bpmn': '<bpmn:boundaryEvent id="Relay_%s_%s" attachedToRef="CALL_OF_%s" cancelActivity="true"><bpmn:errorEventDefinition id="Relay_%s_%s_def" errorRef="%s" /></bpmn:boundaryEvent>'
                                                  '<bpmn:endEvent id="Relay_%s_%s_End"><bpmn:errorEventDefinition id="Relay_%s_%s_End_def" errorRef="%s" /></bpmn:endEvent>'
                                                  % (make_id(c), make_id(ch['target']), make_id(c), make_id(c), make_id(ch['target']), err, make_id(c), make_id(ch['target']), make_id(c), make_id(ch['target']), err),
                                          'note': 'the flow %s calls the flow %s, which can change the stage to %s: put a boundary event for this error on the call activity of %s and a relay end event (replace CALL_OF_%s by the call activity id)'
                                                  % (info['name'], c, ch['target'], c, make_id(c))})
    # alternate stages that no flow enters
    targets_all = {res for lst in boundaries.values() for code, res in lst}
    # pattern
    pattern = 'A'
    reasons = []
    for t in sorted(targets_all):
        if not (ids[t]['kind'] == 'alternate' and ids[t]['terminal']):
            pattern = 'B'
            reasons.append('a flow changes the stage to %s (%s), which is not a terminal alternate stage' % (t, ids[t]['name']))
    for a in alternate:
        if not a['terminal']:
            pattern = 'B'
            reasons.append('the alternate stage %s is not terminal' % a['id'])
    # next stage in the Pega order (primary list, alternate list)
    nxt = {}
    for lst in (primary, alternate):
        for i, st in enumerate(lst):
            nxt[st['id']] = lst[i + 1]['id'] if i + 1 < len(lst) else None
    wired = set(targets_all)
    if pattern == 'B':
        changed = True
        while changed:
            changed = False
            for a in alternate:
                if a['id'] in wired and not a['terminal'] and nxt.get(a['id']) and nxt[a['id']] not in wired:
                    wired.add(nxt[a['id']])
                    changed = True
    unwired = [a for a in alternate if a['id'] not in wired]
    message_stages = []
    if wire_message:
        for a in unwired:
            if not a['terminal']:
                raise ConversionError('--wire-message: the alternate stage %s is not terminal: not supported' % a['id'])
            message_stages.append(a)
    stages = list(primary) + [a for a in alternate if a['id'] in wired]
    last_open = [s['id'] for s in primary if not s['terminal'] and nxt.get(s['id']) is None]
    plan = {'pattern': pattern, 'reasons': reasons, 'stages': stages, 'primary': primary, 'order': [s['id'] for s in stages], 'next': nxt,
            'targets_of': targets_of, 'boundaries': boundaries, 'message_stages': message_stages, 'unwired': unwired, 'entries': entries,
            'fragments': fragments, 'reached': sorted(reached), 'lastOpen': last_open}
    # alternate-stage flows that were not reached from any stage but contain a change of stage (orphans)
    plan['orphans'] = []
    for key, rules in export.flows.items():
        for r in rules:
            if text(r.get('pyClassName')) == klass and key not in reached:
                info = read_flow(r, export)
                for ch in info['changes']:
                    plan['orphans'].append({'flow': info['name'], 'shape': ch['shape'], 'target': ch['target'], 'problems': ch['problems']})
    return plan


def convert(rule, export_dir):
    review = []   # (group, message)
    export = Export(export_dir)
    case = read_case_type(rule, export)
    if not case['primary'] and not case['alternate']:
        return None, None, review
    plan = make_plan(case, export, False, review)
    return case, plan, review


def stage_report(st, plan):
    entering = sorted({e['flow'] for e in plan['entries'] if e['target'] == st['id']})
    return {'id': st['id'], 'name': st['name'], 'kind': st['kind'], 'terminal': st['terminal'], 'transition': st['transition'], 'entryStatus': st['entryStatus'],
            'workStatus': st['workStatus'], 'processes': [{k: p[k] for k in ('flow', 'start', 'skipOrAllow', 'when', 'stepSLA')} for p in st['processes']],
            'enteredByFlows': entering, 'sla': st['sla'],
            'written': st['kind'] == 'primary' or st['id'] in {s['id'] for s in plan['stages']} or st in plan['message_stages']}


def summary(folder):
    export = Export(folder)
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Obj-CaseType', '*.xml'))):
        row = {'file': os.path.basename(path)[:110]}
        try:
            case = read_case_type(load_rule(path), export)
            if not case['primary'] and not case['alternate']:
                row.update(exit=3, stages=0, alternateStages=0)
            else:
                review = []
                plan = make_plan(case, export, False, review)
                row.update(exit=2, stages=len(case['primary']), alternateStages=len(case['alternate']), pattern=plan['pattern'], entries=len(plan['entries']),
                           unwiredAlternateStages=[a['id'] for a in plan['unwired']], manualChangeStageAction='pyChangeStage' in case['actions'])
        except ConversionError as e:
            row.update(exit=1, why=str(e))
        rows.append(row)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    return {'folder': folder, 'caseTypes': len(rows), 'primaryStages': sum(r.get('stages', 0) for r in rows), 'alternateStages': sum(r.get('alternateStages', 0) for r in rows),
            'changeStageEntries': sum(r.get('entries', 0) for r in rows), 'unwiredAlternateStages': sum(len(r.get('unwiredAlternateStages', [])) for r in rows),
            'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1], 'rules': rows,
            'note': 'every case type with stages needs review at least for the behaviour of Pega stage changes and the status variables; a case type without stages gives exit 3'}


# --------------------------------------------------------------------------- driver
def pending_review(case, plan, ack, wire_message, review):
    """Review items (id, group, text) that are not acknowledged."""
    R = []

    def add(group, rid, msg):
        if group not in ack:
            R.append('%s (%s)' % (msg, rid))
    stages = plan['stages'] + [a for a in plan['unwired'] if a not in plan['stages']]
    if plan['entries'] or case['alternate']:
        add('behaviour', 'AS-R1', 'the behaviour of a Pega stage change is not in the export: confirm in Pega that the work of the stage that is left is withdrawn (all assignments, flows and child work), '
                                  'in which order the entry status and the work status are set, and that a terminal stage with no process resolves the case at once')
    if any(len(s['processes']) > 1 for s in plan['stages']) or any(p['skipOrAllow'] == 'when' for s in plan['stages'] for p in s['processes']):
        add('behaviour', 'AS-R1', 'the order of the stage processes is read as: a SEQUENTIAL process starts after the previous group, a PARALLEL one together with the previous process; '
                                  'a process with pySkipOrAllowType "when" runs only when its condition is true (the condition text is read from pyExpressionToSkipOrAllow); confirm both in Pega')
    if any(e['target'] == PREV_CODE for e in plan['entries']):
        add('behaviour', 'AS-R1', 'a change to the previously visited stage (pxChangeToPreviousStage, ConsiderPreviousAlternateStage false) is read as the previous PRIMARY stage in the list order '
                                  '(%s): this holds because no stage is skipped and no flow jumps forward; confirm in Pega (test P11)'
            % ', '.join('%s -> %s' % (k, v) for e in plan['entries'] for k, v in sorted(e['resolvedTo'].items())))
    for a in plan['unwired']:
        if wire_message:
            add('entry', 'AS-R2', 'the alternate stage %s (%s) is entered by no flow of the export: it is written as an event subprocess started by the message ChangeStage_%s%s'
                % (a['id'], a['name'], a['id'], ' (correlation key set with --correlation-key)' if TARGET == 'camunda8' else ' (correlate by business key or process instance id)'))
        else:
            add('entry', 'AS-R2', 'the alternate stage %s (%s) is entered by no flow of the export: it is NOT written; find how Pega enters it (a user action, the approval rejection, an activity) or use --wire-message' % (a['id'], a['name']))
    if 'pyChangeStage' in case['actions']:
        add('entry', 'AS-R3', 'the case type has the user action Change stage (pyChangeStage): a person can move a case to any stage; not generated (an administrator uses process instance modification, see the mapping)')
    for s in stages:
        if s['cleanup']:
            add('cleanup', 'AS-R4', 'the stage %s has pyCleanupProcess = true: its meaning is not in the export and nothing is generated for it' % s['id'])
    for s in stages:
        if s['resolveChildren'] or (s['terminal'] and s['childStatus']):
            add('children', 'AS-R5', 'the terminal stage %s sets child case status %r (pyResolveChildCases = %s): child work in call activities is cancelled by an interrupt, the status is not applied to children'
                % (s['id'], s['childStatus'], str(s['resolveChildren']).lower()))
    add('status', 'AS-R6', 'the statuses are written to the neutral variables caseStatus (entry status) and resolutionStatus (work status): the calling application maps them to its status property (Pega pyStatusWork)')
    for s in stages:
        if s['kind'] == 'alternate' and not s['entryStatus']:
            add('status', 'AS-R6', 'the alternate stage %s has no entry status: caseStatus keeps the value it had' % s['id'])
        if s['terminal'] and not s['workStatus']:
            add('status', 'AS-R6', 'the terminal stage %s has no work status: no resolutionStatus is set' % s['id'])
    for s in stages:
        if s['sla']['type'] == 'Use existing' and s['sla']['name']:
            d = s['sla']
            add('stage-options', 'AS-R7', 'the stage %s uses the service level %s (goal %s, deadline %s): no timer or due date is generated for a stage; configure it on the tasks of the stage flows'
                % (s['id'], d['name'], d.get('goal') or 'unknown', d.get('deadline') or 'unknown') + (' (the SLA rule is not in the export)' if d.get('missing') else ''))
        if s['localActions']:
            add('stage-options', 'AS-R7', 'the stage %s has stage-level actions (pyLocalActions): not converted' % s['id'])
        if s['optionalProcesses']:
            add('stage-options', 'AS-R7', 'the stage %s has optional processes (pyOptionalProcesses): not converted' % s['id'])
        if s['requiredCategories']:
            add('stage-options', 'AS-R7', 'the stage %s requires attachment categories (pyRequiredCategories): not converted' % s['id'])
        for p in s['processes']:
            if p['stepSLA']:
                add('stage-options', 'AS-R7', 'the process %s of the stage %s has the service level %s (pyStepSLA): not converted' % (p['flow'], s['id'], p['stepSLA']))
            if p['hasParams']:
                add('stage-options', 'AS-R7', 'the process %s of the stage %s is called with parameters (pyCallParams): not passed' % (p['flow'], s['id']))
    if plan['pattern'] == 'B':
        for s in plan['stages']:
            for p in s['processes']:
                if not p['reentry']:
                    add('reentry', 'AS-R8', 'the process %s of the stage %s has pyLaunchOnReentry = false: a re-entered stage starts it again here; Pega would not' % (p['flow'], s['id']))
    if 'pyReopen' in case['actions']:
        add('reopen', 'AS-R9', 'the case type has the Reopen action (pyReopen): a Camunda process instance that has ended cannot be reopened')
    for o in plan['orphans']:
        add('flows', 'AS-R10', 'the flow %s (step %r, change to %s) is reached from no stage of this case type: it is not wired' % (o['flow'], o['shape'], o['target']))
    for a in plan.get('activities', []):
        add('flows', 'AS-R10', 'the activity %s calls a change of stage: not converted (activities have no converter yet)' % a)
    flows = sorted({p['flow'] for s in plan['stages'] + plan['unwired'] for p in s['processes']})
    if flows:
        add('flows', 'AS-R11', 'the processes %s called by the stages are not written by this skill: convert the flows (approvals with the approval skill) to processes with these ids, and put the change-stage fragments of the report into them'
            % ', '.join(flow_process_id(f) for f in flows))
    for n in case.get('readNotes', []):
        add('behaviour', 'AS-R1', n)
    if any(p['skipOrAllow'] == 'when' for s in plan['stages'] for p in s['processes']):
        add('behaviour', 'AS-R1', 'a condition that tests a property for an empty value is written as null-or-empty (Pega treats an unset text property as empty; Camunda as null)')
    if plan['lastOpen']:
        add('behaviour', 'AS-R1', 'the last stage %s is not terminal: the process ends after it' % ', '.join(plan['lastOpen']))
    return R


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--ack', default='')
    ap.add_argument('--wire-message', action='store_true')
    ap.add_argument('--correlation-key', default='=caseId')
    ap.add_argument('--platform-version')
    if TARGET == 'camunda7':
        ap.add_argument('--history-ttl', default='180', help='days; "none" omits the attribute')
    ap.add_argument('--allow-review', action='store_true')
    args = ap.parse_args(argv)
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    if args.summary:
        print(json.dumps(summary(args.summary), indent=1, ensure_ascii=False))
        return 0
    if not args.rule_xml or not args.output:
        ap.error('CASETYPE.xml and -o OUTDIR are required (or use --summary FOLDER)')
    ack = set(ACK_GROUPS) if args.ack.strip().lower() == 'all' else {x.strip().lower() for x in args.ack.split(',') if x.strip()}
    bad = ack - set(ACK_GROUPS)
    if bad:
        ap.error('--ack: unknown group(s) %s (use %s or all)' % (', '.join(sorted(bad)), ', '.join(ACK_GROUPS)))
    ttl = None if getattr(args, 'history_ttl', 'none').lower() == 'none' else getattr(args, 'history_ttl', None)
    report = {'input': args.rule_xml, 'target': TARGET, 'camundaVersion': args.platform_version or VERSIONS[TARGET], 'status': None, 'files': {}, 'review': [], 'notes': []}
    review, notes = report['review'], report['notes']

    def finish(code):
        report['exit'] = code
        t = json.dumps(report, indent=1, ensure_ascii=False)
        print(t)
        if args.report:
            with open(args.report, 'w', encoding='utf-8') as f:
                f.write(t + '\n')
        return code

    try:
        rule = load_rule(args.rule_xml)
        if text(rule.get('pxObjClass')).lower() != 'rule-obj-casetype':
            raise ConversionError('pxObjClass is %r, expected Rule-Obj-CaseType' % text(rule.get('pxObjClass')))
        if not args.export_dir:
            raise ConversionError('--export-dir is required: the flows of the stages, the SLA rules and the activities are read from the export folder')
        export = Export(args.export_dir)
        case = read_case_type(rule, export)
        if not case['primary'] and not case['alternate']:
            report.update(status='empty')
            return finish(3)
        inner = []
        plan = make_plan(case, export, args.wire_message, inner)
        plan['activities'] = export.activities
        model = build_case(case, plan, ttl, args.platform_version, args.wire_message, args.correlation_key, inner)
        bpmn = emit_bpmn(model, ttl, args.platform_version, args.correlation_key)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    fname = '%s.bpmn' % model.root.id
    reasons = plan['reasons'] or (['every change of stage goes to a terminal alternate stage'] if plan['entries'] else ['no flow of the export changes the stage'])
    report.update(caseType=case['class'], process=model.root.id, pattern=plan['pattern'], patternReasons=reasons,
                  stages=[stage_report(s, plan) for s in case['primary'] + case['alternate']], changeOfStageSteps=plan['entries'], flowFragments=plan['fragments'],
                  unwiredAlternateStages=[{'id': a['id'], 'name': a['name']} for a in plan['unwired']], messageStages=[a['id'] for a in plan['message_stages']],
                  flowProcesses=[{'flow': f, 'processId': flow_process_id(f)} for f in sorted({p['flow'] for s in plan['stages'] + plan['unwired'] for p in s['processes']})],
                  manualActions=[a for a in case['actions'] if a in ('pyChangeStage', 'pyReopen')], activitiesWithChangeStage=export.activities, orphanFlows=plan['orphans'])
    review[:] = pending_review(case, plan, ack, args.wire_message, inner) + [m for g, m in inner if g not in ack]
    notes.append('deterministic: the same case type, flows and options always give the same file; the stage structure is read from pyStages / pyAlternateStages and the changes of stage from the Utility shapes pxChangeToSpecifiedStage')
    notes.append('pattern %s: %s' % (plan['pattern'], 'every change of stage goes straight to a terminal alternate stage (error end event in the flow, interrupting error boundary event on the stage)'
                                     if plan['pattern'] == 'A' else 'a dispatcher gateway starts the stage that currentStage names; a change of stage sets currentStage and returns to it'))
    notes.append('the flows are not converted by this skill: the call activities use the process ids in flowProcesses; put the flowFragments (error end events / relay boundary events) into those processes. '
                 'Define the error of each fragment in the definitions of that file (errorCode = the Pega stage ID)')
    notes.append('Camunda %s: %s' % (VERSIONS[TARGET], 'status tasks are FEEL script tasks (zeebe:script), call activities use zeebe:calledElement, conditions are FEEL' if TARGET == 'camunda8' else
                                      'status tasks are service tasks with a JUEL expression (execution.setVariable), call activities use calledElement with camunda:in / camunda:out, conditions are JUEL'))
    notes.append('error end events: Camunda 7.24 ends the flow silently if no boundary event catches the error (this skill checks that every stage that can run the flow has one); verify on your engine (test C4 of the design document)')
    if TARGET == 'camunda7' and ttl is None:
        notes.append('no historyTimeToLive written: deployment is rejected on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    path = os.path.join(args.output, fname)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(bpmn)
    report['files'][fname] = path
    problems = validate_bpmn(path, [s['id'] for s in plan['stages'] + plan['message_stages']], sorted({code for lst in plan['boundaries'].values() for code, _ in lst}))
    if problems:
        report.update(status='error', error='generated file failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
