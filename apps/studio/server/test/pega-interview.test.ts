import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { interviewFile, readPegaInterview, userMessagesOf } from '../src/pega-interview.js';
import { approvePlan, interviewRequired, markPlanRequested, pegaStages } from '../src/pega-stages.js';
import { registerPegaRoutes } from '../src/routes-pega.js';

let server: ReturnType<express.Express['listen']> | undefined;
const dirs: string[] = [];
afterEach(() => {
  server?.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-iv-')); dirs.push(d); return d; };

type Q = { id: string; question?: string; status: string; quote?: string | null };
const q = (id: string, status: string, quote: string | null = null): Q => ({ id, question: `Question ${id}?`, status, quote });
function ledger(dir: string, questions: Q[], extra: object = {}): void {
  fs.mkdirSync(path.dirname(interviewFile(dir)), { recursive: true });
  fs.writeFileSync(interviewFile(dir), JSON.stringify({ schema: 1, stage: 'implementation-plan', status: 'open', questions, ...extra }));
}
function plan(dir: string): void {
  const f = path.join(dir, 'pega-to-camunda', 'docs', 'implementation-plan.md');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '# Plan\n');
  // The plan routes make the interview's questions from the conversion report, which needs a built graph.
  const graph = path.join(dir, 'pega-to-camunda', 'output', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(graph, 'graph_results.json'), '{}');
}

function checksFile(dir: string, needs: string[]): void {
  const f = path.join(dir, 'pega-to-camunda', 'output', 'export-checks.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ needsDecision: needs, version: { title: 'Pega version' }, sources: { title: 'Do the sources agree?' } }));
}

describe('the checks on the export and the interview', () => {
  it('does not complete while a warning has no question of its own, and names it in plain words', () => {
    const dir = tmp();
    checksFile(dir, ['version', 'sources']);
    ledger(dir, [{ ...q('Q1', 'answered', 'yes'), check: 'version' } as Q], { status: 'complete' });
    const r = readPegaInterview(dir, ['yes']);
    expect(r.state).toBe('open');
    expect(r.missingChecks).toEqual(['Do the sources agree?']);
  });

  it('completes once each warning has a question', () => {
    const dir = tmp();
    checksFile(dir, ['version']);
    ledger(dir, [{ ...q('Q1', 'answered', 'yes'), check: 'version' } as Q], { status: 'complete' });
    expect(readPegaInterview(dir, ['yes'])).toMatchObject({ state: 'complete', missingChecks: [] });
  });
});

describe('reading the interview', () => {
  it('is "none" for a project with no interview file', () => {
    expect(readPegaInterview(tmp(), [])).toEqual({ state: 'none', total: 0, answered: 0, open: [], unverified: [], missingChecks: [], missingCandidates: [] });
  });

  it('counts answers whose quoted words the person really wrote, ignoring case, spacing and punctuation', () => {
    const dir = tmp();
    ledger(dir, [q('Q1', 'answered', 'Use SSO, please!'), q('Q2', 'pending')]);
    const r = readPegaInterview(dir, ['hello', 'use   sso please']);
    expect(r).toMatchObject({ state: 'open', total: 2, answered: 1, unverified: [] });
    expect(r.open).toEqual([{ id: 'Q2', question: 'Question Q2?' }]);
  });

  it('reports an answer whose words are nowhere in what the person wrote as unverified, and never counts it', () => {
    const dir = tmp();
    ledger(dir, [q('Q1', 'answered', 'we agreed on the cheapest option'), q('Q2', 'answered', null)], { status: 'complete' });
    const r = readPegaInterview(dir, ['something else entirely']);
    expect(r.unverified).toEqual(['Q1', 'Q2']);
    expect(r.answered).toBe(0);
    expect(r.state).toBe('open');
  });

  it('is complete only when marked complete, with nothing open and nothing unverified', () => {
    const dir = tmp();
    ledger(dir, [q('Q1', 'answered', 'yes recommended'), q('Q2', 'deferred', 'ask me later')], { status: 'complete' });
    expect(readPegaInterview(dir, ['yes recommended', 'ask me later'])).toMatchObject({ state: 'complete', total: 2, answered: 2 });
    ledger(dir, [q('Q1', 'answered', 'yes recommended')], { status: 'open' });
    expect(readPegaInterview(dir, ['yes recommended']).state).toBe('open');
  });

  it('accepts an interview with no questions only when it says why', () => {
    const dir = tmp();
    ledger(dir, [], { status: 'complete' });
    expect(readPegaInterview(dir, []).state).toBe('open');
    ledger(dir, [], { status: 'complete', noQuestionsReason: 'the sources settle every decision' });
    expect(readPegaInterview(dir, []).state).toBe('complete');
  });

  it('reads only the messages the person typed from the chat log', () => {
    const brd = tmp();
    const line = (event: object) => JSON.stringify({ seq: 1, event });
    fs.writeFileSync(path.join(brd, '.studio-chat.jsonl'), [
      line({ type: 'message', role: 'user', text: 'first' }), line({ type: 'message', role: 'assistant', text: 'not theirs' }),
      line({ type: 'step', label: 'x' }), 'not json', line({ type: 'message', role: 'user', text: 'second' }),
    ].join('\n'));
    expect(userMessagesOf(brd)).toEqual(['first', 'second']);
    expect(userMessagesOf(path.join(brd, 'missing'))).toEqual([]);
  });
});

describe('approving a plan', () => {
  it('is refused while the interview is open, when the plan was asked for with the interview rule', () => {
    const dir = tmp();
    plan(dir);
    markPlanRequested(dir);
    expect(interviewRequired(dir)).toBe(true);
    expect(approvePlan(dir, readPegaInterview(dir, []))).toBe('interview-open');
    expect(fs.existsSync(path.join(dir, 'pega-to-camunda', 'approval.json'))).toBe(false);
    ledger(dir, [q('Q1', 'answered', 'ok')], { status: 'complete' });
    expect(approvePlan(dir, readPegaInterview(dir, ['ok']))).toBe('ok');
    expect(fs.existsSync(path.join(dir, 'pega-to-camunda', 'approval.json'))).toBe(true);
  });

  it('is refused when an answer was not really given by the person, even if the file says complete', () => {
    const dir = tmp();
    plan(dir);
    markPlanRequested(dir);
    ledger(dir, [q('Q1', 'answered', 'invented by the agent')], { status: 'complete' });
    expect(approvePlan(dir, readPegaInterview(dir, ['hello']))).toBe('interview-open');
  });

  it('says there is no plan when there is none, and does not hold a plan asked for before the rule existed', () => {
    const dir = tmp();
    expect(approvePlan(dir, undefined)).toBe('no-plan');
    plan(dir);
    expect(interviewRequired(dir)).toBe(false);
    expect(approvePlan(dir, undefined)).toBe('ok');
  });
});

describe('the plan step', () => {
  it('says how far the interview is, then goes back to the usual note when it is finished', () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'pega-to-camunda', 'output', 'graph'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'output', 'graph', 'graph_results.json'), '{}');
    ledger(dir, [q('Q1', 'answered', 'x'), q('Q2', 'pending'), q('Q3', 'pending')]);
    const note = () => pegaStages(dir).find((s) => s.id === 'implementation-plan')?.note;
    expect(note()).toBe('Interview: 1 of 3 questions answered');
    ledger(dir, [q('Q1', 'answered', 'x')], { status: 'complete' });
    expect(note()).toBe('Ready: waiting for you to start it');
  });
});

describe('the plan routes', () => {
  function serve(dir: string, said: string[]): string {
    const app = express();
    const api = express.Router();
    registerPegaRoutes(api, { targetRecord: () => ({ engine: 'camunda', engineVersion: '8.9' }), exists: () => true, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, requestPlan: () => undefined, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc', userMessages: () => said, fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
    app.use('/api', api);
    app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
    server = app.listen(0);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/pega-to-camunda`;
  }

  it('serves the interview with the plan, and refuses to approve until it is finished', async () => {
    const dir = tmp();
    plan(dir);
    markPlanRequested(dir);
    ledger(dir, [q('Q1', 'answered', 'go with that'), q('Q2', 'pending')]);
    const base = serve(dir, ['go with that']);
    const got = await (await fetch(`${base}/plan`)).json() as { interview: { state: string; answered: number; total: number }; interviewRequired: boolean };
    expect(got.interviewRequired).toBe(true);
    expect(got.interview).toMatchObject({ state: 'open', answered: 1, total: 2 });
    const refused = await fetch(`${base}/plan/approve`, { method: 'POST' });
    expect(refused.status).toBe(409);
    expect((await refused.json() as { error: string }).error).toContain('1 question is still open');
  });

  it('names the answers that do not match anything the person wrote', async () => {
    const dir = tmp();
    plan(dir);
    markPlanRequested(dir);
    ledger(dir, [q('Q1', 'answered', 'made up')], { status: 'complete' });
    const refused = await fetch(`${serve(dir, ['hello'])}/plan/approve`, { method: 'POST' });
    expect(refused.status).toBe(409);
    expect((await refused.json() as { error: string }).error).toContain('do not match anything you wrote in the chat (Q1)');
  });

  it('approves once the interview is complete and every answer is the person\'s own', async () => {
    const dir = tmp();
    plan(dir);
    markPlanRequested(dir);
    ledger(dir, [q('Q1', 'answered', 'recommended please')], { status: 'complete' });
    const ok = await fetch(`${serve(dir, ['recommended please'])}/plan/approve`, { method: 'POST' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ state: 'approved' });
  });
});
