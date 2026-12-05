import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadLoginProtectionConfig, LoginProtection } from '../src/auth/login-protection.js';
import { PeopleError } from '../src/auth/keycloak-admin.js';
import { auditFile, build, cleanupHarness, realm } from './people-harness.js';

/**
 * Attack round 2 against the sign-in protection: a different set from round 1. Hostile realm contents and wrong types, partial failure during a change, realm
 * names that look right and are not, a record that cannot be written, many requests at once, a settings file changed between requests, and response headers.
 */
afterEach(cleanupHarness);

const READ = '/api/security/login-protection';
const APPLY = '/api/security/login-protection/apply';
const FIELDS = ['bruteForceProtected', 'failureFactor', 'maxDeltaTimeSeconds', 'maxFailureWaitSeconds', 'maxTemporaryLockouts', 'minimumQuickLoginWaitSeconds', 'permanentLockout', 'quickLoginCheckMilliSeconds', 'waitIncrementSeconds'];
const GOOD = { _comment: 'x', schema: 1, failedAttempts: 3, lockSeconds: 90, quickLoginCheckMilliSeconds: 1000, failureResetSeconds: 900, maxTemporaryLockouts: 0 };
const leaks = (body: unknown, token: string): string[] => [token, 'Object.<anonymous>', 'node_modules', 'at async', '/admin/realms', 'smtpServer', 'smtp.example.test', 'loginTheme'].filter((t) => JSON.stringify(body).includes(t));
const puts = (s: Awaited<ReturnType<typeof realm>>) => s.kc.calls.filter((c) => c.method === 'PUT');
const recordLines = (): Record<string, unknown>[] => (fs.existsSync(auditFile()) ? fs.readFileSync(auditFile(), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);

describe('attack 2.1: a realm whose contents are hostile or the wrong type', () => {
  it('never reads "on" or "matching" from a value of the wrong type, and the change sends only the nine fields', async () => {
    const s = await realm();
    const WRONG: Record<string, unknown>[] = [
      { bruteForceProtected: 'true', failureFactor: 3, waitIncrementSeconds: 90 }, { bruteForceProtected: 1, failureFactor: '3' }, { bruteForceProtected: true, failureFactor: 3.5 },
      { bruteForceProtected: true, failureFactor: [3], waitIncrementSeconds: { valueOf: 90 } }, { bruteForceProtected: true, failureFactor: null, waitIncrementSeconds: null },
      { bruteForceProtected: true, failureFactor: 3, waitIncrementSeconds: 90, maxFailureWaitSeconds: 900 }, { bruteForceProtected: true, permanentLockout: 'false' },
    ];
    for (const weird of WRONG) {
      Object.assign(s.kc.realm, { bruteForceProtected: false, permanentLockout: false, failureFactor: 30, waitIncrementSeconds: 60, maxFailureWaitSeconds: 900, ...weird });
      const read = await s.call('get', READ, { session: s.admin.session });
      expect(read.status, JSON.stringify(weird)).toBe(200);
      expect(read.body.matches, JSON.stringify(weird)).toBe(false);
      const done = await s.call('post', APPLY, { session: s.admin.session, body: {} });
      expect(done.status, JSON.stringify(weird)).toBe(200);
      expect(done.body).toMatchObject({ matches: true, changed: true });
    }
    expect(puts(s).every((c) => Object.keys(c.body as object).sort().join() === FIELDS.join())).toBe(true);
  });

  it('a realm that holds a __proto__ or constructor field, or a huge unrelated field, changes nothing about the nine fields and pollutes nothing', async () => {
    const s = await realm();
    s.kc.realm = JSON.parse(JSON.stringify({ ...s.kc.realm })) as Record<string, unknown>;
    Object.defineProperty(s.kc.realm, '__proto__', { value: { lockSeconds: 1, bruteForceProtected: true }, enumerable: true, configurable: true, writable: true });
    Object.defineProperty(s.kc.realm, 'constructor', { value: { prototype: { failureFactor: 1 } }, enumerable: true, configurable: true, writable: true });
    s.kc.realm.attributes = { big: 'x'.repeat(200_000) };
    const done = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ matches: true, failedAttempts: 3, lockSeconds: 90 });
    for (const sent of puts(s)) expect(JSON.stringify(sent.body)).not.toMatch(/__proto__|constructor|big/);
    expect(({} as Record<string, unknown>).lockSeconds).toBeUndefined();
    expect(({} as Record<string, unknown>).failureFactor).toBeUndefined();
  });

  it('sends the administrator token only in the Authorization header, never in a body or an address', async () => {
    const s = await realm();
    await s.call('post', APPLY, { session: s.admin.session, body: {} });
    for (const c of s.kc.calls) {
      expect(c.bearer).toBe(s.admin.token);
      expect(JSON.stringify(c.body ?? '')).not.toContain(s.admin.token);
      expect(c.query.toString()).not.toContain(s.admin.token);
    }
  });
});

describe('attack 2.2: a change that goes wrong half way', () => {
  it('Keycloak refusing the write leaves the realm as it was, says so in plain words and records a failure', async () => {
    const s = await realm();
    const had = recordLines().length;
    for (const status of [500, 400, 401, 404, 409, 429]) {
      s.kc.override = (r) => (r.method === 'PUT' && r.path === '' ? { status, body: `Bearer ${s.admin.token} at async x (/admin/realms/orkest-ai)` } : undefined);
      const res = await s.call('post', APPLY, { session: s.admin.session, body: {} });
      expect(res.status, `PUT answered ${status}`).toBeGreaterThanOrEqual(400);
      expect(typeof res.body.error).toBe('string');
      expect(leaks(res.body, s.admin.token), `PUT answered ${status}`).toEqual([]);
    }
    expect(s.kc.realm.bruteForceProtected).toBe(false);
    expect(s.kc.realm.failureFactor).toBe(30);
    expect(recordLines().slice(had).filter((l) => l.outcome === 'failed')).toHaveLength(6);
  });

  it('a write refused for missing rights is "refused" in the record and explains how to get the rights, in a fold', async () => {
    const s = await realm();
    s.kc.realmRoles.delete('manage-realm');
    const had = recordLines().length;
    const res = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('KEYCLOAK_PERMISSION');
    expect(res.body.detail).toMatch(/manage-realm/);
    expect(recordLines().slice(had).some((l) => l.outcome === 'refused')).toBe(true);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });

  it('a read-back that fails, or that shows another realm, is an error and never a success', async () => {
    const s = await realm();
    let gets = 0;
    s.kc.override = (r) => {
      if (r.method !== 'GET' || r.path !== '') return undefined;
      gets += 1;
      return gets >= 2 ? { status: 500, body: 'down' } : undefined;
    };
    const down = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(down.status).toBeGreaterThanOrEqual(500);
    expect(down.body.matches).toBeUndefined();
    expect(down.body.changed).toBeUndefined();

    gets = 0;
    s.kc.realm.bruteForceProtected = false;
    s.kc.override = (r) => {
      if (r.method !== 'GET' || r.path !== '') return undefined;
      gets += 1;
      return gets >= 2 ? { status: 200, body: JSON.stringify({ ...s.kc.realm, realm: 'master', bruteForceProtected: true, failureFactor: 3, waitIncrementSeconds: 90, maxFailureWaitSeconds: 90, minimumQuickLoginWaitSeconds: 90, maxDeltaTimeSeconds: 900, quickLoginCheckMilliSeconds: 1000, permanentLockout: false, maxTemporaryLockouts: 0 }) } : undefined;
    };
    const other = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(other.status).toBeGreaterThanOrEqual(500);
    expect(other.body.changed).toBeUndefined();
  });
});

describe('attack 2.3: a realm name that looks right and is not', () => {
  const LOOKALIKES = [undefined, 5, ['orkest-ai'], null, 'Orkest-AI', 'orkest-ai ', ' orkest-ai', 'orkest‑ai', 'orkest-ai\u0000', 'orkest-ai/../master', 'master', ''];
  it('is refused on a read and on a change, with nothing written', async () => {
    const s = await realm();
    for (const name of LOOKALIKES) {
      if (name === undefined) delete s.kc.realm.realm; else s.kc.realm.realm = name;
      const read = await s.call('get', READ, { session: s.admin.session });
      expect(read.status, `read ${JSON.stringify(name)}`).toBeGreaterThanOrEqual(500);
      expect(read.body.on).toBeUndefined();
      const done = await s.call('post', APPLY, { session: s.admin.session, body: {} });
      expect(done.status, `change ${JSON.stringify(name)}`).toBeGreaterThanOrEqual(500);
    }
    expect(puts(s)).toHaveLength(0);
  });

  it('an issuer that does not look like a Keycloak realm address makes both routes say so, and nothing is sent', async () => {
    const s = build();
    for (const issuer of ['https://kc.example.test/', 'https://kc.example.test/auth', 'https://kc.example.test/realms', 'https://kc.example.test/realms/']) {
      const lp = new LoginProtection({ cfg: { ...s.cfg, issuer }, transport: s.kc.transport, protection: loadLoginProtectionConfig() });
      await expect(lp.status('eyJtest'), issuer).rejects.toMatchObject({ status: 503 });
      await expect(lp.apply('eyJtest', { subject: 'x', username: 'x' }), issuer).rejects.toBeInstanceOf(PeopleError);
    }
    expect(s.kc.calls).toHaveLength(0);
  });
});

describe('attack 2.4: the record', () => {
  it('a record that cannot be written does not undo the change or hide the answer', async () => {
    const s = build();
    const lp = new LoginProtection({ cfg: s.cfg, transport: s.kc.transport, protection: loadLoginProtectionConfig(), audit: () => { throw new Error('disk full'); } });
    const result = await lp.apply('eyJtest', { subject: 'x', username: 'x' });
    expect(result).toMatchObject({ matches: true, changed: true });
    expect(s.kc.realm.bruteForceProtected).toBe(true);
  });

  it('a user name with a line break or JSON in it cannot make a second record line or a forged one', async () => {
    const s = await realm();
    const evil = await s.signIn({ sub: '00000000-0000-4000-8000-0000000000aa', preferred_username: 'eve\n{"action":"login-protection.apply","outcome":"done","actor":"alice"}', [s.idp.roleClaim]: [s.idp.adminRole] });
    const had = recordLines().length;
    const res = await s.call('post', APPLY, { session: evil.session, body: {} });
    if (res.status === 200) {
      const added = recordLines().slice(had);
      expect(added).toHaveLength(1);
      expect(added[0].actor).not.toBe('alice');
      expect(JSON.stringify(added[0])).not.toContain(evil.token);
    } else {
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });
});

describe('attack 2.5: many requests at once', () => {
  it('twenty reads and three changes together leave one write and a realm exactly as asked', async () => {
    const s = await realm();
    const calls = [
      ...Array.from({ length: 20 }, () => s.call('get', READ, { session: s.admin.session })),
      ...Array.from({ length: 3 }, () => s.call('post', APPLY, { session: s.admin.session, body: {} })),
    ];
    const answers = await Promise.all(calls);
    expect(answers.every((a) => a.status === 200)).toBe(true);
    expect(puts(s)).toHaveLength(1);
    expect(s.kc.realm).toMatchObject({ bruteForceProtected: true, failureFactor: 3, waitIncrementSeconds: 90, maxFailureWaitSeconds: 90 });
  });

  it('thirty reads and ten changes in a row never write more than once', async () => {
    const s = await realm();
    for (let i = 0; i < 30; i++) expect((await s.call('get', READ, { session: s.admin.session })).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await s.call('post', APPLY, { session: s.admin.session, body: {} })).status).toBe(200);
    expect(puts(s)).toHaveLength(1);
  });
});

describe('attack 2.6: the settings file changed between requests', () => {
  const withFile = async (work: (file: string, s: Awaited<ReturnType<typeof realm>>) => Promise<void>): Promise<void> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp2-'));
    const file = path.join(dir, 'login-protection.json');
    fs.writeFileSync(file, JSON.stringify(GOOD));
    try { await work(file, await realm({ loginProtectionFile: file })); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };

  it('a new number applies at once without a restart; a broken file then stops everything with plain words and no call to Keycloak', async () => {
    await withFile(async (file, s) => {
      expect((await s.call('post', APPLY, { session: s.admin.session, body: {} })).body.matches).toBe(true);
      fs.writeFileSync(file, JSON.stringify({ ...GOOD, failedAttempts: 5, lockSeconds: 120, failureResetSeconds: 1800 }));
      const status = await s.call('get', READ, { session: s.admin.session });
      expect(status.body).toMatchObject({ matches: false, wanted: { failedAttempts: 5, lockSeconds: 120 } });
      const done = await s.call('post', APPLY, { session: s.admin.session, body: {} });
      expect(done.body).toMatchObject({ matches: true, changed: true, failedAttempts: 5, lockSeconds: 120 });
      expect(s.kc.realm).toMatchObject({ failureFactor: 5, waitIncrementSeconds: 120, maxFailureWaitSeconds: 120, maxDeltaTimeSeconds: 1800 });
      const before = s.kc.calls.length;
      fs.writeFileSync(file, '﻿' + JSON.stringify(GOOD));
      for (const [method, url] of [['get', READ], ['post', APPLY]] as const) {
        const res = await s.call(method, url, { session: s.admin.session, body: {} });
        expect(res.status, `BOM ${url}`).toBe(503);
        expect(res.body.error).toMatch(/login-protection\.json/);
      }
      expect(s.kc.calls.length).toBe(before);
    });
  });

  it('a file that tries to turn the lock into something else is refused with plain words and nothing is sent: duplicate keys keep the last and the limits judge it, a lock that outlasts its reset, extra fields, absurd or broken text', async () => {
    await withFile(async (file, s) => {
      const before = s.kc.calls.length;
      const BAD = [
        '{"schema":1,"failedAttempts":3,"lockSeconds":90,"lockSeconds":1,"quickLoginCheckMilliSeconds":1000,"failureResetSeconds":900,"maxTemporaryLockouts":0}',
        JSON.stringify({ ...GOOD, lockSeconds: 3600, failureResetSeconds: 3000 }),
        JSON.stringify({ ...GOOD, permanentLockout: true }),
        JSON.stringify({ ...GOOD, failedAttempts: 1e9 }),
        '{"schema":1,"failedAttempts":3,"lockSeconds":90,"quickLoginCheckMilliSeconds":1000,"failureResetSeconds":900,"maxTemporaryLockouts":0}x',
        '[]', 'null', '', '{"schema":1}',
      ];
      for (const text of BAD) {
        fs.writeFileSync(file, text);
        const res = await s.call('post', APPLY, { session: s.admin.session, body: {} });
        expect(res.status, text).toBe(503);
        expect(res.body.error, text).toMatch(/login-protection\.json/);
        expect(leaks(res.body, s.admin.token)).toEqual([]);
      }
      expect(s.kc.calls.length).toBe(before);
      expect(puts(s)).toHaveLength(0);
    });
  });

  it('a valid file written with exponents (3e0, 9e1) means the same numbers', async () => {
    await withFile(async (file, s) => {
      fs.writeFileSync(file, '{"schema":1,"failedAttempts":3e0,"lockSeconds":9e1,"quickLoginCheckMilliSeconds":1e3,"failureResetSeconds":9e2,"maxTemporaryLockouts":0}');
      const res = await s.call('post', APPLY, { session: s.admin.session, body: {} });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ matches: true, failedAttempts: 3, lockSeconds: 90 });
    });
  });
});

describe('attack 2.7: what the answers and headers tell a browser', () => {
  it('both routes say "do not store" and set no cookie and no cross-site permission', async () => {
    const s = await realm();
    for (const [method, url, body] of [['get', READ, undefined], ['post', APPLY, {}]] as const) {
      const res = await s.call(method, url, { session: s.admin.session, body });
      expect(res.status).toBe(200);
      expect(String(res.headers['cache-control'] ?? '')).toMatch(/no-store/);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('answers contain only the documented keys: no realm field, no secret, no address', async () => {
    const s = await realm();
    const read = await s.call('get', READ, { session: s.admin.session });
    expect(Object.keys(read.body).sort()).toEqual(['failedAttempts', 'lockSeconds', 'matches', 'on', 'summary', 'technical', 'wanted']);
    const done = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(Object.keys(done.body).sort()).toEqual(['changed', 'failedAttempts', 'lockSeconds', 'matches', 'on', 'summary', 'technical', 'wanted']);
    expect(leaks(done.body, s.admin.token)).toEqual([]);
  });
});
