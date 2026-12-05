import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_HEADER, AGENT_SECRET_ENV, SESSION_HEADER } from '../../shared/types.js';
import { AgentTokens } from '../src/agent-secret.js';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, fakeAuth, fakeSpawn, makeEnv, TEST_ADMIN, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

/**
 * The agent route that makes Studio record the completion of a code stage (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, "Gap 2").
 * The engine is a stand-in that logs what it was given, so these tests are about the route: who may call it, what it passes on, what it never passes on.
 */
const KEY_TEXT = 'PRIVATE-KEY-MATERIAL-THAT-MUST-NEVER-LEAVE-STUDIO';
const URL_COMPLETE = '/api/agent/stage/complete';

let env: TestEnv;
let studioDir: string;
const saved: Record<string, string | undefined> = {};
const setVar = (name: string, value: string | undefined) => { if (!(name in saved)) saved[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; };
afterEach(() => {
  env?.cleanup();
  if (studioDir) fs.rmSync(studioDir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

function build({ withKey = true, timeout = 5 } = {}) {
  env = makeEnv();
  studioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-stage-'));
  if (withKey) {
    fs.writeFileSync(path.join(studioDir, 'approval-key.pem'), KEY_TEXT);
    fs.writeFileSync(path.join(studioDir, 'approval-key.pub.pem'), 'public');
  }
  const engineDir = path.join(env.root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state');
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, 'engine.js'), [
    "const fs = require('fs');",
    "if (process.env.STUB_SLEEP) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.STUB_SLEEP)); }",
    "fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), hasKey: !!process.env.ORKEST_APPROVAL_PRIVKEY, hasSecret: !!process.env.ORKEST_AGENT_SECRET, home: process.env.ORKEST_STUDIO_HOME }) + '\\n');",
    "console.log(process.env.STUB_OUT || 'recorded');",
    "process.exit(Number(process.env.STUB_EXIT || 0));",
    '',
  ].join('\n'));
  // The tool that signs a configured check: a stand-in that logs what it was given, like the engine above.
  fs.writeFileSync(path.join(env.root, '.claude', 'skills', 'orkest-core', 'scripts', 'trusted_results.js'), fs.readFileSync(path.join(engineDir, 'engine.js'), 'utf-8'));
  fs.mkdirSync(path.join(env.root, 'configuration'), { recursive: true });
  fs.writeFileSync(path.join(env.root, 'configuration', 'gate-trust.json'), JSON.stringify({ studioCallTimeoutSeconds: timeout, studioRunTimeoutSeconds: timeout }));
  const log = path.join(env.root, 'engine-calls.jsonl');
  setVar('STUB_LOG', log);
  setVar('STUB_EXIT', undefined);
  setVar('STUB_OUT', undefined);
  setVar('STUB_SLEEP', undefined);
  const tokens = new AgentTokens();
  const run = tokens.issue({ slug: 'shop', actor: 'alice', admin: false });
  const secret = AgentTokens.env(run)[AGENT_SECRET_ENV];
  env.store.create('shop', 'Shop', { engineVersion: '8.9' });
  env.store.create('other', 'Other', { engineVersion: '8.9' });
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: { STUDIO_SETTINGS_FILE: path.join(studioDir, 'settings.json') }, auth: fakeAuth(null), agentTokens: tokens, detectInstalls: () => [], checkDocuments: checkNothing });
  const post = (url: string, body: unknown, headers: Record<string, string> = { [AGENT_HEADER]: secret }) => {
    const r = request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
    for (const [k, v] of Object.entries(headers)) r.set(k, v);
    return r.send(body as object);
  };
  const calls = (): { argv: string[]; hasKey: boolean; hasSecret: boolean; home: string }[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { app, post, calls, secret, tokens };
}

describe('POST /api/agent/stage/:action (Studio records a stage completion for the agent)', () => {
  it('runs the engine as Studio for the run\'s own project and answers with the engine\'s words, never the key', async () => {
    const t = build();
    const res = await t.post(URL_COMPLETE, { project: 'shop', stage: 'security', summary: 'all findings triaged', commit: 'abc123' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, output: 'recorded' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body) + JSON.stringify(res.headers)).not.toContain(KEY_TEXT);
    expect(JSON.stringify(res.body)).not.toContain(Buffer.from(KEY_TEXT).toString('base64'));
    const [call] = t.calls();
    expect(call.argv.slice(0, 1)).toEqual(['complete']);
    expect(call.argv).toEqual(['complete', '--project', env.store.projectPath('shop'), '--stage', 'security', '--summary', 'all findings triaged', '--commit', 'abc123']);
    expect(call.hasKey).toBe(true);
    expect(call.hasSecret).toBe(false);
    expect(call.home).toBe(studioDir);
  });

  it('record-revision works the same way', async () => {
    const t = build();
    const res = await t.post('/api/agent/stage/record-revision', { project: 'shop', stage: 'frontend-ui', summary: 'again' });
    expect(res.status).toBe(200);
    expect(t.calls()[0].argv.slice(0, 1)).toEqual(['record-revision']);
  });

  it('passes the engine\'s refusal on as ok:false with its words (the gate\'s list of what to fix)', async () => {
    const t = build();
    setVar('STUB_EXIT', '1');
    setVar('STUB_OUT', 'GATE: 2 findings are not triaged');
    const res = await t.post(URL_COMPLETE, { project: 'shop', stage: 'security' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, output: 'GATE: 2 findings are not triaged' });
  });

  it('is only for the coding agent: no token, a wrong token and a signed-in person without the token are all refused, and the engine never runs', async () => {
    const t = build();
    expect((await t.post(URL_COMPLETE, { project: 'shop', stage: 'security' }, {})).status).toBe(401);
    expect((await t.post(URL_COMPLETE, { project: 'shop', stage: 'security' }, { [AGENT_HEADER]: 'x'.repeat(t.secret.length) })).status).toBe(401);
    const person = await t.post(URL_COMPLETE, { project: 'shop', stage: 'security' }, { [SESSION_HEADER]: 'a-session', Authorization: `Bearer ${TEST_ADMIN.username}` });
    expect(person.status).toBe(401);
    expect(t.calls()).toEqual([]);
  });

  it('is for the run\'s own project: a body naming another project is refused, and the project always comes from the token', async () => {
    const t = build();
    const other = await t.post(URL_COMPLETE, { project: 'other', stage: 'security' });
    expect(other.status).toBe(403);
    expect(t.calls()).toEqual([]);
    const none = await t.post(URL_COMPLETE, { stage: 'security' });
    expect(none.status).toBe(200);
    expect(t.calls()[0].argv).toContain(env.store.projectPath('shop'));
    expect(t.calls()[0].argv).not.toContain(env.store.projectPath('other'));
  });

  it('refuses bad input before anything runs: stage, summary, commit and the action', async () => {
    const t = build();
    const bad: [string, unknown][] = [
      ['no stage', { project: 'shop' }], ['empty stage', { project: 'shop', stage: '' }], ['path stage', { project: 'shop', stage: '../x' }], ['upper case', { project: 'shop', stage: 'Security' }],
      ['dash first', { project: 'shop', stage: '-security' }], ['long stage', { project: 'shop', stage: 'a'.repeat(80) }], ['number stage', { project: 'shop', stage: 7 }], ['array stage', { project: 'shop', stage: ['security'] }],
      ['option as summary', { project: 'shop', stage: 'security', summary: '--project /elsewhere' }], ['dash summary', { project: 'shop', stage: 'security', summary: '-x' }],
      ['control characters', { project: 'shop', stage: 'security', summary: 'a\u0000b' }], ['huge summary', { project: 'shop', stage: 'security', summary: 'x'.repeat(2001) }],
      ['object summary', { project: 'shop', stage: 'security', summary: { a: 1 } }], ['option as commit', { project: 'shop', stage: 'security', commit: '--stage' }],
      ['commit with a space', { project: 'shop', stage: 'security', commit: 'a b' }], ['commit with a path', { project: 'shop', stage: 'security', commit: '../a' }],
    ];
    for (const [name, body] of bad) {
      const res = await t.post(URL_COMPLETE, body);
      expect([name, res.status]).toEqual([name, 400]);
      expect(JSON.stringify(res.body)).not.toMatch(/at .*\.(ts|js):\d+/);
    }
    expect((await t.post('/api/agent/stage/approve', { project: 'shop', stage: 'security' })).status).toBe(404);
    expect((await t.post('/api/agent/stage/..%2Fx', { project: 'shop', stage: 'security' })).status).not.toBe(200);
    expect(t.calls()).toEqual([]);
  });

  it('passes a summary with quotes, a newline and shell characters as ONE argument (no shell is involved)', async () => {
    const t = build();
    const summary = 'it\'s "done"; rm -rf / && echo $HOME `id`\nsecond line';
    const res = await t.post(URL_COMPLETE, { project: 'shop', stage: 'security', summary });
    expect(res.status).toBe(200);
    const argv = t.calls()[0].argv;
    expect(argv).toEqual(['complete', '--project', env.store.projectPath('shop'), '--stage', 'security', '--summary', summary]);
  });

  it('records one stage per project at a time (the second request is refused, not queued)', async () => {
    const t = build();
    setVar('STUB_SLEEP', '600');
    const first = t.post(URL_COMPLETE, { project: 'shop', stage: 'security' }).then((r) => r);
    await new Promise((r) => setTimeout(r, 200));
    const second = await t.post(URL_COMPLETE, { project: 'shop', stage: 'security' });
    expect(second.status).toBe(409);
    expect((await first).status).toBe(200);
    setVar('STUB_SLEEP', undefined);
    expect((await t.post(URL_COMPLETE, { project: 'shop', stage: 'security' })).status).toBe(200);
  });

  it('says so in plain words when Studio has no key, and when the engine runs past its time limit; neither leaves a stack or the key', async () => {
    const noKey = build({ withKey: false });
    const a = await noKey.post(URL_COMPLETE, { project: 'shop', stage: 'security' });
    expect(a.status).toBe(200);
    expect(a.body.ok).toBe(false);
    expect(a.body.output).toMatch(/Studio has no approval key/);
    expect(noKey.calls()).toEqual([]);
    env.cleanup();
    const slow = build({ timeout: 1 });
    setVar('STUB_SLEEP', '4000');
    const b = await slow.post(URL_COMPLETE, { project: 'shop', stage: 'security' });
    expect(b.body.ok).toBe(false);
    expect(b.body.output).toMatch(/took too long/);
    expect(JSON.stringify(b.body)).not.toContain(KEY_TEXT);
  });

  it('POST /api/agent/run/:kind/:label runs the configured check as Studio for the run\'s own project, with the key in the tool only', async () => {
    const t = build();
    const res = await t.post('/api/agent/run/migration/run-checks', { project: 'shop' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, output: 'recorded' });
    expect(res.headers['cache-control']).toBe('no-store');
    const [call] = t.calls();
    expect(call.argv).toEqual(['record', '--project', env.store.projectPath('shop'), '--kind', 'migration', '--label', 'run-checks']);
    expect(call.hasKey).toBe(true);
    expect(call.hasSecret).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(KEY_TEXT);
  });

  it('a check run takes only a kind and a label: no command, folder or result comes from the request, and bad names run nothing', async () => {
    const t = build();
    const body = { project: 'shop', argv: ['rm', '-rf', '/'], cwd: '/', outputs: ['x'], command: 'x', kind: 'tests', label: 'process-tests' };
    expect((await t.post('/api/agent/run/migration/run-checks', body)).status).toBe(200);
    expect(t.calls()[0].argv).toEqual(['record', '--project', env.store.projectPath('shop'), '--kind', 'migration', '--label', 'run-checks']);
    const before = t.calls().length;
    for (const url of ['/api/agent/run/Migration/run-checks', '/api/agent/run/migration/Run', '/api/agent/run/-x/run-checks', '/api/agent/run/migration/-x', `/api/agent/run/${'a'.repeat(50)}/x`, '/api/agent/run/migration/..%2F..%2Fx',
      '/api/agent/run/migration%2Frun-checks/x', '/api/agent/run/mig ration/x']) {
      const res = await t.post(url, { project: 'shop' });
      expect([url, res.status === 200]).toEqual([url, false]);
    }
    expect(t.calls().length).toBe(before);
  });

  it('the check-run route is only for the agent and only for its own project, and shares the one-at-a-time rule with the stage route', async () => {
    const t = build();
    expect((await t.post('/api/agent/run/migration/run-checks', { project: 'shop' }, {})).status).toBe(401);
    expect((await t.post('/api/agent/run/migration/run-checks', { project: 'other' })).status).toBe(403);
    expect(t.calls()).toEqual([]);
    setVar('STUB_SLEEP', '600');
    const first = t.post(URL_COMPLETE, { project: 'shop', stage: 'security' }).then((r) => r);
    await new Promise((r) => setTimeout(r, 200));
    expect((await t.post('/api/agent/run/migration/run-checks', { project: 'shop' })).status).toBe(409);
    expect((await first).status).toBe(200);
  });

  it('is refused for a run whose project no longer exists', async () => {
    const t = build();
    const gone = t.tokens.issue({ slug: 'vanished', actor: 'alice', admin: false });
    const res = await t.post(URL_COMPLETE, { project: 'vanished', stage: 'security' }, { [AGENT_HEADER]: AgentTokens.env(gone)[AGENT_SECRET_ENV] });
    expect(res.status).toBe(404);
    expect(t.calls()).toEqual([]);
  });
});
