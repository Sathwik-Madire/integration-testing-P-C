import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestsReport, testsOutcome } from '../src/tests-report.js';

let dir: string;
const slug = 'loan';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-tests-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, body: string) => {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const suiteXml = (name: string, tests: number, failures = 0, errors = 0, skipped = 0) =>
  `<?xml version="1.0"?><testsuite name="${name}" tests="${tests}" errors="${errors}" skipped="${skipped}" failures="${failures}"><testcase name="a"/></testsuite>`;
const bindings = (ids: string[]) => put(`requirements/${slug}-design-bindings.json`, JSON.stringify({ testScenarios: ids.map((id) => ({ scenarioId: id, description: `About ${id}` })) }));
const report = (running = false) => buildTestsReport(dir, slug, running);

describe('buildTestsReport', () => {
  it('is empty and calm when nothing has been written', () => {
    expect(report()).toEqual({
      updatedAt: null, running: false, summary: { passed: 0, failed: 0, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0,
    });
    expect(testsOutcome(dir, slug)).toBeUndefined();
  });

  it('passes the running flag through', () => {
    expect(report(true).running).toBe(true);
  });

  it('reads scenario results and names scenarios from the bindings, with unlisted ones not run', () => {
    bindings(['valid-ticket', 'late-ticket', 'never-ran']);
    put(`${slug}-test-results.json`, JSON.stringify({ results: { 'valid-ticket': 'passed', 'late-ticket': 'failed' } }));
    const r = report();
    expect(r.scenarios).toEqual([
      { id: 'valid-ticket', name: 'Valid ticket', status: 'passed', description: 'About valid-ticket' },
      { id: 'late-ticket', name: 'Late ticket', status: 'failed', description: 'About late-ticket' },
      { id: 'never-ran', name: 'Never ran', status: 'not-run', description: 'About never-ran' },
    ]);
    // With no test suites, the totals are the scenarios.
    expect(r.summary).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(r.sources).toContain(`${slug}-test-results.json`);
    expect(r.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(testsOutcome(dir, slug)).toBe(false);
  });

  it('adds a scenario that has a result but no binding', () => {
    put(`${slug}-test-results.json`, JSON.stringify({ results: { extra: 'passed' } }));
    expect(report().scenarios).toEqual([{ id: 'extra', name: 'Extra', status: 'passed' }]);
    expect(testsOutcome(dir, slug)).toBe(true);
  });

  it('takes scenario outcomes from the graph check report when there is no results file', () => {
    bindings(['a', 'b', 'c']);
    put(`${slug}-graph-check-report.jsonl`, [
      JSON.stringify({ level: 'WARNING', check: '10', message: 'Informational open question Q1 is unresolved', detail: '' }),
      JSON.stringify({ level: 'ERROR', check: '8', message: 'testScenario b did not pass in executed test results (status=failed)', detail: '' }),
      JSON.stringify({ level: 'ERROR', check: '8', message: 'testScenario c has no entry in executed test results — it was declared but never actually run', detail: '' }),
      'not json',
    ].join('\n'));
    expect(report().scenarios.map((s) => [s.id, s.status])).toEqual([['a', 'not-run'], ['b', 'failed'], ['c', 'not-run']]);
  });

  it('takes scenario outcomes from the tests-phase report of the graph check too', () => {
    bindings(['a', 'b']);
    put(`${slug}-graph-check-report.jsonl`, JSON.stringify({ level: 'WARNING', check: '10', message: 'Informational open question Q1 is unresolved', detail: '' }));
    put(`${slug}-graph-check-tests-report.jsonl`, [
      JSON.stringify({ level: 'ERROR', check: '8', message: 'testScenario b did not pass in executed test results (status=failed)', detail: '' }),
      JSON.stringify({ level: 'WARNING', check: '8', message: 'testScenario a: executed and passed', detail: '' }),
    ].join('\n'));
    expect(report().scenarios.map((s) => [s.id, s.status])).toEqual([['a', 'passed'], ['b', 'failed']]);
    expect(report().sources).toContain(`${slug}-graph-check-tests-report.jsonl`);
  });

  it('prefers the results file over the graph check report', () => {
    bindings(['a']);
    put(`${slug}-test-results.json`, JSON.stringify({ results: { a: 'passed' } }));
    put(`${slug}-graph-check-report.jsonl`, JSON.stringify({ message: 'testScenario a did not pass in executed test results (status=failed)' }));
    expect(report().scenarios[0].status).toBe('passed');
  });

  it('sums surefire suites: passed, failed (failures and errors) and skipped', () => {
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('com.x.AlphaTest', 5));
    put('backend/target/surefire-reports/TEST-b.xml', suiteXml('com.x.BetaTest', 6, 1, 1, 1));
    put('backend/target/failsafe-reports/TEST-c.xml', suiteXml('com.x.GammaIT', 2));
    const r = report();
    expect(r.suites).toEqual([
      { name: 'com.x.AlphaTest', passed: 5, failed: 0, skipped: 0 },
      { name: 'com.x.BetaTest', passed: 3, failed: 2, skipped: 1 },
      { name: 'com.x.GammaIT', passed: 2, failed: 0, skipped: 0 },
    ]);
    expect(r.summary).toEqual({ passed: 10, failed: 2, skipped: 1 });
    expect(r.sources).toEqual(['backend/target/surefire-reports', 'backend/target/failsafe-reports']);
    expect(testsOutcome(dir, slug)).toBe(false);
  });

  it('reads a testsuites wrapper with several suites', () => {
    put('backend/target/surefire-reports/TEST-all.xml', `<testsuites><testsuite name="One" tests="2" failures="0" errors="0" skipped="0"/><testsuite name="Two" tests="1" failures="1" errors="0" skipped="0"/></testsuites>`);
    expect(report().suites.map((s) => s.name)).toEqual(['One', 'Two']);
  });

  it('reads vitest and jest JSON from the frontend folder', () => {
    put('frontend/vitest-report.json', JSON.stringify({
      testResults: [
        { name: '/abs/src/App.test.tsx', assertionResults: [{ status: 'passed' }, { status: 'failed' }, { status: 'pending' }, { status: 'todo' }] },
        { name: 'src/lib/x.test.ts', assertionResults: [{ status: 'passed' }] },
      ],
    }));
    const r = report();
    expect(r.suites).toEqual([
      { name: 'App.test.tsx', passed: 1, failed: 1, skipped: 2 },
      { name: 'x.test.ts', passed: 1, failed: 0, skipped: 0 },
    ]);
    expect(r.sources).toEqual(['frontend/vitest-report.json']);
    put('frontend/test-results.json', JSON.stringify({ testResults: [{ name: 'b.test.ts', assertionResults: [{ status: 'passed' }] }] }));
    expect(report().suites.map((s) => s.name)).toEqual(['App.test.tsx', 'x.test.ts', 'b.test.ts']);
  });

  it('reads JUnit XML in a shallow test-results folder', () => {
    put('frontend/test-results/junit.xml', suiteXml('UI', 3));
    put('node_modules/pkg/test-results/junit.xml', suiteXml('Dependency', 99));
    const r = report();
    expect(r.suites).toEqual([{ name: 'UI', passed: 3, failed: 0, skipped: 0 }]);
  });

  it('skips malformed files, counts them and never throws', () => {
    put('backend/target/surefire-reports/TEST-bad.xml', '<testsuite name="Cut off" tests="3"');
    put('backend/target/surefire-reports/TEST-text.xml', 'hello');
    put('backend/target/surefire-reports/TEST-ok.xml', suiteXml('Fine', 1));
    put(`${slug}-test-results.json`, '{not json');
    put('frontend/vitest-report.json', JSON.stringify({ unrelated: true }));
    const r = report();
    expect(r.suites).toEqual([{ name: 'Fine', passed: 1, failed: 0, skipped: 0 }]);
    expect(r.problems).toBe(4);
  });

  it('skips a report larger than 2 MB and counts it', () => {
    put('backend/target/surefire-reports/TEST-huge.xml', `${suiteXml('Huge', 1)}${' '.repeat(2 * 1024 * 1024 + 1)}`);
    const r = report();
    expect(r.suites).toEqual([]);
    expect(r.problems).toBe(1);
  });

  it('finds test files without reading build output, and links each to its suite', () => {
    put('backend/src/test/java/com/x/AlphaTest.java', 'class AlphaTest {}');
    put('backend/src/test/java/com/x/Helper.java', 'class Helper {}');
    put('backend/src/test/resources/data.json', '{}');
    put('backend/src/main/java/com/x/Alpha.java', 'class Alpha {}');
    put('backend/target/test-classes/com/x/OtherTest.java', 'hidden');
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('com.x.AlphaTest', 2));
    put('frontend/src/App.test.tsx', 'test()');
    put('frontend/node_modules/lib/index.test.js', 'no');
    put('tests/test_flow.py', 'def test(): pass');
    put('scripts/helpers/FooTests.java', 'class FooTests {}');
    const files = report().files;
    expect(files.map((f) => f.path)).toEqual([
      'backend/src/test/java/com/x/AlphaTest.java',
      'backend/src/test/java/com/x/Helper.java',
      'frontend/src/App.test.tsx',
      'scripts/helpers/FooTests.java',
      'tests/test_flow.py',
    ]);
    expect(files[0].suite).toBe('com.x.AlphaTest');
    expect(files[2].suite).toBe('App.test.tsx');
  });

  it('stops at 500 test files', () => {
    for (let i = 0; i < 520; i += 1) put(`tests/test_${String(i).padStart(3, '0')}.py`, 'x');
    expect(report().files).toHaveLength(500);
  });

  it('counts a run with no failures as passing and skipped-only as not failing', () => {
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('A', 2, 0, 0, 2));
    expect(testsOutcome(dir, slug)).toBe(true);
  });
});

describe('scenario descriptions and the steps they cover', () => {
  const DIAGRAM = `<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process id="P">
    <bpmn:startEvent id="Start" name="Ticket received"/>
    <bpmn:serviceTask id="Task_Validate" name="Validate ticket"/>
    <bpmn:exclusiveGateway id="Gw" name="Complete?"/>
    <bpmn:subProcess id="Sub_Triage" name="Ticket triage">
      <bpmn:serviceTask id="Task_Classify" name="Classify issue"/>
    </bpmn:subProcess>
    <bpmn:serviceTask id="Task_Confirm" name="Send &amp; confirm"/>
  </bpmn:process></bpmn:definitions>`;
  const withBindings = (scenarios: object[]) => put(`requirements/${slug}-design-bindings.json`, JSON.stringify({ testScenarios: scenarios }));

  it('carries the description from the bindings, trimmed, and none when the bindings give none', () => {
    withBindings([{ scenarioId: 'a', description: '  A full ticket is routed.  ' }, { scenarioId: 'b' }, { scenarioId: 'c', description: '   ' }]);
    const [a, b, c] = report().scenarios;
    expect(a.description).toBe('A full ticket is routed.');
    expect(b).not.toHaveProperty('description');
    expect(c).not.toHaveProperty('description');
  });

  it('lists the named steps a scenario covers, outermost first, without events, gateways or the insides of a covered subprocess', () => {
    put('resources/loan.bpmn', DIAGRAM);
    withBindings([{ scenarioId: 'a', description: 'd', coveredBpmnElementIds: ['Start', 'Task_Validate', 'Gw', 'Sub_Triage', 'Task_Classify', 'Task_Confirm'] }]);
    expect(report().scenarios[0].steps).toEqual(['Validate ticket', 'Ticket triage', 'Send & confirm']);
  });

  it('lists the inner steps when only they are covered', () => {
    put('resources/loan.bpmn', DIAGRAM);
    withBindings([{ scenarioId: 'a', coveredBpmnElementIds: ['Task_Classify'] }]);
    expect(report().scenarios[0].steps).toEqual(['Classify issue']);
  });

  it('leaves the steps out when there is no diagram, no ids, or the ids are not in the diagram', () => {
    withBindings([{ scenarioId: 'a', coveredBpmnElementIds: ['Task_Validate'] }]);
    expect(report().scenarios[0]).not.toHaveProperty('steps');
    put('resources/loan.bpmn', DIAGRAM);
    withBindings([{ scenarioId: 'a' }, { scenarioId: 'b', coveredBpmnElementIds: ['Gone'] }]);
    const [a, b] = report().scenarios;
    expect(a).not.toHaveProperty('steps');
    expect(b).not.toHaveProperty('steps');
  });

  it('survives a diagram that cannot be read', () => {
    put('resources/loan.bpmn', 'not xml at all');
    withBindings([{ scenarioId: 'a', coveredBpmnElementIds: ['Task_Validate'] }]);
    expect(report().scenarios[0]).not.toHaveProperty('steps');
  });
});
