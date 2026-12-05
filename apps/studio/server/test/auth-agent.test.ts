import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_HEADER, AGENT_SECRET_ENV, SESSION_HEADER } from '../../shared/types.js';
import { AgentTokens } from '../src/agent-secret.js';
import { createApp } from '../src/app.js';
import { RULE_TABLE } from '../src/auth/rules.js';
import type { AuthService } from '../src/auth/service.js';
import { Runner } from '../src/runner.js';
import { FakeIdp, testOidcAuth } from './auth-fakes.js';
import { checkNothing, claudeSettings, ev, fakeAuth, fakeSpawn, makeEnv, settle, TEST_ADMIN, TEST_DEVELOPER, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';

function build(auth: AuthService, extra: Record<string, unknown> = {}) {
  env = makeEnv();
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: {}, auth, detectInstalls: () => [], checkDocuments: checkNothing, ...extra });
  const call = (method: Verb, url: string) => {
    const r = request(app)[method](url).set('Host', TEST_HOST);
    if (method !== 'get') r.set('Origin', TEST_ORIGIN);
    return r;
  };
  return { app, call };
}

const sample = (pattern: string): string => `/api${pattern.replace(/:\w+/g, 'x')}`;

/** The agent's routes that answer without running anything real when given made-up input. */
const AGENT_PROBES: { method: 'get' | 'post'; url: string; status: number }[] = [
  { method: 'post', url: '/api/agent/runtime/zz/status', status: 404 },
  { method: 'get', url: '/api/agent/hub/catalog', status: 400 },
];

describe('the coding agent\'s run token', () => {
  function make(user = null as typeof TEST_ADMIN | null) {
    const tokens = new AgentTokens();
    const run = tokens.issue({ slug: 'shop', actor: 'alice', admin: false });
    const value = AgentTokens.env(run)[AGENT_SECRET_ENV];
    const logged: string[] = [];
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' '))));
    const built = build(fakeAuth(user), { agentTokens: tokens });
    return { ...built, tokens, run, value, logged, restore: () => spies.forEach((x) => x.mockRestore()) };
  }

  it('is asked for on every agent route: none, a wrong one, an empty one, a changed one and one anywhere but the header are all 401 in plain words', async () => {
    const t = make();
    try {
      for (const probe of AGENT_PROBES) {
        const refused = async (label: string, req: request.Test) => {
          const res = await req;
          expect([label, probe.url, res.status, res.body.code]).toEqual([label, probe.url, 401, 'AGENT_SECRET_REQUIRED']);
          expect(res.body.error).toBe('This address is only for the coding agent that Studio started.');
        };
        const send = (extra: (r: request.Test) => request.Test = (r) => r, url = probe.url) => extra(t.call(probe.method, url)).send({});
        await refused('none', send());
        await refused('wrong', send((r) => r.set(AGENT_HEADER, 'x'.repeat(t.value.length))));
        await refused('empty', send((r) => r.set(AGENT_HEADER, '')));
        await refused('shorter', send((r) => r.set(AGENT_HEADER, t.value.slice(0, -1))));
        await refused('longer', send((r) => r.set(AGENT_HEADER, `${t.value}x`)));
        await refused('case changed', send((r) => r.set(AGENT_HEADER, t.value === t.value.toUpperCase() ? t.value.toLowerCase() : t.value.toUpperCase())));
        await refused('in the address', send((r) => r, `${probe.url}${probe.url.includes('?') ? '&' : '?'}secret=${t.value}&${AGENT_HEADER}=${t.value}&${AGENT_SECRET_ENV}=${t.value}`));
        await refused('in a cookie', send((r) => r.set('Cookie', `${AGENT_HEADER}=${t.value}; ${AGENT_SECRET_ENV}=${t.value}`)));
        await refused('in the body', t.call(probe.method, probe.url).send({ secret: t.value, [AGENT_SECRET_ENV]: t.value }));
        await refused('as a bearer', send((r) => r.set('Authorization', `Bearer ${t.value}`)));
        await refused('under the session header', send((r) => r.set(SESSION_HEADER, t.value)));
      }
    } finally {
      t.restore();
    }
  });

  it('is enough for the agent routes and for nothing else: a forged Origin and Host alone no longer work, and the token gives no user rights', async () => {
    const t = make();
    try {
      for (const probe of AGENT_PROBES) {
        expect((await t.call(probe.method, probe.url).set('Origin', TEST_ORIGIN).send({})).status, probe.url).toBe(401);
        const ok = await t.call(probe.method, probe.url).set(AGENT_HEADER, t.value).send({});
        expect([probe.url, ok.status]).toEqual([probe.url, probe.status]);
      }
      for (const url of ['/api/projects', '/api/settings', '/api/auth/me']) {
        expect([url, (await t.call('get', url).set(AGENT_HEADER, t.value)).status]).toEqual([url, 401]);
      }
      expect((await t.call('delete', '/api/projects/x').set(AGENT_HEADER, t.value).send({})).status).toBe(401);
    } finally {
      t.restore();
    }
  });

  it('is for one project: a request that names another project, or names it in a way that cannot be compared, is refused; the run\'s own project and none are not', async () => {
    const t = make();
    try {
      const withToken = (r: request.Test) => r.set(AGENT_HEADER, t.value);
      const refused = 'This agent was started for another project, so this request was refused.';
      for (const res of [
        await withToken(t.call('get', '/api/agent/hub/catalog?project=other')),
        await withToken(t.call('get', '/api/agent/hub/catalog?project=shop&project=other')),
        await withToken(t.call('post', '/api/agent/camunda/start')).send({ project: 'other' }),
        await withToken(t.call('post', '/api/agent/camunda/restart')).send({ project: ['shop'] }),
        await withToken(t.call('post', '/api/agent/runtime/c8/start')).send({ project: { x: 1 } }),
        await withToken(t.call('post', '/api/agent/hub/add')).send({ project: 'other', assetKey: 'k' }),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.error).toBe(refused);
      }
      // Its own project (or none) gets through the gate to the route's own checks.
      expect((await withToken(t.call('get', '/api/agent/hub/catalog?project=shop'))).status).not.toBe(403);
      expect((await withToken(t.call('post', '/api/agent/runtime/zz/status')).send({ project: 'shop' })).status).toBe(404);
    } finally {
      t.restore();
    }
  });

  it('cannot add a template from Camunda Hub unless an administrator started the run', async () => {
    env = makeEnv();
    const tokens = new AgentTokens();
    const mk = (admin: boolean) => AgentTokens.env(tokens.issue({ slug: 'shop', actor: admin ? 'root' : 'dev', admin }))[AGENT_SECRET_ENV];
    const built = build(fakeAuth(null), { agentTokens: tokens });
    const add = (token: string) => built.call('post', '/api/agent/hub/add').set(AGENT_HEADER, token).send({ assetKey: 'k', project: 'shop' });
    const dev = await add(mk(false));
    expect([dev.status, dev.body.error]).toEqual([403, 'Only a run started by an administrator can add a template from Camunda Hub. Ask an administrator to add it in Settings > Connectors.']);
    // An administrator's run passes this check and reaches the route's own (here: "no such project").
    expect((await add(mk(true))).status).not.toBe(403);
    // Reading the catalog is not an administrator's act.
    expect((await built.call('get', '/api/agent/hub/catalog?project=shop').set(AGENT_HEADER, mk(false))).status).not.toBe(403);
  });

  it('ends with the run: revoked, it is refused at once, and each token is its own', async () => {
    const t = make();
    try {
      const other = t.tokens.issue({ slug: 'shop', actor: 'bob', admin: true });
      const otherValue = AgentTokens.env(other)[AGENT_SECRET_ENV];
      const probe = AGENT_PROBES[0];
      expect((await t.call(probe.method, probe.url).set(AGENT_HEADER, t.value).send({})).status).toBe(probe.status);
      t.run.revoke();
      expect((await t.call(probe.method, probe.url).set(AGENT_HEADER, t.value).send({})).status).toBe(401);
      expect((await t.call(probe.method, probe.url).set(AGENT_HEADER, otherValue).send({})).status).toBe(probe.status);
      expect(t.tokens.size).toBe(1);
      expect(t.tokens.check(otherValue)).toEqual({ slug: 'shop', actor: 'bob', admin: true });
      expect(t.tokens.check(t.value)).toBeNull();
    } finally {
      t.restore();
    }
  });

  it('is in no answer and no log, and printing or serialising it shows nothing', async () => {
    const t = make(TEST_ADMIN);
    try {
      const seen: string[] = [];
      for (const url of ['/api/auth/me', '/api/auth/setup-info', '/api/health', '/api/config', '/api/settings', '/api/person', '/api/doctor']) {
        const res = await t.call('get', url);
        seen.push(JSON.stringify(res.headers), res.text);
      }
      for (const probe of AGENT_PROBES) {
        const refused = await t.call(probe.method, probe.url).set(AGENT_HEADER, 'nope').send({});
        const good = await t.call(probe.method, probe.url).set(AGENT_HEADER, t.value).send({});
        seen.push(JSON.stringify(refused.headers), refused.text, JSON.stringify(good.headers), good.text);
      }
      expect(seen.join('\n')).not.toContain(t.value);
      expect(t.logged.join('\n')).not.toContain(t.value);
      for (const shown of [`${t.tokens}${JSON.stringify({ s: t.tokens })}${String(t.tokens)}`, `${t.run}${JSON.stringify({ s: t.run })}${String(t.run)}`, JSON.stringify(Object.getOwnPropertyNames(t.tokens)), JSON.stringify(Object.values(t.run)), JSON.stringify(Object.getOwnPropertyNames(t.run))]) {
        expect(shown).not.toContain(t.value);
      }
    } finally {
      t.restore();
    }
  });

  it('is new for every run, long and random', () => {
    const tokens = new AgentTokens();
    const values = Array.from({ length: 20 }, () => AgentTokens.env(tokens.issue({ slug: 's', actor: 'a', admin: false }))[AGENT_SECRET_ENV]);
    expect(new Set(values).size).toBe(20);
    expect(values.every((v) => /^[\w-]{43}$/.test(v))).toBe(true);
  });

  it('is made for each run the runner starts, bound to the project and the person who asked, given to that agent process only, and revoked when the run ends', async () => {
    env = makeEnv();
    const tokens = new AgentTokens();
    const spawned = fakeSpawn([{ lines: [ev.result()] }, { lines: [ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, tokens);
    env.store.create('shop', 'Shop', { engineVersion: '8.9' });
    env.store.create('other', 'Other', { engineVersion: '8.9' });
    runner.send('shop', { text: 'Build it', engine: 'camunda', by: 'alice', byAdmin: false });
    await vi.waitFor(() => expect(spawned.calls).toHaveLength(1));
    const first = spawned.calls[0].env?.[AGENT_SECRET_ENV] as string;
    expect(first).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(spawned.calls[0].args)).not.toContain(first);
    expect(tokens.check(first)).toEqual({ slug: 'shop', actor: 'alice', admin: false });
    await settle();
    // The run ended: its token is gone.
    expect(tokens.check(first)).toBeNull();
    runner.send('other', { text: 'Build it', engine: 'camunda', by: 'root', byAdmin: true });
    await vi.waitFor(() => expect(spawned.calls).toHaveLength(2));
    const second = spawned.calls[1].env?.[AGENT_SECRET_ENV] as string;
    expect(second).not.toBe(first);
    expect(tokens.check(second)).toEqual({ slug: 'other', actor: 'root', admin: true });
    await settle();
    // A run with nobody named gets a token that is not an administrator's.
    env.cleanup();
    env = makeEnv();
    const bare = fakeSpawn([{ lines: [ev.result()] }]);
    const plain = new Runner(env.cfg, env.store, env.hub, bare.impl, () => undefined, claudeSettings);
    env.store.create('shop', 'Shop', { engineVersion: '8.9' });
    plain.send('shop', { text: 'Build it', engine: 'camunda', by: 'alice' });
    await settle();
    expect(bare.calls[0].env?.[AGENT_SECRET_ENV]).toBeUndefined();
  });

  it('is never an administrator\'s when the person who asked is not: a developer\'s request makes a developer\'s run', async () => {
    env = makeEnv();
    const tokens = new AgentTokens();
    const spawned = fakeSpawn([{ lines: [ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, tokens);
    env.store.create('shop', 'Shop', { engineVersion: '8.9' });
    const { asActor } = await import('../src/auth/actor.js');
    asActor(TEST_DEVELOPER.username, () => runner.send('shop', { text: 'Build it', engine: 'camunda' }), false);
    await vi.waitFor(() => expect(spawned.calls).toHaveLength(1));
    expect(tokens.check(spawned.calls[0].env?.[AGENT_SECRET_ENV])).toEqual({ slug: 'shop', actor: TEST_DEVELOPER.username, admin: false });
    await settle();
  });
});

describe('a program that sees every cookie and can forge Origin and Host', () => {
  it('gets nothing: with only cookies it is refused with 401 on every route that needs a person, on every method, and cannot find the session', async () => {
    env = makeEnv();
    const idp = new FakeIdp();
    const { auth, cfg } = testOidcAuth(idp);
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, env: {}, auth, detectInstalls: () => [], checkDocuments: checkNothing });
    const base = (method: Verb, url: string) => request(app)[method](url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
    // A real person signs in. The cookies the browser holds from the whole flow are what the other program sees.
    const login = await base('get', '/api/auth/login');
    const jar: string[] = ([] as string[]).concat(login.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]);
    const done = await base('get', idp.authorize(login.headers.location as string)).set('Cookie', jar.join('; '));
    jar.push(...([] as string[]).concat(done.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]));
    const claimed = await base('post', '/api/auth/session').send({ code: /login=([\w-]+)$/.exec(String(done.headers.location))?.[1] });
    const session = claimed.body.session as string;
    expect((await base('get', '/api/projects').set(SESSION_HEADER, session)).status).toBe(200);

    const cookie = jar.join('; ');
    expect(jar.every((c) => c.startsWith(cfg.loginCookiePrefix))).toBe(true);
    expect(cookie).not.toContain(session);
    const guarded = RULE_TABLE.filter((e) => e.rule === 'any' || e.rule === 'admin');
    expect(guarded.length).toBeGreaterThan(100);
    for (const e of guarded) {
      const res = await base(e.method, sample(e.pattern)).set('Cookie', cookie).send({});
      expect([e.method, e.pattern, res.status]).toEqual([e.method, e.pattern, 401]);
    }
    for (const probe of AGENT_PROBES) expect((await base(probe.method, probe.url).set('Cookie', cookie).send({})).status).toBe(401);
    for (const value of jar.map((c) => c.split('=')[1] || 'x')) {
      for (const name of [SESSION_HEADER, 'authorization', 'x-session', 'x-orkest-person']) {
        expect([name, (await base('get', '/api/projects').set(name, value).set('Cookie', cookie)).status]).toEqual([name, 401]);
      }
    }
  });
});
