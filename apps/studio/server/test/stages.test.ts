import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApproval, buildStages, currentStage, progress, readChecks, readGenerationState, readTestsPhase, readValidation, type GenerationState } from '../src/stages.js';
import { stage } from './helpers.js';

const camundaState = (stages: Record<string, unknown>): GenerationState =>
  ({ engine: 'camunda', projectName: 'Loan', stages }) as unknown as GenerationState;

const inputs = { validation: undefined, lastRunSucceeded: false } as const;

describe('buildStages', () => {
  it('always returns the eleven waypoints, whatever the engine', () => {
    expect(buildStages({ state: null, engine: null, ...inputs })).toHaveLength(11);
    expect(buildStages({ state: null, engine: 'camunda', ...inputs })).toHaveLength(11);
  });

  it('uses each engine\'s own names for the process-design stage', () => {
    expect(buildStages({ state: null, engine: 'camunda', ...inputs })[1]).toMatchObject({ id: 'bpmn', label: 'Process design' });
    expect(buildStages({ state: null, engine: 'camunda', ...inputs })[1]).toMatchObject({ id: 'bpmn', label: 'Process design' });
  });

  it('maps the pipeline state to what a person sees', () => {
    const state = camundaState({
      'implementation-plan': stage('approved', 1), bpmn: stage('pending_approval', 2), 'backend-plan': stage('not_started'),
      'backend-implementation': stage('in_progress'), 'db-design': stage('skipped', 0, { skipReason: 'no-persistence' }),
      'db-implementation': stage('skipped', 0, { skipReason: 'no-persistence' }), 'frontend-ui': stage('stale'),
    });
    const stages = buildStages({ state, engine: 'camunda', ...inputs });
    expect(stages.slice(0, 7).map((s) => s.status)).toEqual(['done', 'waiting', 'pending', 'active', 'skipped', 'skipped', 'stale']);
    expect(stages[1].version).toBe(2);
    expect(stages[4].note).toBe('No database needed');
    expect(stages[6].note).toContain('earlier stage changed');
  });

  const built = ['implementation-plan', 'bpmn', 'backend-plan', 'backend-implementation', 'db-design', 'db-implementation', 'frontend-ui'];
  const upToScreens = () => Object.fromEntries(built.map((id) => [id, stage('complete', 1)]));
  const withSecurity = (status: string) => camundaState({ ...upToScreens(), security: stage(status, 1) });
  const byId = (stages: ReturnType<typeof buildStages>, id: string) => stages.find((s) => s.id === id)!;

  it('derives Code from the validation report and Live run from a successful run after it', () => {
    const done = withSecurity('complete');
    expect(buildStages({ state: done, engine: 'camunda', ...inputs })[7].status).toBe('active');
    expect(buildStages({ state: done, engine: 'camunda', validation: false, lastRunSucceeded: true })[7]).toMatchObject({ id: 'validation', status: 'failed' });
    const passed = buildStages({ state: done, engine: 'camunda', validation: true, lastRunSucceeded: false });
    expect([byId(passed, 'validation').status, byId(passed, 'live-check').status]).toEqual(['done', 'pending']);
    expect(byId(buildStages({ state: done, engine: 'camunda', validation: true, lastRunSucceeded: true }), 'live-check').status).toBe('done');
  });

  it.each(['camunda'] as const)('shows %s as ... Screens, Code, Security, Tests, Live run', (engine) => {
    const stages = buildStages({ state: null, engine, ...inputs });
    expect(stages.slice(6).map((s) => [s.id, s.label])).toEqual([
      ['frontend-ui', 'Screens'], ['validation', 'Code'], ['security', 'Security'], ['tests', 'Tests'], ['live-check', 'Live run'],
    ]);
    expect(stages).toHaveLength(11);
  });

  it('shows no Security row for the migration', () => {
    expect(buildStages({ state: null, engine: 'migration', ...inputs }).some((s) => s.id === 'security')).toBe(false);
  });

  it('turns Code green from the static gates alone, without a single executed test', () => {
    const stages = buildStages({ state: withSecurity('not_started'), engine: 'camunda', validation: true, tests: undefined, lastRunSucceeded: false });
    expect(byId(stages, 'validation').status).toBe('done');
    expect(byId(stages, 'tests').status).toBe('pending');
  });

  it('starts Code when the build, database and screens are done, before Security has started', () => {
    expect(byId(buildStages({ state: withSecurity('not_started'), engine: 'camunda', ...inputs }), 'validation').status).toBe('active');
  });

  it('keeps Security waiting for the code check while Code has not passed', () => {
    for (const validation of [undefined, false] as const) {
      const row = byId(buildStages({ state: withSecurity('not_started'), engine: 'camunda', validation, lastRunSucceeded: false }), 'security');
      expect(row).toMatchObject({ status: 'pending', note: 'Waiting for the code check' });
    }
    expect(byId(buildStages({ state: withSecurity('not_started'), engine: 'camunda', validation: true, lastRunSucceeded: false }), 'security').note).toBeNull();
  });

  it('asks for the security review again when the code check fails after it had passed', () => {
    const row = byId(buildStages({ state: withSecurity('complete'), engine: 'camunda', validation: false, lastRunSucceeded: false }), 'security');
    expect(row).toMatchObject({ status: 'stale', note: 'Redo needed: the code check fails again' });
  });

  it.each(['not_started', 'in_progress', 'stale'])('blocks Tests and Live run while Security is %s', (status) => {
    const stages = buildStages({ state: withSecurity(status), engine: 'camunda', validation: true, tests: true, lastRunSucceeded: true });
    expect(byId(stages, 'tests')).toMatchObject({ status: 'pending', blocked: true, note: 'Waiting for the security review' });
    expect(byId(stages, 'live-check')).toMatchObject({ status: 'pending', blocked: true });
  });

  it('lets Tests and Live run follow once Security has passed', () => {
    const stages = buildStages({ state: withSecurity('complete'), engine: 'camunda', validation: true, tests: true, lastRunSucceeded: true });
    expect(byId(stages, 'tests')).toMatchObject({ status: 'done', note: null });
    expect(byId(stages, 'tests').blocked).toBeUndefined();
    expect(byId(stages, 'live-check').status).toBe('done');
  });

  it('does not block an older project whose state file has no security record: Security reads as not run yet', () => {
    const old = camundaState(upToScreens());
    const stages = buildStages({ state: old, engine: 'camunda', validation: true, tests: true, lastRunSucceeded: true });
    expect(byId(stages, 'security')).toMatchObject({ status: 'pending', note: 'Not run yet' });
    expect(byId(stages, 'tests')).toMatchObject({ status: 'done' });
    expect(byId(stages, 'live-check').status).toBe('done');
  });

  it('does not show Code as done from a check report written while an earlier stage is still being built', () => {
    const early = camundaState({ 'implementation-plan': stage('approved', 2), bpmn: stage('pending_approval', 1) });
    const stages = buildStages({ state: early, engine: 'camunda', validation: true, lastRunSucceeded: true });
    expect(byId(stages, 'validation').status).toBe('pending');
    expect(progress(stages).done).toBe(1);
    expect(byId(stages, 'live-check').status).toBe('pending');
  });

  it('puts Tests right after Security and before Live run', () => {
    const stages = buildStages({ state: null, engine: 'camunda', ...inputs });
    expect(stages.slice(8).map((s) => [s.id, s.label])).toEqual([['security', 'Security'], ['tests', 'Tests'], ['live-check', 'Live run']]);
  });

  it.each([
    [undefined, 'pending', null],
    [true, 'done', null],
    [false, 'failed', 'Some tests are failing'],
  ] as const)('derives Tests from the test results (%s)', (tests, status, note) => {
    const row = buildStages({ state: null, engine: 'camunda', ...inputs, tests })[9];
    expect(row).toMatchObject({ id: 'tests', status, note });
  });

  it('does not let Tests decide Live run', () => {
    expect(buildStages({ state: null, engine: 'camunda', validation: true, lastRunSucceeded: true, tests: false })[10].status).toBe('done');
  });

  it('never marks Live run done before the checks pass', () => {
    expect(buildStages({ state: null, engine: 'camunda', validation: undefined, lastRunSucceeded: true })[10].status).toBe('pending');
  });
});

describe('the two reports of Stage 8', () => {
  const withProject = (run: (dir: string, put: (name: string, lines: string[]) => void) => void) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-reports-'));
    try {
      run(dir, (name, lines) => fs.writeFileSync(path.join(dir, name), lines.join('\n')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it('reads the Code row from the code-phase report and the Tests row from the tests-phase report, each on its own', () => {
    withProject((dir, put) => {
      put('loan-graph-check-report.jsonl', [JSON.stringify({ check: 1, name: 'STALENESS', status: 'PASS', detail: 'fresh' })]);
      expect(readValidation(dir, 'loan')).toBe(true);
      expect(readTestsPhase(dir, 'loan')).toBeUndefined();
      put('loan-graph-check-tests-report.jsonl', [JSON.stringify({ check: 8, name: 'TEST EXECUTION', status: 'ERROR', detail: '1 error(s), 0 warning(s)' })]);
      expect(readValidation(dir, 'loan')).toBe(true);
      expect(readTestsPhase(dir, 'loan')).toBe(false);
      put('loan-graph-check-tests-report.jsonl', [JSON.stringify({ check: 8, name: 'TEST EXECUTION', status: 'PASS', detail: '3 scenario(s) executed and passed' })]);
      expect(readTestsPhase(dir, 'loan')).toBe(true);
      expect(readChecks(dir, 'loan')?.map((c) => c.name)).toEqual(['Staleness']);
    });
  });

  it('reads Camunda\'s own record shape too: an error there fails the Code row', () => {
    withProject((dir, put) => {
      put('loan-graph-check-report.jsonl', [
        JSON.stringify({ level: 'WARNING', check: '10', message: 'Informational open question Q1 is unresolved', detail: '' }),
        JSON.stringify({ level: 'ERROR', check: '8', message: 'bpmn:sequenceFlow F3 not in any testScenarios', detail: '' }),
      ]);
      expect(readValidation(dir, 'loan')).toBe(false);
      expect(readChecks(dir, 'loan')).toEqual([
        { name: 'Check 10', status: 'warn', detail: 'Informational open question Q1 is unresolved' },
        { name: 'Check 8', status: 'fail', detail: 'bpmn:sequenceFlow F3 not in any testScenarios' },
      ]);
      put('loan-graph-check-report.jsonl', [JSON.stringify({ level: 'WARNING', check: '10', message: 'm', detail: '' })]);
      expect(readValidation(dir, 'loan')).toBe(true);
    });
  });
});

describe('readGenerationState', () => {
  it.each(['{}', '[]', 'null', '{"stages":null}', '{ torn', ''])('treats %j as no state instead of crashing', (content) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-state-'));
    try {
      fs.mkdirSync(path.join(dir, '.agents'));
      fs.writeFileSync(path.join(dir, '.agents', 'generation-state.json'), content);
      expect(readGenerationState(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is null when the project has no state file at all', () => {
    expect(readGenerationState(path.join(os.tmpdir(), 'studio-does-not-exist'))).toBeNull();
  });
});

describe('currentStage and progress', () => {
  it('points at the first stage still needing work, counting skipped as finished', () => {
    const state = camundaState({ 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1), 'backend-plan': stage('not_started') });
    const stages = buildStages({ state, engine: 'camunda', ...inputs });
    expect(currentStage(stages)?.label).toBe('Build plan');
    expect(progress(stages)).toEqual({ done: 2, total: 11 });
  });
});

describe('buildApproval', () => {
  it('names the exact stage and version waiting for the user', () => {
    const state = camundaState({ bpmn: stage('pending_approval', 3) });
    expect(buildApproval(state, 'camunda')).toMatchObject({
      stageId: 'bpmn', stageLabel: 'Process design', version: 3, documentPath: '.agents/artifacts/x/x-v3.md',
    });
  });

  it('is null when nothing waits', () => {
    expect(buildApproval(camundaState({ bpmn: stage('approved', 1) }), 'camunda')).toBeNull();
    expect(buildApproval(null, 'camunda')).toBeNull();
  });

  it('calls the Camunda bpmn document a process diagram', () => {
    const state = { engine: 'camunda', projectName: 'X', stages: { bpmn: stage('pending_approval', 1) } } as unknown as GenerationState;
    expect(buildApproval(state, 'camunda')?.documentTitle).toBe('Process diagram');
  });
});
