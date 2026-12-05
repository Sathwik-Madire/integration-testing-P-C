import { describe, expect, it } from 'vitest';
import type { StageView } from '../../shared/types.js';
import { answerStatus, isStatusQuestion } from '../src/status.js';

const stages = (statuses: StageView['status'][]): StageView[] =>
  ['Plan', 'Workflow design', 'Build plan', 'Build', 'Data design', 'Data build', 'Screens', 'Code', 'Security', 'Tests', 'Live run'].map((label, i) => ({
    id: `s${i}`, label, status: statuses[i] ?? 'pending', version: null, note: null,
  }));

describe('a question whether a stage is finished is answered from the engine record, never by the agent', () => {
  it.each(['Process design is completed?', 'is the workflow design done', 'Has Build plan finished?', 'Is the security review ready?', 'are the screens complete'])(
    'answers %j from state', (text) => expect(isStatusQuestion(text)).toBe(true),
  );

  it.each(['make sure the workflow design is completed', 'please finish the build', 'when it is done tell me', 'mark the plan as done and approve it'])(
    'sends %j to Claude', (text) => expect(isStatusQuestion(text)).toBe(false),
  );

  const inputs = (statuses: StageView['status'][], evidence: string[] = []) => ({
    projectName: 'Demo', stages: stages(statuses), approval: null, run: 'idle' as const, lastStep: null, evidence,
  });

  it('says plainly that a named stage is not finished, and what is true about it', () => {
    const text = answerStatus(inputs(['done', 'active'], ['paymentApplicationCase.bpmn has no diagram yet.']), 'Workflow design is completed?');
    expect(text.startsWith('No. Workflow design is not finished yet.')).toBe(true);
    expect(text).toContain('paymentApplicationCase.bpmn has no diagram yet.');
    expect(text).toContain('Send "continue"');
  });

  it('says yes only when the engine records the stage as done', () => {
    expect(answerStatus(inputs(['done', 'done']), 'is the workflow design done').startsWith('Yes. Workflow design is finished.')).toBe(true);
    expect(answerStatus(inputs(['done', 'pending']), 'is the workflow design done').startsWith('No. Workflow design is not finished yet.')).toBe(true);
  });

  it('never claims a stage that is still waiting for approval, failed or stale is finished', () => {
    for (const status of ['waiting', 'failed', 'stale'] as const) {
      expect(answerStatus(inputs(['done', status]), 'is the workflow design done').startsWith('No.')).toBe(true);
    }
  });

  it('answers a completion question that names no stage with the whole picture', () => {
    const text = answerStatus(inputs(['done', 'active']), 'are we completed?');
    expect(text).toContain('1 of 11 stages are finished.');
  });

  it('lists what is on disk after the status lines even for a plain status question', () => {
    expect(answerStatus(inputs(['done', 'active'], ['x.bpmn has no diagram yet.']))).toContain('x.bpmn has no diagram yet.');
  });
});

describe('isStatusQuestion', () => {
  it.each(['status?', "What's the status", 'where are we', 'how far along are we', 'any update', 'what is left', 'Are we done?', 'progress'])(
    'answers %j from state', (text) => expect(isStatusQuestion(text)).toBe(true),
  );

  it.each([
    'Please update the plan to include refunds',
    'change the status field to be required',
    'build the database next',
    'approve it',
    '',
  ])('sends %j to Claude', (text) => expect(isStatusQuestion(text)).toBe(false));

  it('treats a long message as work, even if it mentions status', () => {
    expect(isStatusQuestion('I would like the workflow to track the status of every loan application as it moves between officers')).toBe(false);
  });
});

describe('answerStatus', () => {
  const base = { projectName: 'Loan Approval', approval: null, run: 'idle' as const, lastStep: null };

  it('says how many stages are finished and which', () => {
    const text = answerStatus({ ...base, stages: stages(['done', 'done']) });
    expect(text).toContain('Loan Approval: 2 of 11 stages are finished.');
    expect(text).toContain('Finished: Plan and Workflow design.');
    expect(text).toContain('Now: build plan.');
  });

  it('names what is waiting on the user, with the exact version', () => {
    const text = answerStatus({
      ...base, stages: stages(['done', 'waiting']),
      approval: { stageId: 'workflow-spec', stageLabel: 'Workflow design', version: 2, documentTitle: 'Workflow design document', documentPath: null, versions: [] },
    });
    expect(text).toContain('Waiting for you: approve workflow design (version 2) or ask for changes.');
  });

  it('reports what is running and the latest step only while running', () => {
    const running = answerStatus({ ...base, stages: stages(['done']), run: 'running', lastStep: 'Writing the plan' });
    expect(running).toContain('Latest step: writing the plan.');
    expect(running).toContain('Work is in progress.');
    expect(answerStatus({ ...base, stages: stages(['done']), run: 'idle', lastStep: 'Writing the plan' })).not.toContain('Latest step');
  });

  it('offers to continue when a stage is in progress and nothing is running', () => {
    const active = stages(['done', 'done', 'done', 'active']);
    expect(answerStatus({ ...base, stages: active })).toContain('Send "continue"');
    expect(answerStatus({ ...base, stages: active, run: 'running' })).not.toContain('Send "continue"');
  });

  it('explains a failed check and a stale stage in plain words', () => {
    const failed = stages(['done', 'done', 'done', 'done', 'skipped', 'skipped', 'done']);
    failed[7] = { ...failed[7], status: 'failed', note: 'Some requirements are not covered yet' };
    expect(answerStatus({ ...base, stages: failed })).toContain('Code needs attention: Some requirements are not covered yet.');
    const stale = stages(['done']);
    stale[1] = { ...stale[1], status: 'stale' };
    expect(answerStatus({ ...base, stages: stale })).toContain('Workflow design has to be redone');
  });

  it('says so when everything is finished', () => {
    expect(answerStatus({ ...base, stages: stages(Array(11).fill('done')) })).toContain('All stages are complete.');
  });

  it('never leaks internals', () => {
    const text = answerStatus({ ...base, stages: stages(['done']), run: 'running', lastStep: 'Reading your requirements' });
    expect(text).not.toMatch(/projects\/|\.json|engine\.js|node |python /);
  });
});

describe('the Tests tab request', () => {
  it('goes to the agent, not to the instant status answer', () => {
    expect(isStatusQuestion('Run the tests and update the test results. Report what failed.')).toBe(false);
    expect(isStatusQuestion('rerun tests, any update?')).toBe(false);
  });

  it('still answers a question about a run in progress', () => {
    expect(isStatusQuestion('how far along is the run')).toBe(true);
  });
});
