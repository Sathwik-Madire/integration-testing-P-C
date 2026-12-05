#!/usr/bin/env python3
"""
Convert a Pega Declare Trigger rule (Rule-Declare-Trigger) into a Camunda BPMN process.

A Declare Trigger says "when an instance of this class is saved (and these properties changed, and this condition holds),
run this activity, immediately or in the background". Camunda has no object store with save events, so the rule becomes
a process  Trigger_<Rule>  that is started or called at the CALL POINTS where the migrated process saves the object:

  Start / message start -> changed? (prop vs prop_prev) -> [condition] -> action tasks (the Trigger activity)
        -> remember (prop_prev = prop) -> End

  Execute = background (stored word QUEUEFORAGENT): the process has a MESSAGE START EVENT (fire and forget);
  the report gives a "start" snippet for the call point. The process also has a normal start, so it can be called
  with a call activity instead (the report gives that snippet too).

The rule, its when rule and its activity are read from an export folder; the export is also scanned for candidate call
points. Only what a real export has shown is generated; anything else stops with exit 1. This script reuses the helpers
of convert_onchange.py (same folder): do not run that file for a Trigger.

Usage
  python convert_trigger.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER [options]
  python convert_trigger.py --summary EXTRACTED_FOLDER        # classify every Trigger rule of an export

Options
  -o, --output DIR          output folder (required unless --summary)
  --export-dir DIR          folder written by extract_pega_rap.py (required: when rule and activity are read from it)
  --report FILE             also write the JSON report to FILE
  --condition auto|apply|ignore   what to do with a when rule whose "condition enabled" flag is false (default auto:
                            apply it and raise a review item)
  --retries N               job retries for the background start and the placeholder tasks (default 3)
  --ack-call-points         the call points have been placed: no review item about them
  --ack-mapping             the stored-word mappings (NONE, QUEUEFORAGENT), the dropped Commit step and the Call steps
                            have been accepted: no review items about them
  --history-ttl DAYS        Camunda 7 only: camunda:historyTimeToLive (default 180, "none" to omit)
  --platform-version V      modeler:executionPlatformVersion written to the file
  --allow-review            write the file even if some items need manual review
  --summary DIR             classify every Rule-Declare-Trigger in DIR/other

Exit codes
  0  converted, nothing to review
  2  needs manual review (file written only with --allow-review)
  3  nothing to convert (no watched property, no event and no activity)
  1  error (wrong rule type, a feature never seen in a real export, rule not found in the export, invalid output)
"""
import argparse
import glob
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import convert_onchange as OC  # noqa: E402  (shared helpers; the same TARGET line)
from convert_onchange import (TARGET, _q, as_list, blank, find_rule, has_loop, load_rule, make_id, pages, prop_var, read_when,  # noqa: E402
                              scan_change_points, set_ext, text, validate_bpmn, value_expr)
from pega_dmn_common import ConversionError  # noqa: E402

EVENT_WORDS = {'NONE'}                 # stored words of "Trigger When an Instance Is" seen in a real export
EXECUTE_BACKGROUND = {'QUEUEFORAGENT'}  # stored words of "Execute" seen in a real export
SET_METHOD = 'property-set'
CASE_STATUS_FIELDS = ('pyStageWorkStatus', 'pyChildCaseStatus', 'pyStageEntryStatus')
CALL_RE = re.compile(r'^call\s+(\S+)$', re.I)


# --------------------------------------------------------------------------- reading
def read_activity(act_name, export_dir, class_name, review, ack):
    a = find_rule(export_dir, 'Rule-Obj-Activity', act_name, class_name)
    if a is None:
        raise ConversionError('the activity %r is not in the export folder: export it and convert it first' % act_name)
    if text(a.get('pyActivityType')).upper() != 'TRIGGER':
        raise ConversionError('the activity %r has the activity type %r, not TRIGGER' % (act_name, a.get('pyActivityType')))
    steps = []
    for n, s in enumerate(pages(a.get('pySteps')), 1):
        method = text(s.get('pyStepsActivityName'))
        if not method:
            continue
        where = 'activity %s step %d' % (act_name, n)
        if [p for p in pages(s.get('pyStepsPreCondParams')) if not blank(p.get('pyStepsPreCondParamsWhen'))]:
            raise ConversionError('%s has a step condition: step conditions have not been seen in a real export' % where)
        if has_loop(s.get('pyStepsRepeatDef')):
            raise ConversionError('%s has a loop definition: not seen in a real export' % where)
        if method.lower() == SET_METHOD:
            if not blank(s.get('pyStepsObjectName')):
                raise ConversionError('%s sets properties on another page (%r): not seen in a real export' % (where, s.get('pyStepsObjectName')))
            sets = []
            for p in as_list(s.get('pyParamArray')):
                if isinstance(p, dict) and not blank(p.get('PropertiesName')):
                    val, kind = value_expr(p.get('PropertiesValue'), review, where)
                    sets.append({'prop': prop_var(p['PropertiesName']), 'raw': p['PropertiesName'].strip(), 'value': val, 'kind': kind,
                                 'text': (p.get('PropertiesValue') or '').strip()})
            if not sets:
                raise ConversionError('%s sets no property' % where)
            steps.append({'type': 'set', 'sets': sets, 'n': n})
        elif method.lower() == 'commit':
            steps.append({'type': 'commit', 'n': n})
        elif CALL_RE.match(method):
            callee = CALL_RE.match(method).group(1)
            args = [p for p in pages(s.get('pyParamArray')) if any(not blank(v) for k, v in p.items() if isinstance(v, str) and not k.startswith(('px', 'pz')))]
            steps.append({'type': 'call', 'n': n, 'callee': callee, 'processId': 'Activity_' + make_id(callee), 'args': len(args),
                          'inExport': find_rule(export_dir, 'Rule-Obj-Activity', callee, class_name) is not None})
        else:
            steps.append({'type': 'other', 'method': method, 'n': n, 'activity': act_name})
    return steps


def read(rule, export_dir, review, notes, condition_mode, ack_mapping):
    cls = text(rule.get('pxObjClass'))
    if cls.lower() != 'rule-declare-trigger':
        raise ConversionError('pxObjClass is %r, expected Rule-Declare-Trigger' % cls)
    name = text(rule.get('pyRuleName'))
    if not name:
        raise ConversionError('the Trigger rule has no name')
    klass = text(rule.get('pyClassName'))
    watched = [text(p.get('pyTriggerOnProperty')) for p in pages(rule.get('pyTriggerProperties')) if text(p.get('pyTriggerOnProperty'))]
    events = [text(p.get('pyTriggerAction')) for p in pages(rule.get('pyTriggers')) if text(p.get('pyTriggerAction'))]
    act_name = text(rule.get('pyActivityName'))
    if not watched and not events and not act_name:
        return None
    if '-data-' in klass.lower():
        raise ConversionError('the rule applies to the data class %s: a data object has no process instance, so the save event cannot be a call point '
                              '(a database trigger, change-data-capture or an application event is needed: redesign)' % klass)
    for ev in events:
        if ev.upper() not in EVENT_WORDS:
            raise ConversionError('the trigger event is stored as %r: only %s has been seen in a real export (the stored words for Saved, Deleted, '
                                  'Committed Save and Committed Delete have not been seen)' % (ev, ', '.join(sorted(EVENT_WORDS))))
    if not events:
        raise ConversionError('the rule stores no trigger event (pyTriggers is empty)')
    if not watched:
        raise ConversionError('the event is stored as %s without a property list: the meaning of an event without properties has not been seen in a real export' % events[0])
    if not act_name:
        raise ConversionError('no trigger activity is named (pyActivityName is empty)')
    if not blank(rule.get('pyPageContext')) or not blank(rule.get('pyPageContextClass')):
        raise ConversionError('a Page Context is set (%r): watching properties on a Page List / Group has not been seen in a real export' % rule.get('pyPageContext'))
    for d in as_list((rule.get('pyDefaultExpression') or {}).get('pyWhenChange') if isinstance(rule.get('pyDefaultExpression'), dict) else None):
        if isinstance(d, dict) and text(d.get('pyAddPageContext')).lower() == 'true':
            raise ConversionError('a watched property has "add page context" set: Page Context watching has not been seen in a real export')
    execute = text(rule.get('pyEvaluationBoundary'))
    if execute.upper() not in EXECUTE_BACKGROUND:
        raise ConversionError('the Execute option is stored as %r: only %s has been seen in a real export (the stored word for Immediately has not been seen)'
                              % (execute, ', '.join(sorted(EXECUTE_BACKGROUND))))
    props = []
    for w in watched:
        n = w.lstrip('.')
        if not re.fullmatch(r'[A-Za-z_]\w*', n):
            raise ConversionError('the watched property %r has subscripts or a page path: only plain top-level properties have been seen' % w)
        props.append({'raw': w, 'var': prop_var(n)})
    if not ack_mapping:
        review.append('the event is stored as "%s" with a property list: read as "saved and one of these properties changed" (no help page lists the word); confirm' % events[0])
        review.append('Execute is stored as %s: read as a background run (asynchronous, in another requestor): the process has a message start event; confirm and decide retries'
                      % execute)
    if len(props) > 1:
        review.append('several watched properties (%s): the activity runs once when any of them changed; confirm this is intended' % ', '.join(p['var'] for p in props))
    when_name = text(rule.get('pyTriggerWhen'))
    enabled = text(rule.get('pyConditionEnabled')).lower() == 'true'
    cond, cond_state = None, 'none'
    if when_name:
        if not enabled and condition_mode == 'ignore':
            cond_state = 'ignored'
            notes.append('--condition ignore: the stored when rule %s is ignored; the activity runs on every change' % when_name)
        else:
            cond = read_when(when_name, export_dir, klass)
            cond_state = 'applied'
            if not enabled and condition_mode == 'auto':
                review.append('the condition is stored with the flag "condition enabled" = false while the when rule %s is named: it is APPLIED here; if Pega ignores it, '
                              're-run with --condition ignore' % when_name)
    elif enabled:
        raise ConversionError('the condition is enabled but no when rule is named: an inline condition has not been seen in a real export')
    steps = read_activity(act_name, export_dir, klass, review, ack_mapping)
    if not steps:
        return None
    if any(s['type'] == 'commit' for s in steps) and not ack_mapping:
        review.append('the activity has a Commit step: it is dropped (every task completion is its own transaction in Camunda); confirm nothing relied on a partial commit')
    calls = [s for s in steps if s['type'] == 'call']
    if calls and not ack_mapping:
        review.append('Call steps (%s): each becomes a call activity to the process Activity_<name> (convert the called activity first%s)'
                      % (', '.join(c['callee'] for c in calls), '; not in the export: ' + ', '.join(c['callee'] for c in calls if not c['inExport']) if not all(c['inExport'] for c in calls) else ''))
    if any(c['args'] for c in calls):
        review.append('a Call step passes parameters: they are not converted; set them as variables before the call activity')
    others = [s for s in steps if s['type'] == 'other']
    if others:
        review.append('the activity has steps other than Property-Set, Call and Commit (%s): placeholders (%s) are generated; migrate them with the matching converter or by hand'
                      % (', '.join(sorted({s['method'] for s in others})), 'job worker' if TARGET == 'camunda8' else 'external task'))
    written = {p['prop'] for s in steps if s['type'] == 'set' for p in s['sets']}
    loop = [p['var'] for p in props if p['var'] in written]
    if loop:
        review.append('the activity writes the watched property %s (Pega warns this loops): the previous-value bookkeeping prevents a loop here, but check the intent' % ', '.join(loop))
    if text(rule.get('pyCircumstanceType')) not in ('', 'None'):
        review.append('the rule is circumstanced: circumstancing is not converted; convert each version separately')
    if not [s for s in steps if s['type'] != 'commit']:
        return None
    return {'name': name, 'id': make_id(name), 'key': rule.get('pzInsKey') or name, 'class': klass, 'props': props, 'cond': cond, 'cond_state': cond_state,
            'when_name': when_name, 'activity': act_name, 'steps': steps, 'event': events[0], 'execute': execute}


# --------------------------------------------------------------------------- call-point scan
def case_type_hits(export_dir, constant, klass):
    """Stages / child-case statuses of the case types whose status equals the constant (the engine writes pyStatusWork there)."""
    out = []
    for path in sorted(glob.glob(os.path.join(export_dir, 'other', 'Rule-Obj-CaseType', '*.xml'))):
        try:
            root = ET.parse(path).getroot()
        except ET.ParseError:
            continue
        name = ''
        ct_class = ''
        for c in root:
            if c.tag == 'pyRuleName':
                name = (c.text or '').strip()
            if c.tag == 'pyClassName':
                ct_class = (c.text or '').strip()
        if klass and ct_class.lower() != klass.lower():
            continue                                     # a case type of another class is not a place where this class is saved

        def walk(el, stage):
            st = stage
            for c in el:
                if c.tag == 'pyStageName' and (c.text or '').strip():
                    st = (c.text or '').strip()
            for c in el:
                if len(c) == 0:
                    if c.tag in CASE_STATUS_FIELDS and (c.text or '').strip() == constant:
                        out.append({'kind': 'case type status', 'rule': '%s (%s)' % (name, ct_class), 'field': c.tag, 'stage': st or None,
                                    'becomes': 'the end of that stage / the case end: start or call the Trigger process there'})
                else:
                    walk(c, st)
        walk(root, None)
    return out


def scan_call_points(export_dir, res):
    out = {}
    const = None
    if res['cond']:
        m = re.fullmatch(r'"(.*)"', res['cond']['value'])
        const = m.group(1) if m else None
    for p in res['props']:
        engine = p['var'].lower().startswith(('py', 'px', 'pz'))
        if engine:
            # a Pega system property: set by the case engine. Screens that only display it are not call points.
            hits = [h for h in scan_change_points(export_dir, p['var'], res['key']) if h['kind'] in ('activity Property-Set', 'Declare Expression target')]
            if const:
                hits += case_type_hits(export_dir, const, res['class'])
        else:
            hits = scan_change_points(export_dir, p['var'], res['key'])
        out[p['var']] = hits
    return out


# --------------------------------------------------------------------------- the process
def call_xml(res, node_id, name, pid):
    if TARGET == 'camunda8':
        return {'ext': '<zeebe:calledElement processId=%s propagateAllChildVariables="true"/>' % _q(pid)}
    return {'attrs': ' calledElement=%s camunda:calledElementBinding="latest"' % _q(pid), 'ext': '<camunda:in variables="all"/><camunda:out variables="all"/>'}


def action_nodes(res, retries):
    out = []
    for s in res['steps']:
        nid = 'Action_%d' % s['n']
        if s['type'] == 'set':
            out.append((nid, {'kind': 'task', 'name': ('Action step %d: set %s' % (s['n'], ', '.join(p['prop'] for p in s['sets'])))[:90], 'ext': set_ext(s['sets']),
                              'doc': 'Sets %s (Pega Property-Set).' % ', '.join('%s = %s' % (p['raw'], p['text']) for p in s['sets'])}))
        elif s['type'] == 'call':
            n = {'kind': 'call', 'name': ('Action step %d: call %s' % (s['n'], s['callee']))[:90],
                 'doc': 'Pega step "Call %s". Calls the process %s (the converted activity %s). Convert that activity first; no converter for activities exists yet.'
                        % (s['callee'], s['processId'], s['callee'])}
            n.update(call_xml(res, nid, n['name'], s['processId']))
            out.append((nid, n))
        elif s['type'] == 'other':
            job = 'pega-' + re.sub(r'[^a-z0-9]+', '-', s['method'].lower()).strip('-')
            if TARGET == 'camunda8':
                node = {'kind': 'service', 'ext': '<zeebe:taskDefinition type=%s retries="%d"/>' % (_q(job), retries), 'attrs': ''}
            else:
                node = {'kind': 'service', 'attrs': ' camunda:type="external" camunda:topic=%s' % _q(job)}
            node.update(name=('Action step %d: %s' % (s['n'], s['method']))[:90],
                        doc='PLACEHOLDER for the Pega step %s of the activity %s. A worker with %s %s must do what the step did; or migrate it with the matching skill.'
                            % (s['method'], s['activity'], 'job type' if TARGET == 'camunda8' else 'topic', job))
            out.append((nid, node))
    return out                                                  # Commit steps are dropped


def build_process(res, ttl, pv, retries):
    nodes, flows = {}, []
    y = 140

    def node(nid, kind, name, cx, cy, **kw):
        nodes[nid] = dict(kind=kind, name=name, cx=cx, cy=cy, **kw)

    def flow(src, dst, **kw):
        flows.append(dict(id='Flow_%d' % (len(flows) + 1), src=src, dst=dst, **kw))
    pid = 'Trigger_' + res['id']
    pn = ', '.join(p['var'] for p in res['props'])
    node('Start', 'start', 'Trigger %s called' % res['name'], 80, y)
    mattrs, mext = '', ''
    if TARGET == 'camunda7':
        mattrs = ' camunda:asyncBefore="true"'
        mext = '<camunda:failedJobRetryTimeCycle>R%d/PT10S</camunda:failedJobRetryTimeCycle>' % retries
    node('Start_Message', 'mstart', 'Trigger %s started (background)' % res['name'], 80, y - 100,
         attrs=mattrs, ext=mext, inner='<bpmn:messageEventDefinition messageRef="Message_%s"/>' % res['id'],
         doc='Fire-and-forget start (Pega Execute = %s). The start snippet in the report publishes the message %s.' % (res['execute'], pid))
    node('Gateway_Changed', 'gateway', ('Changed? %s' % pn)[:90], 240, y,
         doc='True when a watched property differs from its remembered previous value (%s_prev). The first value (no previous value) counts as a change.' % res['props'][0]['var'])
    flow('Start', 'Gateway_Changed')
    flow('Start_Message', 'Gateway_Changed')
    x = 240
    changed = OC.changed_expr(res['props'])
    chain = action_nodes(res, retries)
    cond_gw = None
    if res['cond']:
        x += 160
        cond_gw = 'Gateway_Condition'
        node(cond_gw, 'gateway', ('Condition: %s' % res['cond']['text'])[:90], x, y, doc='The when rule %s: %s' % (res['cond']['name'], res['cond']['text']))
        flow('Gateway_Changed', cond_gw, name='yes', cond=changed)
        yes_src, yes_cond = cond_gw, OC.cond_expr(res['cond'])
    else:
        yes_src, yes_cond = 'Gateway_Changed', changed
    prev_id, first = yes_src, True
    for nid, n in chain:
        x += 170
        node(nid, n.pop('kind'), n.pop('name'), x, y, **n)
        flow(prev_id, nid, name='yes' if first else None, cond=yes_cond if first else None)
        first = False
        prev_id = nid
    x += 170
    node('Task_Remember', 'task', ('Remember previous: %s' % ', '.join(p['var'] + '_prev' for p in res['props']))[:90], x, y, ext=set_ext(OC.remember_sets(res['props'])),
         doc='Stores the current value of each watched property so the same value does not fire the rule again.')
    if prev_id == yes_src:
        flow(yes_src, 'Task_Remember', name='yes', cond=yes_cond)
    else:
        flow(prev_id, 'Task_Remember')
    if cond_gw:
        flow(cond_gw, 'Task_Remember', name='no', default=True, route='under', lane=y + 110)
    node('End', 'end', 'Trigger %s done' % res['name'], x + 170, y)
    flow('Task_Remember', 'End')
    flow('Gateway_Changed', 'End', name='no', default=True, route='under', lane=y + 200)
    return OC.emit_bpmn(nodes, flows, pid, 'Trigger %s' % res['name'], ttl, pv, messages=[('Message_' + res['id'], pid)])


def start_snippets(res, retries):
    pid = 'Trigger_' + res['id']
    inline = OC.call_activity_xml({'id': res['id'], 'name': res['name']}).replace('OnChange_', 'Trigger_').replace('"OnChange ', '"Trigger ')
    if TARGET == 'camunda8':
        bg = ('<bpmn:serviceTask id="Start_%s" name="Start Trigger %s (background)"><bpmn:extensionElements><zeebe:taskDefinition type="pega-start-%s" retries="%d"/>'
              '</bpmn:extensionElements></bpmn:serviceTask>' % (res['id'], res['name'], make_id(res['id']).lower(), retries))
        how = ('a job worker of type pega-start-%s publishes the message %s with the process variables (the watched properties and their _prev values); '
               'Camunda 8 has no built-in publisher for a send step' % (make_id(res['id']).lower(), pid))
    else:
        bg = ('<bpmn:serviceTask id="Start_%s" name="Start Trigger %s (background)" camunda:asyncBefore="true" '
              'camunda:expression="${execution.getProcessEngineServices().getRuntimeService().startProcessInstanceByMessage(\'%s\', execution.getVariables())}"/>'
              % (res['id'], res['name'], pid))
        how = 'the expression starts a new instance by the message %s with the current variables (to verify on your engine version)' % pid
    return inline, bg, how


# --------------------------------------------------------------------------- driver
def convert(rule, export_dir, condition_mode='auto', ack_mapping=False):
    review, notes = [], []
    res = read(rule, export_dir, review, notes, condition_mode, ack_mapping)
    return res, review, notes


def summary(folder):
    rows = []
    for path in sorted(glob.glob(os.path.join(folder, 'other', 'Rule-Declare-Trigger', '*.xml'))):
        try:
            res, review, notes = convert(load_rule(path), folder)
            if res is None:
                code, why = 3, []
            else:
                build_process(res, None, None, 3)
                pts = scan_call_points(folder, res)
                total = sum(len(v) for v in pts.values())
                review.append('call points must be placed (%d candidate(s))' % total if total else 'no call point was found: the property is set by something this scan cannot see')
                code, why = 2, review
        except ConversionError as e:
            code, why = 1, [str(e)]
        rows.append({'file': os.path.basename(path), 'exit': code, 'why': why})
    n = len(rows)
    cnt = {c: sum(1 for r in rows if r['exit'] == c) for c in (0, 2, 3, 1)}
    pct = lambda x: round(100.0 * x / n, 1) if n else None  # noqa: E731
    return {'folder': folder, 'triggerRules': n, 'exit0_clean': cnt[0], 'exit2_needs_review': cnt[2], 'exit3_nothing': cnt[3], 'exit1_not_convertible_yet': cnt[1],
            'percentConvertible': pct(cnt[0] + cnt[2]), 'rules': rows,
            'note': 'every conversion needs review at least for the call points; "convertible" includes those that need review'}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('rule_xml', nargs='?')
    ap.add_argument('-o', '--output')
    ap.add_argument('--report')
    ap.add_argument('--export-dir')
    ap.add_argument('--summary')
    ap.add_argument('--condition', choices=('auto', 'apply', 'ignore'), default='auto')
    ap.add_argument('--retries', type=int, default=3)
    ap.add_argument('--ack-call-points', action='store_true')
    ap.add_argument('--ack-mapping', action='store_true')
    ap.add_argument('--platform-version', default=OC.PROFILE['platform_version'])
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
    report = {'input': args.rule_xml, 'target': TARGET, 'status': None, 'files': {}, 'review': [], 'notes': []}
    review, notes = report['review'], report['notes']

    def finish(code):
        report['exit'] = code
        text_ = json.dumps(report, indent=1, ensure_ascii=False)
        print(text_)
        if args.report:
            with open(args.report, 'w', encoding='utf-8') as f:
                f.write(text_ + '\n')
        return code

    try:
        rule = load_rule(args.rule_xml)
        if text(rule.get('pxObjClass')).lower() != 'rule-declare-trigger':
            raise ConversionError('pxObjClass is %r, expected Rule-Declare-Trigger' % text(rule.get('pxObjClass')))
        if not args.export_dir:
            if pages(rule.get('pyTriggerProperties')) or not blank(rule.get('pyActivityName')):
                raise ConversionError('--export-dir is required: the when rule and the activity of the Trigger are read from the export folder')
        res = read(rule, args.export_dir, review, notes, args.condition, args.ack_mapping)
        if res is None:
            report['status'] = 'empty'
            return finish(3)
        bpmn_text = build_process(res, ttl, args.platform_version, args.retries)
    except ConversionError as e:
        report.update(status='error', error=str(e))
        return finish(1)
    points = scan_call_points(args.export_dir, res)
    total = sum(len(v) for v in points.values())
    inline, bg, how = start_snippets(res, args.retries)
    pid = 'Trigger_' + res['id']
    report.update(trigger=res['name'], processId=pid, messageName=pid, event=res['event'], execute=res['execute'], executionMode='background',
                  watched=[p['var'] for p in res['props']],
                  condition={'state': res['cond_state'], 'whenRule': res['when_name'] or None, 'expression': OC.cond_expr(res['cond']) if res['cond'] else None},
                  activity=res['activity'],
                  actions=[{'step': s['n'], 'type': s['type'],
                            **({'sets': {p['prop']: p['value'] for p in s['sets']}} if s['type'] == 'set' else {}),
                            **({'method': s['method']} if s['type'] == 'other' else {}),
                            **({'callee': s['callee'], 'processId': s['processId'], 'calleeInExport': s['inExport']} if s['type'] == 'call' else {}),
                            **({'dropped': 'Commit: every task completion is its own transaction'} if s['type'] == 'commit' else {})} for s in res['steps']],
                  callPoints=points,
                  startSnippet={'background': bg, 'inlineCall': inline, 'how': how})
    if not args.ack_call_points:
        if total:
            review.append('call points must be placed: after each of the %d candidate(s) in "callPoints" add the background start (startSnippet.background) or, for a synchronous '
                          'call, the call activity (startSnippet.inlineCall); the report cannot say which ones Pega really fires on; re-run with --ack-call-points once done' % total)
        else:
            review.append('no call point was found for %s in the export: it is set by something this scan cannot see (a database load, Java step, data page or another application); '
                          'decide where %s is started, then re-run with --ack-call-points' % (', '.join(points), pid))
    notes.append('the process has two start events: a plain start (call it with a call activity) and a message start event named %s (fire and forget); '
                 'a Pega background trigger maps to the message start' % pid)
    notes.append('first value: when %s_prev does not exist yet, the first set counts as a change' % res['props'][0]['var'])
    notes.append('the previous value is kept in %s: a background start must pass these variables in the message (or the first run counts as a change)'
                 % ', '.join(p['var'] + '_prev' for p in res['props']))
    notes.append('not equivalent to a decision table: a trigger acts on an event, a decision is evaluated on the current value')
    if res['props'][0]['var'].lower().startswith(('py', 'px', 'pz')):
        notes.append('%s is a Pega system property set by the case engine: the call points come from the case type stages whose status equals the when-rule constant; '
                     'screens that only display it are not listed' % res['props'][0]['var'])
    notes.append('Camunda cannot reproduce Pega\'s transaction and failure semantics (not documented by Pega): a background start fails in its own job, which is retried (%d)' % args.retries)
    if TARGET == 'camunda8':
        notes.append('Camunda 8: Set Property steps are plain tasks with output mappings; the changed test uses is defined(...); a message start event process may also be '
                     'started with the create-instance API; verify these on your engine version')
    else:
        notes.append('Camunda 7: Set Property steps are plain tasks with camunda:inputOutput output parameters; conditions use JUEL (a missing variable is null); '
                     'the message start event is asynchronous with a retry cycle R%d/PT10S' % args.retries)
        if ttl is None:
            notes.append('no historyTimeToLive written: deployment fails on Camunda 7.20+ unless enforceHistoryTimeToLive=false')
    if review and not args.allow_review:
        report['status'] = 'needs_review'
        return finish(2)
    os.makedirs(args.output, exist_ok=True)
    bpmn = os.path.join(args.output, '%s.bpmn' % pid)
    with open(bpmn, 'w', encoding='utf-8', newline='\n') as f:
        f.write(bpmn_text)
    problems = validate_bpmn(bpmn)
    report['files']['bpmn'] = bpmn
    if problems:
        report.update(status='error', error='generated file failed validation', problems=problems)
        return finish(1)
    report['status'] = 'needs_review' if review else 'ok'
    return finish(2 if review else 0)


if __name__ == '__main__':
    sys.exit(main())
