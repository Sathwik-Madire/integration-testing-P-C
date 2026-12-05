// The shared vault wired into the Studio server, through the real HTTP routes: a real sign-in service against a fake identity provider, the shared vault client
// against a fake vault over real HTTPS (vault-central-helpers.ts), and one secret store per signed-in person. Values here are made up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLAIM_FRAGMENT_KEY, SESSION_HEADER } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import { ensureApprovalKey } from '../src/approval-key.js';
import { Runner } from '../src/runner.js';
import { signApproval, verifyApproval } from '../src/openbao/approval-signature.js';
import { CENTRAL_TEXT, CentralVault, type VaultPerson } from '../src/openbao/central-vault.js';
import { PersonStores, vaultPersonOf } from '../src/openbao/person-stores.js';
import { useCentralMode, useSecretStore, type SecretStore } from '../src/openbao/store.js';
import { buildVaultSetup, NotSetUpVault } from '../src/openbao/vault-setup.js';
import { FakeIdp, testOidcAuth } from './auth-fakes.js';
import { seededStore } from './bao-fake.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, settle, stage, TEST_HOST, TEST_ORIGIN, writeState, type TestEnv } from './helpers.js';
import { centralConfig, hasOpenssl, makePki, startFakeVault, type Pki } from './vault-central-helpers.js';

const openssl = hasOpenssl();
if (!openssl) console.warn('vault-central tests skipped: the openssl program is not on this computer (install it to run them).');
const suite = openssl ? describe : describe.skip;

const VALUE = 'Sup3r-Secret-Value-1234';
const OTHER_VALUE = 'Other-Project-Secret-5678';
const LOCAL_VALUE = 'Local-Store-Value-9999';
const PRODUCTION = 'implementation-plan';
/** The fake vault accepts a token that starts like this as the person's Keycloak token for that role. */
const VAULT_PREFIX: Record<string, string> = { 'sub-boss': 'jwt-admin-', 'sub-alice': 'jwt-dev-', 'sub-carol': 'jwt-dev-' };

let pki: Pki;
let env: TestEnv | undefined;
let storeBefore: SecretStore | undefined;
const stops: (() => Promise<void>)[] = [];
beforeAll(() => { if (openssl) pki = makePki(); });
afterAll(() => pki?.cleanup());
afterEach(async () => {
  while (stops.length) await stops.pop()!();
  useCentralMode(false);
  if (storeBefore) useSecretStore(storeBefore);
  storeBefore = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  env?.cleanup();
  env = undefined;
});

interface Built extends Awaited<ReturnType<typeof build>> {}

async function build(opts: { productionStages?: string[]; maxStores?: number; cfg?: Parameters<typeof centralConfig>[2] } = {}) {
  env = makeEnv();
  const f = await startFakeVault({ ...pki.good });
  stops.push(f.stop);
  const idp = new FakeIdp();
  const { auth } = testOidcAuth(idp, { maxSessions: 8, maxPendingLogins: 8, productionStages: opts.productionStages ?? [] });
  const flags = { missingToken: false };
  const vault = new CentralVault(centralConfig(f.address, pki.caFile, opts.cfg ?? {}), {
    // The person's own Keycloak token, from the real sign-in service, marked so the fake vault knows which role it is for.
    tokenProvider: async (id) => {
      if (flags.missingToken) return null;
      const token = await auth.accessTokenForPerson(id);
      return token === null ? null : `${VAULT_PREFIX[id] ?? 'jwt-none-'}${token}`;
    },
  });
  const people = new PersonStores(vault, auth, { max: opts.maxStores ?? 3, always: [] });
  const spawned = fakeSpawn(Array.from({ length: 6 }, () => ({ lines: [ev.result()], hold: true })));
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const studioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-vault-'));
  stops.push(async () => fs.rmSync(studioDir, { recursive: true, force: true }));
  vi.stubEnv('STUDIO_SETTINGS_FILE', path.join(studioDir, 'settings.json'));
  ensureApprovalKey(studioDir);
  const doctor = async () => ({ checks: [], verdict: 'ready' as const, headline: 'This computer is ready.' });
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => claudeSettings(), writeSettings: (s) => s, env: process.env, auth, detectInstalls: () => [], checkDocuments: checkNothing, doctor, secrets: { vault, people } });
  const call = (method: 'get' | 'post' | 'put' | 'delete', url: string, session?: string) => {
    const r = request(app)[method](url).set('Host', TEST_HOST);
    if (method !== 'get') r.set('Origin', TEST_ORIGIN);
    if (session) r.set(SESSION_HEADER, session);
    return r;
  };
  const cookieOf = (res: request.Response): string | undefined => ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0]?.split(';')[0];
  /** A full sign-in as one browser: the session secret the page would keep. */
  const signIn = async (user: 'boss' | 'boss-dev' | 'alice' | 'carol'): Promise<string> => {
    const start = await call('get', '/api/auth/login');
    const extra = user === 'boss' ? { preferred_username: 'boss', [idp.roleClaim]: [idp.adminRole] } : user === 'boss-dev' ? { preferred_username: 'boss' } : { preferred_username: user };
    const back = idp.authorize(start.headers.location as string, extra);
    const done = await request(app).get(back).set('Host', TEST_HOST).set('Cookie', cookieOf(start) ?? '');
    const code = new RegExp(`#${CLAIM_FRAGMENT_KEY}=([\\w-]+)$`).exec(String(done.headers.location ?? ''))?.[1];
    const claimed = await call('post', '/api/auth/session').send({ code });
    return claimed.body.session as string;
  };
  const project = (slug: string, variable: string) => {
    env!.store.create(slug, slug, { engine: 'camunda', engineVersion: '8.9' });
    writeState(env!, slug, { engine: 'camunda', engineVersion: '8.9', projectName: slug, stages: {} });
    const dir = path.join(env!.cfg.projectsDir, slug, 'requirements');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${slug}-required-env.json`), JSON.stringify({ variables: [{ name: variable, purpose: 'a test setting' }] }));
  };
  const save = (session: string, slug: string, variable: string, value: string) => call('put', `/api/projects/${slug}/required-env/${variable}`, session).send({ value });
  const logs: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')));
  return { f, idp, auth, vault, people, runner, spawned, app, call, signIn, project, save, flags, logs };
}

const tokensOf = (b: Built, role: string): string[] => b.f.seen.filter((s) => s.token?.startsWith(`vt.${role}.`)).map((s) => s.token as string);

suite('shared vault in the Studio server: roles through the real routes', () => {
  it('an administrator saves a value, and a developer (with their own vault login) reads that it is set; neither answer carries the value', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const boss = await b.signIn('boss');
    const alice = await b.signIn('alice');
    const saved = await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    expect(saved.status).toBe(200);
    expect(saved.body.store).toMatchObject({ ready: true });
    const read = await b.call('get', '/api/projects/shop/required-env', alice);
    expect(read.status).toBe(200);
    expect(read.body.variables[0]).toMatchObject({ name: 'SHOP_API_TOKEN', present: true });
    expect(read.body.storedIn).toBe('orkest-ai/shop');
    expect(saved.text + read.text).not.toContain(VALUE);
    expect(tokensOf(b, 'admin').length).toBeGreaterThan(0);
    expect(tokensOf(b, 'developer').length).toBeGreaterThan(0);
    // The vault was logged in to with each person's own Keycloak token, under that person's role.
    const logins = b.f.seen.filter((s) => s.url === '/v1/auth/jwt/login').map((s) => s.body as { role: string; jwt: string });
    expect(logins.map((l) => l.role).sort()).toEqual(['vr-admin', 'vr-dev']);
    expect(logins.every((l) => /^jwt-(admin|dev)-eyJ/.test(l.jwt))).toBe(true);
  });

  it('a developer cannot write: Studio refuses the route, and the store refuses a write the vault refuses with "Only an administrator can change this"', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const alice = await b.signIn('alice');
    const res = await b.save(alice, 'shop', 'SHOP_API_TOKEN', VALUE);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('Only an administrator');
    expect(b.f.seen.some((s) => s.method === 'POST' && s.url.startsWith('/v1/orkest-ai/data/'))).toBe(false);
    // The vault's own refusal of a developer's write, as the store shows it.
    const store = b.people.storeFor({ subject: 'sub-alice', roles: ['developer'] }, null);
    await expect(store.saveProject('shop', { SHOP_API_TOKEN: VALUE })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Only an administrator can change this.') });
    expect(b.logs.join('\n')).not.toContain(VALUE);
  });

  it('a sealed vault blocks reads and writes with the plain sealed message, for both roles', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const boss = await b.signIn('boss');
    const alice = await b.signIn('alice');
    b.f.state.sealed = true;
    const write = await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    expect([write.status, write.body.error]).toEqual([409, CENTRAL_TEXT.locked]);
    const read = await b.call('get', '/api/projects/shop/required-env', alice);
    expect(read.body.store).toMatchObject({ ready: false, state: 'locked', message: CENTRAL_TEXT.locked });
    expect(write.text + read.text).not.toContain(VALUE);
  });

  it('an unreachable vault blocks with the plain message and nothing is read or saved', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const boss = await b.signIn('boss');
    await b.f.stop();
    const write = await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    expect([write.status, write.body.error]).toEqual([409, CENTRAL_TEXT.unreachable]);
  });

  it('with no Keycloak token for the person, the action is blocked with "sign in"', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const boss = await b.signIn('boss');
    b.flags.missingToken = true;
    const write = await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    expect(write.status).toBe(409);
    expect(write.body.error).toBe(CENTRAL_TEXT['no-token']);
    expect(write.body.error).toMatch(/Sign in/);
    const read = await b.call('get', '/api/projects/shop/required-env', boss);
    expect(read.body.store).toMatchObject({ ready: false, state: 'no-token' });
  });

  it('never falls back to the store of this computer, even when it holds the value and the vault fails or is empty', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    storeBefore = useSecretStore(seededStore({ shop: { SHOP_API_TOKEN: LOCAL_VALUE }, shared: { SHOP_API_TOKEN: LOCAL_VALUE } }));
    const boss = await b.signIn('boss');
    const empty = await b.call('get', '/api/projects/shop/required-env', boss);
    expect(empty.body.variables[0].present).toBe(false);
    b.f.state.sealed = true;
    const sealed = await b.call('get', '/api/projects/shop/required-env', boss);
    expect(sealed.body.variables[0].present).toBe(false);
    expect(sealed.body.store.ready).toBe(false);
    expect(empty.text + sealed.text).not.toContain(LOCAL_VALUE);
    // A request nobody is signed in for gets a store that reaches nothing, not the one of this computer.
    const nobody = await b.call('get', '/api/projects/shop/required-env');
    expect(nobody.status).toBe(401);
  });

  it('signing out ends the person\'s vault login on the vault and drops their store; the old session is refused', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const alice = await b.signIn('alice');
    await b.call('get', '/api/projects/shop/required-env', alice);
    expect(b.people.size).toBe(1);
    expect(b.f.revoked.size).toBe(0);
    const out = await b.call('post', '/api/auth/logout', alice);
    expect(out.status).toBe(200);
    await vi.waitFor(() => expect(b.f.revoked.size).toBe(1));
    expect([...b.f.revoked][0]).toMatch(/^vt\.developer\./);
    expect(b.people.size).toBe(0);
    expect((await b.call('get', '/api/projects/shop/required-env', alice)).status).toBe(401);
  });

  it('two people at once never share a store, a vault login or a value', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const boss = await b.signIn('boss');
    const alice = await b.signIn('alice');
    const carol = await b.signIn('carol');
    await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    const answers = await Promise.all([alice, carol, boss, alice, carol].map((s) => b.call('get', '/api/projects/shop/required-env', s)));
    expect(answers.every((a) => a.status === 200 && a.body.variables[0].present === true)).toBe(true);
    const a = b.people.storeFor({ subject: 'sub-alice', roles: ['developer'] }, null);
    const c = b.people.storeFor({ subject: 'sub-carol', roles: ['developer'] }, null);
    const x = b.people.storeFor({ subject: 'sub-boss', roles: ['admin'] }, null);
    expect(new Set([a, c, x]).size).toBe(3);
    // The same person and role always get the same store; the same person with another role does not.
    expect(b.people.storeFor({ subject: 'sub-alice', roles: ['developer'] }, null)).toBe(a);
    expect(b.people.storeFor({ subject: 'sub-alice', roles: ['admin'] }, null)).not.toBe(a);
    // Three people, each with a vault login of their own (at least three distinct vault tokens were used).
    const used = new Set(b.f.seen.map((s) => s.token).filter((t): t is string => t !== null && t.startsWith('vt.')));
    expect(used.size).toBeGreaterThanOrEqual(3);
    // Signing one person out leaves the others working.
    await b.call('post', '/api/auth/logout', carol);
    await vi.waitFor(() => expect(b.f.revoked.size).toBe(1));
    expect((await b.call('get', '/api/projects/shop/required-env', alice)).body.variables[0].present).toBe(true);
  });

  it('keeps at most the configured number of stores', async () => {
    const b = await build({ maxStores: 2 });
    b.people.storeFor({ subject: 'sub-alice', roles: ['developer'] }, null);
    b.people.storeFor({ subject: 'sub-carol', roles: ['developer'] }, null);
    b.people.storeFor({ subject: 'sub-boss', roles: ['admin'] }, null);
    expect(b.people.size).toBe(2);
  });

  it('a run started by a developer reads only its own project\'s values, and one Studio starts with nobody behind it reads none', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    b.project('other', 'OTHER_API_TOKEN');
    const boss = await b.signIn('boss');
    const alice = await b.signIn('alice');
    await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    await b.save(boss, 'other', 'OTHER_API_TOKEN', OTHER_VALUE);
    const started = await b.call('post', '/api/projects/shop/messages', alice).send({ text: 'Build it', engine: 'camunda', engineVersion: '8.9' });
    expect(started.status).toBe(202);
    await settle();
    const first = b.spawned.calls[0].env ?? {};
    expect(first.SHOP_API_TOKEN).toBe(VALUE);
    expect(JSON.stringify(first)).not.toContain(OTHER_VALUE);
    expect(first.OTHER_API_TOKEN).toBeUndefined();
    // Studio's own start (no request, no person) in the shared mode gets nothing, not even this project's values.
    b.spawned.children[0].finish();
    await settle();
    b.runner.forget('shop');
    b.runner.send('shop', { text: 'Carry on', engine: 'camunda' });
    await settle();
    const second = b.spawned.calls[1]?.env ?? {};
    expect(second.SHOP_API_TOKEN).toBeUndefined();
    expect(JSON.stringify(second)).not.toContain(VALUE);
    expect(b.logs.join('\n')).not.toContain(VALUE);
  });

  it('after the person signs out, the run that carries on for them can no longer read their values', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const boss = await b.signIn('boss');
    const alice = await b.signIn('alice');
    await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    await b.call('post', '/api/projects/shop/messages', alice).send({ text: 'Build it', engine: 'camunda', engineVersion: '8.9' });
    await settle();
    expect(b.spawned.calls[0].env?.SHOP_API_TOKEN).toBe(VALUE);
    await b.call('post', '/api/auth/logout', alice);
    await vi.waitFor(() => expect(b.f.revoked.size).toBe(1));
    expect(b.people.size).toBe(1);
    b.spawned.children[0].finish();
    await settle();
    b.runner.send('shop', { text: 'Carry on', engine: 'camunda' });
    await settle();
    expect(b.spawned.calls[1]?.env?.SHOP_API_TOKEN).toBeUndefined();
  });
});

suite('shared vault in the Studio server: state, approvals and setup', () => {
  it('says what state the vault is in, in plain words: ready, sealed, unreachable, not signed in', async () => {
    const b = await build();
    const boss = await b.signIn('boss');
    expect((await b.call('get', '/api/vault/status', boss)).body).toMatchObject({ mode: 'central', state: 'ready' });
    b.f.state.sealed = true;
    expect((await b.call('get', '/api/vault/status', boss)).body).toMatchObject({ state: 'sealed', message: CENTRAL_TEXT.locked });
    b.f.state.sealed = false;
    b.flags.missingToken = true;
    expect((await b.call('get', '/api/vault/status', boss)).body).toMatchObject({ state: 'not-signed-in', message: CENTRAL_TEXT['no-token'] });
    b.flags.missingToken = false;
    await b.f.stop();
    expect((await b.call('get', '/api/vault/status', boss)).body).toMatchObject({ state: 'unreachable' });
    expect((await b.call('get', '/api/vault/status')).status).toBe(401);
  });

  it('adds the vault to "Check this computer": ok when ready, a failure (and blocked) when not', async () => {
    const b = await build();
    const alice = await b.signIn('alice');
    const ok = await b.call('get', '/api/doctor', alice);
    expect(ok.body.checks.find((c: { id: string }) => c.id === 'shared-vault')).toMatchObject({ status: 'ok' });
    expect(ok.body.verdict).toBe('ready');
    b.f.state.sealed = true;
    const sealed = await b.call('get', '/api/doctor', alice);
    expect(sealed.body.checks.find((c: { id: string }) => c.id === 'shared-vault')).toMatchObject({ status: 'fail', detail: CENTRAL_TEXT.locked });
    expect(sealed.body.verdict).toBe('blocked');
  });

  it('signs as an administrator only and verifies for both roles (the vault\'s transit key through the person\'s own login)', async () => {
    const b = await build();
    await b.signIn('boss');
    await b.signIn('alice');
    const admin: VaultPerson = { id: 'sub-boss', role: 'admin' };
    const dev: VaultPerson = { id: 'sub-alice', role: 'developer' };
    const facts = { slug: 'shop', stage: PRODUCTION, version: 2, by: 'boss', sha256: 'a'.repeat(64) };
    const refused = await signApproval(b.vault, dev, facts);
    expect(refused).toMatchObject({ ok: false, state: 'refused', message: 'Only an administrator can sign this.' });
    expect(b.f.seen.some((s) => s.url.includes('transit/sign'))).toBe(false);
    const signed = await signApproval(b.vault, admin, facts);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.value.signature).toMatch(/^vault:v1:/);
    for (const person of [admin, dev]) expect(await verifyApproval(b.vault, person, facts, signed.value.signature)).toEqual({ ok: true, value: { valid: true } });
    expect(await verifyApproval(b.vault, dev, { ...facts, version: 3 }, signed.value.signature)).toEqual({ ok: true, value: { valid: false } });
    expect(vaultPersonOf({ subject: 'x', roles: ['developer', 'admin'] })).toEqual({ id: 'x', role: 'admin' });
  });

  describe('a production approval', () => {
    async function approve(who: 'boss' | 'alice', over: (b: Built) => void = () => undefined) {
      const b = await build({ productionStages: [PRODUCTION] });
      const session = await b.signIn(who);
      b.project('loan', 'LOAN_API_TOKEN');
      const sha = 'b'.repeat(64);
      const log = path.join(env!.root, 'argv.json');
      const engine = path.join(env!.cfg.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
      fs.mkdirSync(path.dirname(engine), { recursive: true });
      fs.writeFileSync(engine, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`);
      writeState(env!, 'loan', { engine: 'camunda', projectName: 'loan', stages: { [PRODUCTION]: stage('pending_approval', 2, { versions: [{ version: 2, path: '.agents/artifacts/x/x-v2.md', status: 'pending_approval', createdAt: '2026-10-28T08:00:00Z', sha256: sha }] }) } });
      over(b);
      const res = await b.call('post', '/api/projects/loan/approvals', session).send({ stageId: PRODUCTION, version: 2, decision: 'approve', sha256: sha });
      await settle();
      const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n').filter((l) => l.includes('approve')) : [];
      const recorded = lines.length;
      const argv = lines.map((l) => JSON.parse(l) as string[]);
      return { b, res, recorded, argv, signs: b.f.seen.filter((s) => s.url.includes('transit/sign')) };
    }

    it('is signed in the vault by the administrator before it is recorded', async () => {
      const { res, recorded, signs } = await approve('boss');
      expect(res.status).toBe(202);
      expect(recorded).toBe(1);
      expect(signs).toHaveLength(1);
      expect(signs[0].token).toMatch(/^vt\.admin\./);
    });

    it("hands the vault's signature and the person's role to the engine, and exports the vault's public key for it first", async () => {
      const { res, argv } = await approve('boss');
      expect(res.status).toBe(202);
      const a = argv[0];
      expect(a[a.indexOf('--approver-role') + 1]).toBe('admin');
      expect(a[a.indexOf('--vault-signature') + 1]).toMatch(/^vault:v1:/);
      const file = path.join(path.dirname(process.env.STUDIO_SETTINGS_FILE!), 'vault-approval-keys.json');
      const exported = JSON.parse(fs.readFileSync(file, 'utf-8')) as { productionStages: string[]; keys: Record<string, string> };
      expect(exported.productionStages).toEqual([PRODUCTION]);
      expect(Object.keys(exported.keys)).toEqual(['1']);
    });

    it('is not recorded when the vault gives an answer about its keys that Studio does not understand', async () => {
      const { res, recorded } = await approve('boss', (b) => { b.f.state.keys = { '1': { public_key: 'AAAA' } }; });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/does not understand|ignored/);
      expect(recorded).toBe(0);
    });

    it('is not recorded when the vault cannot sign (sealed), and the person is told why', async () => {
      const { res, recorded } = await approve('boss', (b) => { b.f.state.sealed = true; });
      expect([res.status, res.body.error]).toEqual([409, CENTRAL_TEXT.locked]);
      expect(recorded).toBe(0);
    });

    it('is refused for a developer before the vault is asked', async () => {
      const { res, recorded, signs } = await approve('alice');
      expect(res.status).toBe(403);
      expect(recorded).toBe(0);
      expect(signs).toHaveLength(0);
    });
  });

  it('a shared vault that is not set up starts as a "not set up" state (never the store of this computer), and local mode is left alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-vault-config-'));
    try {
      fs.copyFileSync(path.resolve(import.meta.dirname, '..', '..', '..', '..', 'configuration', 'openbao.json'), path.join(dir, 'openbao.json'));
      const auth = testOidcAuth(new FakeIdp()).auth;
      fs.writeFileSync(path.join(dir, 'openbao.local.json'), JSON.stringify({ mode: 'central' }));
      const central = buildVaultSetup({ auth, load: { configDir: dir } });
      expect(central.secrets?.vault).toBeInstanceOf(NotSetUpVault);
      expect(central.problem).toMatch(/placeholder|missing/);
      expect(await central.secrets!.vault.status({ id: 'x', role: 'admin' })).toMatchObject({ ok: false, state: 'not-set-up', message: CENTRAL_TEXT['not-set-up'] });
      const store = central.secrets!.people.storeFor({ subject: 'x', roles: ['admin'] }, null);
      expect((await store.refresh('shop', true)).state).toBe('not-set-up');
      fs.writeFileSync(path.join(dir, 'openbao.local.json'), JSON.stringify({ mode: 'local' }));
      expect(buildVaultSetup({ auth, load: { configDir: dir } })).toEqual({ secrets: null, problem: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

suite("the sign-in service gives the vault a person's token", () => {
  it('returns the live token of that subject, null for anyone else, and null once every session of the person has ended', async () => {
    const b = await build();
    expect(await b.auth.accessTokenForPerson('sub-alice')).toBeNull();
    const one = await b.signIn('alice');
    const two = await b.signIn('alice');
    const token = await b.auth.accessTokenForPerson('sub-alice');
    expect(token).toMatch(/^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./);
    expect(await b.auth.accessTokenForPerson('sub-carol')).toBeNull();
    expect(await b.auth.accessTokenForPerson('')).toBeNull();
    await b.call('post', '/api/auth/logout', one);
    expect(await b.auth.accessTokenForPerson('sub-alice')).toMatch(/^eyJ/);
    await b.call('post', '/api/auth/logout', two);
    expect(await b.auth.accessTokenForPerson('sub-alice')).toBeNull();
  });

  it('keeps the vault login while the person has another live session, and ends it with the last one', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const one = await b.signIn('alice');
    const two = await b.signIn('alice');
    await b.call('get', '/api/projects/shop/required-env', one);
    await b.call('get', '/api/projects/shop/required-env', two);
    await b.call('post', '/api/auth/logout', one);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(b.f.revoked.size).toBe(0);
    expect((await b.call('get', '/api/projects/shop/required-env', two)).body.variables[0].name).toBe('SHOP_API_TOKEN');
    await b.call('post', '/api/auth/logout', two);
    await vi.waitFor(() => expect(b.f.revoked.size).toBe(1));
  });
});

suite('shared vault: load sharing, bounds and no needless waiting', () => {
  it('a silent vault does not slow a route that needs no secret, and nothing asks the vault for it', async () => {
    const b = await build({ cfg: { requestTimeoutMs: 1500 } });
    const alice = await b.signIn('alice');
    b.f.state.delayMs = 60_000;
    const before = b.f.seen.length;
    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 12 }, () => b.call('get', '/api/projects', alice)));
    expect(answers.every((a) => a.status === 200)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(b.f.seen.length).toBe(before);
  });

  it('names that merely look like projects cost no vault read and leave nothing in the stores', async () => {
    const b = await build();
    const alice = await b.signIn('alice');
    for (let i = 0; i < 40; i++) await b.call('get', `/api/projects/nope-${i}/tree`, alice);
    for (let i = 0; i < 40; i++) await b.call('get', `/api/projects/nope-${i}/required-env`, alice);
    expect(b.f.seen.filter((s) => s.url.startsWith('/v1/orkest-ai/data/nope-'))).toHaveLength(0);
  });

  it('many requests at once make a few vault reads, not hundreds, and none ends as unreachable', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const alice = await b.signIn('alice');
    b.f.state.delayMs = 40;
    const answers = await Promise.all(Array.from({ length: 80 }, () => b.call('get', '/api/projects/shop/required-env', alice)));
    expect(answers.every((a) => a.status === 200 && a.body.store.state === 'ready')).toBe(true);
    expect(b.f.seen.filter((s) => s.url === '/v1/orkest-ai/data/shop').length).toBeLessThanOrEqual(3);
    expect(b.f.logins()).toBe(1);
  });

  it('a vault that does not answer for a moment does not make the store forget what it read; a sealed one does', async () => {
    const b = await build();
    const boss = await b.signIn('boss');
    b.project('shop', 'SHOP_API_TOKEN');
    await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    const store = b.people.storeFor({ subject: 'sub-boss', roles: ['admin'] }, null);
    await store.refresh('shop', true);
    expect(store.project('shop').get('SHOP_API_TOKEN')).toBe(VALUE);
    b.f.state.sealed = true;
    expect((await store.refresh('shop', true)).state).toBe('locked');
    expect(store.project('shop').has('SHOP_API_TOKEN')).toBe(false);
    b.f.state.sealed = false;
    await store.refresh('shop', true);
    expect(store.project('shop').get('SHOP_API_TOKEN')).toBe(VALUE);
    await b.f.stop();
    expect((await store.refresh('shop', true)).state).toBe('unreachable');
    expect(store.project('shop').get('SHOP_API_TOKEN')).toBe(VALUE);
  });

  it('a store signed out while a read is still in flight holds and hands on nothing', async () => {
    const b = await build();
    const boss = await b.signIn('boss');
    b.project('shop', 'SHOP_API_TOKEN');
    await b.save(boss, 'shop', 'SHOP_API_TOKEN', VALUE);
    const store = b.people.storeFor({ subject: 'sub-boss', roles: ['admin'] }, null);
    b.f.state.delayMs = 150;
    const loading = store.refresh('shop', true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    store.revoke();
    await loading;
    expect(store.view().state).toBe('no-token');
    expect(store.project('shop').has('SHOP_API_TOKEN')).toBe(false);
    expect(store.shared().size).toBe(0);
  });

  it('a logout that races a login ends the new vault token at once and keeps no login', async () => {
    const b = await build();
    let signedIn = true;
    const vault = new CentralVault(centralConfig(b.f.address, pki.caFile), { tokenProvider: async () => (signedIn ? 'jwt-dev-x' : null) });
    const person: VaultPerson = { id: 'sub-alice', role: 'developer' };
    b.f.state.delayMs = 300;
    const inflight = vault.read(person, 'shop');
    await new Promise((resolve) => setTimeout(resolve, 80));
    signedIn = false;
    await vault.forget(person.id);
    expect((await inflight).ok).toBe(false);
    b.f.state.delayMs = 0;
    expect(vault.cacheKeysForTest()).toHaveLength(0);
    expect(b.f.revoked.size).toBe(1);
    // Signing in again later makes a login of its own.
    signedIn = true;
    const logins = b.f.logins();
    expect((await vault.read(person, 'shop')).ok).toBe(true);
    expect(b.f.logins()).toBe(logins + 1);
  });
});

suite('shared vault: credentials come from the vault only', () => {
  it('the Camunda Hub credentials are not read from the environment or the Windows user settings', async () => {
    const { HUB_CREDENTIAL_NAMES } = await import('../../shared/hub-credentials.js');
    const { fetchHubCatalog } = await import('../src/camunda-hub.js');
    useCentralMode(true);
    const asked: string[] = [];
    const run = async (file: string, args: string[]) => { asked.push(`${file} ${args.join(' ')}`); return `HKEY_CURRENT_USER\\Environment\n    ${args[args.length - 1]}    REG_SZ    LOCAL-WINDOWS-VALUE\n`; };
    const sent: string[] = [];
    const fetchImpl = async (url: string) => { sent.push(url); return new Response('{}', { status: 200 }); };
    const processEnv = Object.fromEntries(HUB_CREDENTIAL_NAMES.map((name) => [name, 'LOCAL-ENV-VALUE']));
    await fetchHubCatalog({ env: processEnv, platform: 'win32', run, fetchImpl }).catch(() => undefined);
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('a declared name that holds a login address is not taken from the repository .env or the environment', async () => {
    const b = await build();
    b.project('shop', 'DATABASE_ADDRESS');
    fs.writeFileSync(path.join(env!.cfg.repoRoot, '.env'), 'DATABASE_ADDRESS=postgres://user:hunter2@db.example.test/app\n');
    const boss = await b.signIn('boss');
    const read = await b.call('get', '/api/projects/shop/required-env', boss);
    expect(read.body.variables[0]).toMatchObject({ name: 'DATABASE_ADDRESS', present: false });
    expect(read.text).not.toContain('hunter2');
  });
});

suite('shared vault: who a run is for, per message', () => {
  it('an administrator run, a developer queued message and an automatic continuation each keep their own person, flag, store and agent grant', async () => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { AgentTokens } = await import('../src/agent-secret.js');
    const { currentActor, currentActorIsAdmin, asActor } = await import('../src/auth/actor.js');
    const { currentPersonStore, withSecretStore, SecretStore } = await import('../src/openbao/store.js');
    const { AGENT_SECRET_ENV } = await import('../../shared/types.js');
    useCentralMode(true);
    env = makeEnv({ agentAutoContinues: 4 } as never);
    env.store.create('loan', 'Loan', { engineVersion: '8.9' });
    fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
    const open = { kind: 'code', status: 'in_progress', currentVersion: 0, versions: [], revisions: [] };
    writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1), 'backend-plan': stage('approved', 1), 'backend-implementation': open } });
    const adminStore = new SecretStore(null, [], {});
    const devStore = new SecretStore(null, [], {});
    const nameOf = (st: unknown) => (st === adminStore ? 'admin-store' : st === devStore ? 'dev-store' : st === undefined ? 'none' : 'other');
    const tokens = new AgentTokens();
    const seen: string[] = [];
    const spawnImpl = ((_bin: string, _args: string[], o: { env?: NodeJS.ProcessEnv }) => {
      const grant = tokens.check(o.env?.[AGENT_SECRET_ENV]);
      seen.push([o.env?.ORKEST_APPROVER, grant?.admin, grant?.actor, currentActor(), currentActorIsAdmin(), nameOf(currentPersonStore()), nameOf(runner.storeOf('loan'))].join('|'));
      const child = new EventEmitter();
      const out = new PassThrough();
      Object.assign(child, { stdout: out, stderr: new PassThrough(), pid: 0 });
      setTimeout(() => out.write(`${ev.init('s1')}\n${ev.text('The tests are running; I will report when they finish.')}\n${ev.result({ session: 's1' })}\n`), 20);
      setTimeout(() => { out.end(); child.emit('close', 0); }, 120);
      return child;
    }) as never;
    const runner = new Runner(env.cfg, env.store, env.hub, spawnImpl, () => undefined, () => claudeSettings(), undefined, () => [], undefined, undefined, undefined, undefined, undefined, undefined, tokens);
    const as = (user: string, admin: boolean, st: InstanceType<typeof SecretStore>, work: () => void) => asActor(user, () => withSecretStore(st, work), admin);
    as('boss', true, adminStore, () => runner.send('loan', { text: 'go', engine: 'camunda' }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    as('alice', false, devStore, () => runner.send('loan', { text: 'alice does something', engine: 'camunda' }));
    await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(4), { timeout: 8000 });
    // Whatever the ambient context was, every run sees only its own message's person.
    for (const line of seen) {
      const [approver, grantAdmin, grantActor, actor, actorAdmin, ambientStore, ownStore] = line.split('|');
      const boss = approver === 'boss';
      expect([grantActor, actor, grantAdmin, actorAdmin, ambientStore, ownStore]).toEqual(boss ? ['boss', 'boss', 'true', 'true', 'admin-store', 'admin-store'] : ['alice', 'alice', 'false', 'false', 'dev-store', 'dev-store']);
    }
    expect(seen.some((l) => l.startsWith('alice|'))).toBe(true);
    expect(seen.some((l) => l.startsWith('boss|'))).toBe(true);
    await vi.waitFor(() => expect(runner.busy('loan')).toBe(false), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
});

suite('shared vault: roles, approvals and sign-in answers', () => {
  it('when the administrator session of a person ends, their administrator store and vault login go although a developer session of the same person lives', async () => {
    const b = await build();
    b.project('shop', 'SHOP_API_TOKEN');
    const asAdmin = await b.signIn('boss');
    const asDeveloper = await b.signIn('boss-dev');
    await b.call('get', '/api/projects/shop/required-env', asAdmin);
    await b.call('get', '/api/projects/shop/required-env', asDeveloper);
    const adminStore = b.people.storeFor({ subject: 'sub-boss', roles: ['admin'] }, null);
    expect(b.people.size).toBe(2);
    await b.call('post', '/api/auth/logout', asAdmin);
    await vi.waitFor(() => expect(b.f.revoked.size).toBe(1));
    expect([...b.f.revoked][0]).toMatch(/^vt\.admin\./);
    expect(adminStore.view().state).toBe('no-token');
    expect(b.people.size).toBe(1);
    // The developer session lives on.
    expect((await b.call('get', '/api/auth/me', asDeveloper)).status).toBe(200);
  });

  it('a malformed hash is refused before the vault is asked; a good one is signed last, and the signature is kept with its key version and checks out', async () => {
    const { readVaultSignatures, checkKeptApproval } = await import('../src/openbao/approval-signature.js');
    const b = await build({ productionStages: [PRODUCTION] });
    const boss = await b.signIn('boss');
    await b.signIn('alice');
    b.project('loan', 'LOAN_API_TOKEN');
    const sha = 'c'.repeat(64);
    const engine = path.join(env!.cfg.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
    fs.mkdirSync(path.dirname(engine), { recursive: true });
    fs.writeFileSync(engine, 'process.exit(0);');
    writeState(env!, 'loan', { engine: 'camunda', projectName: 'loan', stages: { [PRODUCTION]: stage('pending_approval', 2, { versions: [{ version: 2, path: '.agents/artifacts/x/x-v2.md', status: 'pending_approval', createdAt: '2026-10-28T08:00:00Z', sha256: sha }] }) } });
    const signs = () => b.f.seen.filter((s) => s.url.includes('transit/sign')).length;
    for (const bad of ['not-a-hash', 'c'.repeat(63), 'd'.repeat(64), undefined]) {
      const res = await b.call('post', '/api/projects/loan/approvals', boss).send({ stageId: PRODUCTION, version: 2, decision: 'approve', ...(bad === undefined ? {} : { sha256: bad }) });
      expect(res.status).toBe(409);
    }
    expect(signs()).toBe(0);
    const ok = await b.call('post', '/api/projects/loan/approvals', boss).send({ stageId: PRODUCTION, version: 2, decision: 'approve', sha256: sha });
    expect(ok.status).toBe(202);
    expect(signs()).toBe(1);
    const kept = readVaultSignatures(env!.store.projectPath('loan'));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ slug: 'loan', stage: PRODUCTION, version: 2, by: 'boss', sha256: sha, keyVersion: 1 });
    expect(await checkKeptApproval(b.vault, { id: 'sub-alice', role: 'developer' }, env!.store.projectPath('loan'), PRODUCTION, 2)).toEqual({ ok: true, value: { valid: true } });
    expect(await checkKeptApproval(b.vault, { id: 'sub-alice', role: 'developer' }, env!.store.projectPath('loan'), PRODUCTION, 3)).toEqual({ ok: true, value: 'missing' });
  });

  it('answers 503 with a stable code for not set up and for cannot be reached, on the sign-in routes and the gate', async () => {
    const { SIGN_IN_NOT_SET_UP_CODE, SIGN_IN_UNREACHABLE_CODE } = await import('../../shared/types.js');
    const b = await build();
    b.idp.reachable = false;
    for (const url of ['/api/auth/me', '/api/projects']) {
      const res = await b.call('get', url);
      expect([url, res.status, res.body.code]).toEqual([url, 503, SIGN_IN_UNREACHABLE_CODE]);
    }
    expect((await b.call('get', '/api/auth/login')).body.code).toBe(SIGN_IN_UNREACHABLE_CODE);
    env!.cleanup();
    env = makeEnv();
    // The test setup makes the stand-in sign-in answer as an administrator; a fresh copy of the server code has the real one.
    vi.resetModules();
    const { createApp: create } = await import('../src/app.js');
    const app = create({ cfg: env.cfg, store: env.store, hub: env.hub, runner: new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings), readSettings: () => claudeSettings(), env: {}, detectInstalls: () => [], checkDocuments: checkNothing });
    for (const url of ['/api/auth/me', '/api/projects']) {
      const res = await request(app).get(url).set('Host', TEST_HOST);
      expect([url, res.status, res.body.code]).toEqual([url, 503, SIGN_IN_NOT_SET_UP_CODE]);
    }
    expect((await request(app).get('/api/auth/login').set('Host', TEST_HOST)).body.code).toBe(SIGN_IN_NOT_SET_UP_CODE);
  });
});
