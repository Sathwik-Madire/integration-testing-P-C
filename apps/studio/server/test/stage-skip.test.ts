import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_HEADER, AGENT_SECRET_ENV } from '../../shared/types.js';
import { AgentTokens } from '../src/agent-secret.js';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import type { SessionUser } from '../src/auth/service.js';
import { checkNothing, claudeSettings, fakeAuth, fakeSpawn, makeEnv, TEST_ADMIN, TEST_DEVELOPER, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

/**
 * The route that lets a PERSON approve skipping a stage (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, "Skipping a stage").
 * The engine is a stand-in that logs what it was given, so these tests are about the route: who may call it, what it passes on, what it never passes on.
 * The signing itself, and every attack on the record, is tested against the real engine in .claude/skills/orkest-core/scripts/generation-state/engine.test.js ("skip attack").
 */
const KEY_TEXT = 'PRIVATE-KEY-MATERIAL-THAT-MUST-NEVER-LEAVE-STUDIO';
const URL = (stage = 'db-design', slug = 'shop') => `/api/projects/${slug}/stages/${stage}/skip`;
const REASON = 'This project keeps no data of its own';

let env: TestEnv;
let studioDir: string;
const saved: Record<string, string | undefined> = {};
const setVar = (name: string, value: string | undefined) => { if (!(name in saved)) saved[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; };
afterEach(() => {
  env?.cleanup();
  if (studioDir) fs.rmSync(studioDir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

interface Options { user?: SessionUser | null; production?: string[]; withKey?: boolean; timeout?: number }
function build({ user = TEST_ADMIN, production = [], withKey = true, timeout = 5 }: Options = {}) {
  env = makeEnv();
  studioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-skip-'));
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
  fs.mkdirSync(path.join(env.root, 'configuration'), { recursive: true });
  fs.writeFileSync(path.join(env.root, 'configuration', 'gate-trust.json'), JSON.stringify({ studioCallTimeoutSeconds: timeout, studioRunTimeoutSeconds: timeout }));
  const log = path.join(env.root, 'engine-calls.jsonl');
  setVar('STUB_LOG', log);
  for (const v of ['STUB_EXIT', 'STUB_OUT', 'STUB_SLEEP']) setVar(v, undefined);
  const tokens = new AgentTokens();
  const run = tokens.issue({ slug: 'shop', actor: 'alice', admin: false });
  const secret = AgentTokens.env(run)[AGENT_SECRET_ENV];
  env.store.create('shop', 'Shop', { engineVersion: '8.9' });
  env.store.create('other', 'Other', { engineVersion: '8.9' });
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: { STUDIO_SETTINGS_FILE: path.join(studioDir, 'settings.json') }, auth: fakeAuth(user, production), agentTokens: tokens, detectInstalls: () => [], checkDocuments: checkNothing });
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
    for (const [k, v] of Object.entries(headers)) r.set(k, v);
    return r.send(body as object);
  };
  const calls = (): { argv: string[]; hasKey: boolean; hasSecret: boolean; home: string }[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const chat = (): string[] => env.hub.read('shop').flatMap((i) => (i.event.type === 'message' ? [i.event.text] : []));
  return { app, post, calls, chat, secret };
}
const noStack = (body: unknown) => expect(JSON.stringify(body)).not.toMatch(/at .*\.(ts|js):\d+/);

describe('POST /api/projects/:slug/stages/:stage/skip (a person approves skipping a stage)', () => {
  it("runs the engine as Studio with the signed-in person's own name and role and their reason, and never shows the key", async () => {
    const t = build();
    const res = await t.post(URL(), { reason: REASON });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, output: 'recorded' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body) + JSON.stringify(res.headers)).not.toContain(KEY_TEXT);
    expect(JSON.stringify(res.body)).not.toContain(Buffer.from(KEY_TEXT).toString('base64'));
    const [call] = t.calls();
    expect(call.argv).toEqual(['skip', '--project', env.store.projectPath('shop'), '--stage', 'db-design', '--reason', REASON, '--skipped-by', TEST_ADMIN.username, '--skipper-role', 'admin']);
    expect(call.hasKey).toBe(true);
    expect(call.hasSecret).toBe(false);
    expect(call.home).toBe(studioDir);
  });

  it('lets a developer approve skipping a stage that is not a production step, signed with the developer role', async () => {
    const t = build({ user: TEST_DEVELOPER, production: ['security'] });
    const res = await t.post(URL('forms'), { reason: REASON });
    expect(res.status).toBe(200);
    expect(t.calls()[0].argv.slice(-4)).toEqual(['--skipped-by', TEST_DEVELOPER.username, '--skipper-role', 'developer']);
  });

  it('refuses a developer for a production step, and for a stage whose skip also skips a production step; an administrator may', async () => {
    const dev = build({ user: TEST_DEVELOPER, production: ['db-implementation'] });
    for (const stage of ['db-implementation', 'db-design']) {
      const r = await dev.post(URL(stage), { reason: REASON });
      expect([stage, r.status]).toEqual([stage, 403]);
      expect(r.body.error ?? JSON.stringify(r.body)).toMatch(/administrator/);
    }
    expect(dev.calls()).toEqual([]);
    const admin = build({ user: TEST_ADMIN, production: ['db-implementation'] });
    expect((await admin.post(URL('db-design'), { reason: REASON })).status).toBe(200);
  });

  it('says so in the conversation when it recorded the skip, and says nothing when the engine refused', async () => {
    const t = build();
    expect((await t.post(URL(), { reason: REASON })).status).toBe(200);
    expect(t.chat().join('\n')).toMatch(/Skipped db-design and db-implementation/);
    expect(t.chat().join('\n')).toContain(REASON);
    const quiet = build();
    setVar('STUB_EXIT', '1');
    setVar('STUB_OUT', "Stage 'db-design' is approved: only a stage that has not been started can be skipped. Nothing was skipped.");
    const refused = await quiet.post(URL(), { reason: REASON });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('Nothing was skipped');
    expect(quiet.chat().join('\n')).not.toMatch(/Skipped/);
  });

  it('is for a signed-in person: nobody signed in is refused and the engine never runs', async () => {
    const t = build({ user: null });
    const res = await t.post(URL(), { reason: REASON });
    expect(res.status).toBe(401);
    expect(t.calls()).toEqual([]);
  });

  it("is not for the coding agent: its token is not a person, and the agent's own route has no skip", async () => {
    const t = build({ user: null });
    const viaToken = await t.post(URL(), { reason: REASON }, { [AGENT_HEADER]: t.secret });
    expect([401, 403]).toContain(viaToken.status);
    const agentRoute = await t.post('/api/agent/stage/skip', { project: 'shop', stage: 'db-design', reason: REASON }, { [AGENT_HEADER]: t.secret });
    expect(agentRoute.status).toBe(404);
    expect(t.calls()).toEqual([]);
  });

  it('takes the person and the role from the verified sign-in only: names and roles in the request are ignored', async () => {
    const t = build({ user: TEST_DEVELOPER });
    const res = await t.post(URL('forms'), { reason: REASON, username: 'mallory', skippedBy: 'mallory', role: 'admin', skipperRole: 'admin', project: 'other' });
    expect(res.status).toBe(200);
    const argv = t.calls()[0].argv;
    expect(argv).toContain(TEST_DEVELOPER.username);
    expect(argv).toContain('developer');
    expect(argv).not.toContain('mallory');
    expect(argv).not.toContain('admin');
    expect(argv).toContain(env.store.projectPath('shop'));
    expect(argv).not.toContain(env.store.projectPath('other'));
  });

  it("refuses when Studio's own approval key is not ready, before the engine runs", async () => {
    const t = build({ withKey: false });
    const res = await t.post(URL(), { reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/approval key/);
    expect(t.calls()).toEqual([]);
  });
});

describe('stage skip, attack round 1', () => {
  it("refuses a reason that is empty, too long, on several lines, has control characters or starts like an option, and refuses a body that is not an object", async () => {
    const t = build();
    const bad: [string, unknown][] = [
      ['no reason', {}], ['empty', { reason: '' }], ['spaces', { reason: '    ' }], ['501 characters', { reason: 'x'.repeat(501) }], ['line break', { reason: 'a\nb' }], ['carriage return', { reason: 'a\rb' }],
      ['tab', { reason: 'a\tb' }], ['null byte', { reason: 'a\u0000b' }], ['escape', { reason: 'a\u001bb' }], ['option', { reason: '--project /elsewhere' }], ['dash', { reason: '-x' }],
      ['number', { reason: 7 }], ['array', { reason: ['a'] }], ['object', { reason: { a: 1 } }], ['null', { reason: null }], ['body is an array', ['x']], ['body is a string', 'x'],
    ];
    for (const [name, body] of bad) {
      const res = await t.post(URL(), body);
      expect([name, res.status]).toEqual([name, 400]);
      noStack(res.body);
    }
    expect(t.calls()).toEqual([]);
  });

  it('refuses a stage that is not a plain stage id, and a project that does not exist, before anything runs', async () => {
    const t = build();
    for (const stage of ['Db-design', '..', '%2e%2e', 'a.b', '-x', 'a'.repeat(80), 'db design', 'db%00design']) {
      const res = await t.post(URL(stage), { reason: REASON });
      expect([stage, [400, 404]].flat().includes(res.status)).toBe(true);
    }
    expect((await t.post(URL('db-design', 'nowhere'), { reason: REASON })).status).toBe(404);
    expect((await t.post(URL('db-design', 'sh%2Fop'), { reason: REASON })).status).not.toBe(200);
    expect(t.calls()).toEqual([]);
  });

  it('does not answer to another method, a method override, case or slash changes, or a foreign origin or host', async () => {
    const t = build({ user: TEST_DEVELOPER, production: ['db-implementation'] });
    const get = await request(t.app).get(URL()).set('Host', TEST_HOST);
    expect([403, 404, 405]).toContain(get.status);
    const put = await request(t.app).put(URL()).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).send({ reason: REASON });
    expect([403, 404, 405]).toContain(put.status);
    const override = await t.post(URL(), { reason: REASON }, { 'X-HTTP-Method-Override': 'DELETE' });
    expect(override.status).toBe(403);
    expect((await t.post(URL().toUpperCase(), { reason: REASON })).status).not.toBe(200);
    expect((await t.post(`${URL()}/`, { reason: REASON })).status).not.toBe(200);
    expect((await t.post(URL().replace('/projects/', '//projects//'), { reason: REASON })).status).not.toBe(200);
    expect((await t.post(URL(), { reason: REASON }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await request(t.app).post(URL()).set('Host', 'evil.example').set('Origin', TEST_ORIGIN).send({ reason: REASON })).status).not.toBe(200);
    expect(t.calls()).toEqual([]);
  });

  it("passes the engine's refusal on in its own plain words, without a stack or the key", async () => {
    const t = build();
    setVar('STUB_EXIT', '1');
    setVar('STUB_OUT', "Stage 'forms' cannot be skipped. Skippable stages: db-design");
    const res = await t.post(URL('forms'), { reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("The skip was not recorded: Stage 'forms' cannot be skipped. Skippable stages: db-design");
    noStack(res.body);
    expect(JSON.stringify(res.body)).not.toContain(KEY_TEXT);
  });

  it('records one skip at a time per project: a second request while the first runs is refused, not queued', async () => {
    const t = build();
    setVar('STUB_SLEEP', '600');
    const [a, b] = await Promise.all([t.post(URL(), { reason: REASON }), (async () => { await new Promise((r) => setTimeout(r, 150)); return t.post(URL('forms'), { reason: REASON }); })()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(t.calls()).toHaveLength(1);
  });
});

describe('stage skip, attack round 2', () => {
  it('refuses a person who holds no role, before the engine runs', async () => {
    const t = build({ user: { ...TEST_DEVELOPER, roles: [] } });
    const res = await t.post(URL('forms'), { reason: REASON });
    expect([401, 403]).toContain(res.status);
    expect(t.calls()).toEqual([]);
  });

  it('accepts a reason of exactly 500 characters, refuses 501, counts characters not words, and passes odd but plain text through as one argument', async () => {
    const t = build();
    expect((await t.post(URL(), { reason: 'x'.repeat(500) })).status).toBe(200);
    expect((await t.post(URL(), { reason: 'x'.repeat(501) })).status).toBe(400);
    const odd = 'He said: "skip it"; $(rm -rf /) `x` && echo > a | b \\ \' ; ../../etc é ü 日本';
    expect((await t.post(URL('forms'), { reason: odd })).status).toBe(200);
    const argv = t.calls().at(-1)!.argv;
    expect(argv[argv.indexOf('--reason') + 1]).toBe(odd);
    expect(argv).toHaveLength(11);
  });

  it('a hung engine is stopped, nothing is claimed, and the next request is let in again', async () => {
    const t = build({ timeout: 1 });
    setVar('STUB_SLEEP', '3000');
    const slow = await t.post(URL(), { reason: REASON });
    expect(slow.status).toBe(409);
    expect(slow.body.error).toMatch(/nothing was recorded|took too long/);
    expect(t.chat().join('\n')).not.toMatch(/Skipped/);
    setVar('STUB_SLEEP', undefined);
    expect((await t.post(URL('forms'), { reason: REASON })).status).toBe(200);
  });

  it('keeps a huge engine answer to its tail and never lets it reach the chat as a skip', async () => {
    const t = build();
    setVar('STUB_EXIT', '1');
    setVar('STUB_OUT', 'y'.repeat(50_000));
    const res = await t.post(URL(), { reason: REASON });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body).length).toBeLessThan(7000);
    expect(t.chat().join('\n')).not.toMatch(/Skipped/);
  });

  it('puts the person\'s reason only where it belongs: not in a header, not in a redirect, not in the agent prompt', async () => {
    const t = build();
    const secretish = 'the-reason-the-person-typed';
    const res = await t.post(URL(), { reason: secretish });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.headers)).not.toContain(secretish);
    // The person sees their own words in the conversation; the instruction sent to the agent names the stages only.
    expect(t.chat().filter((m) => m.includes(secretish))).toHaveLength(1);
  });

  it('a developer cannot reach an administrator-only outcome by naming the production stage in a different spelling or through the cascade', async () => {
    const t = build({ user: TEST_DEVELOPER, production: ['db-implementation', 'security'] });
    for (const stage of ['db-design', 'db-implementation', 'security']) expect([stage, (await t.post(URL(stage), { reason: REASON })).status]).toEqual([stage, 403]);
    for (const stage of ['DB-IMPLEMENTATION', 'db-implementation%20']) expect((await t.post(URL(stage), { reason: REASON })).status).not.toBe(200);
    expect(t.calls()).toEqual([]);
  });
});
