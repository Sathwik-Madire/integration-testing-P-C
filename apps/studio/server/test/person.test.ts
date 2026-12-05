import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { agentHeadersFor, TEST_AGENT_TOKENS } from './agent-test-secret.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { createApp as CreateApp } from '../src/app.js';
import type { PersonProof as Proof } from '../src/person.js';
import { Runner } from '../src/runner.js';
import type { RuntimeDeps } from '../src/runtime.js';
import { checkNothing, claudeSettings, fakeAuth, fakeSpawn, makeEnv, settle, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

/** The real rule: the test setup lets every route test act as the person, so these load a fresh copy of the server. */
let createApp: typeof CreateApp;
let person: typeof import('../src/person.js');
beforeAll(async () => {
  vi.resetModules();
  ({ createApp } = await import('../src/app.js'));
  person = await import('../src/person.js');
});

let env: TestEnv;
afterEach(() => env?.cleanup());

function build() {
  env = makeEnv();
  const windowText: string[] = [];
  let at = 0;
  const proof: Proof = new person.PersonProof(TEST_ORIGIN, (text) => (windowText.push(text), true), () => at);
  const started: string[] = [];
  const keys: string[] = [];
  const runtimeDeps: RuntimeDeps = {
    installs: (family) => (family === 'c7' ? [{ version: '7.24.0', minor: '7.24', dir: 'C:/camunda/run', runnable: true }] : []), processes: () => [], runStop: () => true, kill: () => {},
    probe: async () => ({ up: started.length > 0, version: started.length > 0 ? '7.24.0' : null }), portBusy: async () => started.length > 0,
    start: (family) => void started.push(family), port: () => 8080, sleep: async () => {},
  };
  const spawned = fakeSpawn([{ lines: [], hold: true }]);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const saved: unknown[] = [];
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => (saved.push(s), s), checkDocuments: checkNothing, detectInstalls: () => [], runtimeDeps,
    keyWriter: { save: async (names) => void keys.push(...names), remove: async (names) => void keys.push(...names) }, env: {}, person: proof, auth: fakeAuth(), agentTokens: TEST_AGENT_TOKENS,
  });
  env.store.create('shop', 'Shop', { engine: 'camunda7', engineVersion: '7.24.0' });

  /** What a program on this computer can send: any Host and any Origin it likes. */
  const script = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, headers: Record<string, string> = {}) => request(app)[method](url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).set(agentHeadersFor(url)).set(headers);
  const code = () => /#open=([\w-]+)/.exec(windowText.at(-1) ?? '')?.[1] ?? '';
  /** A browser that opens the link Studio shows. */
  const openLink = async () => {
    proof.showLink();
    const res = await script('post', '/api/person/open').send({ code: code() });
    const cookie = String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];
    return { res, cookie, header: res.body.header as string, headers: { Cookie: cookie, 'X-Orkest-Person': res.body.header as string } };
  };
  return { app, proof, script, openLink, code, windowText, started, keys, saved, runner, spawned, tick: (ms: number) => void (at += ms) };
}

/** Every route of the server's source that changes something, with a made-up value for each part of its address. */
function changingRoutes(): { method: 'post' | 'put' | 'patch' | 'delete'; url: string }[] {
  const src = path.resolve(import.meta.dirname, '..', 'src');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  return files.flatMap((file) => {
    const text = fs.readFileSync(path.join(src, file), 'utf-8');
    const base = /const base = '([^']+)';/.exec(text)?.[1] ?? '';
    return [...text.matchAll(/\bapi\.(post|put|patch|delete)\(\s*(["'`])(.*?)\2/g)].map((m) => ({
      method: m[1] as 'post' | 'put' | 'patch' | 'delete',
      url: `/api${m[3].replace('${base}', base).replace(/:slug/g, 'shop').replace(/:\w+/g, 'x')}`,
    }));
  });
}

/** Changing routes that ask for no proof, on purpose. A new entry here is a security decision. */
const OPEN = ['/api/agent/camunda/restart', '/api/agent/camunda/start', '/api/agent/camunda/stop', '/api/agent/hub/add', '/api/agent/run/x/x', '/api/agent/runtime/x/x', '/api/agent/stage/x', '/api/person/link', '/api/person/open'];

describe('a script with the right Host and a forged Origin', () => {
  it('is refused on every route that changes something, except the agent’s own and the three of the proof', async () => {
    const s = build();
    const routes = changingRoutes();
    // The routes the person alone may call are among them, so the search found what it is meant to find.
    for (const url of ['/api/projects/shop/approvals', '/api/projects/shop/connector-choices/x', '/api/projects/shop/runtime/x', '/api/projects/shop/secrets/x', '/api/projects/shop/required-env/x', '/api/projects/shop/permissions/x/decision', '/api/projects/shop/messages', '/api/settings/provider-keys/save', '/api/settings/custom-model/key', '/api/projects/shop/pega-to-camunda/plan/approve', '/api/connectors/templates/x/publish']) {
      expect(routes.map((r) => r.url)).toContain(url);
    }
    const open: string[] = [];
    for (const { method, url } of routes) {
      if (OPEN.includes(url)) open.push(url);
      else {
        const res = await s.script(method, url).send({});
        expect([method, url, res.status, res.headers['x-orkest-person']]).toEqual([method, url, 401, 'missing']);
        expect(res.body.error).toBe(person.NOT_PROVEN);
      }
    }
    expect([...new Set(open)].sort()).toEqual(OPEN);
    expect(s.started).toEqual([]);
    expect(s.keys).toEqual([]);
    expect(s.saved).toEqual([]);
    expect(s.spawned.calls).toEqual([]);
    expect(env.store.exists('shop')).toBe(true);
  });

  it('cannot start the project’s runtime, save a key or send a chat message, which the person’s page can', async () => {
    const s = build();
    const calls: [string, object][] = [['/api/projects/shop/runtime/start', {}], ['/api/settings/provider-keys/save', { name: 'GEMINI_API_KEY', value: 'made-up-value-1234' }]];
    for (const [url, body] of calls) expect((await s.script('post', url).send(body)).status).toBe(401);
    expect([s.started, s.keys]).toEqual([[], []]);
    const browser = await s.openLink();
    for (const [url, body] of calls) expect((await s.script('post', url, browser.headers).send(body)).status).toBe(200);
    expect(s.started).toEqual(['c7']);
    expect(s.keys).toEqual(['GEMINI_API_KEY', 'SECRET_GEMINI_API_KEY']);
  });

});

describe('what the proof is made of', () => {
  it('is given once for the code in the shown link, as a cookie pages cannot read and a value for the page', async () => {
    const s = build();
    const browser = await s.openLink();
    expect(browser.res.status).toBe(200);
    expect(browser.res.headers['set-cookie']?.[0]).toMatch(new RegExp(`^orkest_person_${env.cfg.port}=[\\w-]{43}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=\\d+$`));
    expect(browser.header).toMatch(/^[\w-]{43}$/);
    expect(browser.cookie).not.toContain(browser.header);
    const again = await s.script('post', '/api/person/open').send({ code: s.code() });
    expect([again.status, again.body.error]).toEqual([401, person.USED_LINK]);
    for (const code of [undefined, '', 'x'.repeat(43), 7]) expect((await s.script('post', '/api/person/open').send({ code })).status).toBe(401);
    // A reload sends the same two again.
    for (let i = 0; i < 2; i++) expect((await s.script('get', '/api/person', browser.headers)).body).toEqual({ proven: true });
    expect((await s.script('post', '/api/projects/shop/cancel', browser.headers)).status).toBe(200);
  });

  it('needs both halves of the same browser, and a second browser gets its own', async () => {
    const s = build();
    const one = await s.openLink();
    s.tick(10_000);
    const two = await s.openLink();
    const refused: Record<string, string>[] = [{ Cookie: one.cookie }, { 'X-Orkest-Person': one.header }, { Cookie: one.cookie, 'X-Orkest-Person': two.header }, { Cookie: one.cookie, 'X-Orkest-Person': 'short' }];
    for (const headers of refused) expect((await s.script('post', '/api/projects/shop/cancel', headers)).status).toBe(401);
    for (const browser of [one, two]) expect((await s.script('post', '/api/projects/shop/cancel', browser.headers)).status).toBe(200);
    // A cookie of the same name set by another program on this address does not hide the real one.
    const shadowed = { Cookie: `orkest_person_${env.cfg.port}=junk; ${one.cookie}`, 'X-Orkest-Person': one.header };
    expect((await s.script('post', '/api/projects/shop/cancel', shadowed)).status).toBe(200);
  });

  it('is refused after Studio is started again', async () => {
    const s = build();
    const browser = await s.openLink();
    const next = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner: s.runner, readSettings: claudeSettings, checkDocuments: checkNothing });
    const res = await request(next).post('/api/projects/shop/cancel').set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).set(browser.headers);
    expect(res.status).toBe(401);
  });

  it('still refuses another site even with both halves', async () => {
    const s = build();
    const browser = await s.openLink();
    expect((await s.script('post', '/api/projects/shop/cancel', { ...browser.headers, Origin: 'http://evil.example' })).status).toBe(403);
  });

  it('is never answered to anyone who asks for the link, which is shown in Studio’s window only', async () => {
    const s = build();
    const asked = await s.script('post', '/api/person/link').send({});
    expect(asked.body).toEqual({ shown: true });
    expect(s.windowText).toHaveLength(1);
    expect(s.windowText[0]).toContain(`${TEST_ORIGIN}/#open=${s.code()}`);
    expect(JSON.stringify([asked.body, asked.headers])).not.toContain(s.code());
    // Asking again at once prints nothing; later it shows the same unused link, and a used one is replaced.
    await s.script('post', '/api/person/link').send({});
    expect(s.windowText).toHaveLength(1);
    const first = s.code();
    s.tick(10_000);
    await s.script('post', '/api/person/link').send({});
    expect([s.windowText.length, s.code()]).toEqual([2, first]);
    await s.script('post', '/api/person/open').send({ code: first });
    await s.script('post', '/api/person/link').send({});
    s.tick(10_000);
    await s.script('post', '/api/person/link').send({});
    expect(s.code()).not.toBe(first);
  });

  it('is in no log, no environment, no agent launch and no file', async () => {
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.join(' '))));
    const s = build();
    const browser = await s.openLink();
    const secrets = [s.code(), browser.header, browser.cookie.split('=')[1]];
    expect((await s.script('post', '/api/projects/shop/messages', browser.headers).send({ text: 'Build it', engine: 'camunda7' })).status).toBe(202);
    await vi.waitFor(() => expect(s.spawned.calls).toHaveLength(1), { timeout: 20_000 });
    await settle();
    spies.forEach((spy) => spy.mockRestore());
    const files = (folder: string): string => fs.readdirSync(folder, { withFileTypes: true }).map((e) => (e.isDirectory() ? files(path.join(folder, e.name)) : fs.readFileSync(path.join(folder, e.name), 'utf-8'))).join('\n');
    const seen = [logged.join('\n'), JSON.stringify(process.env), JSON.stringify(s.spawned.calls), JSON.stringify(env.hub.read('shop')), files(env.root)].join('\n');
    for (const value of secrets) expect(seen).not.toContain(value);
  });
});

describe('the switch that allows runs outside the protected environment', () => {
  const body = { agentId: 'claude', executablePath: process.execPath, allowUnprotectedRuns: true };
  it('cannot be changed by a script or by the coding agent, only by the person\'s page', async () => {
    const s = build();
    expect([(await s.script('put', '/api/settings').send(body)).status, s.saved]).toEqual([401, []]);
    // The agent's own routes ask for no proof, so none of them may reach settings.
    for (const url of ['/api/agent/settings', '/api/agent/runtime/c7/settings']) for (const method of ['put', 'post'] as const) expect((await s.script(method, url).send(body)).status).not.toBe(200);
    expect(s.saved).toEqual([]);
    const browser = await s.openLink();
    expect((await s.script('put', '/api/settings', browser.headers).send(body)).status).toBe(200);
    expect(s.saved).toMatchObject([{ allowUnprotectedRuns: true }]);
  });
});

describe('the coding agent’s own routes', () => {
  it('ask for no proof and do what they did before', async () => {
    const s = build();
    expect((await s.script('post', '/api/agent/runtime/c7/status').send({})).status).toBe(200);
    expect((await s.script('post', '/api/agent/runtime/c7/start').send({ version: '7.24.0' })).status).toBe(200);
    expect(s.started).toEqual(['c7']);
    expect((await s.script('post', '/api/agent/camunda/stop').send({})).status).toBe(409);
    expect((await s.script('post', '/api/agent/hub/add').send({})).status).toBe(400);
  });
});

describe('a file the agent wrote', () => {
  it('is served so that it cannot run as a Studio page', async () => {
    const s = build();
    fs.mkdirSync(path.join(env.cfg.projectsDir, 'shop', 'resources'), { recursive: true });
    fs.writeFileSync(path.join(env.cfg.projectsDir, 'shop', 'resources', 'p.bpmn'), '<html xmlns="http://www.w3.org/1999/xhtml"><script>1</script></html>');
    const res = await s.script('get', '/api/projects/shop/file?path=resources/p.bpmn');
    expect([res.status, res.headers['content-security-policy']]).toEqual([200, "sandbox; default-src 'none'"]);
  });
});

describe('where the link is written', () => {
  it('goes to the terminal Studio writes to', () => {
    const out: string[] = [];
    expect(person.showInWindow('link', { isTTY: true, write: (t) => out.push(t) }, '/no/such/device')).toBe(true);
    expect(out).toEqual(['link']);
  });

  it('goes to the console device, not into collected output, when output is piped; nowhere when there is none', () => {
    env = makeEnv();
    const device = path.join(env.root, 'console');
    fs.writeFileSync(device, '');
    const out: string[] = [];
    const piped = { isTTY: false, write: (t: string) => out.push(t) };
    expect(person.showInWindow('link', piped, device)).toBe(true);
    expect(fs.readFileSync(device, 'utf-8')).toBe('link');
    expect(person.showInWindow('link', piped, path.join(env.root, 'none', 'console'))).toBe(false);
    expect(out).toEqual([]);
  });

  it('points at the web dev server under npm run dev:hmr', () => {
    const cfg = { host: '127.0.0.1', port: 1, webPort: 2 };
    expect(person.pageAddress(cfg, { npm_lifecycle_event: 'dev:server' })).toBe('http://127.0.0.1:2');
    expect(person.pageAddress(cfg, { npm_lifecycle_event: 'start' })).toBe('http://127.0.0.1:1');
  });

  it('every way of starting Studio keeps another program from opening a debugger into it', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf-8')) as { scripts: Record<string, string> };
    for (const name of ['start', 'dev', 'dev:server']) expect(scripts[name]).toMatch(/server\/src\/server\.ts/), expect(scripts[name]).toContain('--disable-sigusr1');
  });
});
