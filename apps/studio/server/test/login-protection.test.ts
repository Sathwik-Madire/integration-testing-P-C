import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkLoginProtectionConfig, loadLoginProtectionConfig, LoginProtectionConfigError, realmFieldsOf } from '../src/auth/login-protection.js';
import { auditFile, cleanupHarness, DEV_ID, realm } from './people-harness.js';

/**
 * Sign-in protection: the limit on wrong passwords lives in Keycloak (a password is typed on Keycloak's page, never in Studio). Studio only reads and sets
 * the realm's brute-force fields, as the signed-in administrator, and only the nine fields listed here.
 */
afterEach(cleanupHarness);

const GOOD = { _comment: 'x', schema: 1, failedAttempts: 3, lockSeconds: 90, quickLoginCheckMilliSeconds: 1000, failureResetSeconds: 900, maxTemporaryLockouts: 0 };
const REALM_FIELDS = ['bruteForceProtected', 'failureFactor', 'maxDeltaTimeSeconds', 'maxFailureWaitSeconds', 'maxTemporaryLockouts', 'minimumQuickLoginWaitSeconds', 'permanentLockout', 'quickLoginCheckMilliSeconds', 'waitIncrementSeconds'];
const SECRETS = (token: string): string[] => [token, 'Object.<anonymous>', 'node_modules', 'at async', '/admin/realms', 'smtpServer', 'loginTheme', 'smtp.example.test'];
const leaks = (body: unknown, token: string): string[] => SECRETS(token).filter((t) => JSON.stringify(body).includes(t));
const puts = (s: Awaited<ReturnType<typeof realm>>) => s.kc.calls.filter((c) => c.method === 'PUT' && c.path === '');
/** The record lines in the file now. It is shared by every test of the run, so each test compares against what was there before it started. */
const recordLines = (): Record<string, unknown>[] => (fs.existsSync(auditFile()) ? fs.readFileSync(auditFile(), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);

describe('the settings file', () => {
  it('says 3 wrong tries and 90 seconds, as the owner asked', () => {
    const cfg = loadLoginProtectionConfig();
    expect(cfg.failedAttempts).toBe(3);
    expect(cfg.lockSeconds).toBe(90);
    expect(cfg.failureResetSeconds).toBeGreaterThan(cfg.lockSeconds);
  });

  it('turns into exactly the nine realm fields, with every lock exactly lockSeconds long and never for good', () => {
    const fields = realmFieldsOf(checkLoginProtectionConfig(GOOD));
    expect(Object.keys(fields).sort()).toEqual(REALM_FIELDS);
    expect(fields).toMatchObject({ bruteForceProtected: true, permanentLockout: false, maxTemporaryLockouts: 0, failureFactor: 3, waitIncrementSeconds: 90, maxFailureWaitSeconds: 90, minimumQuickLoginWaitSeconds: 90, quickLoginCheckMilliSeconds: 1000, maxDeltaTimeSeconds: 900 });
  });

  const BAD: [string, unknown][] = [
    ['failedAttempts 0', { ...GOOD, failedAttempts: 0 }], ['failedAttempts negative', { ...GOOD, failedAttempts: -3 }], ['failedAttempts 1000000', { ...GOOD, failedAttempts: 1_000_000 }],
    ['failedAttempts text', { ...GOOD, failedAttempts: '3' }], ['failedAttempts 2.5', { ...GOOD, failedAttempts: 2.5 }], ['failedAttempts null', { ...GOOD, failedAttempts: null }],
    ['failedAttempts NaN-like', { ...GOOD, failedAttempts: 'NaN' }], ['failedAttempts Infinity text', { ...GOOD, failedAttempts: 'Infinity' }],
    ['lockSeconds 0', { ...GOOD, lockSeconds: 0 }], ['lockSeconds negative', { ...GOOD, lockSeconds: -90 }], ['lockSeconds absurd', { ...GOOD, lockSeconds: 99_999_999 }],
    ['lockSeconds text', { ...GOOD, lockSeconds: '90' }], ['lockSeconds 1', { ...GOOD, lockSeconds: 1 }],
    ['quick check negative', { ...GOOD, quickLoginCheckMilliSeconds: -1 }], ['quick check absurd', { ...GOOD, quickLoginCheckMilliSeconds: 10 ** 9 }],
    ['reset shorter than the lock', { ...GOOD, failureResetSeconds: 60 }], ['reset equal to the lock', { ...GOOD, failureResetSeconds: 90 }],
    ['maxTemporaryLockouts negative', { ...GOOD, maxTemporaryLockouts: -1 }], ['maxTemporaryLockouts absurd', { ...GOOD, maxTemporaryLockouts: 10 ** 6 }],
    ['an unknown setting', { ...GOOD, permanentLockout: true }], ['a missing setting', (({ lockSeconds: _l, ...rest }) => rest)(GOOD)],
    ['not an object', 'x'], ['a list', []], ['null', null], ['wrong schema', { ...GOOD, schema: 2 }],
  ];
  it.each(BAD)('refuses %s, in plain words that name the file', (_label, raw) => {
    expect(() => checkLoginProtectionConfig(raw)).toThrow(LoginProtectionConfigError);
    try { checkLoginProtectionConfig(raw); } catch (e) { expect((e as Error).message).toMatch(/login-protection\.json|sign-in protection/i); expect((e as Error).message).not.toMatch(/at \w|\.ts:/); }
  });

  it('refuses a file that is missing, not JSON, or unreadable, with the same plain error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-'));
    try {
      expect(() => loadLoginProtectionConfig(path.join(dir, 'nope.json'))).toThrow(/was not found/);
      fs.writeFileSync(path.join(dir, 'bad.json'), '{"failedAttempts":');
      expect(() => loadLoginProtectionConfig(path.join(dir, 'bad.json'))).toThrow(/not valid JSON/);
      expect(() => loadLoginProtectionConfig(dir)).toThrow(LoginProtectionConfigError);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the routes, as an administrator', () => {
  it('says plainly that wrong passwords are not limited yet', async () => {
    const s = await realm();
    const res = await s.call('get', '/api/security/login-protection', { session: s.admin.session });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ on: false, matches: false, wanted: { failedAttempts: 3, lockSeconds: 90 } });
    expect(res.body.summary).toMatch(/not limited/i);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
    expect(puts(s)).toHaveLength(0);
  });

  it('turns it on: writes exactly the nine fields, keeps every other realm setting, and reads the realm back', async () => {
    const s = await realm();
    const before = JSON.parse(JSON.stringify(s.kc.realm)) as Record<string, unknown>;
    const res = await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ on: true, matches: true, changed: true, failedAttempts: 3, lockSeconds: 90 });
    expect(res.body.summary).toMatch(/3 wrong tries.*90 seconds/i);
    const sent = puts(s);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0].body as object).sort()).toEqual(REALM_FIELDS);
    expect(sent[0].bearer).toBe(s.admin.token);
    // The realm now holds the limit...
    expect(s.kc.realm).toMatchObject({ bruteForceProtected: true, permanentLockout: false, failureFactor: 3, waitIncrementSeconds: 90, maxFailureWaitSeconds: 90, minimumQuickLoginWaitSeconds: 90 });
    // ...and everything else is as it was.
    for (const key of Object.keys(before).filter((k) => !REALM_FIELDS.includes(k))) expect(s.kc.realm[key], key).toEqual(before[key]);
    expect(s.kc.calls.filter((c) => c.method === 'GET' && c.path === '').length).toBeGreaterThanOrEqual(2);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
  });

  it('then says it is on, and a second "turn on" changes nothing and sends nothing', async () => {
    const s = await realm();
    await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    const status = await s.call('get', '/api/security/login-protection', { session: s.admin.session });
    expect(status.body).toMatchObject({ on: true, matches: true, failedAttempts: 3, lockSeconds: 90 });
    const again = await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ matches: true, changed: false });
    expect(puts(s)).toHaveLength(1);
  });

  it('notices a realm that is on but with other numbers (or locks for good) and does not call that "matching"', async () => {
    const s = await realm();
    Object.assign(s.kc.realm, { bruteForceProtected: true, failureFactor: 30 });
    const other = await s.call('get', '/api/security/login-protection', { session: s.admin.session });
    expect(other.body).toMatchObject({ on: true, matches: false, failedAttempts: 30 });
    Object.assign(s.kc.realm, { permanentLockout: true });
    const forever = await s.call('get', '/api/security/login-protection', { session: s.admin.session });
    expect(forever.body.matches).toBe(false);
    expect(forever.body.summary).toMatch(/until an administrator/i);
    const fixed = await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    expect(fixed.body).toMatchObject({ matches: true, changed: true });
    expect(s.kc.realm.permanentLockout).toBe(false);
  });

  it('writes one line to the record for a change: who, what, no token and no full address', async () => {
    const s = await realm();
    const had = recordLines().length;
    await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    const mine = recordLines().slice(had).filter((l) => l.action === 'login-protection.apply');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ actor: 'alice', outcome: 'done' });
    expect(JSON.stringify(mine[0])).not.toContain(s.admin.token);
  });
});

describe('who may use the routes', () => {
  const dev = (s: Awaited<ReturnType<typeof realm>>) => s.signIn({ sub: DEV_ID, preferred_username: 'dave', [s.idp.roleClaim]: [s.idp.developerRole] });

  it('refuses a developer (403) and nobody (401), and never calls Keycloak', async () => {
    const s = await realm();
    const d = await dev(s);
    const before = s.kc.calls.length;
    for (const [method, url] of [['get', '/api/security/login-protection'], ['post', '/api/security/login-protection/apply']] as const) {
      expect((await s.call(method, url, { session: d.session, body: {} })).status, `developer ${url}`).toBe(403);
      expect((await s.call(method, url, { body: {} })).status, `nobody ${url}`).toBe(401);
    }
    expect(s.kc.calls.length).toBe(before);
  });

  it('explains in plain words when the administrator lacks the Keycloak rights, with the role names only behind a fold', async () => {
    const s = await realm();
    s.kc.realmRoles.clear();
    const read = await s.call('get', '/api/security/login-protection', { session: s.admin.session });
    expect(read.status).toBe(403);
    expect(read.body.code).toBe('KEYCLOAK_PERMISSION');
    expect(read.body.error).not.toMatch(/manage-realm|view-realm/);
    expect(read.body.detail).toMatch(/manage-realm/);
    expect(read.body.detail).toMatch(/view-realm/);
    s.kc.realmRoles.add('view-realm');
    const write = await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    expect(write.status).toBe(403);
    expect(write.body.code).toBe('KEYCLOAK_PERMISSION');
    expect(s.kc.realm.bruteForceProtected).toBe(false);
    expect(leaks(write.body, s.admin.token)).toEqual([]);
  });
});

describe('when Keycloak does not do what was asked', () => {
  it('says so when Keycloak accepts the change and does not keep it, and records a failure', async () => {
    const s = await realm();
    s.kc.ignoreRealmWrite = true;
    const had = recordLines().length;
    const res = await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/did not keep|not take|did not apply/i);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
    expect(recordLines().slice(had).some((l) => l.action === 'login-protection.apply' && l.outcome === 'failed')).toBe(true);
  });

  it('refuses to write when the realm that answers is not the realm named in the settings', async () => {
    const s = await realm();
    s.kc.realm.realm = 'some-other-realm';
    const res = await s.call('post', '/api/security/login-protection/apply', { session: s.admin.session, body: {} });
    expect(res.status).toBeGreaterThanOrEqual(502);
    expect(puts(s)).toHaveLength(0);
    const read = await s.call('get', '/api/security/login-protection', { session: s.admin.session });
    expect(read.status).toBeGreaterThanOrEqual(502);
  });

  it('answers 503 in plain words when the settings file is broken, and does not touch Keycloak', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-file-'));
    const file = path.join(dir, 'login-protection.json');
    fs.writeFileSync(file, JSON.stringify({ ...GOOD, failedAttempts: 0 }));
    try {
      const s = await realm({ loginProtectionFile: file });
      const before = s.kc.calls.length;
      for (const [method, url] of [['get', '/api/security/login-protection'], ['post', '/api/security/login-protection/apply']] as const) {
        const res = await s.call(method, url, { session: s.admin.session, body: {} });
        expect(res.status, url).toBe(503);
        expect(res.body.error).toMatch(/login-protection\.json/);
        expect(leaks(res.body, s.admin.token)).toEqual([]);
      }
      expect(s.kc.calls.length).toBe(before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
