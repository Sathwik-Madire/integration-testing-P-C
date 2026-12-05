import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_HEADER } from '../../shared/types.js';
import { ADMIN_ID, cleanupHarness, DEV_ID, realm } from './people-harness.js';

/**
 * Attack round 1 against the sign-in protection routes. Every test names the attack. A refusal must leave Keycloak untouched (no call at all, or no change),
 * say so in plain words and never show a token, a stack or an internal address.
 */
afterEach(cleanupHarness);

const READ = '/api/security/login-protection';
const APPLY = '/api/security/login-protection/apply';
const ROUTES: [method: 'get' | 'post', url: string, body?: unknown][] = [['get', READ], ['post', APPLY, {}]];
const FIELDS = ['bruteForceProtected', 'failureFactor', 'maxDeltaTimeSeconds', 'maxFailureWaitSeconds', 'maxTemporaryLockouts', 'minimumQuickLoginWaitSeconds', 'permanentLockout', 'quickLoginCheckMilliSeconds', 'waitIncrementSeconds'];
const developer = (s: Awaited<ReturnType<typeof realm>>) => s.signIn({ sub: DEV_ID, preferred_username: 'dave', [s.idp.roleClaim]: [s.idp.developerRole] });
const leaks = (body: unknown, token: string): string[] => [token, 'Object.<anonymous>', 'node_modules', 'at async', '/admin/realms', 'smtpServer', 'smtp.example.test', 'loginTheme'].filter((t) => JSON.stringify(body).includes(t));
const puts = (s: Awaited<ReturnType<typeof realm>>) => s.kc.calls.filter((c) => c.method === 'PUT');

describe('attack 1.1: a developer or nobody reaching the routes by another spelling or verb', () => {
  const SPELLINGS = ['/api/SECURITY/login-protection', '/api/Security/Login-Protection', '/api/security/login-protection/', '/api/security/login-protection//', '//api/security/login-protection', '/api/%73ecurity/login-protection', '/api/security%2flogin-protection',
    '/api/security/login-protection/%2e%2e/login-protection', '/api/security/login-protection;x=1', '/api/security/login-protection?_method=POST', '/api/security/./login-protection', '/api/security/login-protection%00', '/api/security/login-protection/apply/', '/api/Security/Login-Protection/Apply'];

  it('is refused for every spelling, with the method-override headers, HEAD and OPTIONS, and Keycloak is never called', async () => {
    const s = await realm();
    const dev = await developer(s);
    const before = s.kc.calls.length;
    for (const url of SPELLINGS) {
      for (const who of [{ session: dev.session }, {}]) {
        for (const method of ['get', 'post'] as const) {
          const res = await s.call(method, url, { ...who, body: {} });
          expect(res.status, `${method} ${url}`).toBeGreaterThanOrEqual(400);
          expect(res.status, `${method} ${url}`).toBeLessThan(500);
        }
      }
    }
    for (const [method, url, body] of ROUTES) {
      for (const override of ['GET', 'HEAD', 'OPTIONS', 'get', 'PUT', 'DELETE']) {
        const res = await s.call(method, url, { session: dev.session, body, headers: { 'X-HTTP-Method-Override': override, 'X-Method-Override': override, 'X-HTTP-Method': override } });
        expect(res.status, `${method} ${url} override ${override}`).toBe(403);
      }
    }
    for (const verb of ['head', 'options', 'put', 'delete', 'patch'] as const) {
      for (const url of [READ, APPLY]) {
        const res = await s.call(verb, url, { session: dev.session });
        expect(res.status, `${verb} ${url}`).toBeGreaterThanOrEqual(400);
        const nobody = await s.call(verb, url, {});
        expect(nobody.status, `nobody ${verb} ${url}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(s.kc.calls.length).toBe(before);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });

  it('a read-only verb does not reach the apply route, and apply does not answer a GET', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    const get = await s.call('get', APPLY, { session: s.admin.session });
    expect(get.status).toBeGreaterThanOrEqual(400);
    expect(s.kc.calls.length).toBe(before);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });
});

describe('attack 1.2: a request that comes from another web page or host', () => {
  it('is refused for the change with a foreign, null or missing Origin, or a foreign Host, and changes nothing', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    const foreign: Record<string, string>[] = [{ Origin: 'https://evil.example' }, { Origin: 'null' }, { Origin: 'http://127.0.0.1.evil.example' }, { Host: 'evil.example' }, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, { Origin: '' }];
    for (const headers of foreign) {
      const res = await s.call('post', APPLY, { session: s.admin.session, body: {}, headers });
      expect(res.status, `post ${JSON.stringify(headers)}`).toBeGreaterThanOrEqual(400);
    }
    expect(s.kc.calls.length).toBe(before);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });

  it('does not answer a read from a foreign page either', async () => {
    const s = await realm();
    const res = await s.call('get', READ, { session: s.admin.session, headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toContain('wanted');
  });
});

describe('attack 1.3: the page cannot choose the numbers or the fields', () => {
  const BODIES: [label: string, body: unknown][] = [
    ['the numbers', { failedAttempts: 1000, lockSeconds: 1 }], ['a realm field', { bruteForceProtected: false }], ['another realm', { realm: 'master' }],
    ['a whole realm', { realm: 'orkest-ai', bruteForceProtected: false, sslRequired: 'none', registrationAllowed: true }], ['the prototype', JSON.parse('{"__proto__":{"lockSeconds":1}}')],
    ['a list', []], ['a string', 'x'], ['a number', 7], ['an extra key', { confirm: true }],
  ];
  it.each(BODIES)('refuses a body that carries %s, in plain words, and sends nothing to Keycloak', async (_label, body) => {
    const s = await realm();
    const before = s.kc.calls.length;
    // The body goes out as raw JSON text, so a bare number or string is sent as it is.
    const res = await s.call('post', APPLY, { session: s.admin.session, headers: { 'content-type': 'application/json' } }).send(JSON.stringify(body));
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(leaks(res.body, s.admin.token)).toEqual([]);
    expect(s.kc.calls.length).toBe(before);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });

  it('refuses a body that is not JSON, or JSON sent as the wrong type, and a very large one', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    for (const [type, raw] of [['application/json', '{"a":'], ['text/plain', '{"failedAttempts":1}'], ['application/x-www-form-urlencoded', 'failedAttempts=1&lockSeconds=1'], ['application/json', `{"x":"${'a'.repeat(3_000_000)}"}`]] as const) {
      const res = await s.call('post', APPLY, { session: s.admin.session, headers: { 'content-type': type } }).send(raw);
      expect(res.status, `${type} ${raw.slice(0, 20)}`).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    expect(s.kc.calls.length).toBe(before);
  });

  it('forwards no query string and no path part from the page to Keycloak', async () => {
    const s = await realm();
    for (const q of ['?realm=master', '?failureFactor=1&waitIncrementSeconds=1', '?%00=%00', `?x=${'a'.repeat(5000)}`, '?bruteForceProtected=false']) {
      await s.call('get', `${READ}${q}`, { session: s.admin.session });
      await s.call('post', `${APPLY}${q}`, { session: s.admin.session, body: {} });
    }
    expect(s.kc.calls.every((c) => c.path === '' && [...c.query.keys()].length === 0)).toBe(true);
    expect(puts(s).every((c) => Object.keys(c.body as object).sort().join() === FIELDS.join())).toBe(true);
  });
});

describe('attack 1.4: Keycloak answering wrongly', () => {
  const BODY = (token: string) => `Internal error for Bearer ${token}\n    at Object.<anonymous> (C:\\keycloak\\node_modules\\x.js:1:1)\n    at async run (/admin/realms/orkest-ai)`;

  it('a 4xx or 5xx with a token and a stack in its body shows neither, only plain words, and writes nothing', async () => {
    const s = await realm();
    for (const status of [500, 502, 503, 429, 400, 418, 401, 404]) {
      s.kc.override = () => ({ status, body: BODY(s.admin.token) });
      for (const [method, url, body] of ROUTES) {
        const res = await s.call(method, url, { session: s.admin.session, body });
        expect(res.status, `${method} ${url} answered ${status}`).toBeGreaterThanOrEqual(400);
        expect(typeof res.body.error).toBe('string');
        expect(leaks(res.body, s.admin.token), `${method} ${url} answered ${status}`).toEqual([]);
      }
    }
    expect(puts(s)).toHaveLength(0);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });

  it('a 200 that is not a realm (a login page, a list, nothing, a string) is an error and never "protection is off" or "on"', async () => {
    const s = await realm();
    for (const forged of ['<html>login</html>', '[]', 'null', '"x"', '123', '', '{}', '{"realm":5}', '{"realm":["orkest-ai"]}', '{"bruteForceProtected":true}']) {
      s.kc.override = (r) => (r.method === 'GET' && r.path === '' ? { status: 200, body: forged } : undefined);
      for (const [method, url, body] of ROUTES) {
        const res = await s.call(method, url, { session: s.admin.session, body });
        expect(res.status, `${method} ${url} answered ${JSON.stringify(forged)}`).toBeGreaterThanOrEqual(500);
        expect(res.body.on).toBeUndefined();
        expect(res.body.matches).toBeUndefined();
      }
    }
    expect(puts(s)).toHaveLength(0);
  });

  it('a huge answer is refused, not parsed', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.method === 'GET' && r.path === '' ? { status: 200, body: JSON.stringify({ realm: 'orkest-ai', filler: 'x'.repeat(2_000_000) }) } : undefined);
    const res = await s.call('get', READ, { session: s.admin.session });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
  });

  it('a call that never answers ends in plain words, and the next change then goes through', async () => {
    const s = await realm();
    let hang = true;
    s.kc.override = (r) => (hang && r.path === '' ? new Promise(() => undefined) : undefined);
    const first = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(first.status).toBe(503);
    expect(leaks(first.body, s.admin.token)).toEqual([]);
    hang = false;
    const second = await s.call('post', APPLY, { session: s.admin.session, body: {} });
    expect(second.status).toBe(200);
    expect(second.body.matches).toBe(true);
  }, 30_000);

  it('Keycloak down (no connection) is a plain "cannot reach" message', async () => {
    const s = await realm();
    s.kc.down = true;
    for (const [method, url, body] of ROUTES) {
      const res = await s.call(method, url, { session: s.admin.session, body });
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/cannot reach/i);
      expect(leaks(res.body, s.admin.token)).toEqual([]);
    }
  });
});

describe('attack 1.5: replaying a session that is over', () => {
  it('a signed-out session, a forged or altered one, and one idle past the limit are all refused on both routes', async () => {
    const s = await realm();
    const out = await s.signIn({ sub: ADMIN_ID, preferred_username: 'alice', [s.idp.roleClaim]: [s.idp.adminRole] });
    expect((await s.call('post', '/api/auth/logout', { session: out.session })).status).toBe(200);
    const before = s.kc.calls.length;
    for (const [method, url, body] of ROUTES) {
      expect((await s.call(method, url, { session: out.session, body })).status, `signed out ${method} ${url}`).toBe(401);
      expect((await s.call(method, url, { session: crypto.randomBytes(32).toString('hex'), body })).status, `forged ${method} ${url}`).toBe(401);
      expect((await s.call(method, url, { headers: { [SESSION_HEADER]: `${s.admin.session}x` }, body })).status, `altered ${method} ${url}`).toBe(401);
    }
    expect(s.kc.calls.length).toBe(before);
    s.clock.now += (s.cfg.sessionIdleSeconds + 1) * 1000;
    for (const [method, url, body] of ROUTES) expect((await s.call(method, url, { session: s.admin.session, body })).status, `idle ${method} ${url}`).toBe(401);
    expect(s.kc.calls.length).toBe(before);
    expect(s.kc.realm.bruteForceProtected).toBe(false);
  });
});

describe('attack 1.6: two administrators pressing "Turn on" at the same moment', () => {
  it('make one write and one "already on", and the realm ends exactly as asked', async () => {
    const s = await realm();
    const b = s.kc.add({ email: 'bob@example.test', roles: [s.idp.adminRole] });
    const bob = await s.signIn({ sub: b.id, preferred_username: 'bob', [s.idp.roleClaim]: [s.idp.adminRole] });
    const [one, two] = await Promise.all([
      s.call('post', APPLY, { session: s.admin.session, body: {} }),
      s.call('post', APPLY, { session: bob.session, body: {} }),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect([one.body.changed, two.body.changed].sort()).toEqual([false, true]);
    expect(puts(s)).toHaveLength(1);
    expect(s.kc.realm).toMatchObject({ bruteForceProtected: true, failureFactor: 3, waitIncrementSeconds: 90 });
  });
});
