import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { embeddableFrom, LiveService, liveSignature, validateLive } from '../src/live.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
  env?.cleanup();
});

/** A throwaway local server; `handler` decides every answer. Returns its base address. */
async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/** An address nothing listens on: a port that was open a moment ago. */
async function closedAddress(): Promise<string> {
  const address = await serve((_q, r) => r.end());
  const server = servers.pop()!;
  await new Promise((r) => server.close(r));
  return address;
}

describe('validateLive', () => {
  const ok = { baseUrl: 'http://localhost:5173/', screens: [{ name: 'Home', path: '/' }], services: [{ name: 'Health', url: 'http://127.0.0.1:8080/health' }], start: [{ name: 'Backend', cwd: 'backend', command: 'mvn spring-boot:run' }] };

  it('resolves a screen path against the base address', () => {
    const { live, problems } = validateLive({ ...ok, screens: [{ name: 'Ticket form', path: '/tickets/new', description: 'Raise one' }, { name: 'Ticket status', url: 'http://localhost:5173/status' }] });
    expect(problems).toBe(0);
    expect(live?.screens).toEqual([
      { name: 'Ticket form', url: 'http://localhost:5173/tickets/new', description: 'Raise one' },
      { name: 'Ticket status', url: 'http://localhost:5173/status' },
    ]);
  });

  it('accepts the three loopback hosts over http, and nothing else', () => {
    const hosts = ['http://localhost:1/', 'http://127.0.0.1:1/', 'http://[::1]:1/'];
    expect(validateLive({ ...ok, baseUrl: hosts[0], services: hosts.map((url, i) => ({ name: `s${i}`, url })) }).live?.services).toHaveLength(3);
    const bad = ['https://localhost:1/', 'http://example.com/', 'http://localhost.evil.com/', 'http://user:pw@localhost:1/', 'ftp://localhost/', 'javascript:alert(1)', 'http://0.0.0.0:1/', 'not a url'];
    const { live, problems } = validateLive({ ...ok, services: bad.map((url, i) => ({ name: `s${i}`, url })) });
    expect(live?.services).toEqual([]);
    expect(problems).toBe(bad.length);
  });

  it('drops an unsafe base address and the screens that depend on it', () => {
    const { live, problems } = validateLive({ ...ok, baseUrl: 'http://example.com/', screens: [{ name: 'Home', path: '/' }, { name: 'Abs', url: 'http://localhost:9/x' }] });
    expect(live?.baseUrl).toBeNull();
    expect(live?.screens).toEqual([{ name: 'Abs', url: 'http://localhost:9/x' }]);
    expect(problems).toBe(2);
  });

  it('refuses paths that could leave the base address', () => {
    const paths = ['//evil.com/x', '/a/../b', '/..', 'tickets', 'http://evil.com/', '\\\\evil', '/a\nb', '/%2e%2e/x', ''];
    const { live, problems } = validateLive({ ...ok, screens: paths.map((p, i) => ({ name: `p${i}`, path: p })) });
    expect(live?.screens).toEqual([]);
    expect(problems).toBe(paths.length);
  });

  it('drops entries that are not shaped right, and counts them', () => {
    const { live, problems } = validateLive({ ...ok, screens: [{ name: '', path: '/' }, { path: '/x' }, { name: 'Both', path: '/a', url: 'http://localhost:1/' }, 'text', null, { name: 'Fine', path: '/fine' }], start: [{ name: 'Up', cwd: '../outside', command: 'x' }, { name: 'Abs', cwd: 'C:/x', command: 'x' }, { name: 'Multi', cwd: 'a', command: 'x\ny' }, { name: 'Good', cwd: 'a/b', command: 'npm run dev' }] });
    expect(live?.screens.map((s) => s.name)).toEqual(['Fine']);
    expect(live?.start).toEqual([{ name: 'Good', cwd: 'a/b', command: 'npm run dev' }]);
    expect(problems).toBe(5 + 3);
  });

  it('caps each list at 50 entries and every string at a fixed length', () => {
    const screens = Array.from({ length: 60 }, (_, i) => ({ name: `Screen ${i}`, path: `/s${i}` }));
    const { live, problems } = validateLive({ ...ok, screens });
    expect(live?.screens).toHaveLength(50);
    expect(problems).toBe(10);
    const long = validateLive({ ...ok, screens: [{ name: 'x'.repeat(81), path: '/a' }, { name: 'ok', path: '/a', description: 'd'.repeat(201) }, { name: 'ok2', path: `/${'a'.repeat(400)}` }] });
    expect(long.live?.screens).toEqual([]);
    expect(long.problems).toBe(3);
  });

  it('is not usable when the file is not an object', () => {
    for (const value of [null, 'x', 4, []]) expect(validateLive(value).live).toBeNull();
  });

  it('keeps updatedAt only when it is a date', () => {
    expect(validateLive({ ...ok, updatedAt: '2026-05-01T10:00:00.000Z' }).live?.updatedAt).toBe('2026-05-01T10:00:00.000Z');
    expect(validateLive({ ...ok, updatedAt: 'yesterday' }).live?.updatedAt).toBeNull();
  });
});

describe('liveSignature', () => {
  it('changes with the set of addresses, not with their order or the time', () => {
    const a = validateLive({ baseUrl: 'http://localhost:1/', updatedAt: '2026-01-01T00:00:00Z', screens: [{ name: 'A', path: '/a' }, { name: 'B', path: '/b' }] }).live!;
    const b = validateLive({ baseUrl: 'http://localhost:1/', updatedAt: '2026-02-02T00:00:00Z', screens: [{ name: 'B', path: '/b' }, { name: 'A', path: '/a' }] }).live!;
    const c = validateLive({ baseUrl: 'http://localhost:1/', screens: [{ name: 'A', path: '/a' }] }).live!;
    expect(liveSignature(a)).toBe(liveSignature(b));
    expect(liveSignature(a)).not.toBe(liveSignature(c));
  });
});

function build() {
  env = makeEnv();
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const live = new LiveService(env.store, { timeoutMs: 300, cacheMs: 3000 });
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, live });
  const HOST = '127.0.0.1:4100';
  const get = (url: string, host = HOST) => request(app).get(url).set('Host', host);
  env.store.create('shop', 'Shop');
  const writeLive = (body: unknown) => {
    const dir = path.join(env.cfg.projectsDir, 'shop', '.agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'live-urls.json'), typeof body === 'string' ? body : JSON.stringify(body));
  };
  const messages = () => env.hub.read('shop').flatMap((i) => (i.event.type === 'message' ? [i.event] : []));
  return { get, writeLive, messages, live };
}

describe('GET /api/projects/:slug/live', () => {
  it('says nothing is available when the pipeline has not written the file', async () => {
    const { get } = build();
    const res = await get('/api/projects/shop/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, problems: 0 });
  });

  it('404s for an unknown project', async () => {
    const { get } = build();
    expect((await get('/api/projects/nope/live')).status).toBe(404);
  });

  it('reports each address as up or down by asking it, and forwards no content', async () => {
    const { get, writeLive } = build();
    const up = await serve((_q, r) => r.end('SECRET BODY'));
    const down = await closedAddress();
    writeLive({ updatedAt: '2026-05-01T10:00:00.000Z', baseUrl: up, screens: [{ name: 'Up', path: '/a' }, { name: 'Down', url: new URL('/b', down).href }], services: [{ name: 'Health', url: new URL('/h', up).href }], start: [{ name: 'Web', cwd: 'web', command: 'npm run dev' }] });
    const res = await get('/api/projects/shop/live');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      available: true, updatedAt: '2026-05-01T10:00:00.000Z', baseUrl: up, baseStatus: 'up', problems: 0,
      screens: [{ name: 'Up', url: new URL('/a', up).href, status: 'up' }, { name: 'Down', url: new URL('/b', down).href, status: 'down' }],
      services: [{ name: 'Health', status: 'up' }],
      start: [{ name: 'Web', cwd: 'web', command: 'npm run dev' }],
    });
    expect(typeof res.body.checkedAt).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain('SECRET');
  });

  it('counts a server error as down, a missing page and a redirect as up, and never follows a redirect', async () => {
    const { get, writeLive } = build();
    let followed = false;
    const other = await serve((_q, r) => { followed = true; r.end(); });
    const base = await serve((q, r) => {
      if (q.url === '/err') return void r.writeHead(503).end();
      if (q.url === '/missing') return void r.writeHead(404).end();
      if (q.url === '/go') return void r.writeHead(302, { Location: other }).end();
      r.end();
    });
    writeLive({ baseUrl: base, screens: [{ name: 'Err', path: '/err' }, { name: 'Missing', path: '/missing' }, { name: 'Go', path: '/go' }] });
    const res = await get('/api/projects/shop/live');
    expect(res.body.screens.map((s: { status: string }) => s.status)).toEqual(['down', 'up', 'up']);
    expect(followed).toBe(false);
  });

  it('treats an address that does not answer in time as down', async () => {
    const { get, writeLive } = build();
    const slow = await serve(() => undefined);
    writeLive({ baseUrl: slow, screens: [{ name: 'Slow', path: '/' }] });
    const res = await get('/api/projects/shop/live');
    expect(res.body.screens[0].status).toBe('down');
  });

  it('never asks an address outside this machine, even when the file names one', async () => {
    const { get, writeLive } = build();
    const base = await serve((_q, r) => r.end());
    writeLive({ baseUrl: base, screens: [{ name: 'Ok', path: '/' }], services: [{ name: 'Outside', url: 'http://example.com/' }] });
    const res = await get('/api/projects/shop/live');
    expect(res.body.services).toEqual([]);
    expect(res.body.problems).toBe(1);
  });

  it('asks at most eight addresses at a time', async () => {
    const { get, writeLive } = build();
    let open = 0;
    let peak = 0;
    const base = await serve((_q, r) => {
      open++;
      peak = Math.max(peak, open);
      setTimeout(() => { open--; r.end(); }, 40);
    });
    writeLive({ baseUrl: base, screens: Array.from({ length: 30 }, (_, i) => ({ name: `S${i}`, path: `/s${i}` })) });
    const res = await get('/api/projects/shop/live');
    expect(res.body.screens).toHaveLength(30);
    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeGreaterThan(1);
  });

  it('answers from a three second cache so a busy page does not hammer the application', async () => {
    const { get, writeLive } = build();
    let hits = 0;
    const base = await serve((_q, r) => { hits++; r.end(); });
    writeLive({ baseUrl: base, screens: [{ name: 'Home', path: '/' }] });
    await get('/api/projects/shop/live');
    await get('/api/projects/shop/live');
    expect(hits).toBe(2); // the base address and the screen, once each
  });

  it('refuses a file over 64 KB and one that is not JSON, without crashing', async () => {
    const { get, writeLive } = build();
    writeLive('{ not json');
    expect((await get('/api/projects/shop/live')).body).toEqual({ available: false, problems: 1 });
    writeLive(JSON.stringify({ baseUrl: 'http://localhost:1/', pad: 'x'.repeat(70 * 1024) }));
    expect((await get('/api/projects/shop/live')).body).toEqual({ available: false, problems: 1 });
  });
});

describe('the status message when the addresses appear or change', () => {
  const file = (base: string, screens: { name: string; path: string }[]) => ({ baseUrl: base, screens });

  it('posts once when the file first appears, from the validated file only, and not again on each poll', async () => {
    const { get, writeLive, messages } = build();
    const base = await serve((_q, r) => r.end());
    writeLive({ ...file(base, [{ name: 'Ticket form', path: '/new' }, { name: 'Ticket status', path: '/status' }]), screens: [{ name: 'Ticket form', path: '/new' }, { name: 'Ticket status', path: '/status' }, { name: 'Bad', path: '//evil.com' }] });
    await get('/api/projects/shop/live');
    await get('/api/projects/shop/live');
    await get('/api/projects/shop');
    const said = messages().filter((m) => m.role === 'status');
    expect(said).toHaveLength(1);
    expect(said[0].text).toBe(`The application is running. Base address: ${base}. Screens: Ticket form at ${new URL('/new', base).href}; Ticket status at ${new URL('/status', base).href}.`);
    expect(said[0].text).not.toContain('evil');
  });

  it('posts again when the set of addresses changes', async () => {
    const { get, writeLive, messages } = build();
    const base = await serve((_q, r) => r.end());
    writeLive(file(base, [{ name: 'A', path: '/a' }]));
    await get('/api/projects/shop/live');
    writeLive(file(base, [{ name: 'A', path: '/a' }, { name: 'B', path: '/b' }]));
    await get('/api/projects/shop');
    expect(messages().filter((m) => m.role === 'status')).toHaveLength(2);
  });

  it('does not repeat after Studio restarts, because the last set is kept with the project', async () => {
    const { get, writeLive, messages } = build();
    const base = await serve((_q, r) => r.end());
    writeLive(file(base, [{ name: 'A', path: '/a' }]));
    await get('/api/projects/shop/live');
    expect(env.store.get('shop').liveSignature).toEqual(expect.any(String));
    const restarted = build2(env);
    await restarted.get('/api/projects/shop/live');
    expect(messages().filter((m) => m.role === 'status')).toHaveLength(1);
  });

  it('says nothing when the file has no usable address', async () => {
    const { get, writeLive, messages } = build();
    writeLive({ baseUrl: 'http://example.com/', screens: [{ name: 'A', path: '/a' }] });
    await get('/api/projects/shop/live');
    expect(messages()).toHaveLength(0);
  });
});

/** A second app over the same folders: Studio started again, with nothing in memory. */
function build2(existing: TestEnv) {
  const runner = new Runner(existing.cfg, existing.store, existing.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const live = new LiveService(existing.store, { timeoutMs: 300, cacheMs: 0 });
  const app = createApp({ cfg: existing.cfg, store: existing.store, hub: existing.hub, runner, readSettings: claudeSettings, live });
  return { get: (url: string) => request(app).get(url).set('Host', '127.0.0.1:4100') };
}

describe('embeddableFrom', () => {
  const studio = 'http://127.0.0.1:4100';
  it('is true when no header forbids framing', () => {
    expect(embeddableFrom({}, studio)).toBe(true);
    expect(embeddableFrom({ 'x-frame-options': 'ALLOW-FROM http://x' }, studio)).toBe(true);
    expect(embeddableFrom({ 'content-security-policy': "default-src 'self'; script-src 'self'" }, studio)).toBe(true);
  });

  it('is false for X-Frame-Options DENY or SAMEORIGIN, in any case and in a list', () => {
    for (const value of ['DENY', 'deny', ' SameOrigin ', 'SAMEORIGIN', 'DENY, SAMEORIGIN']) expect(embeddableFrom({ 'x-frame-options': value }, studio)).toBe(false);
    expect(embeddableFrom({ 'x-frame-options': ['DENY'] }, studio)).toBe(false);
  });

  it('follows frame-ancestors: none and self refuse, a star or Studio origin allows', () => {
    const csp = (value: string) => embeddableFrom({ 'content-security-policy': value }, studio);
    expect(csp("frame-ancestors 'none'")).toBe(false);
    expect(csp("default-src 'self'; frame-ancestors 'self'")).toBe(false);
    expect(csp('frame-ancestors https://example.com')).toBe(false);
    expect(csp('frame-ancestors http://localhost:4100')).toBe(false);
    expect(csp('frame-ancestors *')).toBe(true);
    expect(csp('frame-ancestors http://127.0.0.1:4100')).toBe(true);
    expect(csp('frame-ancestors http://127.0.0.1:*')).toBe(true);
    expect(csp('frame-ancestors 127.0.0.1:4100')).toBe(true);
    expect(csp('frame-ancestors http:')).toBe(true);
  });

  it('needs every policy to allow it, and a refusing X-Frame-Options wins over an allowing policy', () => {
    expect(embeddableFrom({ 'content-security-policy': "frame-ancestors *, frame-ancestors 'none'" }, studio)).toBe(false);
    expect(embeddableFrom({ 'content-security-policy': ['frame-ancestors *', "frame-ancestors 'self'"] }, studio)).toBe(false);
    expect(embeddableFrom({ 'x-frame-options': 'DENY', 'content-security-policy': 'frame-ancestors *' }, studio)).toBe(false);
  });

  it('only a star allows when the origin Studio is opened from is not known', () => {
    expect(embeddableFrom({ 'content-security-policy': 'frame-ancestors http://127.0.0.1:4100' }, undefined)).toBe(false);
    expect(embeddableFrom({ 'content-security-policy': 'frame-ancestors *' }, undefined)).toBe(true);
  });
});

describe('GET /api/projects/:slug/live: embeddable', () => {
  it('reports it per address from the answer headers, and leaves it out when the address is down', async () => {
    const { get, writeLive } = build();
    const open = await serve((_q, r) => r.end());
    const denied = await serve((_q, r) => r.writeHead(200, { 'X-Frame-Options': 'DENY' }).end());
    const down = await closedAddress();
    writeLive({ baseUrl: open, screens: [{ name: 'Open', path: '/' }, { name: 'Denied', url: denied }, { name: 'Down', url: down }] });
    const res = await get('/api/projects/shop/live');
    expect(res.body.screens.map((s: { status: string; embeddable?: boolean }) => [s.status, s.embeddable])).toEqual([['up', true], ['up', false], ['down', undefined]]);
    expect(res.body.inferred).toBe(false);
    expect(res.body.patterns).toEqual([]);
  });

  it('says an IPv6 loopback address cannot be framed, because Studio policy cannot name it', async () => {
    const { get, writeLive } = build();
    const server = http.createServer((_q, r) => r.end());
    servers.push(server);
    const listening = await new Promise<boolean>((r) => { server.once('error', () => r(false)); server.listen(0, '::1', () => r(true)); });
    if (!listening) return; // this computer has no IPv6 loopback
    const url = `http://[::1]:${(server.address() as AddressInfo).port}/`;
    writeLive({ baseUrl: url, screens: [{ name: 'Home', path: '/' }] });
    const res = await get('/api/projects/shop/live');
    expect(res.body.screens[0]).toMatchObject({ status: 'up', embeddable: false });
  });

  it('judges frame-ancestors against the address Studio is opened from', async () => {
    const { get, writeLive } = build();
    const base = await serve((_q, r) => r.writeHead(200, { 'Content-Security-Policy': 'frame-ancestors http://127.0.0.1:4100' }).end());
    writeLive({ baseUrl: base, screens: [{ name: 'Home', path: '/' }] });
    expect((await get('/api/projects/shop/live')).body.screens[0].embeddable).toBe(true);
    expect((await get('/api/projects/shop/live', 'localhost:4100')).body.screens[0].embeddable).toBe(false);
  });
});

describe('GET /api/projects/:slug/live: worked out from the code', () => {
  /** A generated vite frontend whose expected address is the one the throwaway server answers on. */
  async function frontend(onRequest: http.RequestListener = (_q, r) => r.end('ok')) {
    const base = await serve(onRequest);
    const port = new URL(base).port;
    const dir = path.join(env.cfg.projectsDir, 'shop', 'frontend');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop-ui', scripts: { dev: 'vite' }, devDependencies: { vite: '5' } }));
    fs.writeFileSync(path.join(dir, 'vite.config.ts'), `export default { server: { port: ${port} } };`);
    fs.writeFileSync(path.join(dir, 'src', 'App.tsx'), `import { Route } from 'react-router-dom'; <Route path="/" /><Route path="/orders" /><Route path="/orders/:id" />`);
    return port;
  }

  it('marks the result inferred, checks each expected address, and lists the pattern that needs an id', async () => {
    const { get } = build();
    const port = await frontend();
    const res = await get('/api/projects/shop/live');
    expect(res.body).toMatchObject({
      available: true, inferred: true, baseUrl: `http://localhost:${port}/`, baseStatus: 'up', problems: 0,
      screens: [{ name: 'Home', url: `http://localhost:${port}/`, status: 'up', embeddable: true }, { name: 'Orders', url: `http://localhost:${port}/orders`, status: 'up' }],
      patterns: [{ name: 'Orders', route: '/orders/:id' }],
      start: [{ name: 'Frontend', cwd: 'frontend', command: 'npm run dev' }],
    });
  });

  it('shows the expected addresses as not running when nothing answers', async () => {
    const { get } = build();
    await frontend();
    for (const s of servers.splice(0)) await new Promise((r) => { s.closeAllConnections(); s.close(r); });
    const res = await get('/api/projects/shop/live');
    expect(res.body.inferred).toBe(true);
    expect(res.body.baseStatus).toBe('down');
    expect(res.body.screens.every((s: { status: string }) => s.status === 'down')).toBe(true);
  });

  it('lets a valid address file win over the code', async () => {
    const { get, writeLive } = build();
    await frontend();
    const other = await serve((_q, r) => r.end());
    writeLive({ baseUrl: other, screens: [{ name: 'Filed', path: '/f' }] });
    const res = await get('/api/projects/shop/live');
    expect(res.body.inferred).toBe(false);
    expect(res.body.screens.map((s: { name: string }) => s.name)).toEqual(['Filed']);
  });

  it('does not fall back to the code when the file exists but could not be used', async () => {
    const { get, writeLive } = build();
    await frontend();
    writeLive('{ not json');
    expect((await get('/api/projects/shop/live')).body).toEqual({ available: false, problems: 1 });
  });

  it('says nothing in the conversation about an expected address', async () => {
    const { get, messages } = build();
    await frontend();
    await get('/api/projects/shop/live');
    await get('/api/projects/shop');
    expect(messages().filter((m) => m.role === 'status')).toHaveLength(0);
  });
});
