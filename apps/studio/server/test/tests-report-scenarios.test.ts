import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestsReport, testsOutcome } from '../src/tests-report.js';

let dir: string;
const slug = 'loan';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-scenarios-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, body: string) => {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const suiteXml = (name: string, tests: number) =>
  `<?xml version="1.0"?><testsuite name="${name}" tests="${tests}" errors="0" skipped="0" failures="0"><testcase name="a"/></testsuite>`;
const report = () => buildTestsReport(dir, slug, false);
const graph = (nodes: object[]) => put(`requirements/${slug}-req-graph.json`, JSON.stringify({ nodes }));
const scenarios = (list: object[]) => put(`requirements/${slug}-design-bindings.json`, JSON.stringify({ testScenarios: list }));

const STEPS = [
  { id: 'R1', type: 'step', summary: 'Receive a new ticket.', rules: [], secret: 'never read' },
  { id: 'R2', type: 'step', summary: 'Validate required fields.', rules: ['Tickets missing required fields are returned.', 'Missing information is identified.'] },
  { id: 'A1', type: 'actor', label: 'Requester' },
];

describe('business scenarios with purpose, requirements and richer results', () => {
  it('passes the optional fields through and resolves requirement ids to the BRD words', () => {
    graph(STEPS);
    scenarios([{
      scenarioId: 'incomplete', name: 'Incomplete ticket', description: 'A ticket with gaps is sent back.',
      purpose: '  Proves that gaps are caught.  ', requirementIds: ['R2', 'R1'], kind: 'negative',
      assertions: ['The requester is asked for more detail', '', 7, 'No ticket is created'],
    }]);
    put(`${slug}-test-results.json`, JSON.stringify({ results: { incomplete: 'passed' } }));
    expect(report().scenarios[0]).toEqual({
      id: 'incomplete', name: 'Incomplete ticket', status: 'passed', description: 'A ticket with gaps is sent back.',
      purpose: 'Proves that gaps are caught.', kind: 'negative',
      requirementIds: ['R2', 'R1'],
      requirements: [
        { id: 'R2', name: 'Validate required fields.', text: 'Tickets missing required fields are returned. Missing information is identified.' },
        { id: 'R1', name: 'Receive a new ticket.', text: 'Receive a new ticket.' },
      ],
      assertions: ['The requester is asked for more detail', 'No ticket is created'],
    });
  });

  it('leaves every optional field out when the bindings do not have it (older projects)', () => {
    scenarios([{ scenarioId: 'a', description: 'd' }]);
    const s = report().scenarios[0];
    for (const key of ['purpose', 'requirementIds', 'requirements', 'kind', 'assertions', 'durationMs']) expect(s).not.toHaveProperty(key);
  });

  it('keeps an id that is not in the requirements, without inventing words for it, and ignores an unknown kind', () => {
    graph(STEPS);
    scenarios([{ scenarioId: 'a', requirementIds: ['R2', 'R99', 'A1', 3], kind: 'surprise' }]);
    const s = report().scenarios[0];
    expect(s.requirementIds).toEqual(['R2', 'R99', 'A1']);
    expect(s.requirements?.map((r) => r.id)).toEqual(['R2']);
    expect(s).not.toHaveProperty('kind');
  });

  it('keeps the ids when there is no requirements graph or it cannot be read', () => {
    scenarios([{ scenarioId: 'a', requirementIds: ['R1'] }]);
    expect(report().scenarios[0]).toMatchObject({ requirementIds: ['R1'] });
    expect(report().scenarios[0]).not.toHaveProperty('requirements');
    put(`requirements/${slug}-req-graph.json`, 'not json');
    expect(report().scenarios[0]).not.toHaveProperty('requirements');
  });

  it('reads bare status strings and result objects in the same file', () => {
    scenarios([{ scenarioId: 'bare' }, { scenarioId: 'rich', assertions: ['Declared sentence'] }, { scenarioId: 'bad' }, { scenarioId: 'odd' }]);
    put(`${slug}-test-results.json`, JSON.stringify({ results: {
      bare: 'passed',
      rich: { status: 'passed', durationMs: 1234.4, elementsVisited: ['Start'], flowsTaken: ['F1'], assertions: ['Measured sentence'] },
      bad: { status: 'failed', durationMs: -5 },
      odd: { durationMs: 10 },
    } }));
    const byId = Object.fromEntries(report().scenarios.map((s) => [s.id, s]));
    expect(byId.bare).toMatchObject({ status: 'passed' });
    expect(byId.bare).not.toHaveProperty('durationMs');
    expect(byId.rich).toMatchObject({ status: 'passed', durationMs: 1234, assertions: ['Declared sentence'] });
    expect(byId.bad.status).toBe('failed');
    expect(byId.bad).not.toHaveProperty('durationMs');
    expect(byId.odd.status).toBe('failed');
    expect(testsOutcome(dir, slug)).toBe(false);
  });

  it('uses the assertions a result recorded when the bindings declare none, and carries them for an unbound scenario', () => {
    scenarios([{ scenarioId: 'a' }]);
    put(`${slug}-test-results.json`, JSON.stringify({ results: { a: { status: 'passed', assertions: ['It routed'] }, extra: { status: 'passed', durationMs: 5 } } }));
    const [a, extra] = report().scenarios;
    expect(a.assertions).toEqual(['It routed']);
    expect(extra).toEqual({ id: 'extra', name: 'Extra', status: 'passed', durationMs: 5 });
  });

  it('reports a failed scenario and scenarios that never ran', () => {
    scenarios([{ scenarioId: 'a', purpose: 'p' }, { scenarioId: 'b', purpose: 'q' }]);
    put(`${slug}-test-results.json`, JSON.stringify({ results: { a: { status: 'failed' } } }));
    expect(report().scenarios.map((s) => [s.id, s.status])).toEqual([['a', 'failed'], ['b', 'not-run']]);
  });

  it('carries the one-line reason a result gives for a failure, first line only, and ignores it for a pass', () => {
    scenarios([{ scenarioId: 'a' }, { scenarioId: 'b' }, { scenarioId: 'c' }]);
    put(`${slug}-test-results.json`, JSON.stringify({ results: {
      a: { status: 'failed', message: '  The ticket went to the wrong team.\n    at Foo.bar(Foo.java:3)' },
      b: { status: 'failed', reason: 42 },
      c: { status: 'passed', message: 'ignored' },
    } }));
    const [a, b, c] = report().scenarios;
    expect(a.failure).toBe('The ticket went to the wrong team.');
    expect(b).not.toHaveProperty('failure');
    expect(c).not.toHaveProperty('failure');
  });

  it('handles many scenarios', () => {
    graph(STEPS);
    scenarios(Array.from({ length: 60 }, (_, i) => ({ scenarioId: `s${i}`, requirementIds: ['R1'] })));
    const list = report().scenarios;
    expect(list).toHaveLength(60);
    expect(list.every((s) => s.requirements?.length === 1)).toBe(true);
  });

  it('marks process suites, not unit suites that merely have Process in a longer name', () => {
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('x.TicketTriageProcessTest', 8));
    put('backend/target/surefire-reports/TEST-b.xml', suiteXml('x.api.ProcessControllerTest', 4));
    put('backend/target/surefire-reports/TEST-c.xml', suiteXml('x.services.AssignmentServiceTest', 2));
    put('backend/target/surefire-reports/TEST-d.xml', suiteXml('x.TicketCptTest', 1));
    const suites = report().suites;
    expect(suites.filter((s) => s.process).map((s) => s.name)).toEqual(['x.TicketTriageProcessTest', 'x.TicketCptTest']);
    expect(suites.find((s) => s.name === 'x.api.ProcessControllerTest')).not.toHaveProperty('process');
  });
});
