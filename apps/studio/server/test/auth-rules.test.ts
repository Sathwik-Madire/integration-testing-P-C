import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { ADMIN_ONLY_MESSAGE, allRulesOf, authGate, LOGIN_MESSAGE, RULE_TABLE, ruleOf, type RuleEntry } from '../src/auth/rules.js';
import { ensureApprovalKey } from '../src/approval-key.js';
import { Runner } from '../src/runner.js';
import { FakeIdp, testOidcAuth } from './auth-fakes.js';
import { AgentTokens } from '../src/agent-secret.js';
import { AGENT_HEADER, AGENT_SECRET_ENV } from '../../shared/types.js';
import { checkNothing, claudeSettings, ev, fakeAuth, fakeSpawn, makeEnv, settle, stage, TEST_ADMIN, TEST_DEVELOPER, TEST_HOST, TEST_ORIGIN, writeState, type TestEnv } from './helpers.js';
import type { AuthService, SessionUser } from '../src/auth/service.js';
import type { StudioSettings } from '../src/settings.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

/** The server with a chosen sign-in. */
function build(auth: AuthService, extra: Record<string, unknown> = {}) {
  env = makeEnv();
  const spawned = fakeSpawn([{ lines: [ev.result()] }]);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const saved: unknown[] = [];
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => (saved.push(s), s), env: {}, auth, detectInstalls: () => [], checkDocuments: checkNothing, ...extra });
  const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options', url: string) => {
    const r = request(app)[method](url).set('Host', TEST_HOST);
    if (method !== 'get' && method !== 'head') r.set('Origin', TEST_ORIGIN);
    return r;
  };
  return { app, call, saved, spawned, runner };
}

const sample = (pattern: string): string => `/api${pattern.replace(/:\w+/g, 'x')}`;

/** Every route (method, pattern) registered on the server's API router, read from Express's own stack. */
function registered(app: unknown): { method: string; pattern: string }[] {
  const stack = ((app as { router?: { stack: unknown[] } }).router as { stack: unknown[] }).stack as { route?: { path: unknown; methods: Record<string, boolean> }; handle?: { stack?: unknown[] }; name?: string }[];
  const found: { method: string; pattern: string }[] = [];
  const walk = (layers: typeof stack) => {
    for (const layer of layers) {
      if (layer.route) {
        expect(typeof layer.route.path, 'a route with a path that is not text cannot be ruled').toBe('string');
        for (const m of Object.keys(layer.route.methods)) found.push({ method: m, pattern: layer.route.path as string });
      }
    }
  };
  const routers = stack.filter((l) => l.handle?.stack);
  expect(routers).toHaveLength(1);
  walk((routers[0].handle as { stack: typeof stack }).stack);
  return found;
}

describe('the route table', () => {
  const idp = new FakeIdp();
  const { auth } = testOidcAuth(idp);

  it('has a rule for every route the server registers, and no rule for a route that does not exist', () => {
    const { app } = build(auth);
    const routes = registered(app);
    expect(routes.length).toBeGreaterThan(100);
    const key = (m: string, p: string) => `${m.toLowerCase()} ${p}`;
    const table = new Set(RULE_TABLE.map((e) => key(e.method, e.pattern)));
    const missing = routes.filter((r) => !table.has(key(r.method, r.pattern))).map((r) => `${r.method} ${r.pattern}`);
    expect(missing, 'add a rule in server/src/auth/rules.ts for each of these').toEqual([]);
    const live = new Set(routes.map((r) => key(r.method, r.pattern)));
    const stale = RULE_TABLE.filter((e) => !live.has(key(e.method, e.pattern))).map((e) => `${e.method} ${e.pattern}`);
    expect(stale, 'these rules name no route').toEqual([]);
    expect(new Set([...table]).size).toBe(RULE_TABLE.length);
  });

  it('has outside /api only the sign-in return address', () => {
    const { app } = build(auth);
    const top = ((app as { router: { stack: { route?: { path: string } }[] } }).router.stack).filter((l) => l.route).map((l) => l.route?.path);
    expect(top).toEqual(['/auth/callback']);
  });

  it('gives every sampled address exactly one answer: no two entries match it with different rules', async () => {
    for (const entry of RULE_TABLE) {
      const url = sample(entry.pattern).slice('/api'.length);
      const rules = await allRulesOf({ method: entry.method.toUpperCase(), url, headers: {} } as never);
      expect([entry.method, entry.pattern, [...new Set(rules)]]).toEqual([entry.method, entry.pattern, [entry.rule]]);
    }
  });

  it('keeps the administrator-only list the design names', () => {
    const admin = (m: string, p: string) => RULE_TABLE.find((e) => e.method === m && e.pattern === p)?.rule;
    expect(admin('put', '/settings')).toBe('admin');
    expect(admin('post', '/models')).toBe('admin');
    expect(admin('delete', '/projects/:slug')).toBe('admin');
    expect(admin('post', '/projects/:slug/permissions/:id/decision')).toBe('admin');
    expect(admin('post', '/projects/:slug/pega-to-camunda/plan/approve')).toBe('admin');
    expect(admin('put', '/projects/:slug/secrets/:name')).toBe('admin');
    expect(admin('post', '/connectors/marketplace/add')).toBe('admin');
    expect(admin('put', '/organization/:group/:name/projects')).toBe('admin');
    for (const [m, p] of [['post', '/projects/:slug/messages'], ['post', '/projects/:slug/approvals'], ['post', '/projects/:slug/cancel'], ['post', '/projects/:slug/files'], ['put', '/projects/:slug/connector-choices/:nodeId'], ['post', '/projects'], ['post', '/projects/:slug/runtime/:action']]) {
      expect(admin(m, p)).toBe('any');
    }
  });
});

/** A server made only of the gate and a handler that says it was reached: every table entry can be called without running anything real. */
const gateTokens = new AgentTokens();
const agentHeaders = { [AGENT_HEADER]: AgentTokens.env(gateTokens.issue({ slug: 'x', actor: 'someone', admin: false }))[AGENT_SECRET_ENV] };
function gateOnly(auth: Pick<AuthService, 'identify'>) {
  const app = express();
  const api = express.Router();
  api.use(authGate(auth, gateTokens));
  api.use((req, res) => void res.json({ reached: true, method: req.method }));
  app.use('/api', api);
  return app;
}
const identifyAs = (user: SessionUser | null) => fakeAuth(user);

describe('who may call what (the gate with every rule of the table)', () => {
  const entries = RULE_TABLE as readonly RuleEntry[];
  /** The agent's routes need its secret; everything else is judged by the session, so the secret is sent with every request here to show it opens only the agent's routes. */
  const send = (app: express.Express, method: string, url: string, headers: Record<string, string> = {}) => (request(app) as unknown as Record<string, (u: string) => request.Test>)[method](url).set(headers);

  it('answers 401 with the sign-in code to nobody on every route that needs a person', async () => {
    const app = gateOnly(identifyAs(null));
    for (const e of entries) {
      const res = await send(app, e.method, sample(e.pattern), agentHeaders);
      if (e.rule === 'public' || e.rule === 'agent') expect(res.body.reached, `${e.method} ${e.pattern}`).toBe(true);
      else expect([e.method, e.pattern, res.status, res.body.code, res.body.error]).toEqual([e.method, e.pattern, 401, 'LOGIN_REQUIRED', LOGIN_MESSAGE]);
    }
  });

  it('refuses a developer on every administrator route (403, plain words) and lets a developer through the rest', async () => {
    const app = gateOnly(identifyAs(TEST_DEVELOPER));
    for (const e of entries) {
      const res = await send(app, e.method, sample(e.pattern), agentHeaders);
      if (e.rule === 'admin') expect([e.method, e.pattern, res.status, res.body.error]).toEqual([e.method, e.pattern, 403, ADMIN_ONLY_MESSAGE]);
      else expect([e.method, e.pattern, res.body.reached]).toEqual([e.method, e.pattern, true]);
    }
  });

  it('lets an administrator through everywhere', async () => {
    const app = gateOnly(identifyAs(TEST_ADMIN));
    for (const e of entries) expect((await send(app, e.method, sample(e.pattern), agentHeaders)).body.reached, `${e.method} ${e.pattern}`).toBe(true);
  });

  it('refuses a route that has no rule, and every method a rule does not name, for everyone', async () => {
    const app = gateOnly(identifyAs(TEST_ADMIN));
    for (const url of ['/api/not-a-route', '/api/projects/x/not-a-route', '/api/settings/other']) {
      const res = await request(app).get(url);
      expect([url, res.status, res.body.error]).toEqual([url, 403, 'This action is not available.']);
    }
    // PUT on an address that only has GET and POST rules.
    expect((await request(app).put('/api/projects')).status).toBe(403);
    expect((await request(app).options('/api/projects')).status).toBe(403);
  });

  it('cannot be got round by a developer: method override, path case, trailing slash, double slash, encoding, query, HEAD or OPTIONS', async () => {
    const app = gateOnly(identifyAs(TEST_DEVELOPER));
    const admin = entries.filter((e) => e.rule === 'admin');
    expect(admin.length).toBeGreaterThan(30);
    for (const e of admin) {
      const url = sample(e.pattern);
      const first = url.split('/')[2];
      const variants: [string, request.Test][] = [
        ['plain', send(app, e.method, url)],
        ['upper case', send(app, e.method, url.toUpperCase())],
        ['trailing slash', send(app, e.method, `${url}/`)],
        ['double slash', send(app, e.method, url.replace('/api/', '/api//'))],
        ['double slash inside', send(app, e.method, url.replace(`/${first}/`, `/${first}//`))],
        ['encoded letter', send(app, e.method, url.replace(`/${first}`, `/%${first.charCodeAt(0).toString(16)}${first.slice(1)}`))],
        ['encoded slash', send(app, e.method, url.replace(`/${first}/`, `/${first}%2F`))],
        ['dot segment', send(app, e.method, url.replace('/api/', '/api/./'))],
        ['query that looks like a public route', send(app, e.method, `${url}?/api/health`)],
        ['semicolon parameter', send(app, e.method, `${url};x=/health`)],
        ['method override header', send(app, e.method, url).set('X-HTTP-Method-Override', 'GET')],
        ['method override header 2', send(app, e.method, url).set('X-Method-Override', 'GET').set('X-HTTP-Method', 'GET')],
        ['head', request(app).head(url)],
        ['options', request(app).options(url)],
      ];
      for (const [how, req] of variants) {
        const res = await req;
        // HEAD is answered by the GET route of the same address, which exists (and may be read) for some of these; it can never change anything.
        const read = how === 'head' ? await ruleOf({ method: 'GET', url: url.slice('/api'.length), headers: {} } as never) : undefined;
        const headOfRead = read !== undefined && read !== 'admin';
        expect([e.method, e.pattern, how, res.status, res.body?.reached ?? false]).toEqual([e.method, e.pattern, how, headOfRead ? 200 : 403, false]);
      }
    }
  });

  it('does not honour a method override header on a route a developer may call (the request stays what it is)', async () => {
    const app = gateOnly(identifyAs(TEST_DEVELOPER));
    const res = await request(app).get('/api/projects').set('X-HTTP-Method-Override', 'DELETE');
    expect(res.body).toEqual({ reached: true, method: 'GET' });
    const post = await request(app).post('/api/projects/x/messages').set('X-HTTP-Method-Override', 'DELETE');
    expect(post.body).toEqual({ reached: true, method: 'POST' });
  });

  it('lets a developer use HEAD where GET is allowed, and nothing else new', async () => {
    const app = gateOnly(identifyAs(TEST_DEVELOPER));
    expect((await request(app).head('/api/projects')).status).toBe(200);
  });
});

describe('the real server with a developer or nobody signed in', () => {
  it('keeps a developer from deleting a project or changing Settings, in any spelling, and leaves both unchanged', async () => {
    const { call, saved } = build(fakeAuth(TEST_DEVELOPER));
    env.store.create('shop', 'Shop', { engine: 'camunda7', engineVersion: '7.24.0' });
    for (const url of ['/api/projects/shop', '/API/PROJECTS/SHOP', '/api/projects/shop/', '/api//projects/shop', '/api/projects/shop?x=1', '/api/%70rojects/shop']) {
      const res = await call('delete', url);
      expect([url, res.status]).toEqual([url, 403]);
      expect(env.store.exists('shop')).toBe(true);
    }
    for (const url of ['/api/settings', '/api/Settings/', '/api//settings']) {
      expect([url, (await call('put', url).send({ agentId: null })).status]).toEqual([url, 403]);
    }
    expect((await call('post', '/api/models').send({})).status).toBe(403);
    expect((await call('post', '/api/projects/shop/permissions/x/decision').send({})).status).toBe(403);
    expect(saved).toEqual([]);
    // What a developer may do still works.
    expect((await call('get', '/api/projects/shop')).status).toBe(200);
    expect((await call('post', '/api/projects/shop/cancel').send({})).status).toBe(200);
  });

  it('lets an administrator do the same', async () => {
    const { call, saved } = build(fakeAuth(TEST_ADMIN));
    expect((await call('put', '/api/settings').send({ agentId: null })).status).toBe(200);
    expect(saved).toHaveLength(1);
  });

  it('serves nothing to nobody, except health, the person proof and the sign-in routes', async () => {
    const { call } = build(fakeAuth(null));
    expect((await call('get', '/api/health')).status).toBe(200);
    expect((await call('get', '/api/person')).status).toBe(200);
    for (const url of ['/api/projects', '/api/settings', '/api/config', '/api/doctor', '/api/organization']) {
      const res = await call('get', url);
      expect([url, res.status, res.body.code]).toEqual([url, 401, 'LOGIN_REQUIRED']);
    }
    expect((await call('post', '/api/projects/x/messages').send({ text: 'hi' })).status).toBe(401);
  });

  it('keeps the coding agent\'s own routes as the one explicit, named exemption from the user session (they ask for the agent secret instead, see auth-agent.test.ts)', () => {
    expect(RULE_TABLE.filter((e) => e.rule === 'agent').map((e) => e.pattern).every((p) => p.startsWith('/agent/'))).toBe(true);
    expect(RULE_TABLE.filter((e) => e.pattern.startsWith('/agent/')).every((e) => e.rule === 'agent')).toBe(true);
  });
});

describe('approvals', () => {
  async function approveAs(user: SessionUser, opts: { productionStages?: string[]; body?: Record<string, unknown>; settingsName?: string } = {}) {
    const studio = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-route-'));
    vi.stubEnv('STUDIO_SETTINGS_FILE', path.join(studio, 'settings.json'));
    try {
      ensureApprovalKey(studio);
      const { call, spawned } = build(fakeAuth(user, opts.productionStages ?? []), { env: process.env, readSettings: () => claudeSettings({ approverName: opts.settingsName ?? 'Name From Settings' } as Partial<StudioSettings>) });
      env.store.create('loan', 'Loan', { engine: 'camunda', engineVersion: '8.9' });
      const sha = 'b'.repeat(64);
      const engine = path.join(env.cfg.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
      const log = path.join(studio, 'argv.json');
      fs.mkdirSync(path.dirname(engine), { recursive: true });
      fs.writeFileSync(engine, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`);
      writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('pending_approval', 2, { versions: [{ version: 2, path: '.agents/artifacts/x/x-v2.md', status: 'pending_approval', createdAt: '2026-10-28T08:00:00Z', sha256: sha }] }) } });
      const res = await call('post', '/api/projects/loan/approvals').send({ stageId: 'implementation-plan', version: 2, decision: 'approve', sha256: sha, ...opts.body });
      await settle();
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a.includes('approve')) : [];
      return { res, calls, spawned };
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(studio, { recursive: true, force: true });
    }
  }
  const by = (argv: string[]): string => argv[argv.indexOf('--approved-by') + 1];

  it('records the signed-in person as the approver, not a name sent in the request or typed in Settings', async () => {
    const { res, calls } = await approveAs(TEST_DEVELOPER, { body: { approvedBy: 'Mallory', approver: 'Mallory', by: 'Mallory' } });
    expect(res.status).toBe(202);
    expect(calls).toHaveLength(1);
    expect(by(calls[0])).toBe(TEST_DEVELOPER.username);
    expect(calls[0].join(' ')).not.toMatch(/Mallory|Name From Settings/);
  });

  it('lets an administrator approve too, under their own name', async () => {
    const { res, calls } = await approveAs(TEST_ADMIN);
    expect(res.status).toBe(202);
    expect(by(calls[0])).toBe(TEST_ADMIN.username);
  });

  it('refuses a developer on a production step, records nothing and starts nothing; an administrator may', async () => {
    const dev = await approveAs(TEST_DEVELOPER, { productionStages: ['implementation-plan'] });
    expect([dev.res.status, dev.res.body.error]).toEqual([403, 'Only an administrator can approve a production step.']);
    expect(dev.calls).toEqual([]);
    expect(dev.spawned.calls).toHaveLength(0);
    const admin = await approveAs(TEST_ADMIN, { productionStages: ['implementation-plan'] });
    expect(admin.res.status).toBe(202);
    expect(by(admin.calls[0])).toBe(TEST_ADMIN.username);
  });
});
