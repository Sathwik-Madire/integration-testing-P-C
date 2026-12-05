import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectorChoices } from '../src/connector-choices.js';
import { buildMigrationReport } from '../src/migration-report.js';

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** A project folder holding the given files (paths relative to it, forward slashes). JSON values are written as JSON. */
function project(slug: string, files: Record<string, unknown>): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')), slug);
  scratch.push(path.dirname(dir));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const inventory = {
  summary: { processes: ['p'], flowElementCount: 20, nodeCounts: { process: 1, decision: 1, javaClass: 7, form: 1, test: 2 }, findingsBySeverity: { BLOCKER: 1, TASK: 3, REVIEW: 5, INFO: 2 } },
  findings: [],
};
type Report = ReturnType<typeof buildMigrationReport>;
const stage = (key: string) => (report: Report) => report.stages.find((s) => s.id === key)!;

describe('buildMigrationReport', () => {
  it('says nothing is started when the project has no files yet', () => {
    const report = buildMigrationReport(project('empty', {}), 'empty');
    expect(report.solution).toBeNull();
    expect(report.stages.map((s) => s.id)).toEqual(['assessment', 'models', 'forms', 'code', 'secrets', 'tests', 'verify', 'readiness', 'data', 'deploy', 'outcome']);
    expect(report.stages.every((s) => s.state === 'not-started')).toBe(true);
  });

  it('counts what the inventory found, in plain sentences', () => {
    const dir = project('loan', { 'migration/loan-c7-inventory.json': inventory });
    const a = stage('assessment')(buildMigrationReport(dir, 'loan'));
    expect(a.metrics).toContainEqual({ label: 'Process steps', value: '20' });
    expect(a.headline).toContain('11 findings');
    expect(a.lines.some((l) => l.tone === 'bad' && l.text.includes('1 blocker'))).toBe(true);
  });

  it('splits converted steps into the three buckets and reports the gate', () => {
    const maps = [...Array(4).fill('converted'), ...Array(2).fill('converted-review'), 'manual', 'blocked', 'removed'].map((status, i) => ({ status, elementId: `E${i}` }));
    const dir = project('loan', {
      'migration/loan-c7-inventory.json': inventory,
      'migration/loan-migration-bindings.json': { elementMappings: maps },
      'migration/loan-quality-gate.json': { passed: false, errors: 2, warnings: 1 },
      'resources/loan.bpmn': '<x/>',
    });
    const report = buildMigrationReport(dir, 'loan');
    const models = stage('models')(report);
    expect(models.buckets).toEqual({ converted: 4, partial: 3, notConverted: 1 });
    expect(models.lines.some((l) => l.tone === 'bad' && l.text.includes('2 errors'))).toBe(true);
    expect(models.files).toEqual([{ label: 'loan.bpmn', path: 'resources/loan.bpmn' }]);
    expect(report.totals).toEqual({ converted: 4, partial: 3, notConverted: 1, final: false });
  });

  it('takes the final tally from the outcome report once it exists', () => {
    const dir = project('loan', {
      'migration/loan-c7-inventory.json': inventory,
      'migration/loan-outcome-report.json': { verdict: 'Mostly migrated', confidence: 'medium', full: 10, partial: 4, notConverted: 2, openItems: 3, stubs: 1 },
      'MIGRATION_OUTCOME_REPORT.md': '# report',
    });
    const report = buildMigrationReport(dir, 'loan');
    expect(report.totals).toEqual({ converted: 10, partial: 4, notConverted: 2, final: true });
    expect(report.outcome).toEqual({ verdict: 'Mostly migrated', confidence: 'medium', openItems: 3, stubs: 1 });
    expect(stage('outcome')(report).files).toEqual([{ label: 'MIGRATION OUTCOME REPORT', path: 'MIGRATION_OUTCOME_REPORT.md' }]);
  });

  it('counts the delegate decisions and treats the interim adapter as partial', () => {
    const delegate = (name: string, klass: string) => ({ nodeId: `java:a.${name}`, c7Class: `a.${name}`, simpleName: name, class: klass, choiceRequired: true, reasons: ['uses HistoryService'] });
    const dir = project('loan', {
      'migration/loan-c7-inventory.json': inventory,
      'migration/loan-delegate-analysis.json': { delegates: [delegate('A', 'clean'), delegate('B', 'needs-redesign'), delegate('C', 'needs-refactor')] },
      'migration/loan-migration-bindings.json': {
        delegateDecisions: [{ c7Class: 'a.A', decision: 'worker' }, { c7Class: 'a.B', decision: 'adapter' }, { c7Class: 'a.C', decision: 'connector' }],
        jobTypeBindings: [{ jobType: 'a', status: 'implemented' }, { jobType: 'b', status: 'implemented' }, { jobType: 'c', status: 'connector' }],
      },
    });
    const code = stage('code')(buildMigrationReport(dir, 'loan'));
    expect(code.metrics).toContainEqual({ label: 'Decided', value: '3/3' });
    expect(code.headline).toContain('3 job types');
    expect(code.lines.some((l) => l.tone === 'warn' && l.text.includes('Adapter'))).toBe(true);
    expect(code.lines.some((l) => l.tone === 'bad' && l.text.includes('B needs a redesign'))).toBe(true);
    expect(code.buckets).toEqual({ converted: 2, partial: 1, notConverted: 0 });
  });

  it('never shows a secret value and ignores damaged files', () => {
    const dir = project('loan', {
      'migration/loan-c7-inventory.json': '{ not json',
      '.secrets/data.env': 'DB_PASSWORD=hunter2',
    });
    const report = buildMigrationReport(dir, 'loan');
    expect(JSON.stringify(report)).not.toContain('hunter2');
    expect(report.solution).toBeNull();
  });
});

describe('delegate questions in the choice store', () => {
  it('reads one question per delegate from the analysis, and none for listeners', () => {
    const dir = project('loan', {
      'migration/loan-delegate-analysis.json': {
        delegates: [
          { nodeId: 'java:a.Pay', c7Class: 'a.Pay', simpleName: 'Pay', class: 'clean', reasons: ['x'], recommended: 'connector', recommendedWhy: 'plain REST call', elements: ['el:p/T'], choiceRequired: true, question: { title: 'Pay: REST API call', protocol: 'REST', hint: 'io.camunda:http-json:1' } },
          { nodeId: 'java:a.Audit', c7Class: 'a.Audit', simpleName: 'Audit', class: 'clean', choiceRequired: false },
        ],
      },
    });
    const steps = new ConnectorChoices(path.join(dir, 'studio')).steps(dir, 'loan');
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ connectorNodeId: 'java:a.Pay', targetSystem: 'Pay: REST API call', protocol: 'REST', ootbTemplateHint: 'io.camunda:http-json:1' });
    expect(steps[0].delegate).toMatchObject({ class: 'clean', recommended: 'connector', c7Class: 'a.Pay' });
  });

  it('also asks about Camunda 7 connector tasks that need a person, with the words and options the migration tools wrote', () => {
    const question = { summary: "Task 'Look up address' calls a SOAP web service through Camunda 7's built-in connector.", recommended: 'worker', options: [{ id: 'worker', label: 'Write a job worker (recommended)', explanation: 'x' }, { id: 'custom', label: 'Build a custom connector', explanation: 'y' }] };
    const dir = project('loan', {
      'migration/loan-delegate-analysis.json': {
        delegates: [],
        connectorTasks: [
          { nodeId: 'el:P/Soap', elementId: 'Soap', name: 'Look up address', connectorId: 'soap-http-connector', kind: 'soap', needsDecision: true, why: 'has no ready-made SOAP connector', question },
          { nodeId: 'el:P/Rest', elementId: 'Rest', name: 'Ping', connectorId: 'http-connector', kind: 'http', needsDecision: false, why: 'becomes REST', question },
        ],
      },
    });
    const steps = new ConnectorChoices(path.join(dir, 'studio')).steps(dir, 'loan');
    expect(steps.map((s) => s.connectorNodeId)).toEqual(['el:P/Soap']);
    expect(steps[0].targetSystem).toBe('Look up address');
    expect(steps[0].delegate?.connectorTask).toMatchObject({ connectorId: 'soap-http-connector', recommended: 'worker', summary: question.summary });
    expect(steps[0].delegate?.connectorTask?.options.map((o) => o.id)).toEqual(['worker', 'custom']);
  });

  it('keeps every option the Python tool can write: the ids Studio accepts are the ids connect.py defines', () => {
    const py = fs.readFileSync(path.resolve(__dirname, '../../../../.claude/skills/migrate-pipeline/scripts/c7c8/connect.py'), 'utf-8');
    const block = py.slice(py.indexOf('CONNECTOR_TASK_OPTIONS'), py.indexOf('KIND_WORDS'));
    const ids = [...block.matchAll(/^    "([a-z]+)":/gm)].map((m) => m[1]);
    expect(ids).toEqual(['connector', 'worker', 'custom']);
  });

  it('records worker, custom and adapter decisions in the signed file', () => {
    const dir = project('loan', {});
    const choices = new ConnectorChoices(path.join(dir, 'studio'));
    choices.set(dir, 'loan', 'java:a.A', { decision: 'worker' });
    choices.set(dir, 'loan', 'java:a.B', { decision: 'custom' });
    choices.set(dir, 'loan', 'java:a.C', { decision: 'adapter' });
    expect(Object.values(choices.read(dir, 'loan')!.choices).map((c) => c.decision)).toEqual(['worker', 'custom', 'adapter']);
  });
});
