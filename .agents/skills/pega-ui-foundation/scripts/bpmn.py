#!/usr/bin/env python3
"""
bpmn - emit the SAME BPMN element for Camunda 7 or Camunda 8 (standard library only).

Differences handled here so converters never hand-write vendor XML:

  element            Camunda 7 (camunda: namespace, JUEL ${...})        Camunda 8 (zeebe: namespace, FEEL =...)
  -----------------  -------------------------------------------------   ---------------------------------------------------------
  user task + form   camunda:formKey="surveyjs:<id>"                     <zeebe:userTask/> + <zeebe:formDefinition externalReference="surveyjs:<id>"/>
  candidate groups   camunda:candidateGroups="a,b"                       <zeebe:assignmentDefinition candidateGroups="a,b"/>
  assignee           camunda:assignee="${initiator}"                     <zeebe:assignmentDefinition assignee="=initiator"/>
  worker task        camunda:type="external" camunda:topic="<t>"         <zeebe:taskDefinition type="<t>"/>
  static parameters  <camunda:inputOutput><camunda:inputParameter>       <zeebe:taskHeaders><zeebe:header key value/>
  gateway condition  ${ juel }                                           = feel
  timer              <bpmn:timeCycle>R/P1D</bpmn:timeCycle>               same (ISO 8601) - identical in both

The "surveyjs:" form key is a custom reference: neither Camunda Tasklist renders it - the React app does.
Files produced have no diagram (DI) section: engines deploy them; open + "auto-layout" in Modeler to view.
"""
import os
import re
from xml.sax.saxutils import escape, quoteattr

NS7 = ('xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" '
       'xmlns:camunda="http://camunda.org/schema/1.0/bpmn" '
       'xmlns:modeler="http://camunda.org/schema/modeler/1.0" '
       'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
       'modeler:executionPlatform="Camunda Platform" modeler:executionPlatformVersion="7.22.0"')
NS8 = ('xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" '
       'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" '
       'xmlns:modeler="http://camunda.org/schema/modeler/1.0" '
       'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
       'modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="8.6.0"')


def bpmn_id(s):
    s = re.sub(r'[^A-Za-z0-9_]', '_', s or 'id')
    return s if re.match(r'[A-Za-z_]', s) else '_' + s


def _a(v):
    return quoteattr(str(v))


def user_task(target, tid, name, form_key=None, candidate_groups=None, assignee_expr=None, documentation=None):
    """assignee_expr: a plain variable name (e.g. 'initiator') or None."""
    tid = bpmn_id(tid)
    doc = '<bpmn:documentation>%s</bpmn:documentation>' % escape(documentation) if documentation else ''
    groups = ','.join(candidate_groups or [])
    if str(target) == '7':
        attrs = ''
        if form_key:
            attrs += ' camunda:formKey=%s' % _a(form_key)
        if groups:
            attrs += ' camunda:candidateGroups=%s' % _a(groups)
        if assignee_expr:
            attrs += ' camunda:assignee=%s' % _a('${%s}' % assignee_expr)
        return '<bpmn:userTask id=%s name=%s%s>%s</bpmn:userTask>' % (_a(tid), _a(name), attrs, doc)
    ext = '<zeebe:userTask />'
    if form_key:
        ext += '<zeebe:formDefinition externalReference=%s />' % _a(form_key)
    if groups or assignee_expr:
        ext += '<zeebe:assignmentDefinition%s%s />' % (
            ' assignee=%s' % _a('=' + assignee_expr) if assignee_expr else '',
            ' candidateGroups=%s' % _a(groups) if groups else '')
    return '<bpmn:userTask id=%s name=%s>%s<bpmn:extensionElements>%s</bpmn:extensionElements></bpmn:userTask>' % (
        _a(tid), _a(name), doc, ext)


def service_task(target, tid, name, job_type, params=None, documentation=None):
    """params: static strings handed to the worker (C7 input parameters / C8 task headers)."""
    tid = bpmn_id(tid)
    doc = '<bpmn:documentation>%s</bpmn:documentation>' % escape(documentation) if documentation else ''
    params = params or {}
    if str(target) == '7':
        io = ''
        if params:
            io = '<bpmn:extensionElements><camunda:inputOutput>%s</camunda:inputOutput></bpmn:extensionElements>' % ''.join(
                '<camunda:inputParameter name=%s>%s</camunda:inputParameter>' % (_a(k), escape(str(v))) for k, v in params.items())
        return '<bpmn:serviceTask id=%s name=%s camunda:type="external" camunda:topic=%s>%s%s</bpmn:serviceTask>' % (
            _a(tid), _a(name), _a(job_type), doc, io)
    hdr = ''
    if params:
        hdr = '<zeebe:taskHeaders>%s</zeebe:taskHeaders>' % ''.join(
            '<zeebe:header key=%s value=%s />' % (_a(k), _a(v)) for k, v in params.items())
    return ('<bpmn:serviceTask id=%s name=%s>%s<bpmn:extensionElements><zeebe:taskDefinition type=%s retries="3" />%s'
            '</bpmn:extensionElements></bpmn:serviceTask>') % (_a(tid), _a(name), doc, _a(job_type), hdr)


def condition(target, tr):
    """tr = pegaxml.translate(...) result. Returns the conditionExpression element or a TODO comment."""
    body = tr.get('juel') if str(target) == '7' else tr.get('feel')
    if not body:
        return '<!-- TODO condition not translatable automatically: %s -->' % escape((tr.get('source') or '').replace('--', '-'))
    text = '${%s}' % body if str(target) == '7' else '=' + body
    return '<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">%s</bpmn:conditionExpression>' % escape(text)


def flow(fid, src, tgt, name=None, cond_xml=''):
    return '<bpmn:sequenceFlow id=%s%s sourceRef=%s targetRef=%s>%s</bpmn:sequenceFlow>' % (
        _a(bpmn_id(fid)), ' name=%s' % _a(name) if name else '', _a(bpmn_id(src)), _a(bpmn_id(tgt)), cond_xml)


def timer_start(sid, name, cycle):
    return ('<bpmn:startEvent id=%s name=%s><bpmn:timerEventDefinition><bpmn:timeCycle xsi:type="bpmn:tFormalExpression">%s'
            '</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:startEvent>') % (_a(bpmn_id(sid)), _a(name), escape(cycle))


def sequence_process(target, pid, name, elements, start_xml=None, documentation=None):
    """
    Linear, deployable process: start -> elements[0] -> ... -> end. elements = list of (id, xml).
    Used for the per-feature demo/test processes (form task, mail task) - real case flows are built by the
    process-migration team from Rule-Obj-Flow; these snippets are what they paste in.
    """
    pid = bpmn_id(pid)
    ids = ['start'] + [bpmn_id(i) for i, _ in elements] + ['end']
    body = [start_xml or '<bpmn:startEvent id="start" name="Start" />']
    body += [x for _, x in elements]
    body.append('<bpmn:endEvent id="end" name="End" />')
    for i in range(len(ids) - 1):
        body.append(flow('f%d' % (i + 1), ids[i], ids[i + 1]))
    doc = '<bpmn:documentation>%s</bpmn:documentation>' % escape(documentation) if documentation else ''
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<bpmn:definitions %s id="defs_%s" targetNamespace="http://bpmn.io/schema/bpmn">\n'
            '  <bpmn:process id=%s name=%s isExecutable="true">%s\n    %s\n  </bpmn:process>\n</bpmn:definitions>\n') % (
        NS7 if str(target) == '7' else NS8, pid, _a(pid), _a(name), doc, '\n    '.join(body))


def wrap_fragment(target, xml_elements, title):
    """A snippet file: well-formed XML holding elements to paste into a process."""
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!-- %s -->\n<bpmn:fragment %s>\n  %s\n</bpmn:fragment>\n' % (
        escape(title).replace('--', '-'), NS7 if str(target) == '7' else NS8, '\n  '.join(xml_elements))


def targets(arg):
    return ['7', '8'] if str(arg) == 'both' else [str(arg)]


# ----------------------------------------------------------------------------- version notes written next to the output
# Every converter calls write_notes() so the agent (or person) reading the output sees the Camunda-version rules
# in the same folder as the files they apply to. Full comparison: pega-ui-foundation/references/camunda-7-vs-8.md
NOTES = {
    'common': {
        '7': ['Target: Camunda 7. Vocabulary: `camunda:` attributes, JUEL `${...}`, REST `/engine-rest`.',
              'Never add `zeebe:` elements or FEEL (`=...`) to these files.',
              'Variables sent to the engine are typed (String/Integer/Long/Double/Boolean/Json) - `camundaClient.js` does it.',
              'Nested Pega pages need the Spin plugin for `S(Page).prop("X").value()` expressions.'],
        '8': ['Target: Camunda 8. Vocabulary: `zeebe:` elements, FEEL `=...`, REST `/v2` (Orchestration Cluster API).',
              'Never add `camunda:` attributes or JUEL (`${...}`) to these files.',
              'Expressions start with `=`; strings use double quotes; lists are 1-based (`List[1].X`).',
              '`zeebe:userTask` needs Camunda 8.5+; identity endpoints (/v2/roles, /v2/groups, /v2/authorizations) need 8.8+.'],
    },
    'questionnaires': {
        '7': ['User task form: `camunda:formKey="surveyjs:<FormId>"`. Queue: `camunda:candidateGroups`. Creator: `camunda:assignee="${pxCreateOperator}"`.',
              'React: GET /engine-rest/task?candidateGroups=.. -> `task.formKey` -> render -> POST /task/{id}/complete (typed variables).'],
        '8': ['User task form: `<zeebe:userTask/>` + `<zeebe:formDefinition externalReference="surveyjs:<FormId>"/>`.',
              'Queue: `<zeebe:assignmentDefinition candidateGroups=".."/>`. Creator: `assignee="=pxCreateOperator"`.',
              'React: POST /v2/user-tasks/search -> `task.externalFormReference` -> render -> POST /v2/user-tasks/{key}/completion (plain JSON).',
              'Tasklist does not filter by candidate group: the React inbox does.'],
    },
    'correspondence': {
        '7': ['Send step: external task, `camunda:type="external" camunda:topic="pega-send-correspondence"`; params = `camunda:inputParameter` (template, sendId, to|toVariable|toPartyRole, account).',
              'Worker: `worker/c7-worker.mjs` (camunda-external-task-client-js). Guards are JUEL (see the comment above each task in the fragment).'],
        '8': ['Send step: `<zeebe:taskDefinition type="pega-send-correspondence"/>`; params = `zeebe:header` (same names).',
              'Worker: `worker/c8-worker.mjs` (@camunda8/sdk). Alternative: `RENDER_ONLY=true` returns mailSubject/mailHtml for the Email connector.',
              'Guards are FEEL: model them as an exclusive gateway before the send task.'],
    },
    'reports': {
        '7': ['Reporting tables are filled from the History REST API: `node server/sync-camunda7.mjs --process <key> --class <PegaClass>`.'],
        '8': ['Reporting tables are filled from the v2 search APIs: `node server/sync-camunda8.mjs --process <bpmnProcessId> --class <PegaClass>`.',
              'Camunda 8 keeps history for a limited time (cluster setting): sync before it expires.'],
    },
    'portals': {
        '7': ['Identity: `identity/camunda7.json` (groups, authorizations) -> `node identity/seed-camunda7.mjs identity/camunda7.json --dry-run`.',
              'Candidate-group members see their tasks in Tasklist; the React inbox queries /engine-rest/task.'],
        '8': ['Identity: `identity/camunda8.json` (roles, groups, authorizations) -> `node identity/seed-camunda8.mjs identity/camunda8.json --dry-run` (8.8+).',
              'On 8.6/8.7 create the same roles/groups in Identity/Keycloak from the json.',
              'Tasklist ignores candidate groups for visibility: the React inbox (TaskInbox.jsx) enforces it.'],
    },
}


def write_notes(out_dir, feature, camunda_arg):
    """Write <out_dir>/CAMUNDA_NOTES.md for the chosen target(s). Called by every converter."""
    lines = ['# Camunda version notes - %s' % feature, '',
             'Generated for `--camunda %s`. Full guide: `pega-ui-foundation/references/camunda-7-vs-8.md`.' % camunda_arg, '']
    for t in targets(camunda_arg):
        lines += ['## Camunda %s' % t, ''] + ['- %s' % x for x in NOTES['common'][t] + NOTES.get(feature, {}).get(t, [])] + ['']
    if str(camunda_arg) == 'both':
        lines += ['## Choose one', '', 'Output for both versions is written side by side (`camunda7/`, `camunda8/`). '
                  'Use the folder that matches the engine you deploy to; do not copy elements between them.', '']
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, 'CAMUNDA_NOTES.md'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('\n'.join(lines))
