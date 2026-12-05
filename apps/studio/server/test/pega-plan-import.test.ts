import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBootstrap, type BootstrapInput } from '../src/bootstrap.js';
import { ledgerForCamunda, PEGA_APPROVAL_NOTE } from '../src/pega-plan-import.js';
import { approvePlan } from '../src/pega-stages.js';
import { bootstrapLines } from '../src/preflight.js';
import { REPO_ROOT } from './helpers.js';

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const PLAN = '# Plan\n\n## Decisions\n| 1 | Process split | one process |\n';
const question = (id: string, over: Record<string, unknown> = {}) => ({
  id, topic: `Topic ${id}`, question: `Question ${id}?`, why: 'because', options: ['a', 'b'], recommended: 'a', bestPractice: 'practice', blocking: true,
  status: 'answered', answer: 'a', answerSource: 'user', quote: `my own words ${id}`, ...over,
});
const LEDGER = { schema: 1, stage: 'implementation-plan', status: 'complete', completedAt: '2026-11-14T10:00:00Z', questions: [question('Q1'), question('Q2', { status: 'deferred', blocking: false, deferReason: 'later', answerSource: 'user' })] };

/** A handed-over Pega project in a throwaway workspace: the approved plan and ledger, no generation state yet. */
function handedOver(ledger: unknown = LEDGER, approve = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-pegaimport-'));
  made.push(root);
  const dir = path.join(root, 'projects', 'cable-connect-1');
  const docs = path.join(dir, 'pega-to-camunda', 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'implementation-plan.md'), PLAN);
  if (ledger !== null) fs.writeFileSync(path.join(docs, 'plan-interview.json'), JSON.stringify(ledger));
  if (approve) expect(approvePlan(dir)).toBe('ok');
  const input: BootstrapInput = { slug: 'cable-connect-1', name: 'Cable Connect 1', engine: 'pega-camunda8', engineVersion: '8.9', agentic: null, pegaHandedOver: true, repoRoot: REPO_ROOT, projectDir: dir };
  return { dir, input };
}
const lookup = () => ({ found: null }) as never;
const engine = (...args: string[]) => execFileSync(process.execPath, [path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), ...args], { encoding: 'utf-8' });
const state = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'generation-state.json'), 'utf-8'));

describe('the approved Pega plan becomes the approved Camunda implementation plan', () => {
  it('registers v1, approves it with a note, imports the ledger and unlocks Stage 2 only (real engine.js)', async () => {
    const { dir, input } = handedOver();
    const result = await runBootstrap(input, undefined, process.env, lookup);
    expect(result?.steps.init.status).toBe('passed');
    expect(result?.steps.plan).toMatchObject({ status: 'passed' });

    const s = state(dir);
    const plan = s.stages['implementation-plan'];
    expect(plan.status).toBe('approved');
    expect(plan.currentVersion).toBe(1);
    expect(plan.versions).toHaveLength(1);
    expect(plan.versions[0]).toMatchObject({ version: 1, status: 'approved', note: PEGA_APPROVAL_NOTE, path: '.agents/artifacts/implementation-plan/cable-connect-1-implementation-plan-v1.md' });
    expect(fs.readFileSync(path.join(dir, plan.versions[0].path), 'utf-8')).toBe(PLAN);
    expect(fs.readFileSync(path.join(dir, 'docs', 'cable-connect-1-implementation-plan-v1.md'), 'utf-8')).toBe(PLAN);
    // Nothing else is approved or started.
    for (const [id, st] of Object.entries<{ status: string }>(s.stages)) if (id !== 'implementation-plan') expect(st.status).toBe('not_started');
    // Stage 2 is open, Stage 3 is not.
    expect(engine('check-gate', '--project', dir, '--stage', 'bpmn')).toContain('GATE OPEN');
    expect(() => engine('check-gate', '--project', dir, '--stage', 'backend-plan')).toThrow();

    const ledger = JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'plan-interview-implementation-plan.json'), 'utf-8'));
    expect(ledger).toMatchObject({ schema: 1, stage: 'implementation-plan', status: 'complete', importedFrom: 'pega-to-camunda/docs/plan-interview.json' });
    expect(ledger.questions).toEqual(LEDGER.questions);
    expect(ledger.questions[0].quote).toBe('my own words Q1');
    expect(ledger.questions[1]).toMatchObject({ status: 'deferred', deferReason: 'later' });
    // The Pega originals are untouched.
    expect(fs.readFileSync(path.join(dir, 'pega-to-camunda', 'docs', 'implementation-plan.md'), 'utf-8')).toBe(PLAN);
    // The agent is told, in facts.
    expect(bootstrapLines('cable-connect-1', result!).join('\n')).toContain('Handed over from Pega');
  });

  it('records the approver from Settings on the approval (--approved-by), and says unattributed when none is set', async () => {
    const saved = process.env.ORKEST_APPROVER;
    delete process.env.ORKEST_APPROVER;
    try {
      const named = handedOver();
      await runBootstrap({ ...named.input, approvedBy: 'Jane Smith' }, undefined, process.env, lookup);
      expect(state(named.dir).stages['implementation-plan'].versions[0]).toMatchObject({ status: 'approved', approvedBy: 'Jane Smith', approverSource: 'flag' });

      const none = handedOver();
      await runBootstrap(none.input, undefined, process.env, lookup);
      const entry = state(none.dir).stages['implementation-plan'].versions[0];
      expect(entry).toMatchObject({ status: 'approved', approverSource: 'unattributed' });
      expect(entry.approvedBy ?? null).toBeNull();
      // Nothing was invented: the audit trail counts it as unattributed.
      expect(JSON.parse(engine('audit', '--project', none.dir, '--json')).unattributedApprovals).toBe(1);
    } finally {
      if (saved !== undefined) process.env.ORKEST_APPROVER = saved;
    }
  });

  it('does nothing when the plan was changed after its approval', async () => {
    const { dir, input } = handedOver();
    fs.appendFileSync(path.join(dir, 'pega-to-camunda', 'docs', 'implementation-plan.md'), '\nedited\n');
    const result = await runBootstrap(input, undefined, process.env, lookup);
    expect(result?.steps.plan?.status).toBe('not-run');
    expect(state(dir).stages['implementation-plan'].status).toBe('not_started');
    expect(fs.existsSync(path.join(dir, '.agents', 'plan-interview-implementation-plan.json'))).toBe(false);
    expect(bootstrapLines('cable-connect-1', result!).join('\n')).toContain('Studio did not register the plan');
  });

  it('does nothing without a ledger, or with an interview that is not complete', async () => {
    for (const ledger of [null, { ...LEDGER, status: 'open' }, { ...LEDGER, questions: [question('Q1', { status: 'pending', answer: null })] }]) {
      const { dir, input } = handedOver(ledger);
      const result = await runBootstrap(input, undefined, process.env, lookup);
      expect(result?.steps.plan?.status).toBe('not-run');
      expect(state(dir).stages['implementation-plan'].versions).toHaveLength(0);
      expect(fs.existsSync(path.join(dir, '.agents', 'plan-interview-implementation-plan.json'))).toBe(false);
    }
  });

  it('is not attempted for a project that was not handed over', async () => {
    const { input } = handedOver();
    const result = await runBootstrap({ ...input, pegaHandedOver: false }, undefined, process.env, lookup);
    expect(result?.steps.plan).toBeUndefined();
  });
});

describe('an engine whose first stage is not the Pega plan', () => {
  it('keeps the plan as source data: nothing is registered, and its own first stage stays unstarted (real engine.js)', async () => {
    const { dir, input } = handedOver();
    const result = await runBootstrap({ ...input, engine: 'pega-camunda7', engineVersion: '7.24.0' }, undefined, process.env, lookup);
    expect(result?.steps.init.status).toBe('passed');
    expect(result?.steps.plan).toBeUndefined();
    const s = state(dir);
    expect(s.engine).toBe('pega-camunda7');
    expect(s.stages.mapping.status).toBe('not_started');
    expect(s.stages['implementation-plan']).toBeUndefined();
  });
});

describe('ledgerForCamunda', () => {
  it('keeps only answered and deferred questions as they were, and refuses an open one', () => {
    expect(ledgerForCamunda(LEDGER, 'implementation-plan')).toMatchObject({ ledger: { questions: LEDGER.questions } });
    expect(ledgerForCamunda({ ...LEDGER, questions: [question('Q1', { status: 'pending' })] }, 'implementation-plan')).toHaveProperty('reason');
  });
  it('carries a no-questions interview only with its reason', () => {
    expect(ledgerForCamunda({ ...LEDGER, questions: [] }, 'implementation-plan')).toHaveProperty('reason');
    expect(ledgerForCamunda({ ...LEDGER, questions: [], noQuestionsReason: 'the sources settle everything' }, 'implementation-plan')).toMatchObject({ ledger: { noQuestionsReason: 'the sources settle everything' } });
  });
});
