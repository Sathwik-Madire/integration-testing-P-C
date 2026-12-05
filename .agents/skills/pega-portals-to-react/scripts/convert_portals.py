#!/usr/bin/env python3
"""
Pega portals (role based) -> React portal shell (react-router) + Camunda 7 / 8 groups, roles and authorizations.

usage:
  python convert_portals.py <xml_dir> <out_dir> [--camunda 7|8|both] [--scope app|all] [--include-users]
                            [--process-key PegaCaseClass=bpmnProcessId ...]

Reads Rule-Portal (navigation, creatable case types, theme), Rule-Persona, Data-Admin-Operator-AccessGroup (portals,
roles, work pools), Rule-Access-Role-Name (+ Rule-Access-Role-Obj privileges when present), Data-Admin-Operator-ID,
Data-Admin-WorkGroup / -WorkBasket, Rule-UI-Routing (SPA routes), Rule-UI-View landing pages, Rule-Obj-Flow routing.
Writes <out_dir>/portals/:

  portalConfig.json        portals -> routes (path, label, icon, page type, roles allowed), case types, access-group map
  react/                   PortalApp.jsx, PortalShell.jsx, RoleGate.jsx, AuthContext.jsx, TaskInbox.jsx, CreateCase.jsx,
                           HomePage.jsx, NotMigrated.jsx, camundaClient.js, portalConfig.js (generated)
  identity/camunda7.json   groups, (users), memberships, authorizations     + seed-camunda7.mjs (REST)
  identity/camunda8.json   roles, groups, (users), memberships, authorizations + seed-camunda8.mjs (REST v2, 8.8+)
  identity/idp-claims.md   which IdP groups/roles the React app expects in the token
  issues.json              hard-coded people, design-time portals excluded, unresolved roles, privileges not migrated
Operators are written WITHOUT passwords or hashes; user records are only emitted with --include-users.

EXIT CODES (design principle: never guess silently - flag or stop; every flag names rule, field/method and exact reason)
  0 converted, nothing to review | 1 conversion error / unsupported rule type / unrecognised structure
  2 human review required: NO converted file unless --allow-review (exit code stays 2) | 3 nothing to convert (empty/placeholder rules)
  Flags: <out>/<feature>/issues.json and REVIEW_REQUIRED.md. Catalogue: pega-ui-foundation/references/review-flags.md

CAMUNDA 7 vs 8 (what differs in this feature - details in pega-ui-foundation/references/camunda-7-vs-8.md)
  identity    C7 groups + authorizations (identity/camunda7.json) | C8 roles + groups + authorizations (identity/camunda8.json, 8.8+)
  task inbox  C7 queries /engine-rest/task                        | C8 POST /v2/user-tasks/search; Tasklist ignores candidate groups
  Routes, role gating and the React shell are identical for both.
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

DESIGN_TIME = {'developer', 'express', 'predictionstudio', 'adminstudio', 'appstudio', 'devstudio', 'designerstudio',
               'developmentstudio', 'admin', 'sysadmin', 'customerdecisionhub', 'deploymentmanager'}


def is_design_time(name):
    n = re.sub(r'[^a-z0-9]', '', (name or '').lower())
    return (n[2:] if n.startswith('px') else n) in DESIGN_TIME
STD_PAGES = {   # Pega standard landing pages -> React page type
    'pyhome': 'home', 'pyworklist': 'worklist', 'pymywork': 'worklist', 'pydataexplorer': 'dataExplorer', 'pydashboardsmanager': 'dashboards',
    'pydashboard': 'dashboards', 'pyinbox': 'inbox', 'pyreportbrowser': 'reports', 'pyspaces': 'notMigrated', 'pypulse': 'notMigrated',
    'pyfollowedcases': 'followed', 'pymycases': 'caseList', 'pydocuments': 'notMigrated', 'pycalendar': 'notMigrated'}
ROUTE_KEYS = {'showInsight': 'report', 'showDashboard': 'dashboards', 'openWorkByHandle': 'case', 'openAssignment': 'task',
              'showPage': 'landing', 'showCase': 'case', 'createCase': 'createCase'}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('xml_dir')
    ap.add_argument('out_dir')
    ap.add_argument('--camunda', default='both', choices=['7', '8', 'both'])
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--allow-review', action='store_true', help='write converted files even when human review is required (exit 2) or errors exist (exit 1); the exit code is unchanged')
    ap.add_argument('--include-users', action='store_true', help='emit operator ids as users (no passwords - ever)')
    ap.add_argument('--process-key', action='append', default=[], help='PegaCaseClass=bpmnProcessId (default: last class segment)')
    a = ap.parse_args()

    repo = PX.Repo(a.xml_dir, a.scope)
    issues = PX.Issues()
    final = os.path.join(a.out_dir, 'portals')
    out = final + '.staging'            # everything is written here first; PX.finalize() decides what reaches `final`
    shutil.rmtree(PX.longpath(out), ignore_errors=True)
    pkeys = dict(x.split('=', 1) for x in a.process_key if '=' in x)

    def process_key(cls):
        return pkeys.get(cls) or PX.ident(cls.split('-')[-1])

    # ---- access groups, roles, personas
    roles = {}
    for r in repo.rules('Rule-Access-Role-Name'):
        with PX.guard(issues, r, 'access role'):
            name = r.t('pyAccessRole') or r.name
            roles[name] = dict(rule=r.ref(), inherits=[r.t('pyAccessRole', el=p) for p in r.pages('pyDependentRoles') if r.t('pyAccessRole', el=p)],
                               app_role=PX.slug(name))
    privileges = []
    for r in repo.rules('Rule-Access-Role-Obj'):
        with PX.guard(issues, r, 'privilege'):
            privileges.append(dict(rule=r.ref(), role=r.ins_name.split('!')[0], cls=r.ins_name.split('!')[-1], levels=r.scalars()))
    if privileges:
        issues.add('warning', 'object-privileges', '%d Rule-Access-Role-Obj records exist (class-level read/write/open privileges). They are only LISTED in '
                   'portalConfig.json -> privileges; no enforcement is generated - the APIs must enforce them' % len(privileges),
                   privileges[0]['rule'], where='all %d privilege records (first shown)' % len(privileges))
    portal_rules = {r.t('pyRuleName') or r.name: r for r in repo.rules('Rule-Portal')}
    groups = {}
    for r in repo.rules('Data-Admin-Operator-AccessGroup'):
        with PX.guard(issues, r, 'access group'):
            name = r.t('pyAccessGroup') or r.ins_name
            portals = [(r.t('pyAppViewName', el=p) or r.t('pyPortalLayout', el=p) or r.t('pyRuleName', el=p)) for p in r.pages('pyUserPortals')]
            portals += [r.t('pyRuleName', el=p) for p in r.pages('pxRuleReferences') if r.t('pxRuleObjClass', el=p) == 'Rule-Portal']
            portals = list(dict.fromkeys(p for p in portals if p))
            rl = r.items('pyUserRoles')
            raw = r.node('pyUserRoles')
            if raw is not None and raw.get('encoding') == 'base64':
                rl = [o for o in r.orphans() if re.match(r'^[A-Za-z]\w*:[A-Za-z]\w*$', o)]
                issues.add('warning', 'roles-blob', 'access group %s: pyUserRoles is an undecoded blob (old extractor?) - roles guessed from '
                           'orphan strings %s; re-extract with the fixed pega_zip_parser.py' % (name, rl), r)
            end_user = [p for p in portals if not is_design_time(p)]
            design = [p for p in portals if is_design_time(p)]
            groups[name] = dict(rule=r.ref(), label=r.t('pyLabel'), portals=end_user, design_time_portals=design,
                                default_portal=(r.t('pyPortal') if r.t('pyPortal') and not is_design_time(r.t('pyPortal')) else
                                                next((x for x in end_user if x in portal_rules), end_user[0] if end_user else None)), roles=rl,
                                work_pools=r.items('pyUserWorkPools') or ([r.t('pyCurrentWorkPool')] if r.t('pyCurrentWorkPool') else []),
                                app_role=PX.slug(name), is_designer=bool(design) and not end_user or any(
                                    x.split(':')[-1].lower() in ('sysadm4', 'securityadministrator', 'pegarules:sysadm4') for x in rl))
            if design:
                issues.add('info', 'design-time-portal', 'access group %s also opens design-time studios %s - not migrated (Camunda Modeler/Operate/'
                           'Admin replace them)' % (name, design), r)
    personas = [dict(name=r.name, access_group=r.t('pyAccessGroup'), default_portal=r.t('pyDefaultChannel'), rule=r.ref())
                for r in repo.rules('Rule-Persona')]

    # ---- work queues used for routing (from flows) + work groups
    wgs = {}
    for r in repo.rules('Data-Admin-WorkGroup'):
        with PX.guard(issues, r, 'work group'):
            nm = r.t('pyWorkGroupName') or r.ins_name
            wgs[nm.upper()] = dict(name=nm, default_workbasket=r.t('pyDefaultWorkBasket') or r.t('pyWorkBasket'),
                                   manager_set=bool(r.t('pyManager')), rule=r.ref())
    routed = {}
    for f in repo.rules('Rule-Obj-Flow'):
        with PX.guard(issues, f, 'flow routing scan'):
            for s in f.pages('pyModelProcess/pyShapes'):
                holder = s.find('pzRuleParamsHolder')
                wb = f.t('pyWorkBasket', el=s) or (f.t('pyWorkBasketToAssign', el=holder) if holder is not None else None)
                if wb:
                    routed.setdefault(wb, []).append('%s/%s' % (f.name, s.tag))
                rp = s.find('pyRouterProp/pyCallParams')
                op = f.t('Operator', el=rp) if rp is not None else None
                if op and op.strip().startswith('"'):
                    issues.add('defect', 'hard-coded-operator', 'the flow routes work to the single named person %s instead of a queue; no group or assignee is '
                               'invented for it (the task is left unassigned) - decide a group or the case creator' % op, f,
                               where='router property Operator of shape %s' % s.tag)
    # queues = those flows route to + default queues of the work groups this app's operators belong to
    op_wgs = set()
    for r in repo.rules('Data-Admin-Operator-ID'):
        with PX.guard(issues, r, 'operator'):
            for w in [r.t('pyWorkGroup')] + [r.t('pyWorkGroupName', el=p) for p in r.pages('pyWorkGroupList')]:
                if w:
                    op_wgs.add(w.upper())
    wanted = {k.upper(): k for k in routed}
    for w in op_wgs:
        if w in wgs and wgs[w]['default_workbasket'] and not w.startswith('DEFAULT@'):
            wanted.setdefault(wgs[w]['default_workbasket'].upper(), wgs[w]['default_workbasket'])
    wbs = {}
    for r in repo.rules('Data-Admin-WorkBasket'):
        with PX.guard(issues, r, 'work basket'):
            nm = r.t('pyWorkBasket') or r.ins_name.split('!')[-1]
            if nm.upper() in wanted:
                nm = wanted[nm.upper()]
                wbs[nm] = dict(label=r.t('pyLabel') or nm, work_group=r.t('pyWorkGroup'), camunda_group=PX.slug(nm),
                               used_by=routed.get(nm, []), rule=r.ref())
    for nm in wanted.values():
        wbs.setdefault(nm, dict(label=nm, work_group=None, camunda_group=PX.slug(nm), used_by=routed.get(nm, []), rule=None))
    skipped_wb = repo.count('Data-Admin-WorkBasket') - len([w for w in wbs.values() if w['rule']])
    if skipped_wb > 0:
        issues.add('info', 'workbaskets-skipped', '%d work baskets in the export belong to other applications/the shared environment - ignored' % skipped_wb)

    # ---- operators (never passwords)
    users = []
    for r in repo.rules('Data-Admin-Operator-ID'):
        with PX.guard(issues, r, 'operator'):
            uid = r.t('pyUserIdentifier') or r.ins_name
            ags = list(dict.fromkeys([r.t('pyAccessGroup')] + r.items('pyAccessGroupsAdditional') +
                                     [r.t('pyAccessGroup', el=r.node('pyCachingData')) if r.node('pyCachingData') is not None else None]))
            ags = [x for x in ags if x]
            wgl = [r.t('pyWorkGroupName', el=p) for p in r.pages('pyWorkGroupList')] + [r.t('pyWorkGroup')]
            wgl = list(dict.fromkeys(x for x in wgl if x))
            queues = [wgs[w.upper()]['default_workbasket'] for w in wgl if w.upper() in wgs and wgs[w.upper()]['default_workbasket']]
            queues += r.items('pyWorkBasketList') + [r.t('pyWorkBasket', el=p) for p in r.pages('pyWorkBasketAssignments') if r.t('pyWorkBasket', el=p)]
            users.append(dict(id=uid, name=r.t('pyUserName'), access_groups=ags, work_groups=wgl, work_queues=list(dict.fromkeys(queues)),
                              email_like_id='@' in uid))
            if '@' in uid and a.include_users:
                issues.add('warning', 'personal-data', 'operator id %s is an e-mail address (personal data) and is written to the identity seed - confirm consent '
                           'before creating the user' % uid, r, where='pyUserIdentifier')

    # ---- portals -> routes
    routing = next(iter(repo.rules('Rule-UI-Routing')), None)
    spa_routes = (routing.json('pyRoutes') if routing else None) or {}
    landing = {}
    for r in repo.rules('Rule-UI-View'):
        with PX.guard(issues, r, 'landing page'):
            meta = r.json('pxViewMetadata') or {}
            if (meta.get('config') or {}).get('type') == 'landingpage' or meta.get('type') == 'landingpage':
                widgets = []

                def walk(n):
                    if n.get('type') in ('Todo', 'Insight', 'AppAnnouncement', 'Pulse', 'CaseList', 'reference'):
                        widgets.append(n.get('type'))
                    for c in n.get('children') or []:
                        walk(c)
                walk(meta)
                landing[r.name.upper()] = dict(view=r.name, widgets=widgets, rule=r.ref())
    portals = []
    for name, r in portal_rules.items():
        if is_design_time(name):
            continue
        nav = []
        for p in r.pages('pyPrimaryNavPages') + r.pages('pyNavigationPages'):
            label = r.t('pyLabel', el=p)
            target = r.t('pyRuleName', el=p) or r.t('pyStreamName', el=p) or ''
            ptype = STD_PAGES.get(target.lower())
            if not ptype:
                ptype = 'landing' if target.upper() in landing else 'notMigrated'
            vis = r.t('pyDisplayWhen', el=p)
            vtr = PX.translate(vis, repo.when_rules()) if vis else None
            item = dict(label=label or target, path='/' + PX.slug(label or target), page=ptype, pega_target=target,
                        pega_class=r.t('pyClassName', el=p), icon=r.t('pxPageViewIcon', el=p) or r.t('pzPageIcon', el=p),
                        landing=landing.get(target.upper()), visible_when=vis,
                        visible_when_js=(vtr or {}).get('js'))
            if vis and not (vtr or {}).get('js'):
                item['visible_when_note'] = 'Pega When %s is a platform rule/setting - decide visibility in the React app' % vis
                issues.add('warning', 'nav-visibility-unresolved', 'the nav item is shown only when %r, which cannot be translated (platform rule/setting or '
                           'unknown syntax); the item is generated as ALWAYS visible - decide the real visibility' % vis, r,
                           where='nav item %r of portal %s' % (label, name))
            if item['path'] not in [n['path'] for n in nav]:
                nav.append(item)
            if ptype == 'notMigrated':
                issues.add('warning', 'nav-not-migrated', 'the nav item points to %r, which has no React equivalent; a visible "not migrated" placeholder page '
                           'is generated instead (build it, drop it, or map it)' % target, r, where='nav item %r of portal %s' % (label, name))
        create = [dict(label=r.t('pyLabel', el=p), pega_class=r.t('pyClassName', el=p), process_key=process_key(r.t('pyClassName', el=p) or ''))
                  for p in r.pages('pyCaseTypesAvailableToCreate') if r.t('pyClassName', el=p)]
        for c_ in create:
            if c_['pega_class'] not in pkeys:
                issues.add('warning', 'process-key-assumed', 'the Camunda process id for case type %s was not provided; %r was DERIVED from the class name '
                           '(the real BPMN process id belongs to the process-migration team). It is used by the Create route and by the generated '
                           'authorizations - pass --process-key %s=<bpmnProcessId>' % (c_['pega_class'], c_['process_key'], c_['pega_class']), r,
                           where='case type %s in the Create menu' % c_['pega_class'])
        allowed = [g for g, d in groups.items() if name in d['portals']]
        for p in personas:
            if p['default_portal'] == name and p['access_group'] not in allowed:
                allowed.append(p['access_group'])
        portals.append(dict(id=PX.slug(name), pega_name=name, label=r.t('pyLabel') or name, description=r.t('pyDescription'),
                            display=r.t('pyDisplayOption'), theme=r.t('pyThemeName'), start_page=r.t('pyStartPage'),
                            roles=[groups[g]['app_role'] if g in groups else PX.slug(g) for g in allowed], access_groups=allowed,
                            navigation=nav, create_case_types=create, rule=r.ref()))
        if r.t('pyHeaderText') and not nav:
            issues.add('info', 'portal-header', 'portal %s header text %r' % (name, r.t('pyHeaderText')), r)
        if not allowed:
            issues.add('warning', 'portal-unreachable', 'portal %s is not granted by any access group or persona in the export' % name, r)
    # traditional (harness based) portals listed without nav
    for name, r in portal_rules.items():
        if r.t('pyHarness') and not r.pages('pyPrimaryNavPages'):
            issues.add('warning', 'traditional-portal', 'portal %s is harness based (%s) - navigation lives in sections; map manually' % (
                name, r.t('pyHarness')), r)

    case_types = []
    for r in repo.rules('Rule-Obj-CaseType'):
        with PX.guard(issues, r, 'case type'):
            case_types.append(dict(pega_class=r.applies_to, label=r.label, process_key=process_key(r.applies_to),
                                   stages=[r.t('pyStageName', el=p) for p in r.pages('pyStages')]))
            if r.applies_to not in pkeys:
                issues.add('warning', 'process-key-assumed', 'the Camunda process id for case type %s was not provided; %r was DERIVED from the class name '
                           '(the real BPMN process id belongs to the process-migration team). It is used in the generated authorizations - pass '
                           '--process-key %s=<bpmnProcessId>' % (r.applies_to, process_key(r.applies_to), r.applies_to), r, where='case type %s' % r.applies_to)

    config = dict(
        generated_from=repo.application.ref() if repo.application else None,
        portals=portals,
        default_portal_by_role={groups[g]['app_role']: PX.slug(groups[g]['default_portal']) for g in groups if groups[g]['default_portal']},
        personas=personas,
        access_groups={g: {k: v for k, v in d.items() if k != 'rule'} for g, d in groups.items()},
        pega_roles=roles, privileges=privileges,
        work_queues=wbs, work_groups=list(wgs.values()), case_types=case_types,
        spa_routes={('/' + re.sub(r'\{(\w+)\}', r':\1', k)): dict(route_key=v.get('routeKey'), page=ROUTE_KEYS.get(v.get('routeKey'), 'notMigrated'))
                    for k, v in spa_routes.items() if isinstance(v, dict)},
    )

    # ---- identity seeds
    proc_keys = sorted({c['process_key'] for c in case_types} | {c['process_key'] for p in portals for c in p['create_case_types']})
    app_groups = [dict(id=d['app_role'], name=d['label'] or g, kind='portal-access', pega_access_group=g, designer=d['is_designer'])
                  for g, d in groups.items()]
    q_groups = [dict(id=w['camunda_group'], name=w['label'], kind='work-queue', pega_workbasket=n) for n, w in wbs.items()]
    memberships = []
    for u in users:
        for ag in u['access_groups']:
            if ag in groups:
                memberships.append(dict(user=u['id'], group=groups[ag]['app_role']))
        for q in u['work_queues']:
            q = next((k for k in wbs if k.upper() == (q or '').upper()), None)
            if q:
                memberships.append(dict(user=u['id'], group=wbs[q]['camunda_group']))
    can_create = {groups[g]['app_role'] for p in portals for g in p['access_groups'] if g in groups and p['create_case_types']}
    c7 = dict(
        note='POST /engine-rest/group/create, /user/create, PUT /group/{id}/members/{user}, POST /authorization/create. '
             'Resource types: 0 Application, 6 ProcessDefinition, 8 ProcessInstance. Candidate-group members get task access automatically.',
        groups=[dict(id=g['id'], name=g['name'], type='WORKFLOW') for g in app_groups + q_groups],
        users=[dict(id=u['id'], firstName=u['name'] or u['id'], lastName='', email=u['id'] if u['email_like_id'] else None) for u in users]
        if a.include_users else [],
        memberships=memberships if a.include_users else [],
        authorizations=(
            [dict(type=1, groupId=g['id'], resourceType=0, resourceId='tasklist', permissions=['ACCESS']) for g in app_groups + q_groups] +
            [dict(type=1, groupId=g['id'], resourceType=6, resourceId=k, permissions=['READ', 'READ_TASK', 'UPDATE_TASK', 'READ_HISTORY'])
             for g in q_groups for k in proc_keys] +
            [dict(type=1, groupId=gid, resourceType=6, resourceId=k, permissions=['READ', 'CREATE_INSTANCE', 'READ_HISTORY'])
             for gid in sorted(can_create) for k in proc_keys] +
            [dict(type=1, groupId=gid, resourceType=8, resourceId='*', permissions=['CREATE']) for gid in sorted(can_create)] +
            [dict(type=1, groupId=g['id'], resourceType=0, resourceId='cockpit', permissions=['ACCESS']) for g in app_groups if g['designer']]))
    c8 = dict(
        note='Orchestration Cluster REST API v2 (Camunda 8.8+): POST /v2/roles, /v2/groups, PUT /v2/roles/{roleId}/groups/{groupId}, '
             'PUT /v2/groups/{groupId}/users/{username}, POST /v2/authorizations. For 8.6/8.7 create the same objects in Identity/Keycloak.',
        roles=[dict(roleId=g['id'], name=g['name']) for g in app_groups],
        groups=[dict(groupId=g['id'], name=g['name']) for g in app_groups + q_groups],
        role_groups=[dict(roleId=g['id'], groupId=g['id']) for g in app_groups],
        users=[u['id'] for u in users] if a.include_users else [],
        memberships=memberships if a.include_users else [],
        authorizations=(
            [dict(ownerId=g['id'], ownerType='GROUP', resourceType='PROCESS_DEFINITION', resourceId=k,
                  permissionTypes=['READ_PROCESS_DEFINITION', 'READ_USER_TASK', 'UPDATE_USER_TASK']) for g in q_groups for k in proc_keys] +
            [dict(ownerId=gid, ownerType='GROUP', resourceType='PROCESS_DEFINITION', resourceId=k,
                  permissionTypes=['READ_PROCESS_DEFINITION', 'CREATE_PROCESS_INSTANCE', 'READ_PROCESS_INSTANCE']) for gid in sorted(can_create) for k in proc_keys]))

    if groups or wbs:
        issues.add('warning', 'authorization-set-assumed', 'the permissions granted to each group (Tasklist access, read/update tasks of the process, create '
                   'instances for portal roles that can create cases) are a PROPOSAL of the converter; Pega access roles, privileges and When-based access '
                   'are not translated into Camunda authorizations - review identity/camunda7.json and camunda8.json before seeding',
                   'identity/camunda7.json, identity/camunda8.json (generated)', where='authorizations')
    # ---- write
    PX.write_json(os.path.join(out, 'portalConfig.json'), config)
    targets = ['7', '8'] if a.camunda == 'both' else [a.camunda]
    idd = os.path.join(out, 'identity')
    if '7' in targets:
        PX.write_json(os.path.join(idd, 'camunda7.json'), c7)
    if '8' in targets:
        PX.write_json(os.path.join(idd, 'camunda8.json'), c8)
    for f in os.listdir(os.path.join(HERE, '..', 'assets', 'identity')):
        if ('7' in f and '7' not in targets) or ('8' in f and '8' not in targets):
            continue
        shutil.copy(os.path.join(HERE, '..', 'assets', 'identity', f), idd)
    PX.write_text(os.path.join(idd, 'idp-claims.md'), idp_doc(app_groups, q_groups, config))
    rd = os.path.join(out, 'react')
    shutil.copytree(os.path.join(HERE, '..', 'assets', 'react'), rd)
    PX.write_text(os.path.join(rd, 'portalConfig.js'), '// GENERATED by convert_portals.py\nconst config = %s;\nexport default config;\n'
                  % json.dumps(dict(portals=portals, default_portal_by_role=config['default_portal_by_role'],
                                    spa_routes=config['spa_routes'], case_types=case_types), indent=2, ensure_ascii=False))
    BP.write_notes(out, 'portals', a.camunda)
    PX.report_load_errors(repo, issues)
    code = PX.finalize(issues, final, out, 'portals', a.allow_review, converted=len(portals) + len(groups) + len(wbs))
    print('portals: %d portals (%d nav items), %d access groups, %d work queues, %d users%s | exit %d (%s) | issues %s -> %s' % (
        len(portals), sum(len(p['navigation']) for p in portals), len(groups), len(wbs), len(users),
        '' if a.include_users else ' (not emitted; use --include-users)', code, PX.EXIT_MEANING[code], issues.summary(), final))
    sys.exit(code)


def idp_doc(app_groups, q_groups, config):
    lines = ['# Identity claims expected by the React portal', '',
             'The React app reads `roles` (portal access) and `groups` (work queues) from the signed-in user (OIDC token or your /me API).',
             'Create these in your identity provider (Keycloak, Entra ID, Okta...) and in Camunda (see camunda7.json / camunda8.json).', '',
             '| id | kind | Pega source |', '|---|---|---|']
    for g in app_groups:
        lines.append('| `%s` | role (portal access) | access group `%s` |' % (g['id'], g['pega_access_group']))
    for g in q_groups:
        lines.append('| `%s` | group (task queue / candidate group) | work basket `%s` |' % (g['id'], g['pega_workbasket']))
    lines += ['', 'Default portal after login (Pega persona / access group default):', '']
    for role, portal in config['default_portal_by_role'].items():
        lines.append('* `%s` -> `/%s`' % (role, portal))
    return '\n'.join(lines) + '\n'


if __name__ == '__main__':
    main()
