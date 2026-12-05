// The shared vault client against a fake vault over real HTTPS, with certificate authorities made at test time by the openssl program.
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CentralConfigError } from '../src/openbao/central-config.js';
import { CENTRAL_TEXT, CentralVault, createVault, type VaultPerson } from '../src/openbao/central-vault.js';
import { isAllowedUrl, type Transport } from '../src/openbao/central-transport.js';
import { SecretStore } from '../src/openbao/store.js';
import { centralConfig, hasOpenssl, makePki, startFakeVault, startWitness, type Pki } from './vault-central-helpers.js';

const openssl = hasOpenssl();
if (!openssl) console.warn('vault-central tests skipped: the openssl program is not on this computer (install it to run them).');
const suite = openssl ? describe : describe.skip;

const ADMIN: VaultPerson = { id: 'ada', role: 'admin' };
const DEV: VaultPerson = { id: 'dev', role: 'developer' };
const ADMIN_JWT = 'jwt-admin-SECRETSECRET1';
const DEV_JWT = 'jwt-dev-SECRETSECRET2';
const provider = async (id: string): Promise<string | null> => (id === 'ada' ? ADMIN_JWT : id === 'dev' ? DEV_JWT : null);

let pki: Pki;
const stops: (() => Promise<void>)[] = [];
beforeAll(() => { if (openssl) pki = makePki(); });
afterAll(() => pki?.cleanup());
afterEach(async () => {
  while (stops.length) await stops.pop()!();
  vi.restoreAllMocks();
});

async function fake(certs: { key: string; cert: string } = pki.good, leaseSeconds?: number) {
  const f = await startFakeVault({ ...certs, ...(leaseSeconds ? { leaseSeconds } : {}) });
  stops.push(f.stop);
  return f;
}
const vaultFor = (address: string, over: Parameters<typeof centralConfig>[2] = {}, deps: { now?: () => number; transport?: Transport } = {}) =>
  new CentralVault(centralConfig(address, pki.caFile, over), { tokenProvider: provider, ...deps });

suite('central vault: login and roles', () => {
  it('signs in as admin and as developer with the mapped vault role, and reads', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    const a = await v.read(ADMIN, 'shared');
    const d = await v.read(DEV, 'shared');
    expect(a).toMatchObject({ ok: true });
    expect(d).toMatchObject({ ok: true });
    if (a.ok) expect(a.value.values.get('SHARED_API_KEY')).toBe('seed-value');
    const logins = f.seen.filter((s) => s.url === '/v1/auth/jwt/login').map((s) => (s.body as { role: string }).role);
    expect(logins).toEqual(['vr-admin', 'vr-dev']);
  });

  it('a token for one role is refused for the other', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    const out = await v.read({ id: 'dev', role: 'admin' }, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'refused' });
  });

  it('the admin writes with check-and-set; the developer write is refused (403) and says why', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    expect(await v.update(ADMIN, 'shared', { NEW_ONE: 'v1' })).toMatchObject({ ok: true });
    const read = await v.read(DEV, 'shared');
    expect(read.ok && read.value.values.get('NEW_ONE')).toBe('v1');
    expect(read.ok && read.value.values.get('SHARED_API_KEY')).toBe('seed-value');
    const denied = await v.update(DEV, 'shared', { NEW_ONE: 'hacked' });
    expect(denied).toEqual({ ok: false, state: 'refused', message: 'Only an administrator can change this.' });
    const again = await v.read(ADMIN, 'shared');
    expect(again.ok && again.value.values.get('NEW_ONE')).toBe('v1');
    expect(await v.remove(DEV, 'shared')).toMatchObject({ ok: false, state: 'refused' });
    expect(await v.remove(ADMIN, 'shared')).toMatchObject({ ok: true });
  });

  it('lists names without folders', async () => {
    const f = await fake();
    const out = await vaultFor(f.address).list(DEV);
    expect(out).toEqual({ ok: true, value: ['shared'] });
  });

  it('refuses a secret name that could reach another path', async () => {
    const f = await fake();
    const out = await vaultFor(f.address).read(ADMIN, '../sys/seal');
    expect(out).toMatchObject({ ok: false, state: 'refused' });
    expect(f.seen.some((s) => s.url.includes('..'))).toBe(false);
  });

  it('the admin signs an approval, the developer verifies it and cannot sign', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    const signed = await v.sign(ADMIN, 'approve deploy shop v3');
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.value).toEqual({ signature: expect.stringMatching(/^vault:v1:/), keyVersion: 1 });
    expect(await v.verify(DEV, 'approve deploy shop v3', signed.value.signature)).toEqual({ ok: true, value: { valid: true } });
    expect(await v.verify(DEV, 'approve deploy shop v4', signed.value.signature)).toEqual({ ok: true, value: { valid: false } });
    expect(await v.verify(DEV, 'x', 'not-a-signature')).toEqual({ ok: true, value: { valid: false } });
    expect(await v.sign(DEV, 'approve deploy shop v3')).toEqual({ ok: false, state: 'refused', message: 'Only an administrator can sign this.' });
  });
});

suite('central vault: lease and 403 handling', () => {
  it('logs in again once the lease is nearly over, and not before', async () => {
    const f = await fake(pki.good, 100);
    let clock = 1_000_000;
    const v = vaultFor(f.address, {}, { now: () => clock });
    await v.read(ADMIN, 'shared');
    await v.read(ADMIN, 'shared');
    expect(f.logins()).toBe(1);
    clock += 60_000;
    await v.read(ADMIN, 'shared');
    expect(f.logins()).toBe(2);
  });

  it('a token the vault no longer accepts: one new login, one retry, then it works', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    await v.read(ADMIN, 'shared');
    f.revoked.add('vt.admin.1');
    expect(await v.read(ADMIN, 'shared')).toMatchObject({ ok: true });
    expect(f.logins()).toBe(2);
  });

  it('a second 403 fails: exactly one extra login, then the refusal', async () => {
    const f = await fake();
    f.state.denyData = true;
    const v = vaultFor(f.address);
    const out = await v.read(ADMIN, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'refused' });
    expect(f.logins()).toBe(2);
    expect(f.seen.filter((s) => s.url.startsWith('/v1/orkest-ai/data/')).length).toBe(2);
  });

  it('the cache is keyed by a hash, bounded, and forget() drops it and ends the vault token', async () => {
    const f = await fake();
    const v = vaultFor(f.address, { maxCachedLogins: 1 });
    await v.read(ADMIN, 'shared');
    await v.read(DEV, 'shared');
    const keys = v.cacheKeysForTest();
    expect(keys).toHaveLength(1);
    for (const k of keys) { expect(k).toMatch(/^[0-9a-f]{64}$/); expect(k).not.toContain('SECRET'); expect(k).not.toContain('dev'); }
    await v.forget('dev');
    expect(v.cacheKeysForTest()).toEqual([]);
    expect(f.revoked.has('vt.developer.2')).toBe(true);
    await v.read(DEV, 'shared');
    expect(f.logins()).toBe(3);
  });

  it('a person who is not signed in gets "not signed in" and nothing is sent', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    const out = await v.read({ id: 'stranger', role: 'admin' }, 'shared');
    expect(out).toEqual({ ok: false, state: 'no-token', message: CENTRAL_TEXT['no-token'] });
    expect(await v.read({ id: 'ada', role: 'root' as never }, 'shared')).toMatchObject({ ok: false, state: 'no-token' });
    expect(f.seen).toEqual([]);
  });

  it('signing out between two calls ends the use of the cached login', async () => {
    const f = await fake();
    let signedIn = true;
    const v = new CentralVault(centralConfig(f.address, pki.caFile), { tokenProvider: async () => (signedIn ? ADMIN_JWT : null) });
    expect(await v.read(ADMIN, 'shared')).toMatchObject({ ok: true });
    signedIn = false;
    expect(await v.read(ADMIN, 'shared')).toMatchObject({ ok: false, state: 'no-token' });
    expect(v.cacheKeysForTest()).toEqual([]);
  });
});

suite('central vault: transport rules', () => {
  it('refuses http, another host, another port, credentials in the address', () => {
    const origin = 'https://127.0.0.1:9765';
    expect(isAllowedUrl(origin, 'https://127.0.0.1:9765/v1/sys/seal-status')).toBe(true);
    expect(isAllowedUrl(origin, 'http://127.0.0.1:9765/v1/x')).toBe(false);
    expect(isAllowedUrl(origin, 'https://127.0.0.2:9765/v1/x')).toBe(false);
    expect(isAllowedUrl(origin, 'https://127.0.0.1:9766/v1/x')).toBe(false);
    expect(isAllowedUrl(origin, 'https://user:pw@127.0.0.1:9765/v1/x')).toBe(false);
    expect(isAllowedUrl(origin, 'https://127.0.0.1.evil.test:9765/v1/x')).toBe(false);
    expect(isAllowedUrl(origin, 'not a url')).toBe(false);
  });

  it('every request goes to the configured origin over https', async () => {
    const f = await fake();
    const urls: string[] = [];
    const inner: Transport = (await import('../src/openbao/central-transport.js')).httpsTransport(fs.readFileSync(pki.caFile, 'utf-8'));
    const v = vaultFor(f.address, {}, { transport: (r) => { urls.push(r.url); return inner(r); } });
    await v.read(ADMIN, 'shared');
    await v.update(ADMIN, 'shared', { A: 'b' });
    expect(urls.length).toBeGreaterThan(3);
    expect(urls.every((u) => isAllowedUrl(f.address, u))).toBe(true);
  });

  it('does not follow a redirect (302), and sends the token nowhere else', async () => {
    const f = await fake();
    const witness = await startWitness();
    stops.push(witness.stop);
    f.state.redirectTo = witness.address;
    const out = await vaultFor(f.address).read(ADMIN, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'unreachable' });
    expect(witness.hits()).toBe(0);
  });

  it('fails clearly when the certificate file is missing, garbage, or holds no certificate', () => {
    const base = centralConfig('https://127.0.0.1:1', pki.caFile);
    expect(() => new CentralVault({ ...base, caFile: path.join(pki.dir, 'nope.pem') }, { tokenProvider: provider })).toThrow(CentralConfigError);
    const garbage = path.join(pki.dir, 'garbage.pem');
    fs.writeFileSync(garbage, 'this is not a certificate');
    expect(() => new CentralVault({ ...base, caFile: garbage }, { tokenProvider: provider })).toThrow(/holds no certificate/);
    const damaged = path.join(pki.dir, 'damaged.pem');
    fs.writeFileSync(damaged, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
    expect(() => new CentralVault({ ...base, caFile: damaged }, { tokenProvider: provider })).toThrow(/damaged/);
    const keyOnly = path.join(pki.dir, 'good.key');
    expect(() => new CentralVault({ ...base, caFile: keyOnly }, { tokenProvider: provider })).toThrow(CentralConfigError);
  });

  it('refuses a certificate signed by another authority', async () => {
    const f = await fake(pki.signedByOther);
    const out = await vaultFor(f.address).read(ADMIN, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'unreachable' });
    expect(out.ok === false && out.message).toMatch(/certificate is not trusted/);
    expect(f.seen).toEqual([]);
  });

  it('refuses a certificate that does not name the host', async () => {
    const f = await fake(pki.wrongName);
    const out = await vaultFor(f.address).read(ADMIN, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'unreachable' });
    expect(out.ok === false && out.message).toMatch(/certificate is not trusted/);
    expect(f.seen).toEqual([]);
  });

  it('says the vault is sealed (503) in plain words, for status and for a read', async () => {
    const f = await fake();
    f.state.sealed = true;
    const v = vaultFor(f.address);
    const status = await v.status(ADMIN);
    expect(status).toEqual({ ok: false, state: 'locked', message: 'The shared vault is sealed. Ask the person who unseals it.' });
    expect(await v.read(ADMIN, 'shared')).toMatchObject({ ok: false, state: 'locked' });
    f.state.sealed = false;
    f.state.uninitialized = true;
    expect(await v.status(ADMIN)).toMatchObject({ ok: false, state: 'not-set-up' });
  });

  it('is unreachable when nothing listens, and says no other place is used', async () => {
    const f = await fake();
    const address = f.address;
    await f.stop();
    stops.length = 0;
    const out = await vaultFor(address).read(ADMIN, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'unreachable' });
    expect(out.ok === false && out.message).toContain('does not use another place');
  });

  it('gives up at the deadline when the answer is slow', async () => {
    const f = await fake();
    f.state.delayMs = 3000;
    const started = Date.now();
    const out = await vaultFor(f.address, { requestTimeoutMs: 300 }).read(ADMIN, 'shared');
    expect(Date.now() - started).toBeLessThan(2500);
    expect(out).toMatchObject({ ok: false, state: 'unreachable' });
    expect(out.ok === false && out.message).toMatch(/did not answer in time/);
  });

  it('ignores an answer that is too large', async () => {
    const f = await fake();
    f.state.hugeBody = 5000;
    const out = await vaultFor(f.address, { maxResponseBytes: 1000 }).read(ADMIN, 'shared');
    expect(out).toMatchObject({ ok: false, state: 'unreachable' });
    expect(out.ok === false && out.message).toMatch(/too large/);
  });

  it('refuses a request that is too large before sending it', async () => {
    const f = await fake();
    const out = await vaultFor(f.address, { maxRequestBytes: 200 }).update(ADMIN, 'shared', { BIG: 'x'.repeat(500) });
    expect(out).toMatchObject({ ok: false, state: 'refused' });
    expect(f.seen.filter((s) => s.method === 'POST' && s.url.includes('/data/'))).toEqual([]);
  });
});

suite('central vault: nothing secret leaks', () => {
  it('no token or value in any outcome, error text, log line, JSON or inspect output', async () => {
    const f = await fake();
    const logs: string[] = [];
    for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
    const v = vaultFor(f.address);
    const outcomes = [
      await v.update(ADMIN, 'shared', { LEAK_CHECK: 'value-SECRETVALUE' }),
      await v.update(DEV, 'shared', { LEAK_CHECK: 'value-SECRETVALUE' }),
      await v.read(ADMIN, 'shared'),
      await v.read({ id: 'dev', role: 'admin' }, 'shared'),
      await v.sign(DEV, 'value-SECRETVALUE'),
    ];
    f.state.denyData = true;
    outcomes.push(await v.read(ADMIN, 'shared'));
    f.state.sealed = true;
    outcomes.push(await v.read(DEV, 'shared'));
    const text = [JSON.stringify(v), inspect(v, { depth: 5 }), String(v), ...logs, ...outcomes.filter((o) => !o.ok).map((o) => JSON.stringify(o))].join('\n');
    for (const secret of [ADMIN_JWT, DEV_JWT, 'SECRETSECRET', 'vt.admin', 'vt.developer', 'SECRETVALUE']) expect(text).not.toContain(secret);
    expect(JSON.parse(JSON.stringify(v))).toEqual({ mode: 'central', address: f.address });
  });
});

suite('central vault: selection and no fallback', () => {
  const local = () => ({
    config: { mount: 'orkest-ai', sharedName: 'shared', cacheMs: 1, refreshMs: 1000, renewEveryMs: 1000, maxCachedNames: 50 },
    check: vi.fn(async () => 'ready' as const),
    read: vi.fn(async () => ({ values: new Map([['LOCAL_ONLY', 'local-value']]), version: 1 })),
    update: vi.fn(async () => undefined),
    renew: vi.fn(async () => true),
  });

  it('local mode uses the local client; central mode needs a token provider', async () => {
    const l = local();
    const v = createVault({ mode: 'local' }, { local: l });
    expect(v.mode).toBe('local');
    const out = await v.read(ADMIN, 'shared');
    expect(out.ok && out.value.values.get('LOCAL_ONLY')).toBe('local-value');
    expect(() => createVault({ mode: 'local' }, {})).toThrow();
    expect(() => createVault({ mode: 'central', central: centralConfig('https://127.0.0.1:1', pki.caFile) }, { local: l })).toThrow(/token/);
  });

  it('when the shared vault fails, the local client is never asked and no local value is returned', async () => {
    const l = local();
    const f = await fake();
    const address = f.address;
    await f.stop();
    stops.length = 0;
    const v = createVault({ mode: 'central', central: centralConfig(address, pki.caFile) }, { local: l, tokenProvider: provider });
    expect(v.mode).toBe('central');
    expect(await v.read(ADMIN, 'shared')).toMatchObject({ ok: false, state: 'unreachable' });
    expect(await v.update(ADMIN, 'shared', { A: 'b' })).toMatchObject({ ok: false, state: 'unreachable' });
    expect(await v.status(ADMIN)).toMatchObject({ ok: false });
    expect(l.check).not.toHaveBeenCalled();
    expect(l.read).not.toHaveBeenCalled();
    expect(l.update).not.toHaveBeenCalled();
  });

  it('the Studio secret store works on the shared vault: an admin saves, a developer is told it is for administrators', async () => {
    const f = await fake();
    const v = vaultFor(f.address);
    const asAdmin = new SecretStore(v.client(ADMIN), [], { text: CENTRAL_TEXT });
    expect((await asAdmin.refresh(undefined, true)).ready).toBe(true);
    await asAdmin.saveShared({ ANOTHER_API_KEY: 'abc' });
    expect(asAdmin.shared().get('ANOTHER_API_KEY')).toBe('abc');
    const asDev = new SecretStore(v.client(DEV), [], { text: CENTRAL_TEXT });
    expect((await asDev.refresh(undefined, true)).ready).toBe(true);
    expect(asDev.shared().get('ANOTHER_API_KEY')).toBe('abc');
    await expect(asDev.saveShared({ ANOTHER_API_KEY: 'changed' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Only an administrator can change this.') });
    f.state.sealed = true;
    expect((await asAdmin.refresh(undefined, true)).message).toContain('sealed');
    expect(asAdmin.shared().size).toBe(0);
  });
});
