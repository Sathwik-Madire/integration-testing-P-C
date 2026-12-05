import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { UiEvent } from '../../shared/types.js';
import type { AgentAdapter } from '../src/agents/types.js';
import { createApp } from '../src/app.js';
import { PermissionStore, classById } from '../src/permissions.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, settle, TEST_HOST, TEST_ORIGIN, type FakeRun, type TestEnv } from './helpers.js';

let env: TestEnv;
let permDir: string;
afterEach(() => {
  env?.cleanup();
  if (permDir) fs.rmSync(permDir, { recursive: true, force: true });
});

// An agent whose lines are `text:<t>`, `session:<id>`, `tool:<id>:<command>`, `toolnoid:<command>`, `done:<id>:<ok|fail>`, `denied:<class>:<prefix>` and `result`.
const fake = (over: Partial<AgentAdapter> = {}): AgentAdapter => ({
  id: 'fake', label: 'Fakecoder', verified: false, supportsResume: true, honoursGrants: true, slashCommands: true, endsWithResultEvent: false, skillsDir: '.fake/skills', supportsWsl: true,
  binaries: ['fakecoder'], probeArgs: ['--version'], findHelp: { windows: [], macos: [], linux: [] },
  buildArgs: (ctx) => ['--prompt', ctx.prompt, '--granted', (ctx.granted ?? []).join(','), ...(ctx.sessionId ? ['--session', ctx.sessionId] : [])],
  parseLine: (line) => {
    const [kind, a = '', ...rest] = line.split(':');
    const tail = rest.join(':');
    if (kind === 'text') return [{ kind: 'text', text: [a, ...rest].join(':') }];
    if (kind === 'session') return [{ kind: 'init', sessionId: a }];
    if (kind === 'tool') return [{ kind: 'tool', name: 'Bash', input: { command: tail }, id: a }];
    if (kind === 'toolbg') return [{ kind: 'tool', name: 'Bash', input: { command: tail, run_in_background: true }, id: a }];
    if (kind === 'toolnoid') return [{ kind: 'tool', name: 'Bash', input: { command: [a, ...rest].join(':') } }];
    if (kind === 'done') return [{ kind: 'toolDone', id: a, ok: tail === 'ok' }];
    if (kind === 'denied') return [{ kind: 'denied', classId: a, command: tail }];
    if (kind === 'result') return [{ kind: 'result', isError: false, sessionId: null, text: '', deniedTools: [], deniedDetails: [] }];
    return [];
  },
  ...over,
});

function setup(runs: FakeRun[], agent: AgentAdapter = fake()) {
  env = makeEnv();
  permDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-broker-'));
  env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
  fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
  const spawned = fakeSpawn(runs);
  const permissions = new PermissionStore(permDir);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => claudeSettings({ agentId: 'fake' }), (id) => (id === 'fake' ? agent : null), () => [], undefined, undefined, undefined, undefined, undefined, permissions);
  return { runner, spawned, permissions };
}

const events = () => env.hub.read('loan').map((i) => i.event);
const cards = () => events().filter((e): e is Extract<UiEvent, { type: 'permission' }> => e.type === 'permission');
const works = () => events().filter((e): e is Extract<UiEvent, { type: 'work' }> => e.type === 'work');
const prompt = (args: string[]) => args[args.indexOf('--prompt') + 1];
const grantedArg = (args: string[]) => args[args.indexOf('--granted') + 1];

describe('a refusal becomes a question in the chat', () => {
  it('asks once, in plain words, with the class and only the command prefix, and waits', async () => {
    const { runner } = setup([{ lines: ['session:s1', 'denied:install:npm install', 'text:I could not install it.'] }]);
    runner.send('loan', { text: 'build it', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({ classId: 'install', title: 'Install or download software', command: 'npm install', status: 'pending', note: null });
    expect(cards()[0].explanation).not.toMatch(/npm|sandbox/i);
    expect(runner.status('loan')).toBe('waiting');
    expect(runner.pendingPermission('loan')?.id).toBe(cards()[0].id);
    expect(events().filter((e) => e.type === 'message').at(-1)).toMatchObject({ role: 'status', text: expect.stringContaining('Accept or Decline') });
  });

  it('asks about a command the agent tried that belongs to a class nobody accepted and that did not succeed', async () => {
    const { runner } = setup([{ lines: ['session:s1', 'tool:c1:npm install left-pad', 'text:done'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({ classId: 'install', command: 'npm install' });
  });

  it('does not ask when the command reported success', async () => {
    const { runner } = setup([{ lines: ['tool:c1:npm view react version', 'done:c1:ok', 'text:19'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(0);
    expect(runner.status('loan')).not.toBe('waiting');
  });

  it('never puts an ordinary command to the person', async () => {
    const { runner } = setup([{ lines: ['tool:c1:npm run build', 'tool:c2:mvn test', 'done:c1:fail', 'text:build failed'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(0);
  });

  it('for an agent that only says it in its final message, recognises the refusal from the words', async () => {
    const { runner } = setup([{ lines: ['text:I could not install the packages: the sandbox blocked the download.'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({ classId: 'install', command: null, status: 'pending' });
  });

  it('does not guess from the words when the agent showed its tool calls', async () => {
    const { runner } = setup([{ lines: ['tool:c1:node tools/x.js', 'done:c1:ok', 'text:I could not install the packages: the sandbox blocked it.'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(0);
  });

  it('says honestly on the card when the agent cannot take a permission from Studio', async () => {
    const { runner } = setup([{ lines: ['denied:install:npm install'] }], fake({ honoursGrants: false }));
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()[0].note).toMatch(/Fakecoder keeps its own list of blocked commands/);
  });

  it('never asks for a kind of permission Studio cannot grant from the chat', async () => {
    const { runner } = setup([{ lines: ['denied:outside-write:'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(cards()).toHaveLength(0);
  });
});

describe('the answer', () => {
  it('Accept stores the grant for this project, resumes the agent by itself and gives its launch the class', async () => {
    const { runner, spawned, permissions } = setup([{ lines: ['session:s1', 'denied:install:npm install', 'text:blocked'] }, { lines: ['text:installing now', 'tool:c9:npm install', 'done:c9:ok', 'text:done'] }]);
    runner.send('loan', { text: 'build it', engine: 'auto' });
    await settle();
    expect(grantedArg(spawned.calls[0].args)).toBe('');
    const id = cards()[0].id;
    runner.decidePermission('loan', id, 'allow');
    await settle();
    expect(permissions.granted('loan')).toEqual(['install']);
    expect(cards().map((c) => c.status)).toEqual(['pending', 'allowed']);
    expect(spawned.calls).toHaveLength(2);
    expect(grantedArg(spawned.calls[1].args)).toBe('install');
    expect(prompt(spawned.calls[1].args)).toMatch(/continue[\s\S]*allowed "Install or download software"/);
    expect(runner.pendingPermission('loan')).toBeNull();
    // The accepted command then succeeded, so nobody is asked again.
    expect(cards()).toHaveLength(2);
    expect(runner.status('loan')).not.toBe('waiting');
  });

  it('Decline is recorded, the agent is told to carry on without it, and it is not asked the same thing again', async () => {
    const { runner, spawned, permissions } = setup([{ lines: ['denied:install:npm install'] }, { lines: ['denied:install:npm install', 'text:ok without'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    runner.decidePermission('loan', cards()[0].id, 'decline');
    await settle();
    expect(permissions.decisions('loan')).toEqual({ allowed: [], declined: ['install'] });
    expect(prompt(spawned.calls[1].args)).toMatch(/declined[\s\S]*without it/);
    expect(grantedArg(spawned.calls[1].args)).toBe('');
    expect(cards().map((c) => c.status)).toEqual(['pending', 'declined']);
    expect(runner.status('loan')).not.toBe('waiting');
  });

  it('when a class that was accepted is refused again, says plainly the agent cannot take it and does not ask again', async () => {
    const { runner, permissions } = setup([{ lines: ['denied:install:npm install'] }, { lines: ['denied:install:npm install', 'text:still blocked'] }], fake({ honoursGrants: false }));
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    runner.decidePermission('loan', cards()[0].id, 'allow');
    await settle();
    expect(permissions.granted('loan')).toEqual(['install']);
    expect(cards()).toHaveLength(2);
    expect(events().filter((e) => e.type === 'message' && e.role === 'status').map((e) => (e as { text: string }).text).join('\n')).toMatch(/Fakecoder still cannot do this/);
  });

  it('refuses an unknown or an already answered question', async () => {
    const { runner } = setup([{ lines: ['denied:install:npm install'] }, { lines: ['text:ok'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(() => runner.decidePermission('loan', 'nope', 'allow')).toThrow(/no longer there/);
    const id = cards()[0].id;
    runner.decidePermission('loan', id, 'decline');
    await settle();
    expect(() => runner.decidePermission('loan', id, 'allow')).toThrow(/already answered/);
  });

  it('the grant is per project and forgotten with it', async () => {
    const { runner, permissions } = setup([{ lines: ['denied:install:npm install'] }, { lines: ['text:ok'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    runner.decidePermission('loan', cards()[0].id, 'allow');
    await settle();
    expect(permissions.granted('other')).toEqual([]);
    runner.forget('loan');
    expect(permissions.granted('loan')).toEqual([]);
    expect(classById('install')).not.toBeNull();
  });
});

describe('the answer over HTTP', () => {
  it('lists what is waiting and takes Accept or Decline, and nothing else', async () => {
    const { runner } = setup([{ lines: ['denied:install:npm install'] }, { lines: ['text:ok'] }]);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => claudeSettings({ agentId: 'fake' }) });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    const get = (url: string) => request(app).get(url).set('Host', TEST_HOST);
    const post = (url: string) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
    const waiting = await get('/api/projects/loan/permissions');
    expect(waiting.body.pending).toMatchObject({ classId: 'install', status: 'pending' });
    expect(waiting.body.allowed).toEqual([]);
    const id = waiting.body.pending.id as string;
    expect((await post(`/api/projects/loan/permissions/${id}/decision`).send({ decision: 'maybe' })).status).toBe(400);
    expect((await post(`/api/projects/nope/permissions/${id}/decision`).send({ decision: 'allow' })).status).toBe(404);
    const ok = await post(`/api/projects/loan/permissions/${id}/decision`).send({ decision: 'allow' });
    expect(ok.status).toBe(200);
    expect(ok.body.permission.status).toBe('allowed');
    await settle();
    const after = await get('/api/projects/loan/permissions');
    expect(after.body.pending).toBeNull();
    expect(after.body.allowed).toEqual([expect.objectContaining({ classId: 'install', title: 'Install or download software' })]);
    expect((await post(`/api/projects/loan/permissions/${id}/decision`).send({ decision: 'allow' })).status).toBe(409);
  });
});

describe('background work is shown live in plain words', () => {
  it('shows a test run from its start to its end, with no command in the line', async () => {
    const { runner } = setup([{ lines: ['tool:t1:mvn test -pl backend', 'done:t1:ok', 'text:tests pass'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(works().map((w) => [w.status, w.label])).toEqual([['running', 'Running the backend tests'], ['done', '']]);
    expect(works()[0].background).toBe(false);
    expect(JSON.stringify(works())).not.toMatch(/mvn|backend -pl/);
    expect(works().every((w) => w.id === 't1')).toBe(true);
  });

  it('marks a test run that failed', async () => {
    const { runner } = setup([{ lines: ['tool:t1:npm test', 'done:t1:fail', 'text:failing'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(works().map((w) => w.status)).toEqual(['running', 'failed']);
  });

  it('keeps a server or a background command running until the run ends', async () => {
    const { runner } = setup([{ lines: ['tool:s1:npm start', 'done:s1:ok', 'toolbg:b1:node something.js', 'done:b1:ok', 'text:the application is up'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    const byId = (id: string) => works().filter((w) => w.id === id).map((w) => [w.status, w.background, w.label]);
    expect(byId('s1')).toEqual([['running', true, 'Starting the application'], ['done', true, '']]);
    expect(byId('b1')).toEqual([['running', true, 'Running something in the background'], ['done', true, '']]);
    // Both ended only when the run did: the run's ending comes after the work's.
    const order = events().map((e) => (e.type === 'work' ? `work:${e.id}:${e.status}` : e.type === 'run' ? `run:${e.status}` : e.type));
    expect(order.indexOf('work:s1:done')).toBeGreaterThan(order.indexOf('message'));
  });

  it('for an agent without call ids, ends the line when the next thing arrives', async () => {
    const { runner } = setup([{ lines: ['toolnoid:vitest run', 'text:finished the tests'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(works().map((w) => w.status)).toEqual(['running', 'done']);
    const order = events().map((e) => (e.type === 'work' ? `work:${e.status}` : e.type === 'message' ? `message:${(e as { role: string }).role}` : e.type));
    expect(order.indexOf('work:done')).toBeLessThan(order.indexOf('message:assistant'));
  });

  it('shows nothing for a short ordinary command', async () => {
    const { runner } = setup([{ lines: ['tool:x:echo hi', 'done:x:ok', 'text:hi'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(works()).toHaveLength(0);
  });
});
