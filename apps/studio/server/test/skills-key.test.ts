// The desktop skills key release route, through the real HTTP stack: a real sign-in service against a fake identity provider, and a fake vault (no network).
// The key here is made up at test time.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_FRAGMENT_KEY, SESSION_HEADER } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import type { Vault, VaultOutcome, VaultPerson } from '../src/openbao/central-vault.js';
import { Runner } from '../src/runner.js';
import { AUDIT_FILE, CURRENT_FIELD, DESKTOP_TOKEN_ENV, PREVIOUS_FIELD, DESKTOP_TOKEN_HEADER, MESSAGES, RateWindow, SKILLS_KEY_SECRET, pickKey, sameToken, skillsKeyAudit } from '../src/skills-key.js';
import { FakeIdp, testOidcAuth } from './auth-fakes.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

const KEY = crypto.randomBytes(32).toString('base64');
const NEW_KEY = crypto.randomBytes(32).toString('base64');
const DESKTOP = crypto.randomBytes(32).toString('base64url');
let env: TestEnv | undefined;
afterEach(() => { env?.cleanup(); env = undefined; vi.restoreAllMocks(); });

type Reader = (person: VaultPerson, name: string) => Promise<VaultOutcome<{ values: Map<string, string>; version: number }>>;
const goodValues = () => new Map([[CURRENT_FIELD, '2'], ['key-1', KEY], ['key-2', NEW_KEY]]);
const good: Reader = async () => ({ ok: true, value: { values: goodValues(), version: 4 } });

function fakeVault(read: Reader, seen: VaultPerson[] = []): Vault {
  return { mode: 'central', read: async (p: VaultPerson, n: string) => { seen.push(p); expect(n).toBe(SKILLS_KEY_SECRET); return read(p, n); } } as unknown as Vault;
}

async function build(read: Reader, opts: { vault?: Vault; desktopToken?: string | null} = {}) {
  env = makeEnv();
  const idp = new FakeIdp();
  const { auth } = testOidcAuth(idp);
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const seen: VaultPerson[] = [];
  const studioEnv: NodeJS.ProcessEnv = { STUDIO_SETTINGS_FILE: process.env.STUDIO_SETTINGS_FILE, ...(opts.desktopToken === null ? {} : { [DESKTOP_TOKEN_ENV]: opts.desktopToken ?? DESKTOP }) };
  const folder = path.dirname(process.env.STUDIO_SETTINGS_FILE as string);
  fs.rmSync(path.join(folder, AUDIT_FILE), { force: true });
  const secrets = { vault: opts.vault ?? fakeVault(read, seen), people: { storeFor: () => undefined } as never };
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: studioEnv, auth, detectInstalls: () => [], checkDocuments: checkNothing, secrets });
  const call = (opts2: { session?: string; token?: string | null; body?: unknown } = {}) => {
    const r = request(app).post('/api/desktop/skills-key').set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
    if (opts2.session) r.set(SESSION_HEADER, opts2.session);
    if (opts2.token !== null) r.set(DESKTOP_TOKEN_HEADER, opts2.token ?? DESKTOP);
    return r.send((opts2.body ?? {}) as object);
  };
  const signIn = async (extra: Record<string, unknown>) => {
    const start = await request(app).get('/api/auth/login').set('Host', TEST_HOST);
    const back = idp.authorize(start.headers.location as string, extra);
    const done = await request(app).get(back).set('Host', TEST_HOST);
    const code = new RegExp(`#${CLAIM_FRAGMENT_KEY}=([\\w-]+)$`).exec(String(done.headers.location))?.[1] as string;
    return (await request(app).post('/api/auth/session').set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).send({ code })).body.session as string;
  };
  const dev = () => signIn({ sub: 'sub-dev', preferred_username: 'dave', [idp.roleClaim]: [idp.developerRole] });
  const admin = () => signIn({ sub: 'sub-admin', preferred_username: 'alice', [idp.roleClaim]: [idp.adminRole] });
  return { call, dev, admin, seen, folder, studioEnv };
}

const auditLines = (folder: string): Record<string, unknown>[] => {
  const file = path.join(folder, AUDIT_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

describe('POST /api/desktop/skills-key', () => {
  it('releases the current key once to a signed-in developer who shows the desktop token, with no-store headers and an audit line without the key', async () => {
    const b = await build(good);
    const res = await b.call({ session: await b.dev() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ keyId: '2', algorithm: 'AES-256-GCM', encoding: 'base64', key: NEW_KEY });
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers.pragma).toBe('no-cache');
    expect(b.seen).toEqual([{ id: 'sub-dev', role: 'developer' }]);
    const lines = auditLines(b.folder);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'skills-key', outcome: 'released', actor: 'dave', role: 'developer', keyId: '2' });
    expect(JSON.stringify(lines)).not.toContain(NEW_KEY);
  });

  it('refuses an older key id that the secret does not name as the previous one, with 403 and an audit line', async () => {
    const b = await build(good);
    const res = await b.call({ session: await b.admin(), body: { keyId: '1' } });
    expect(res.status).toBe(403);
    expect(res.body.key).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    expect(auditLines(b.folder)[0]).toMatchObject({ outcome: 'refused-key-id', keyId: '1' });
    expect(b.seen[0].role).toBe('admin');
  });

  it('releases the id the secret names as current when asked for it, and the one named previous during a rotation window', async () => {
    const b = await build(async () => ({ ok: true, value: { values: new Map([...goodValues(), [PREVIOUS_FIELD, '1']]), version: 5 } }));
    const session = await b.admin();
    expect((await b.call({ session, body: { keyId: '2' } })).body).toMatchObject({ keyId: '2', key: NEW_KEY });
    expect((await b.call({ session, body: { keyId: '1' } })).body).toMatchObject({ keyId: '1', key: KEY });
  });

  it('answers 401 with no session, and never reads the vault', async () => {
    const b = await build(good);
    const res = await b.call({});
    expect(res.status).toBe(401);
    expect(b.seen).toHaveLength(0);
    expect(JSON.stringify(res.body)).not.toContain(NEW_KEY);
  });

  it('answers 403 when the vault refuses the person\'s role', async () => {
    const b = await build(async () => ({ ok: false, state: 'refused', message: 'The shared vault did not accept this for your role.' }));
    const res = await b.call({ session: await b.dev() });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe(MESSAGES.noRole);
    expect(auditLines(b.folder)[0]).toMatchObject({ outcome: 'refused-role', role: 'developer' });
  });

  it('answers a clean 503 when the vault is unreachable, locked or throws, with no key and no vault text', async () => {
    for (const read of [
      (async () => ({ ok: false, state: 'unreachable', message: 'The shared vault cannot be reached. Check your network connection and try again.' })) as Reader,
      (async () => ({ ok: false, state: 'locked', message: 'The shared vault is sealed. Ask the person who unseals it.' })) as Reader,
      (async () => { throw new Error(`boom ${NEW_KEY}`); }) as Reader,
    ]) {
      const b = await build(read);
      const res = await b.call({ session: await b.dev() });
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain(NEW_KEY);
      expect(auditLines(b.folder)[0]).toMatchObject({ outcome: 'vault-unavailable' });
      env?.cleanup();
    }
  });

  it('answers 503 when nothing is provisioned, when the stored key is not 32 bytes, or when this computer has no shared vault', async () => {
    const empty = await build(async () => ({ ok: true, value: { values: new Map(), version: 0 } }));
    const r1 = await empty.call({ session: await empty.dev() });
    expect(r1.status).toBe(503);
    expect(r1.body.error).toBe(MESSAGES.notProvisioned);
    env?.cleanup();
    const short = await build(async () => ({ ok: true, value: { values: new Map([[CURRENT_FIELD, '1'], ['key-1', Buffer.alloc(16).toString('base64')]]), version: 1 } }));
    expect((await short.call({ session: await short.dev() })).body.error).toBe(MESSAGES.badKey);
    env?.cleanup();
    const local = await build(good, { vault: { mode: 'local' } as unknown as Vault });
    const r3 = await local.call({ session: await local.dev() });
    expect(r3.status).toBe(503);
    expect(r3.body.error).toBe(MESSAGES.noVault);
  });

  it('refuses a missing or wrong desktop token with 403, even with a valid session, and never reads the vault', async () => {
    const b = await build(good);
    const session = await b.dev();
    for (const token of [null, 'x', DESKTOP.slice(0, -1) + (DESKTOP.endsWith('A') ? 'B' : 'A'), '']) {
      const res = await b.call({ session, token });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe(MESSAGES.notDesktop);
    }
    expect(b.seen).toHaveLength(0);
    expect(auditLines(b.folder).every((l) => l.outcome === 'refused-desktop')).toBe(true);
  });

  it('is unavailable when the app set no (or a too short) desktop token, and removes the token from the environment it read', async () => {
    const none = await build(good, { desktopToken: null });
    expect((await none.call({ session: await none.dev() })).status).toBe(403);
    env?.cleanup();
    const short = await build(good, { desktopToken: 'short' });
    expect((await short.call({ session: await short.dev(), token: 'short' })).status).toBe(403);
    env?.cleanup();
    const ok = await build(good);
    expect(ok.studioEnv[DESKTOP_TOKEN_ENV]).toBeUndefined();
  });

  it('refuses a body with unknown fields or a bad key id', async () => {
    const b = await build(good);
    const session = await b.dev();
    expect((await b.call({ session, body: { keyId: '../x' } })).status).toBe(400);
    expect((await b.call({ session, body: { other: 1 } })).status).toBe(400);
  });

  it('limits the calls for one session to five a minute', async () => {
    const b = await build(good);
    const session = await b.dev();
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await b.call({ session })).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  it('never writes the key to a log or to Studio\'s folder, beyond the one answer', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const b = await build(good);
    const res = await b.call({ session: await b.dev() });
    expect(res.status).toBe(200);
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain(NEW_KEY);
    const scan = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? scan(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    for (const file of scan(b.folder)) {
      const bytes = fs.readFileSync(file);
      expect(bytes.includes(NEW_KEY), file).toBe(false);
      expect(bytes.includes(Buffer.from(NEW_KEY, 'base64')), file).toBe(false);
    }
  });
});

describe('helpers', () => {
  it('sameToken compares in constant time over digests and refuses non-text', () => {
    expect(sameToken('abc', 'abc')).toBe(true);
    expect(sameToken('abc', 'abd')).toBe(false);
    expect(sameToken('abc', 'abcd')).toBe(false);
    expect(sameToken('abc', undefined)).toBe(false);
    expect(sameToken('abc', ['abc'])).toBe(false);
  });
  it('pickKey needs exactly 32 canonical base64 bytes', () => {
    expect(pickKey(goodValues(), null)).toEqual({ keyId: '2', key: NEW_KEY });
    expect(pickKey(goodValues(), '9')).toBe('refused');
    expect(pickKey(goodValues(), '1')).toBe('refused');
    expect(pickKey(goodValues(), '2')).toEqual({ keyId: '2', key: NEW_KEY });
    expect(pickKey(new Map([[CURRENT_FIELD, '1'], ['key-1', 'not base64!']]), null)).toBe('bad');
    expect(pickKey(new Map(), null)).toBe('missing');
  });
  it('RateWindow forgets calls after the window', () => {
    let t = 0;
    const w = new RateWindow(2, 1000, () => t);
    expect([w.allow('a'), w.allow('a'), w.allow('a')]).toEqual([true, true, false]);
    t = 1500;
    expect(w.allow('a')).toBe(true);
  });
  it('the audit file is append-only JSON lines', () => {
    const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? '.', 'skills-audit-'));
    skillsKeyAudit(dir)({ at: 'now', event: 'skills-key', outcome: 'released', actor: 'a', role: 'admin', keyId: '1' });
    expect(auditLines(dir)).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
