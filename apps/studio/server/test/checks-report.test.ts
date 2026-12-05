import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadRuleNames, readChecksReport } from '../src/checks-report.js';

let dir: string;
let repo: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-checks-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-checks-repo-'));
  const plugin = path.join(repo, '.claude', 'skills', 'camunda-bpmn', 'scripts', 'lint', 'bpmnlint-plugin-orkest');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'rules.json'), JSON.stringify({ rules: [
    { id: 'GOV-011', rule: 'job-retries-backoff', name: 'Job Retries Backoff', severity: 'High', group: 8 },
    { id: 'GOV-013', rule: 'x', name: 'Boundary Error Handling', severity: 'Medium', group: 8 },
  ] }));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

const REPORT = 'shop-graph-check-report.jsonl';
const TESTS = 'shop-graph-check-tests-report.jsonl';
const put = (name: string, lines: unknown[] | string) => fs.writeFileSync(path.join(dir, name), typeof lines === 'string' ? lines : lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const read = (engine: string | null = 'camunda') => readChecksReport(dir, 'shop', engine, loadRuleNames(repo));

const BPMN = `<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process id="p" name="Shop">
<bpmn:serviceTask id="Task_Assign" name="Assign &amp; notify" /><bpmn:exclusiveGateway name="" id="Gateway_Open" /><bpmn:boundaryEvent id="Boundary_Err" name="Failed" /></bpmn:process></bpmn:definitions>`;
const bpmn = (name = 'shop.bpmn') => {
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'resources', name), BPMN);
};

const gov = (id: string, name: string, pri: string, element: string, text: string, level = 'ERROR', detail = 'Add the header.') =>
  ({ level, check: '9', message: `${id} ${name} (${pri}) [shop.bpmn] ${element}: ${text}`, detail });

describe('readChecksReport: nothing there', () => {
  it('says not run when there is no report', () => {
    expect(read()).toMatchObject({ state: 'not-run', checkedAt: null, phases: [], checks: [], groups: [], problemCount: 0, seriousCount: 0 });
  });
  it.each(['', '\n\n', '{ torn\nnot json\n[]\n'])('tolerates junk %j without crashing', (text) => {
    put(REPORT, text);
    const report = read();
    expect(report.groups).toEqual([]);
    expect(report.problemCount).toBe(0);
  });
});

describe('one record per problem (Camunda)', () => {
  it("reads an empty report as every check passed, in the engine's order", () => {
    put(REPORT, '');
    const report = read();
    expect(report.state).toBe('passed');
    expect(report.phases).toEqual(['code']);
    expect(report.checks.map((c) => c.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    expect(report.checks.every((c) => c.outcome === 'passed' && c.problems === 0)).toBe(true);
    expect(report.checkedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('groups governance problems by rule, ranks serious first and resolves element names', () => {
    bpmn();
    put(REPORT, [
      gov('GOV-013', 'Boundary Error Handling', 'Medium', 'Boundary_Err', 'no handler', 'WARNING', ''),
      gov('GOV-011', 'Job Retries Backoff', 'High', 'Task_Assign', 'no exponential backoff', 'ERROR', 'Add header retry_policy = exponential'),
      gov('GOV-011', 'Job Retries Backoff', 'High', 'Task_Unknown', 'no exponential backoff'),
      { level: 'WARNING', check: '10', message: 'Open question Q1 is informational', detail: '' },
    ]);
    const report = read();
    expect(report.state).toBe('problems');
    expect(report.problemCount).toBe(4);
    expect(report.seriousCount).toBe(2);
    expect(report.groups.map((g) => g.title)).toEqual(['Job Retries Backoff', 'Boundary Error Handling', 'No blocking questions are left open']);
    const first = report.groups[0];
    expect(first).toMatchObject({ checkId: '9', checkName: 'The process follows the governance rules', serious: 2 });
    expect(first.problems[0]).toMatchObject({
      severity: 'serious', title: 'Job Retries Backoff', where: 'The step "Assign & notify"',
      whatIsWrong: 'No exponential backoff', howToFix: 'Add header retry_policy = exponential',
      details: { rule: 'GOV-011', file: 'shop.bpmn', element: 'Task_Assign', level: 'ERROR' },
    });
    expect(first.problems[0].details.message).toContain('GOV-011 Job Retries Backoff (High)');
    // An id the diagram does not know keeps its place for the technical details only.
    expect(first.problems[1].where).toBe('In the process diagram');
    expect(first.problems[1].details.element).toBe('Task_Unknown');
    expect(report.groups[1].problems[0]).toMatchObject({ severity: 'fix', where: 'The event "Failed"' });
    expect(report.groups[2].problems[0]).toMatchObject({ severity: 'look' });
    const rows = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(rows['9']).toMatchObject({ outcome: 'problems', problems: 3, serious: 2, notes: 1 });
    expect(rows['10']).toMatchObject({ outcome: 'passed', problems: 1, notes: 1 });
    expect(rows['1']).toMatchObject({ outcome: 'passed', problems: 0 });
  });

  it('takes the rule name and severity from the rule table when the message omits them', () => {
    put(REPORT, [{ level: 'ERROR', check: '9', message: 'GOV-011 [shop.bpmn] Task_A: slow', detail: '' }]);
    expect(read().groups[0]).toMatchObject({ title: 'Job Retries Backoff' });
    expect(read().groups[0].problems[0].severity).toBe('serious');
  });

  it('uses the message as the title for other checks, and finds ids anywhere in it', () => {
    bpmn();
    put(REPORT, [{ level: 'ERROR', check: '2', message: 'BPMN element Task_Assign (step S1) not found in BPMN XML', detail: 'Add it to the diagram.' }]);
    const p = read().groups[0].problems[0];
    expect(p.title).toBe('BPMN element "Assign & notify" (step S1) not found in BPMN XML');
    expect(p).toMatchObject({ severity: 'fix', where: 'The step "Assign & notify"', howToFix: 'Add it to the diagram.' });
    expect(p.details.element).toBe('Task_Assign');
  });

  it('names an unknown check "Check <id>" and still lists it', () => {
    put(REPORT, [{ level: 'ERROR', check: '42', message: 'Something odd', detail: '' }]);
    const report = read();
    expect(report.checks.at(-1)).toMatchObject({ id: '42', name: 'Check 42', outcome: 'problems' });
    expect(report.groups[0].title).toBe('Check 42');
  });

  it('lists a check that could not run apart from the problems', () => {
    put(REPORT, [{ level: 'ERROR', check: '6', message: 'dmnlint not available (npx/node not found) — cannot validate a.dmn; install Node.js/npm', detail: '' }]);
    const report = read();
    expect(report.problemCount).toBe(0);
    expect(report.groups).toEqual([]);
    expect(report.checks.find((c) => c.id === '6')).toMatchObject({ outcome: 'could-not-run', problems: 0 });
    expect(report.notChecked).toEqual([{ what: 'The decision tables match the design', why: expect.stringMatching(/could not be run/), technical: expect.stringContaining('dmnlint') }]);
    expect(report.state).toBe('problems');
  });

  it("adds the tests phase when its report exists, and lists the optional check only when it found something", () => {
    put(REPORT, '');
    put(TESTS, [{ level: 'ERROR', check: '8', message: 'Scenario S1 failed', detail: '' }]);
    const report = read();
    expect(report.phases).toEqual(['code', 'tests']);
    expect(report.checks.map((c) => `${c.id}:${c.phase}`)).toContain('8:tests');
    expect(report.checks.some((c) => c.id === '9b')).toBe(false);
    expect(report.checks.find((c) => c.id === '8' && c.phase === 'tests')).toMatchObject({ name: 'The test scenarios were run and passed', outcome: 'problems' });
    put(REPORT, [{ level: 'ERROR', check: '9b', message: 'No backup', detail: '' }]);
    expect(read().checks.find((c) => c.id === '9b')).toMatchObject({ outcome: 'problems' });
  });

  it('caps what it reads', () => {
    const lines = Array.from({ length: 2100 }, (_, i) => ({ level: 'WARNING', check: '10', message: `Question ${i}`, detail: '' }));
    put(REPORT, lines);
    const report = read();
    expect(report.truncated).toBe(true);
    expect(report.problemCount).toBe(2000);
  });

  it('refuses a report larger than the size cap and says so', () => {
    put(REPORT, 'x'.repeat(2 * 1024 * 1024 + 1));
    const report = read();
    expect(report.state).toBe('not-run');
    expect(report.notChecked[0].why).toMatch(/too large/);
  });

  it('refuses a link and reads nothing through it', () => {
    const outside = path.join(repo, 'outside.jsonl');
    fs.writeFileSync(outside, JSON.stringify({ level: 'ERROR', check: '2', message: 'leak', detail: '' }) + '\n');
    try {
      fs.symlinkSync(outside, path.join(dir, REPORT));
    } catch {
      return; // links need a privilege this machine may not give
    }
    expect(read()).toMatchObject({ state: 'not-run', groups: [] });
  });

  it('survives a broken or oversized diagram', () => {
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'bad.bpmn'), '<<<<');
    fs.writeFileSync(path.join(dir, 'resources', 'big.bpmn'), `<bpmn:task id="Task_Assign" name="Huge"/>${' '.repeat(3 * 1024 * 1024)}`);
    put(REPORT, [gov('GOV-011', 'Job Retries Backoff', 'High', 'Task_Assign', 'slow')]);
    expect(read().groups[0].problems[0].where).toBe('In the process diagram');
  });
});

describe('what a problem is about', () => {
  it('calls a process a process, and a group of steps a group of steps', () => {
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'shop.bpmn'), '<bpmn:process id="shop-process" name="Handle order"><bpmn:subProcess id="Sub_Pack" name="Pack goods"/></bpmn:process>');
    put(REPORT, [gov('GOV-011', 'Job Retries Backoff', 'High', 'shop-process', 'x'), gov('GOV-011', 'Job Retries Backoff', 'High', 'Sub_Pack', 'y')]);
    expect(read().groups[0].problems.map((p) => p.where)).toEqual(['The process "Handle order"', 'The group of steps "Pack goods"']);
  });

  it('reads an open question as what is wrong, with nothing to fix', () => {
    put(REPORT, [{ level: 'WARNING', check: '10', message: 'Informational open question Q1 is unresolved', detail: 'Which inputs are mandatory?' }]);
    expect(read().groups[0].problems[0]).toMatchObject({ whatIsWrong: 'Informational open question Q1 is unresolved. Which inputs are mandatory?', howToFix: '' });
  });
});

describe('one record per check', () => {
  const sample = [
    { check: 1, name: 'STALENESS', status: 'PASS', detail: 'Sources match', issues: [] },
    { check: 2, name: 'STEP COVERAGE', status: 'ERROR', detail: '1 error(s), 0 warning(s)', issues: [{ level: 'ERROR', message: 'Step S2 has no BPMN element', detail: 'Add the element.' }] },
    { check: 9, name: 'OPEN QUESTIONS', status: 'WARN', detail: '', issues: [{ level: 'WARNING', message: 'Q4 is open', detail: '' }] },
  ];

  it("reads the issues of each check, with the engine's own names", () => {
    put(REPORT, sample);
    const report = read('camunda');
    expect(report.state).toBe('problems');
    expect(report.checks.find((c) => c.id === '2')).toMatchObject({ name: 'Every step from the requirements is in the process', outcome: 'problems', problems: 1 });
    expect(report.checks.find((c) => c.id === '1')).toMatchObject({ outcome: 'passed' });
    expect(report.checks.find((c) => c.id === '9')).toMatchObject({ outcome: 'passed', notes: 1 });
    expect(report.groups[0].problems[0]).toMatchObject({ title: 'Step S2 has no BPMN element', howToFix: 'Add the element.', severity: 'fix' });
    expect(report.groups[0].problems[0].details).toMatchObject({ check: '2', level: 'ERROR' });
  });

  it('names a check by the engine it belongs to, and lists an error that names no issue', () => {
    put(REPORT, [{ check: '3', name: 'CONNECTOR COVERAGE', status: 'ERROR', detail: '2 error(s), 0 warning(s)', issues: [] }]);
    const report = read('camunda');
    expect(report.checks.find((c) => c.id === '3')?.name).toBe('Every connector is set up as planned');
    expect(report.groups[0].problems[0].title).toBe('2 error(s), 0 warning(s)');
  });

  it('names an unlisted check from the record itself when the engine is unknown', () => {
    put(REPORT, [{ check: 3, name: 'CONNECTOR COVERAGE', status: 'ERROR', detail: '', issues: [{ level: 'ERROR', message: 'bad', detail: '' }] }]);
    expect(read(null).checks).toEqual([expect.objectContaining({ id: '3', name: 'Connector coverage', outcome: 'problems' })]);
  });
});
