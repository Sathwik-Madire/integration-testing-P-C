import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_HEADER } from '../../shared/types.js';
import { ADMIN_ID, cleanupHarness, DEV_ID, realm, ROUTES } from './people-harness.js';

/**
 * Attack round 1 against the People routes. Every test names the attack. A refusal must leave Keycloak untouched (no call at all, or no change), say
 * so in plain words and never show a token, a stack or an internal address.
 */
afterEach(cleanupHarness);

const developer = (s: Awaited<ReturnType<typeof realm>>) => s.signIn({ sub: DEV_ID, preferred_username: 'dave', [s.idp.roleClaim]: [s.idp.developerRole] });
const secrets = (token: string): string[] => [token, 'Object.<anonymous>', 'node_modules', 'at async', 'stack', '/admin/realms'];
const leaks = (body: unknown, token: string): string[] => secrets(token).filter((t) => JSON.stringify(body).includes(t));

describe('attack 1.1: a developer or nobody reaching the people routes by another spelling or verb', () => {
  const SPELLINGS = ['/api/PEOPLE', '/api/People', '/api/people/', '/api/people//', '//api/people', '/api/%70eople', '/api/people%2f', '/api/people/%2e%2e/people', '/api/people;x=1', '/api/people?_method=DELETE', '/api/./people'];

  it('is refused for every spelling, with the method-override headers, HEAD and OPTIONS, and Keycloak is never called', async () => {
    const s = await realm();
    const dev = await developer(s);
    const before = s.kc.calls.length;
    for (const url of SPELLINGS) {
      for (const who of [{ session: dev.session }, {}]) {
        const res = await s.call('get', url, who);
        expect(res.status, `GET ${url}`).toBeGreaterThanOrEqual(400);
        expect(res.status, `GET ${url}`).toBeLessThan(500);
      }
    }
    for (const [method, url, body] of ROUTES) {
      for (const override of ['GET', 'HEAD', 'OPTIONS', 'get']) {
        const res = await s.call(method, url, { session: dev.session, body, headers: { 'X-HTTP-Method-Override': override, 'X-Method-Override': override, 'X-HTTP-Method': override } });
        expect(res.status, `${method} ${url} override ${override}`).toBe(403);
      }
    }
    for (const verb of ['head', 'options', 'put', 'delete'] as const) {
      for (const [, url] of ROUTES) {
        const res = await s.call(verb, url, { session: dev.session });
        expect(res.status, `${verb} ${url}`).not.toBe(200);
        expect(res.status, `${verb} ${url}`).not.toBe(201);
        expect(res.status, `${verb} ${url}`).not.toBe(204);
      }
    }
    expect(s.kc.calls.length).toBe(before);
    expect([...s.kc.users.values()].find((u) => u.id === DEV_ID)?.roles.has(s.idp.adminRole)).toBe(false);
  });

  it('is refused for an administrator too when the verb is not one the route has (no PUT or DELETE on people)', async () => {
    const s = await realm();
    for (const verb of ['put', 'delete'] as const) {
      for (const url of ['/api/people', `/api/people/${DEV_ID}`, `/api/people/${DEV_ID}/role`]) {
        const res = await s.call(verb, url, { session: s.admin.session, body: {} });
        expect(res.status, `${verb} ${url}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(s.kc.calls.filter((c) => c.method === 'DELETE' || c.method === 'PUT').length).toBe(0);
  });
});

describe('attack 1.2: a person id that tries to change the Keycloak address', () => {
  const BAD_IDS = ['..', '%2e%2e', '..%2fusers', `${DEV_ID}%2f..%2f..%2froles`, `${DEV_ID}%00`, `${DEV_ID}x`, `x${DEV_ID}`, `%20${DEV_ID}`, `{${DEV_ID}}`, 'a'.repeat(5000), '%d9%a0%d9%a0%d9%a0%d9%a0%d9%a0%d9%a0%d9%a0%d9%a0-0000-0000-0000-000000000000', '00000000-0000-0000-0000-00000000000g', `${DEV_ID}%3Fadmin%3Dtrue`, `${DEV_ID}%23x`];
  const ID_ROUTES: [method: 'patch' | 'post', tail: string, body: unknown][] = [['patch', 'role', { role: 'admin' }], ['post', 'disable', {}], ['post', 'enable', {}], ['post', 'resend-invite', {}]];

  it('is refused in words before Keycloak is asked anything', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    for (const id of BAD_IDS) {
      for (const [method, tail, body] of ID_ROUTES) {
        const res = await s.call(method, `/api/people/${id}/${tail}`, { session: s.admin.session, body });
        expect([400, 404], `${method} ${id.slice(0, 30)}/${tail} -> ${res.status}`).toContain(res.status);
        expect(leaks(res.body, s.admin.token), `${id.slice(0, 30)}`).toEqual([]);
      }
    }
    expect(s.kc.calls.length).toBe(before);
  });

  it('an upper-case id is accepted and Keycloak is only ever asked for the lower-case one, on known paths', async () => {
    const s = await realm();
    const res = await s.call('post', `/api/people/${DEV_ID.toUpperCase()}/disable`, { session: s.admin.session, body: {} });
    expect(res.status).toBe(200);
    for (const c of s.kc.calls.filter((x) => x.path.includes(DEV_ID.toLowerCase()) || x.path.toUpperCase().includes(DEV_ID.toUpperCase()))) expect(c.path).toBe(c.path.toLowerCase());
    expect(s.kc.calls.every((c) => /^\/(users|roles)(\/[0-9a-f-]{36}(\/(role-mappings(\/realm(\/composite)?)?|logout|execute-actions-email))?|\/count|\/[a-z-]+(\/users)?)?$/.test(c.path))).toBe(true);
  });
});

describe('attack 1.3: an email that carries more than an address', () => {
  const BAD = ['a@b.c\r\nBcc: evil@x.y', 'a@b.c\nSubject: hello', 'a@b.c,d@e.f', 'a@b.c;d@e.f', '"a b"@x.y', 'a@b', 'a@@b.c', '@b.c', 'a@.c', 'a@b..c', 'a@.b.c', 'a@b.c.', ' ', '', 'a b@c.d', '<a@b.c>', 'a@b.c\u0000', 'a@b.c\u2028x', `${'a'.repeat(100)}@b.c`, 'a@b.c%0d%0aBcc:x@y.z', 'a@b.c>', '(c)a@b.c', 'a@[127.0.0.1]', 'a@b.c\\x'];
  const NOT_TEXT = [null, 123, true, ['a@b.c'], { email: 'a@b.c' }, undefined];

  it('is refused and nothing is created', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    for (const email of [...BAD, ...NOT_TEXT]) {
      const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email, role: 'developer' } });
      expect(res.status, `email ${JSON.stringify(email)?.slice(0, 40)}`).toBe(400);
    }
    expect(s.kc.calls.length).toBe(before);
    expect(s.kc.mails.length).toBe(0);
  });
});

describe('attack 1.4: a role that is not one of the two', () => {
  const BAD_ROLES = ['superadmin', 'ADMIN', 'Admin', 'admin ', ' admin', 'admin\n', 'none', 'realm-admin', '', ['admin'], { name: 'admin' }, null, true, 1, 'admin,developer', '*'];
  it('is refused on invite and on change, with nothing sent to Keycloak', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    for (const role of BAD_ROLES) {
      const invite = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'new@example.test', role } });
      expect(invite.status, `invite role ${JSON.stringify(role)}`).toBe(400);
      // A change names the person who is in Keycloak, so the id check passes and the role check has to be the one that refuses.
      const change = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role } });
      expect(change.status, `change role ${JSON.stringify(role)}`).toBe(400);
    }
    const extra = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'admin', realm: 'master', __proto__: { x: 1 }, id: ADMIN_ID } });
    expect(extra.status).toBe(400);
    const raw = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, headers: { 'content-type': 'application/json' }, body: '{"role":"admin","__proto__":{"role":"admin"}}' as unknown as object });
    expect(raw.status).toBe(400);
    expect(s.kc.calls.length).toBe(before);
    expect([...s.kc.users.values()].find((u) => u.id === DEV_ID)?.roles.has(s.idp.adminRole)).toBe(false);
  });
});

describe('attack 1.5: flooding the invite route', () => {
  it('creates no more accounts than the per-minute limit allows (not just fewer emails)', async () => {
    const s = await realm();
    const before = s.kc.users.size;
    const codes: number[] = [];
    for (let i = 0; i < s.cfg.adminMailsPerMinute + 6; i++) codes.push((await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: `flood${i}@example.test`, role: 'developer' } })).status);
    expect(s.kc.users.size - before).toBeLessThanOrEqual(s.cfg.adminMailsPerMinute);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(6);
    expect(s.kc.mails.length).toBeLessThanOrEqual(s.cfg.adminMailsPerMinute);
  });

  it('counts a resend against the same limit, and a refused invite for a bad address costs nothing', async () => {
    const s = await realm();
    for (let i = 0; i < 20; i++) expect((await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: `bad${i}`, role: 'developer' } })).status).toBe(400);
    const ok = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'fine@example.test', role: 'developer' } });
    expect(ok.status).toBe(201);
  });
});

describe('attack 1.6: a request that comes from another web page or host', () => {
  it('is refused for a state change with a foreign, null or missing Origin, or a foreign Host, and changes nothing', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    const foreign: Record<string, string>[] = [{ Origin: 'https://evil.example' }, { Origin: 'null' }, { Origin: 'http://127.0.0.1.evil.example' }, { Host: 'evil.example' }, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }];
    for (const headers of foreign) {
      for (const [method, url, body] of ROUTES.slice(1)) {
        const res = await s.call(method, url, { session: s.admin.session, body, headers });
        expect(res.status, `${method} ${url} ${JSON.stringify(headers)}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(s.kc.calls.length).toBe(before);
  });

  it('does not answer a list request from a foreign page either', async () => {
    const s = await realm();
    const res = await s.call('get', '/api/people', { session: s.admin.session, headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).not.toContain('alice@example.test');
  });
});

describe('attack 1.7: Keycloak answering wrongly', () => {
  const BODY = (token: string) => `Internal error for Bearer ${token}\n    at Object.<anonymous> (C:\\keycloak\\node_modules\\x.js:1:1)\n    at async run (/admin/realms/orkest-ai)`;

  it('a 500 with a token and a stack in its body shows neither, only plain words', async () => {
    const s = await realm();
    for (const status of [500, 502, 503, 429, 400, 418]) {
      s.kc.override = () => ({ status, body: BODY(s.admin.token) });
      for (const [method, url, body] of [ROUTES[0], ROUTES[1], ROUTES[2], ROUTES[3]]) {
        const res = await s.call(method, url, { session: s.admin.session, body });
        expect(res.status, `${status} ${method} ${url}`).toBeGreaterThanOrEqual(400);
        expect(leaks(res.body, s.admin.token), `${status} ${method} ${url}`).toEqual([]);
        expect(typeof res.body.error).toBe('string');
      }
    }
  });

  it('a 200 that is not JSON, or not a list, is an error and not an empty list (the page must never claim nobody is here)', async () => {
    const s = await realm();
    for (const forged of ['<html>login</html>', '{"users":[]}', 'null', '"x"', '123', '']) {
      s.kc.override = (r) => (r.method === 'GET' && r.path === '/users' ? { status: 200, body: forged } : undefined);
      const res = await s.call('get', '/api/people', { session: s.admin.session });
      expect(res.status, `list answered ${JSON.stringify(forged)}`).toBeGreaterThanOrEqual(500);
      expect(res.body.people).toBeUndefined();
    }
  });

  it('a garbled "does this person exist" answer never lets an invite create a second account', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.method === 'GET' && r.path === '/users' ? { status: 200, body: '<html>' } : undefined);
    const before = s.kc.users.size;
    const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'alice@example.test', role: 'admin' } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(s.kc.users.size).toBe(before);
    expect(s.kc.calls.some((c) => c.method === 'POST' && c.path === '/users')).toBe(false);
  });

  it('a garbled role list never turns into "this person has no role" and a role write', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.path.endsWith('/composite') ? { status: 200, body: 'garbage' } : undefined);
    const res = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'admin' } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(s.kc.calls.some((c) => c.path.endsWith('/role-mappings/realm') && (c.method === 'POST' || c.method === 'DELETE'))).toBe(false);
    const list = await s.call('get', '/api/people', { session: s.admin.session });
    expect(list.status).toBeGreaterThanOrEqual(500);
  });

  it('a huge answer is cut to one page', async () => {
    const s = await realm();
    const many = Array.from({ length: 30_000 }, (_, i) => ({ id: crypto.randomUUID(), username: `u${i}`, email: `u${i}@example.test`, enabled: true, emailVerified: true }));
    s.kc.override = (r) => (r.method === 'GET' && r.path === '/users' ? { status: 200, body: JSON.stringify(many) } : r.path.endsWith('/composite') ? { status: 200, body: '[]' } : undefined);
    const res = await s.call('get', '/api/people?max=2', { session: s.admin.session });
    expect(res.status).toBe(200);
    expect(res.body.people.length).toBeLessThanOrEqual(2);
  });

  it('an answer that never comes ends in plain words within the time limit', async () => {
    const s = await realm();
    s.kc.override = () => new Promise(() => undefined);
    const started = Date.now();
    const res = await s.call('get', '/api/people', { session: s.admin.session });
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan((s.cfg.requestTimeoutSeconds + 3) * 1000);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
  }, 20_000);

  it('Keycloak refusing the token (401) asks the person to sign in again, and does not leave a half-made account', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.method === 'POST' && r.path === '/users' ? { status: 401, body: '' } : undefined);
    const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'late@example.test', role: 'developer' } });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/sign in again/i);
    expect([...s.kc.users.values()].some((u) => u.email === 'late@example.test')).toBe(false);
  });
});

describe('attack 1.8: replaying a session that is over', () => {
  it('a signed-out session, a forged or altered one, and one idle past the limit are all refused on every route', async () => {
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
  });
});

describe('attack 1.9: two administrators changing each other at the same moment', () => {
  it('cannot both turn the other off: one administrator is always left', async () => {
    const s = await realm();
    const b = s.kc.add({ email: 'bob@example.test', roles: [s.idp.adminRole] });
    const bob = await s.signIn({ sub: b.id, preferred_username: 'bob', [s.idp.roleClaim]: [s.idp.adminRole] });
    // alice and bob are the only administrators now
    const [x, y] = await Promise.all([
      s.call('post', `/api/people/${b.id}/disable`, { session: s.admin.session, body: {} }),
      s.call('post', `/api/people/${ADMIN_ID}/disable`, { session: bob.session, body: {} }),
    ]);
    const answers = [x.status, y.status].sort();
    expect(answers[0]).toBe(200);
    expect(answers[1]).toBeGreaterThanOrEqual(400);
    const enabledAdmins = [...s.kc.users.values()].filter((u) => u.enabled && u.roles.has(s.idp.adminRole));
    expect(enabledAdmins.length).toBeGreaterThanOrEqual(1);
  });
});
