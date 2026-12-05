import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBuildMap } from '../src/build-map.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-map-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SLUG = 'triage';
const DIAGRAM = 'resources/triage.bpmn';

function write(rel: string, text: string) {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const bpmn = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" id="Definitions_1">
  <bpmn:process id="triage" isExecutable="true">${body}</bpmn:process>
  <bpmndi:BPMNDiagram id="D"><bpmndi:BPMNPlane id="P" bpmnElement="triage"><bpmndi:BPMNShape id="Task_Assign_di" bpmnElement="Task_Assign"/></bpmndi:BPMNPlane></bpmndi:BPMNDiagram>
</bpmn:definitions>`;

const SERVICE = (id: string, name: string, type: string, extra = '') =>
  `<bpmn:serviceTask id="${id}" name="${name}" ${extra}><bpmn:extensionElements><zeebe:taskDefinition type="${type}" retries="3" /></bpmn:extensionElements></bpmn:serviceTask>`;

const TASKS = [
  '<bpmn:startEvent id="Start" name="Ticket received" />',
  SERVICE('Task_Assign', 'Assign ticket', 'assign-ticket'),
  SERVICE('Task_Log1', 'Log triage', 'log-audit-event'),
  SERVICE('Task_Log2', 'Log assignment', 'log-audit-event'),
  '<bpmn:exclusiveGateway id="Gateway_Critical" name="Critical?" />',
  '<bpmn:endEvent id="End" name="Done" />',
].join('\n');

const bindings = (extra: Record<string, unknown>) => write(`requirements/${SLUG}-design-bindings.json`, JSON.stringify(extra));

const PLAN = `# Build plan

## 1. Something else

| A | B |
|---|---|
| x | y |

## 2. Process-to-code mapping

| Process element | Task type | Worker / class | Reads | Writes | Errors |
|-----------------|-----------|----------------|-------|--------|--------|
| Log triage / Log assignment | log-audit-event | AuditLogWorker | header auditEvents; ticket, category | none | none |
| Assign ticket | assign-ticket | AssignTicketWorker | ticket, category, priority | assignmentStatus (ASSIGNED), assignedTeam | Raises ASSIGNMENT_SERVICE_UNAVAILABLE once the last retry is reached |

## 3. Rules
`;

const plan = (text = PLAN) => write(`docs/${SLUG}-backend-plan-v1.md`, text);

describe('readBuildMap, migration code plan', () => {
  it('reads the process-to-code table of a code plan the way a backend plan is read', () => {
    write(DIAGRAM, bpmn(TASKS));
    write(`docs/${SLUG}-code-plan-v1.md`, PLAN.replace('AssignTicketWorker', 'MigratedAssignWorker').replace('Worker / class', 'Worker class'));
    const assign = readBuildMap(dir, SLUG, DIAGRAM).elements.find((e) => e.id === 'Task_Assign')!;
    expect(assign.implementation?.className).toBe('MigratedAssignWorker');
    expect(assign.reads).toContain('ticket');
  });
});

describe('readBuildMap', () => {
  it('has no diagram for a project with none, and says so', () => {
    const map = readBuildMap(dir, SLUG, null);
    expect(map).toEqual({ diagramPath: null, elements: [], notes: [expect.stringMatching(/no process diagram/i)], scenarios: [] });
  });

  it('says the diagram could not be read when the file is missing or is not XML', () => {
    expect(readBuildMap(dir, SLUG, DIAGRAM).notes.join(' ')).toMatch(/could not be read/i);
    write(DIAGRAM, 'not xml at all');
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    expect(map.diagramPath).toBe(DIAGRAM);
    expect(map.elements).toEqual([]);
  });

  it('joins the bindings by element id and finds the class file, preferring main code over tests', () => {
    write(DIAGRAM, bpmn(TASKS));
    bindings({
      workerBindings: [{ bpmnElementId: 'Task_Assign', owningClass: 'com.x.AssignTicketWorker', workerType: 'assign-ticket', decisionReason: 'A worker retries.' }],
    });
    write('backend/src/main/java/com/x/AssignTicketWorker.java', 'class AssignTicketWorker {}');
    write('backend/src/test/java/com/x/AssignTicketWorker.java', 'class AssignTicketWorker {}');
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    expect(map.diagramPath).toBe(DIAGRAM);
    const assign = map.elements.find((e) => e.id === 'Task_Assign')!;
    expect(assign).toMatchObject({
      name: 'Assign ticket', kind: 'worker',
      implementation: { label: 'AssignTicketWorker', className: 'AssignTicketWorker', workerType: 'assign-ticket', reason: 'A worker retries.', file: 'backend/src/main/java/com/x/AssignTicketWorker.java' },
      reads: [], writes: [], errors: [], tests: { scenarioIds: [], status: 'none' },
    });
    // Events and gateways never appear; the other tasks stay with the job type the diagram names.
    expect(map.elements.map((e) => e.id)).toEqual(['Task_Assign', 'Task_Log1', 'Task_Log2']);
    expect(map.notes.join(' ')).toMatch(/build plan/i);
  });

  it('leaves file unset when the class is not in the project', () => {
    write(DIAGRAM, bpmn(TASKS));
    bindings({ workerBindings: [{ bpmnElementId: 'Task_Assign', owningClass: 'Missing', workerType: 'assign-ticket' }] });
    const assign = readBuildMap(dir, SLUG, DIAGRAM).elements.find((e) => e.id === 'Task_Assign')!;
    expect(assign.implementation?.className).toBe('Missing');
    expect(assign.implementation?.file).toBeUndefined();
  });

  it('takes reads, writes and errors from the process-to-code table, including several names in one row', () => {
    write(DIAGRAM, bpmn(TASKS));
    bindings({ workerBindings: [{ bpmnElementId: 'Task_Assign', owningClass: 'AssignTicketWorker', workerType: 'assign-ticket' }] });
    plan();
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    const byId = Object.fromEntries(map.elements.map((e) => [e.id, e]));
    expect(byId.Task_Assign).toMatchObject({
      reads: ['ticket', 'category', 'priority'], writes: ['assignmentStatus', 'assignedTeam'],
      errors: ['Raises ASSIGNMENT_SERVICE_UNAVAILABLE once the last retry is reached'],
    });
    expect(byId.Task_Log1).toMatchObject({ reads: ['header auditEvents', 'ticket', 'category'], writes: [], errors: [], implementation: { className: 'AuditLogWorker', workerType: 'log-audit-event' } });
    expect(byId.Task_Log2.implementation?.className).toBe('AuditLogWorker');
    expect(map.notes).toEqual([]);
  });

  it('works from the table alone, matching names without regard to case', () => {
    write(DIAGRAM, bpmn(TASKS));
    plan(PLAN.replace('| Assign ticket |', '| ASSIGN TICKET |'));
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    const assign = map.elements.find((e) => e.id === 'Task_Assign')!;
    expect(assign.implementation).toMatchObject({ label: 'AssignTicketWorker', className: 'AssignTicketWorker' });
    expect(assign.writes).toEqual(['assignmentStatus', 'assignedTeam']);
    expect(map.notes.join(' ')).toMatch(/design bindings/i);
  });

  it('keeps the diagram and plain notes when there are neither bindings nor a table', () => {
    write(DIAGRAM, bpmn('<bpmn:serviceTask id="Task_Plain" name="Plain" />'));
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    expect(map.elements.filter((e) => e.implementation)).toEqual([]);
    expect(map.notes).toHaveLength(2);
  });

  it('lists a binding whose element is no longer in the diagram as missing', () => {
    write(DIAGRAM, bpmn(TASKS));
    bindings({ workerBindings: [{ bpmnElementId: 'Task_Gone', owningClass: 'GoneWorker', workerType: 'gone' }] });
    const gone = readBuildMap(dir, SLUG, DIAGRAM).elements.find((e) => e.id === 'Task_Gone')!;
    expect(gone).toMatchObject({ missingInDiagram: true, kind: 'worker', name: 'Task_Gone', implementation: { className: 'GoneWorker' } });
  });

  it('names both a connector and a worker on one task, and leaves a binding on a gateway alone', () => {
    write(DIAGRAM, bpmn(`${SERVICE('Task_Mail', 'Send mail', 'io.camunda:email:1', 'zeebe:modelerTemplate="io.camunda.connectors.email.v1"')}<bpmn:exclusiveGateway id="Gateway_Critical" />`));
    bindings({
      connectorBindings: [{ bpmnElementId: 'Task_Mail', templateId: 'io.camunda.connectors.email.v1', templateVersion: 4, decisionReason: 'Email fits.' }],
      workerBindings: [{ bpmnElementId: 'Task_Mail', owningClass: 'MailWorker', workerType: 'mail' }],
      decisionBindings: [{ bpmnElementId: 'Gateway_Critical', classification: 'not-required', dmnFile: '' }],
    });
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    expect(map.elements.map((e) => e.id)).toEqual(['Task_Mail']);
    expect(map.elements[0]).toMatchObject({
      kind: 'connector',
      implementation: { label: 'Connector + worker: MailWorker', className: 'MailWorker', templateId: 'io.camunda.connectors.email.v1', templateVersion: '4', workerType: 'mail' },
    });
  });

  it('shows a connector from the diagram alone', () => {
    write(DIAGRAM, bpmn(SERVICE('Task_Mail', 'Send mail', 'io.camunda:email:1', 'zeebe:modelerTemplate="io.camunda.connectors.email.v1"')));
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements[0]).toMatchObject({ kind: 'connector', implementation: { templateId: 'io.camunda.connectors.email.v1' } });
  });

  it('makes a business rule task a decision with its table and file', () => {
    write(DIAGRAM, bpmn('<bpmn:businessRuleTask id="Task_Rule" name="Classify issue"><bpmn:extensionElements><zeebe:calledDecision decisionId="issue-category" resultVariable="category" /></bpmn:extensionElements></bpmn:businessRuleTask>'));
    write('resources/issue-category.dmn', '<definitions/>');
    bindings({ decisionBindings: [{ bpmnElementId: 'Task_Rule', classification: 'required', dmnFile: 'projects/triage/resources/issue-category.dmn' }] });
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements[0]).toMatchObject({
      kind: 'decision', implementation: { label: 'issue-category', decision: 'issue-category', file: 'resources/issue-category.dmn' },
    });
  });

  it('finds a decision file from the diagram alone and leaves file unset when none exists', () => {
    write(DIAGRAM, bpmn('<bpmn:businessRuleTask id="Task_Rule" name="Classify"><bpmn:extensionElements><zeebe:calledDecision decisionId="issue-category" /></bpmn:extensionElements></bpmn:businessRuleTask>'));
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements[0].implementation).toMatchObject({ decision: 'issue-category' });
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements[0].implementation?.file).toBeUndefined();
    write('resources/issue-category.dmn', '<definitions/>');
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements[0].implementation?.file).toBe('resources/issue-category.dmn');
  });

  it('marks person tasks and scripts, and reads tasks inside subprocesses', () => {
    write(DIAGRAM, bpmn(`<bpmn:userTask id="Task_Person" name="Review" />
      <bpmn:scriptTask id="Task_Script" name="Validate"><bpmn:extensionElements><zeebe:script expression="=1" resultVariable="x" /></bpmn:extensionElements></bpmn:scriptTask>
      <bpmn:subProcess id="Sub"><bpmn:startEvent id="S" />${SERVICE('Task_Inner', 'Inner step', 'inner')}</bpmn:subProcess>`));
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    expect(map.elements.map((e) => [e.id, e.kind, e.implementation?.label])).toEqual([
      ['Task_Person', 'user', 'Person task'], ['Task_Script', 'other', 'Script'], ['Task_Inner', 'worker', 'inner'],
    ]);
  });

  it('reports a row it cannot read and a row naming nothing in the diagram', () => {
    write(DIAGRAM, bpmn(TASKS));
    plan(`## 2. Process-to-code mapping

| Process element | Task type | Worker / class | Reads | Writes | Errors |
|---|---|---|---|---|---|
| Nothing here | x | GhostWorker | a | b | none |
| lonely cell |
| | y | NoName | | | |
`);
    const notes = readBuildMap(dir, SLUG, DIAGRAM).notes.join('\n');
    expect(notes).toMatch(/Nothing here/);
    expect(notes).toMatch(/could not be read/);
  });

  it('matches a table row by worker class when the name differs', () => {
    write(DIAGRAM, bpmn(TASKS));
    bindings({ workerBindings: [{ bpmnElementId: 'Task_Assign', owningClass: 'AssignTicketWorker', workerType: 'assign-ticket' }] });
    plan(PLAN.replace('| Assign ticket |', '| Hand out the ticket |'));
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements.find((e) => e.id === 'Task_Assign')!.reads).toEqual(['ticket', 'category', 'priority']);
  });

  it('joins scenarios to the elements they cover and sums their results', () => {
    write(DIAGRAM, bpmn(TASKS));
    bindings({
      workerBindings: [{ bpmnElementId: 'Task_Assign', owningClass: 'A', workerType: 'assign-ticket' }],
      testScenarios: [
        { scenarioId: 'ok', coveredBpmnElementIds: ['Task_Assign', 'Task_Log1'] },
        { scenarioId: 'bad', coveredBpmnElementIds: ['Task_Assign'] },
        { scenarioId: 'never', coveredBpmnElementIds: ['Task_Log2'] },
      ],
    });
    write(`${SLUG}-test-results.json`, JSON.stringify({ results: { ok: 'passed', bad: 'failed' } }));
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    const byId = Object.fromEntries(map.elements.map((e) => [e.id, e.tests]));
    expect(byId.Task_Assign).toEqual({ scenarioIds: ['ok', 'bad'], status: 'failed' });
    expect(byId.Task_Log1).toEqual({ scenarioIds: ['ok'], status: 'passed' });
    expect(byId.Task_Log2).toEqual({ scenarioIds: ['never'], status: 'not-run' });
    expect(map.scenarios.map((s) => [s.id, s.status])).toEqual([['ok', 'passed'], ['bad', 'failed'], ['never', 'not-run']]);
  });

  it('survives bindings that are not JSON, and a plan with no table', () => {
    write(DIAGRAM, bpmn(TASKS));
    write(`requirements/${SLUG}-design-bindings.json`, '{ broken');
    plan('# Plan\n\nNo table.\n');
    expect(readBuildMap(dir, SLUG, DIAGRAM).elements.length).toBe(3);
  });

  it('stops at 500 elements and says so', () => {
    write(DIAGRAM, bpmn(Array.from({ length: 600 }, (_, i) => SERVICE(`T${i}`, `Step ${i}`, `job-${i}`)).join('')));
    const map = readBuildMap(dir, SLUG, DIAGRAM);
    expect(map.elements).toHaveLength(500);
    expect(map.notes.join(' ')).toMatch(/first 500/);
  });
});
