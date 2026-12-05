#!/usr/bin/env python3
"""
Pega correspondence -> React e-mail components (same content, merge fields as props) + Camunda 7 / 8 sending.

usage:
  python convert_correspondence.py <xml_dir> <out_dir> [--camunda 7|8|both] [--scope app|all]
                                   [--verify --node-modules <dir with react, react-dom, esbuild>]

Writes <out_dir>/correspondence/:
  emails/<Name>.jsx            one React component per template (JSX tree == stored Pega HTML; merge fields -> data props)
  emails/fragments/<Name>.jsx  Rule-Corr-Fragment / paragraph includes
  emails/index.js              registry: Component, subject(data, params, sendId), meta (merge fields, lists, when rules)
  emails/_helpers.js, _runtime.js, conditions.js   get/fmt/list + When rules translated to JavaScript
  original/<Name>.html         the stored Pega body, byte-exact (audit / diff)
  correspondence.json          templates, every send site (who/when/subject/recipient/condition), triggers, accounts
  samples.json                 sample merge data used by the fidelity test
  camunda7/*.bpmn|fragment     external-task send steps (topic pega-send-correspondence) + conditions as JUEL
  camunda8/*.bpmn|fragment     job-worker send steps (type pega-send-correspondence) + conditions as FEEL
  worker/                      renderEmail.mjs, mailer.mjs, c7-worker.mjs, c8-worker.mjs, build-emails.mjs, package.json
  issues.json                  unsupported tags, untranslated conditions, source defects (wrong template guard, never-sent mails)

EXIT CODES (design principle: never guess silently - flag or stop; every flag names rule, field/method and exact reason)
  0 converted, nothing to review | 1 conversion error / unsupported rule type / unrecognised structure
  2 human review required: NO converted file unless --allow-review (exit code stays 2) | 3 nothing to convert (empty/placeholder rules)
  Flags: <out>/<feature>/issues.json and REVIEW_REQUIRED.md. Catalogue: pega-ui-foundation/references/review-flags.md

CAMUNDA 7 vs 8 (what differs in this feature - details in pega-ui-foundation/references/camunda-7-vs-8.md)
  send step   C7 external task (camunda:type="external", topic)  | C8 job worker (zeebe:taskDefinition type)
  parameters  C7 camunda:inputParameter                          | C8 zeebe:header
  guards      C7 JUEL ${..}                                      | C8 FEEL =.. (use a gateway before the task)
  worker      C7 worker/c7-worker.mjs                            | C8 worker/c8-worker.mjs (or RENDER_ONLY + Email connector)
  The React e-mail components are identical for both.
"""
import argparse
import json
import os
import re
import shutil

import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.abspath(os.environ.get('PEGA_UI_FOUNDATION') or os.path.join(HERE, '..', '..', 'pega-ui-foundation', 'scripts')))
import pegaxml as PX     # noqa: E402
import bpmn as BP        # noqa: E402
import pega_html as PH   # noqa: E402

TOPIC = 'pega-send-correspondence'
P_CORR = ['CorrName', 'pyCorrName', 'TemplateName', 'CorrespondenceName', 'pyCorrespondenceName', 'EmailTemplate', 'pyTemplateName']
P_TO = ['To', 'pyTo', 'ToAddress', 'EmailAddress', 'Recipient', 'Recipients', 'pyRecipients', 'ToList']
P_ROLE = ['PartyRole', 'pyPartyRole', 'Role']
P_SUBJ = ['Subject', 'pySubject', 'EmailSubject', 'MailSubject']
P_ACCT = ['EmailAccount', 'pyEmailAccount', 'Account', 'From']
P_CC, P_BCC = ['CC', 'Cc', 'pyCC'], ['BCC', 'Bcc', 'pyBCC']
TRIGGER_CLASSES = ['Rule-Obj-FlowAction', 'Rule-Obj-Flow', 'Rule-Async-JobScheduler', 'Rule-Async-QueueProcessor',
                   'Rule-Declare-Trigger', 'Rule-Obj-CaseType', 'Rule-Notification', 'Rule-Agent-Queue', 'Rule-Obj-Activity']


def norm(s):
    return re.sub(r'[^a-z0-9]', '', (s or '').lower())


def params_of(el):
    """{param name: value} from a pyStepsCallParams / pyCallParams element (child tag = parameter name)."""
    out = {}
    if el is None:
        return out
    for c in el:
        name = c.get('name') if c.tag == 'prop' else c.tag
        if len(c) == 0 and c.get('null') != 'true' and (c.text or '').strip():
            out[name] = c.text.strip()
    return out


def pick(d, names):
    low = {k.lower(): v for k, v in d.items()}
    for n in names:
        if n.lower() in low:
            return low[n.lower()]
    return None


# ------------------------------------------------------------------ expression (string) -> JS template literal
def string_expr_js(expr, param_env):
    """Pega string expression  "Refund - Case " + .pyID + Param.X   ->  JS expression using d / params."""
    if expr is None:
        return None, None
    e = expr.strip()
    if e.lower().startswith('param.') and e[6:] in param_env and param_env[e[6:]] != e:
        return string_expr_js(param_env[e[6:]], param_env)
    toks = re.findall(r'"((?:[^"\\]|\\.)*)"|(\+)|(%s)|(\S+)' % PH.REF_RE, e)
    parts, bad = [], None
    for lit, plus, ref, other in toks:
        if plus:
            continue
        if ref:
            if ref.lower().startswith('param.'):
                k = ref[6:]
                if k in param_env and param_env[k] != ref:
                    sub, b2 = string_expr_js(param_env[k], param_env)
                    if sub:
                        parts.append('${%s}' % sub[1:-1] if sub.startswith('`') else '${%s}' % sub)
                        continue
                parts.append('${fmt(get(params, %s))}' % json.dumps(PH._path(k)))
            else:
                parts.append('${fmt(get(d, %s))}' % json.dumps(PH._path(ref.lstrip('.'))))
        elif other:
            bad = other
            break
        else:
            parts.append(lit.replace('\\"', '"').replace('`', '\\`').replace('${', '\\${'))
    if bad:
        return None, 'cannot translate %r in %s' % (bad, expr)
    if not toks:
        return None, 'empty expression'
    return '`%s`' % ''.join(parts), None


# ------------------------------------------------------------------ discovery
def find_send_sites(repo, whens, issues):
    """Every place a correspondence is sent: activity steps and flow shapes that pass a template name."""
    sends, activities = [], {}
    for r in repo.rules('Rule-Obj-Activity'):
        with PX.guard(issues, r, 'activity scan'):
            aname = r.t('pyActivityName') or r.name.split(' ')[-1]
            steps, env = [], {}
            for i, pg in enumerate(r.pages('pySteps'), 1):
                method = r.t('pyStepsActivityName', el=pg) or ''
                when = None
                for pc in r.pages('pyStepsPreCondParams', el=pg):
                    when = r.t('pyStepsPreCondParamsWhen', el=pc) or when
                when = when or r.t('pyStepsWhen', el=pg)
                sets = []
                for pa in r.pages('pyParamArray', el=pg):
                    n, v = r.t('PropertiesName', el=pa), r.t('PropertiesValue', el=pa)
                    if n:
                        sets.append((n, v))
                        if n.lower().startswith('param.'):
                            env.setdefault(n[6:], {})[when or '*'] = v
                call = params_of(pg.find('pyStepsCallParams'))
                steps.append(dict(step=i, method=method, when=when, sets=sets, call=call))
                corr = pick(call, P_CORR)
                if corr:
                    # parameters visible at this step: unconditional ones + ones set under the same When
                    penv = {k: (v.get(when) or v.get('*')) for k, v in env.items() if (v.get(when) or v.get('*'))}
                    sends.append(dict(id='%s#%d' % (aname, i), site='activity', activity=aname, activity_rule=r.ref(), step=i,
                                      method=method, template=corr.strip('"'), to=pick(call, P_TO), party_role=pick(call, P_ROLE),
                                      cc=pick(call, P_CC), bcc=pick(call, P_BCC),
                                      subject_expression=pick(call, P_SUBJ), account=(pick(call, P_ACCT) or '').strip('"') or None,
                                      condition_when=when, param_env=penv))
            activities[aname.upper()] = dict(name=aname, rule=r.ref(), steps=steps, param_env=env, sets_subject=any(
                n.lower().endswith('subject') for s in steps for n, _ in s['sets']))
    for f in repo.rules('Rule-Obj-Flow'):
        with PX.guard(issues, f, 'flow send-shape scan'):
            for s in f.pages('pyModelProcess/pyShapes'):
                for holder in [s.find('pyCallParams'), s.find('pzRuleParamsHolder'), s.find('pyParameters')]:
                    call = params_of(holder)
                    corr = pick(call, P_CORR)
                    if corr:
                        sends.append(dict(id='%s/%s' % (f.name, s.tag), site='flow-shape', flow=f.name, flow_rule=f.ref(), shape=s.tag,
                                          shape_name=f.t('pyMOName', el=s), implementation=f.t('pyImplementation', el=s),
                                          template=corr.strip('"'), to=pick(call, P_TO), party_role=pick(call, P_ROLE),
                                          cc=pick(call, P_CC), bcc=pick(call, P_BCC), subject_expression=pick(call, P_SUBJ),
                                          account=(pick(call, P_ACCT) or '').strip('"') or None, condition_when=None, param_env={}))
    return sends, activities


def find_triggers(repo, activity_names):
    """activity name -> how it runs (flow action submit, flow step, schedule, queue, declare trigger)."""
    trig = {a: [] for a in activity_names}
    pats = {a: re.compile(r'(?<![\w])%s(?![\w])' % re.escape(a), re.I) for a in activity_names}
    for cls in TRIGGER_CLASSES:
        for r in repo.rules(cls):
            for e in r.el.iter():
                if len(e) or not e.text or e.get('null') == 'true':
                    continue
                tag = e.tag
                if not ('Activity' in tag or tag in ('pyImplementation', 'pyActivityName', 'pyLocalActionActivity')):
                    continue
                for a, p in pats.items():
                    if p.fullmatch(e.text.strip()) and not (cls == 'Rule-Obj-Activity' and (r.t('pyActivityName') or '').upper() == a.upper()):
                        kind = {'Rule-Obj-FlowAction': 'after-form-submit', 'Rule-Obj-Flow': 'flow-step',
                                'Rule-Async-JobScheduler': 'schedule', 'Rule-Async-QueueProcessor': 'queue',
                                'Rule-Declare-Trigger': 'declare-trigger', 'Rule-Obj-Activity': 'called-by-activity'}.get(cls, cls)
                        t = dict(kind=kind, rule=r.ref(), property=tag)
                        if cls == 'Rule-Async-JobScheduler':
                            t.update(enabled=r.t('pyIsEnabled'), frequency=r.t('pyRecurringFrequency') or r.t('pyMode'),
                                     schedule=r.scalars(r.node('pySchedule')) if r.node('pySchedule') is not None else None)
                        if cls == 'Rule-Obj-FlowAction':
                            t['flow_action'] = r.name.split(' ')[-1]
                        trig[a].append(t)
    for a in trig:
        uniq = {json.dumps(t, sort_keys=True): t for t in trig[a]}
        trig[a] = list(uniq.values())
    return trig


def sample_for(paths):
    """Nested sample data where every merge field holds a recognisable value «path»; lists get two rows."""
    data = {}
    for p in paths:
        parts = p.split('.')
        cur = data
        trail = []
        for i, part in enumerate(parts):
            last = i == len(parts) - 1
            if part.endswith('[]'):
                key = part[:-2]
                trail.append(key)
                lst = cur.setdefault(key, [{}, {}]) if isinstance(cur, dict) else [{}, {}]
                rest = '.'.join(parts[i + 1:])
                for n, row in enumerate(lst):
                    sub = sample_for([rest]) if rest else {}
                    _merge(row, _tag(sub, '%s[%d]' % ('.'.join(trail), n)))
                break
            trail.append(part)
            if last:
                cur[part] = '«%s»' % '.'.join(trail)
            else:
                cur = cur.setdefault(part, {})
    return data


def _tag(o, prefix):
    if isinstance(o, dict):
        return {k: _tag(v, prefix) for k, v in o.items()}
    if isinstance(o, list):
        return [_tag(v, prefix) for v in o]
    return o.replace('«', '«%s.' % prefix, 1) if isinstance(o, str) else o


def _merge(a, b):
    for k, v in b.items():
        if isinstance(v, dict) and isinstance(a.get(k), dict):
            _merge(a[k], v)
        else:
            a[k] = v


# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('xml_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--camunda', default='both', choices=['7', '8', 'both'])
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--allow-review', action='store_true', help='write converted files even when human review is required (exit 2) or errors exist (exit 1); the exit code is unchanged')
    ap.add_argument('--verify', action='store_true', help='render every component with React and compare with the Pega source')
    ap.add_argument('--node-modules', default=os.environ.get('PEGA_UI_NODE_MODULES'))
    a = ap.parse_args()

    repo = PX.Repo(a.xml_dir, a.scope)
    issues = PX.Issues()
    whens = repo.when_rules()
    final = os.path.join(a.out_dir, 'correspondence')
    out = final + '.staging'            # everything is written here first; PX.finalize() decides what reaches `final`
    shutil.rmtree(PX.longpath(out), ignore_errors=True)

    # ---- templates + fragments
    templates, fragments = {}, {}
    taken = set()

    def cid(name, prefix=''):
        base = prefix + PX.ident(name)
        c, n = base, 2
        while c in taken:
            c, n = '%s%d' % (base, n), n + 1
        taken.add(c)
        return c

    for cls in ('Rule-Corr-Fragment', 'Rule-HTML-Fragment'):
        for r in repo.rules(cls):
            body = r.raw_text('pySourceStream') or r.raw_text('pyHTMLStream') or ''
            fragments[r.name.upper()] = dict(name=r.name, rule=r, body=body, component=cid(r.name, 'Frag'))
    for r in repo.rules('Rule-Obj-Corr'):
        with PX.guard(issues, r, 'template read'):
            name = r.t('pyStreamName') or r.name
            ctype = r.t('pyCorrType') or r.ins_name.split('!')[-1].title()
            body = r.raw_text('pySourceStream')
            if body is None or not body.strip():
                issues.add('info', 'empty-template', 'correspondence %s has an empty body - not converted' % name, r)
                continue
            key = name.upper() if ctype.lower() == 'email' else '%s!%s' % (name.upper(), ctype.upper())
            templates[key] = dict(name=name, type=ctype, rule=r, body=body, applies_to=r.applies_to,
                                  component=cid(name if ctype.lower() == 'email' else '%s %s' % (name, ctype)))
    known = {k: f['component'] for k, f in fragments.items()}

    # ---- sends + triggers
    sends, activities = find_send_sites(repo, whens, issues)
    trig = find_triggers(repo, [s['activity'] for s in sends if s['site'] == 'activity'] + [a['name'] for a in activities.values()])
    for s in sends:
        s['triggers'] = trig.get(s.get('activity'), []) if s['site'] == 'activity' else [dict(kind='flow-step', rule=s['flow_rule'])]
        penv = s.pop('param_env')
        for key in ('to', 'cc', 'bcc', 'party_role', 'account'):       # Param.X -> value set by an earlier step
            v = (s.get(key) or '').strip()
            for _ in range(3):
                if v.lower().startswith('param.') and penv.get(v[6:]):
                    v = penv[v[6:]].strip()
            if v:
                s[key] = v.strip('"') if key == 'account' else v
        js, err = string_expr_js(s['subject_expression'], penv)
        s['subject_js'] = js
        if s['subject_expression'] and err:
            issues.add('warning', 'subject-not-translated', 'the Subject expression %r cannot be translated (%s); the mail would have NO subject '
                       'until a human writes it' % (s['subject_expression'], err), s.get('activity_rule') or s.get('flow_rule'),
                       where='Subject parameter of send %s' % s['id'])
        if s['condition_when']:
            s['condition'] = PX.translate(s['condition_when'], whens)
        to = (s.get('to') or '').strip()
        s['recipient'] = (dict(kind='literal', value=to.strip('"')) if to.startswith('"') else
                          dict(kind='property', path=PH._path(to.lstrip('.'))) if to.startswith('.') else
                          dict(kind='param', name=to[6:]) if to.lower().startswith('param.') else
                          dict(kind='party-role', role=s['party_role']) if s.get('party_role') else
                          dict(kind='unknown', raw=to or None))
        send_rule = s.get('activity_rule') or s.get('flow_rule')
        if s['recipient']['kind'] == 'unknown':
            issues.add('warning', 'recipient-unresolved', 'the recipient (%r) is not a literal, a case property, a Param set by an earlier step, or a work-party '
                       'role; NO address is assumed - the worker will refuse to send until it is configured' % (to or None), send_rule,
                       where='To parameter of send %s' % s['id'])
        elif s['recipient']['kind'] == 'param':
            issues.add('warning', 'recipient-unresolved', 'the recipient is the parameter %r which no earlier step of the activity sets; it is read from '
                       'the process variable of that name at run time' % to, send_rule, where='To parameter of send %s' % s['id'])
        elif s['recipient']['kind'] == 'party-role':
            issues.add('warning', 'party-role-assumed', 'the recipient is the work-party role %r. Pega\'s party structure is not in the export; the '
                       'worker reads variables.parties.%s.email (or pyWorkParty.%s.pyEmail1) - the process must store the party e-mail there'
                       % (s['party_role'], s['party_role'], s['party_role']), send_rule, where='PartyRole parameter of send %s' % s['id'])
        tkey = s['template'].upper()
        if tkey not in templates:
            issues.add('warning', 'send-unknown-template', 'the send step names template %r which is not in the export, or has an empty body; '
                       'no component can be generated for it' % s['template'], send_rule, where='CorrName parameter of send %s' % s['id'])

    # ---- defects (generic rules, no app names)
    by_act = {}
    for s in sends:
        if s['site'] == 'activity':
            by_act.setdefault(s['activity'], []).append(s)
    for act, ss in by_act.items():
        guarded = [s for s in ss if s['condition_when']]
        matching = [s for s in guarded if norm(s['condition_when']) in norm(s['template']) or norm(s['template']) in norm(s['condition_when'])]
        if len(guarded) >= 2 and len(matching) >= len(guarded) / 2:
            env = activities[act.upper()]['param_env']
            for s in guarded:
                if s not in matching:
                    own = next((w for w in whens if norm(w) == norm(s['template'])), None)
                    intended = {k: v[w] for k, v in env.items() for w in v if own and norm(w) == norm(own)}
                    issues.add('defect', 'send-guard-mismatch',
                               'activity %s step %d sends template %s but is guarded by When %s (%s) - the other steps pair each '
                               'template with its own When; probably a copy/paste error. As exported, Pega sends it in the %s case '
                               'with that case\'s subject; intended guard is probably When %s%s' % (
                                   act, s['step'], s['template'], s['condition_when'], (s.get('condition') or {}).get('expanded'),
                                   s['condition_when'], whens[own]['name'] if own else '?',
                                   ' with Param values %s' % intended if intended else ''),
                               s['activity_rule'], send=s['id'], probable_guard=whens[own]['name'] if own else None,
                               probable_params=intended or None)
    sending = {s['activity'].upper() for s in sends if s['site'] == 'activity'}
    for a_up, act in activities.items():
        t = trig.get(act['name'], [])
        if any(x['kind'] in ('schedule', 'queue') for x in t) and a_up not in sending and act['sets_subject']:
            issues.add('defect', 'scheduled-activity-sends-nothing', 'activity %s runs on a schedule/queue and sets a mail subject '
                       'but has no send step - no mail is ever sent; nothing is generated for it (not guessed)' % act['name'], act['rule'],
                       where='activity %s (no Call SendSimpleEmail step)' % act['name'])
        for x in t:
            if x['kind'] == 'schedule' and str(x.get('enabled')).lower() == 'false':
                issues.add('info', 'scheduler-disabled', 'job scheduler %s (runs %s) is disabled in Pega; no timer is generated for it' % (x['rule'], act['name']))
    sent = {s['template'].upper() for s in sends}
    for k, t in templates.items():
        if k.split('!')[0] not in sent:
            issues.add('info', 'template-never-sent', 'template %s is not sent by any activity/flow in the export '
                       '(may be sent by a notification, a platform rule or not at all)' % t['name'], t['rule'])

    # ---- notifications
    notifications = []
    for r in repo.rules('Rule-Notification'):
        with PX.guard(issues, r, 'notification'):
            raw = r.xml()
            notifications.append(dict(rule=r.ref(), name=r.name, subject=r.t('pyNotificationSubject'), message=r.t('pyMessage'),
                                      email_template=r.t('pyCorrespondence') or r.t('pyCorrName'),
                                      channels=sorted(set(re.findall(r'<(Email|Gadget|MobilePush|Push|Web)\b', raw))),
                                      recipients=re.findall(r'<pyNotificationRecipientPrope\w*[^>]*>([^<]+)<', raw)))
            if not r.t('pyMessage') and not r.t('pyCorrespondence'):
                issues.add('info', 'notification-stub', 'notification %s has no message and no e-mail template (placeholder rule, nothing to convert)' % r.name, r)
            else:
                issues.add('warning', 'notification-not-implemented', 'Pega notification rule: channels %s are recorded in correspondence.json but NO worker, '
                           'BPMN step or React component is generated for in-app/push delivery or its recipients' % (', '.join(notifications[-1]['channels']) or 'none found'),
                           r, where='notification %s' % r.name)

    # ---- e-mail accounts (never copy secrets)
    accounts = []
    for r in repo.rules('Data-EmailAccount'):
        with PX.guard(issues, r, 'e-mail account'):
            sc = r.scalars()
            accounts.append(dict(name=r.ins_name.split('!')[-1], rule=r.ref(),
                                 settings={k: v for k, v in sc.items() if re.search(r'host|port|address|ssl|tls|protocol|from|user', k, re.I)
                                           and not re.search(r'pass|secret|token|key', k, re.I)},
                                 note='password/secret not copied - configure via environment / Camunda secrets'))

    # ---- inbound e-mail services (e-mail -> work / activity). Recorded, never implemented: no mailbox listener is invented.
    services = []
    for r in repo.rules('Rule-Service-Email'):
        with PX.guard(issues, r, 'inbound e-mail service'):
            services.append(dict(rule=r.ref(), name=r.name, creates_work=(r.t('pyIsCreateWork') or '').lower() == 'true',
                                 work_class=r.t('pyPrimaryPageClass') or r.t('pyCusClass'), activity=r.t('pyServiceActivity'),
                                 method=r.t('pyCusMethod'), execution_mode=r.t('pyExecutionMode')))
            issues.add('warning', 'inbound-email-service-not-implemented',
                       'Pega e-mail service %s (%s%s) turns incoming e-mail into %s; it is recorded in correspondence.json but NO mailbox listener, '
                       'Camunda message start event or connector is generated - decide how inbound e-mail starts the process (Camunda 8 inbound e-mail '
                       'connector, or a poller that starts the process / correlates a message)' % (
                           r.name, 'activity ' + (r.t('pyServiceActivity') or '?'), ', class ' + (r.t('pyPrimaryPageClass') or r.t('pyCusClass') or '?'),
                           'new work' if (r.t('pyIsCreateWork') or '').lower() == 'true' else 'a service activity call'),
                       r, where='service %s' % r.name)

    # ---- emit React
    ed = os.path.join(out, 'emails')
    PX.write_text(os.path.join(ed, '_helpers.js'), HELPERS_JS)
    PX.write_text(os.path.join(ed, '_runtime.js'), RUNTIME_JS)
    parsed_frag = {}
    for k, fr in fragments.items():
        with PX.guard(issues, fr['rule'], 'fragment conversion'):
            tree, doctype, probs = PH.parse(fr['body'])
            parsed_frag[k] = tree
            res = PH.to_jsx(tree, known)
            for p in probs + res['problems']:
                issues.add('warning', 'template-markup', 'fragment content not carried over: %s' % p, fr['rule'], where='fragment %s body' % fr['name'])
            PX.write_text(os.path.join(ed, 'fragments', fr['component'] + '.jsx'),
                          component_src(fr['component'], fr['rule'], res, 'Rule-Corr-Fragment', fragment=True))
            fr['jsx'] = res
    all_whens, model_templates, samples = set(), {}, {}
    for k, t in sorted(templates.items()):
        with PX.guard(issues, t['rule'], 'template conversion'):
            tree, doctype, probs = PH.parse(t['body'])
            res = PH.to_jsx(tree, known)
            for p in probs + res['problems']:
                issues.add('warning', 'template-markup', 'template content not carried over: %s' % p, t['rule'], where='template %s body' % t['name'])
            all_whens.update(res['whens'])
            for inc, _ in res['includes']:
                all_whens.update(fragments[inc.upper()]['jsx']['whens'])
            PX.write_text(os.path.join(ed, t['component'] + '.jsx'), component_src(t['component'], t['rule'], res, t['type'], doctype=doctype))
            PX.write_text(os.path.join(out, 'original', t['component'] + '.html'), t['body'])
            my_sends = [s for s in sends if s['template'].upper() == k.split('!')[0]]
            mf = set(res['merge_fields'])
            for inc, _ in res['includes']:
                mf.update(fragments[inc.upper()]['jsx']['merge_fields'])
            for f in sorted(mf):
                top = f.split('.')[0].replace('[]', '')
                pinfo = repo.prop_info(f.split('.')[-1].replace('[]', ''), t['applies_to']) if '.' not in f else None
                if pinfo and (pinfo.get('type') or '') in ('Date', 'DateTime', 'TimeOfDay', 'Decimal', 'Double', 'Integer'):
                    issues.add('warning', 'merge-field-format-assumed', 'the value of %s (%s property) is printed as stored (plain number / ISO date). Pega applies the '
                               'property display format (currency, decimals, date pattern) when it renders the mail; that format is NOT in the template and was '
                               'not guessed - agree the format and implement it in emails/_helpers.js fmt()' % (f, pinfo['type']), t['rule'], field=f)
                if not repo.prop(top) and not top.startswith(('py', 'px', 'pz')):
                    issues.add('warning', 'merge-field-not-defined', 'merge field %s has no Rule-Obj-Property in the export (typo, or defined in a built-on '
                               'application): its value format cannot be verified' % f, t['rule'], field=f)
            model_templates[t['component']] = dict(
                pega_name=t['name'], type=t['type'], rule=t['rule'].ref(), applies_to=t['applies_to'], merge_fields=sorted(mf),
                lists=res['lists'], when_rules=res['whens'], includes=[c for _, c in res['includes']], doctype=doctype,
                sends=[s['id'] for s in my_sends], file='emails/%s.jsx' % t['component'], original='original/%s.html' % t['component'])
            samples[t['component']] = dict(data=sample_for(sorted(mf)), params={})
    # conditions.js (When rules used by templates + by send steps)
    all_whens.update(s['condition_when'] for s in sends if s.get('condition_when'))
    PX.write_text(os.path.join(ed, 'conditions.js'), conditions_src(all_whens, whens, issues))
    PX.write_text(os.path.join(ed, 'index.js'), registry_src(model_templates, sends))

    # ---- Camunda
    for tgt in BP.targets(a.camunda):
        d = os.path.join(out, 'camunda%s' % tgt)
        frag_items = []
        for s in sends:
            comp = templates.get(s['template'].upper(), {}).get('component')
            if not comp:
                continue
            rec = s['recipient']
            params = dict(template=comp, sendId=s['id'])
            if rec['kind'] == 'literal':
                params['to'] = rec['value']
            elif rec['kind'] == 'property':
                params['toVariable'] = rec['path']
            elif rec['kind'] == 'party-role':
                params['toPartyRole'] = rec['role']
            if s.get('account'):
                params['account'] = s['account']
            tid = 'send_%s' % PX.slug(s['id'], '_')
            doc = 'Pega %s step %s (%s); triggers: %s' % (s.get('activity') or s.get('flow'), s.get('step') or s.get('shape'),
                                                         s['template'], ', '.join(x['kind'] for x in s['triggers']) or 'none found')
            task = BP.service_task(tgt, tid, 'Send %s' % s['template'], TOPIC, params, documentation=doc)
            if s.get('condition') and BP.condition(tgt, s['condition']).startswith('<!--'):
                issues.add('warning', 'guard-not-translated', 'the send guard %r cannot be expressed in %s; the BPMN contains only a TODO comment, so the mail '
                           'would be sent UNCONDITIONALLY until a gateway condition is written' % (s['condition_when'], 'JUEL (Camunda 7)' if tgt == '7' else 'FEEL (Camunda 8)'),
                           s.get('activity_rule') or s.get('flow_rule'), where='guard of send %s' % s['id'])
            if s.get('condition'):
                frag_items.append('<!-- guard for %s: %s -->' % (tid, (s['condition'].get('expanded') or s['condition_when']).replace('--', '-')))
                frag_items.append('<!-- %s -->' % BP.condition(tgt, s['condition']).replace('--', '-'))
            frag_items.append(task)
            PX.write_text(os.path.join(d, '%s.bpmn' % tid), BP.sequence_process(tgt, 'Mail_%s' % PX.slug(s['id'], '_'), 'Send %s' % s['template'],
                                                                                  [(tid, task)], documentation='Demo/test process for one mail send'))
        if frag_items:     # no send sites -> no snippet file
            PX.write_text(os.path.join(d, 'send-tasks.fragment.xml'), BP.wrap_fragment(tgt, frag_items, 'Mail send tasks (Camunda %s)' % tgt))
        for act, ts in trig.items():
            for x in ts:
                if x['kind'] == 'schedule' and act.upper() in sending:
                    cyc = 'R/P1D' if 'day' in str(x.get('frequency') or '').lower() else 'R/PT1H'
                    PX.write_text(os.path.join(d, 'schedule_%s.bpmn' % PX.slug(act, '_')), BP.sequence_process(
                        tgt, 'Schedule_%s' % PX.slug(act, '_'), 'Scheduled %s' % act, [],
                        start_xml=BP.timer_start('start', 'Every %s' % (x.get('frequency') or '?'), cyc),
                        documentation='From %s (Pega frequency %s, enabled=%s). Add a call activity / send loop over open cases.' % (
                            x['rule'], x.get('frequency'), x.get('enabled'))))

    # ---- worker + model
    wd = os.path.join(out, 'worker')
    shutil.copytree(os.path.join(HERE, '..', 'assets', 'worker'), wd)
    shutil.copy(os.path.join(HERE, '..', 'assets', 'react', 'MailPreview.jsx'), ed)
    PX.write_json(os.path.join(out, 'samples.json'), samples)
    model = dict(templates=model_templates, fragments={f['component']: dict(pega_name=f['name'], rule=f['rule'].ref()) for f in fragments.values()},
                 sends=sends, activities={k: dict(name=v['name'], rule=v['rule'], triggers=trig.get(v['name'], [])) for k, v in activities.items()},
                 notifications=notifications, email_accounts=accounts, email_services=services, worker_topic=TOPIC)
    PX.write_json(os.path.join(out, 'correspondence.json'), model)

    # parse round-trip always runs (pure Python); the React render half needs --verify + node_modules
    import verify_correspondence as VC
    result = VC.verify(out, templates, parsed_frag, a.node_modules if a.verify else None, issues)
    BP.write_notes(out, 'correspondence', a.camunda)
    PX.report_load_errors(repo, issues)
    code = PX.finalize(issues, final, out, 'correspondence', a.allow_review, converted=len(model_templates) + len(sends) + len(notifications))
    print('correspondence: %d templates, %d fragments, %d send sites, %d notifications | exit %d (%s) | issues %s%s -> %s' % (
        len(model_templates), len(fragments), len(sends), len(notifications), code, PX.EXIT_MEANING[code], issues.summary(),
        (' | fidelity %s' % result['summary']) if result else '', final))
    sys.exit(code)


def component_src(comp, rule, res, ctype, fragment=False, doctype=None):
    imports = ''.join("import %s from '%s%s';\n" % (c, './fragments/' if not fragment else './', c) for _, c in res['includes'])
    meta = dict(pegaRule=rule.ref(), type=ctype, mergeFields=res['merge_fields'], lists=res['lists'], whenRules=res['whens'],
                doctype=doctype)
    rt = "'../_runtime'" if fragment else "'./_runtime'"
    return ('// GENERATED by convert_correspondence.py from %s\n'
            '// The JSX below is the stored Pega template, element for element. Merge fields read from `data` (case variables),\n'
            '// `params` (Pega Param.*), and `when` evaluates Pega When rules (see conditions.js). Edit freely after migration.\n'
            "import React from 'react';\n"
            'import { get, fmt, list, present, whenRule, missingFragment } from %s;\n%s\n'
            'export const meta = %s;\n\n'
            'export default function %s({ data = {}, params = {}, when = whenRule }) {\n'
            '  const d = data;\n'
            '  return (\n    <>\n%s\n    </>\n  );\n}\n') % (rule.ref(), rt, imports, json.dumps(meta, ensure_ascii=False), comp, res['body'])


def conditions_src(names, whens, issues):
    lines = ['// GENERATED: Pega When rules -> JavaScript. Key = When rule name (upper case).',
             "import { get, isBlank } from './_helpers';", '', 'export const CONDITIONS = {']
    for n in sorted(names):
        tr = PX.translate(n, whens)
        if tr.get('js'):
            lines.append('  // %s  (%s)' % (tr.get('expanded') or n, tr.get('when_rule') and 'When rule ' + tr['when_rule'] or 'expression'))
            lines.append('  %s: (d, params) => %s,' % (json.dumps(n.upper()), tr['js']))
        else:
            wr = whens.get(n.upper(), {})
            issues.add('warning', 'when-not-translated', 'When %r could not be translated to JavaScript (%s); conditions.js throws "not migrated" for it '
                       'instead of guessing' % (n, tr.get('error') or tr.get('untranslated')), wr.get('rule') or 'When rule %s' % n, where='When rule %s' % n)
            lines.append('  // TODO %s: %s' % (n, tr.get('error') or tr.get('untranslated')))
            lines.append("  %s: () => { throw new Error('When rule %s is not migrated'); }," % (json.dumps(n.upper()), n.replace("'", '')))
    lines.append('};')
    return '\n'.join(lines) + '\n'


def registry_src(model, sends):
    lines = ['// GENERATED registry: template id -> component, subject builder, metadata.',
             "import { get, fmt } from './_helpers';"]
    for c in model:
        lines.append("import %s, { meta as %sMeta } from './%s';" % (c, c, c))
    lines += ['', 'export const EMAILS = {']
    for c, m in model.items():
        subs = {s['id']: s['subject_js'] for s in sends if s['id'] in m['sends'] and s.get('subject_js')}
        lines.append('  %s: {' % c)
        lines.append('    Component: %s,' % c)
        lines.append('    meta: %sMeta,' % c)
        lines.append('    pegaName: %s,' % json.dumps(m['pega_name']))
        lines.append('    subjects: {')
        for sid, js in subs.items():
            lines.append('      %s: (d, params = {}) => %s,' % (json.dumps(sid), js))
        lines.append('    },')
        lines.append('  },')
    lines += ['};', '',
              '// subject for a send site; falls back to the first known subject, then to the Pega template name',
              'export function subjectFor(id, data, params = {}, sendId) {',
              '  const e = EMAILS[id];',
              '  if (!e) throw new Error(`Unknown e-mail template ${id}`);',
              '  const fn = (sendId && e.subjects[sendId]) || Object.values(e.subjects)[0];',
              '  return fn ? fn(data, params) : e.pegaName;',
              '}', '']
    return '\n'.join(lines)


HELPERS_JS = r"""// GENERATED helpers shared by the e-mail components and conditions (no React import).
export function get(obj, path) {
  if (obj == null || path == null || path === '') return obj;
  return String(path).split('.').reduce((o, k) => (o == null ? undefined : (Array.isArray(o) && /^\d+$/.test(k) ? o[Number(k)] : o[k])), obj);
}
export const present = (v) => !(v == null || v === '' || (Array.isArray(v) && v.length === 0));
export const isBlank = (v) => !present(v);
// Pega formatted values with the property's display format; here values print as stored. Adjust in one place.
export function fmt(v) {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  return String(v);
}
export const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
export const missingFragment = (name) => `[missing fragment ${name}]`;
"""

RUNTIME_JS = r"""// GENERATED runtime for migrated Pega correspondence.
import { CONDITIONS } from './conditions';
export { get, fmt, list, present, isBlank, missingFragment } from './_helpers';

// Evaluate a Pega When rule by name (or a raw condition key) against the current page `d`.
export function whenRule(name, d, params = {}) {
  const fn = CONDITIONS[String(name).toUpperCase()];
  if (!fn) throw new Error(`When rule ${name} not migrated - add it to conditions.js`);
  return Boolean(fn(d || {}, params || {}));
}
"""

if __name__ == '__main__':
    main()
