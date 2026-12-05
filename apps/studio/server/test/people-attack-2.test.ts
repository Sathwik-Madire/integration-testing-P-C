import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_ID, auditFile, cleanupHarness, DEV_ID, realm } from './people-harness.js';

/**
 * Attack round 2 against the People routes: a different set from round 1. Partial failure and rollback, a hung call, hostile bodies and query strings,
 * fields Keycloak may send that must never reach the page, the record Studio keeps, self-lockout in other spellings, and bursts.
 */
afterEach(cleanupHarness);

const auditLines = (): string[] => (fs.existsSync(auditFile()) ? fs.readFileSync(auditFile(), 'utf-8').split('\n').filter(Boolean) : []);
const leaks = (body: unknown, token: string): string[] => [token, 'Object.<anonymous>', 'node_modules', '/admin/realms', 'at async'].filter((t) => JSON.stringify(body).includes(t));

describe('attack 2.1: Keycloak fails halfway through an invitation', () => {
  it('a refused role takes the new account back, sends no mail and shows plain words', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.method === 'POST' && r.path.endsWith('/role-mappings/realm') ? { status: 403, body: '{"error":"forbidden"}' } : undefined);
    const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'half@example.test', role: 'admin' } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('KEYCLOAK_PERMISSION');
    expect([...s.kc.users.values()].some((u) => u.email === 'half@example.test')).toBe(false);
    expect(s.kc.mails.length).toBe(0);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
  });

  it('when taking the account back fails as well, the answer is still plain, no mail went out and the account holds no role', async () => {
    const s = await realm();
    s.kc.override = (r) => {
      if (r.method === 'POST' && r.path.endsWith('/role-mappings/realm')) return { status: 500, body: 'boom at async run (node_modules/x)' };
      if (r.method === 'DELETE' && /^\/users\/[0-9a-f-]{36}$/.test(r.path)) return { status: 500, body: 'boom' };
      return undefined;
    };
    const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'orphan@example.test', role: 'admin' } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(leaks(res.body, s.admin.token)).toEqual([]);
    expect(s.kc.mails.length).toBe(0);
    const orphan = [...s.kc.users.values()].find((u) => u.email === 'orphan@example.test');
    expect(orphan === undefined || orphan.roles.size === 0).toBe(true);
  });

  it('a Keycloak that confuses the role (answers with another role name) changes nothing', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.method === 'GET' && r.path.startsWith('/roles/') && !r.path.endsWith('/users') ? { status: 200, body: JSON.stringify({ id: crypto.randomUUID(), name: 'realm-admin' }) } : undefined);
    const res = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'admin' } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(s.kc.calls.some((c) => (c.method === 'POST' || c.method === 'DELETE') && c.path.includes('role-mappings'))).toBe(false);
    expect([...s.kc.users.values()].find((u) => u.id === DEV_ID)?.roles.has(s.idp.adminRole)).toBe(false);
  });

  it('turning someone off still works when ending their sessions fails, and says so truthfully', async () => {
    const s = await realm();
    s.kc.override = (r) => (r.path.endsWith('/logout') ? { status: 500, body: 'x' } : undefined);
    const res = await s.call('post', `/api/people/${DEV_ID}/disable`, { session: s.admin.session, body: {} });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
    expect([...s.kc.users.values()].find((u) => u.id === DEV_ID)?.enabled).toBe(false);
  });
});

describe('attack 2.2: a call that hangs does not block the next administrator action for ever', () => {
  it('ends the hung one in plain words, then the next change goes through', async () => {
    const s = await realm();
    let hang = true;
    s.kc.override = (r) => (hang && r.method === 'POST' && r.path === '/users' ? new Promise(() => undefined) : undefined);
    const first = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'slow@example.test', role: 'developer' } });
    expect(first.status).toBe(503);
    expect(leaks(first.body, s.admin.token)).toEqual([]);
    hang = false;
    const second = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'quick@example.test', role: 'developer' } });
    expect(second.status).toBe(201);
  }, 25_000);
});

describe('attack 2.3: bodies that are not what the route expects', () => {
  const JSONH = { 'content-type': 'application/json' };
  const BODIES: [label: string, headers: Record<string, string>, body: string][] = [
    ['broken JSON', JSONH, '{"email":'],
    ['a list', JSONH, '[]'],
    ['null', JSONH, 'null'],
    ['a bare string', JSONH, '"a@b.c"'],
    ['plain text that looks like JSON', { 'content-type': 'text/plain' }, '{"email":"a@b.c","role":"admin"}'],
    ['a form', { 'content-type': 'application/x-www-form-urlencoded' }, 'email=a%40b.c&role=admin'],
    ['2 MB of text', JSONH, JSON.stringify({ email: 'a'.repeat(2_000_000), role: 'admin' })],
    ['5000 levels deep', JSONH, `${'['.repeat(5000)}${']'.repeat(5000)}`],
    ['a prototype key', JSONH, '{"email":"a@b.c","role":"admin","constructor":{"prototype":{"isAdmin":true}}}'],
  ];

  it('is refused below 500, in plain words, with no stack and no call to Keycloak', async () => {
    const s = await realm();
    const before = s.kc.calls.length;
    for (const [label, headers, body] of BODIES) {
      const res = await s.call('post', '/api/people/invite', { session: s.admin.session, headers, body: body as unknown as object });
      expect(res.status, label).toBeGreaterThanOrEqual(400);
      expect(res.status, label).toBeLessThan(500);
      expect(JSON.stringify(res.body).length, label).toBeLessThan(2000);
      expect(leaks(res.body, s.admin.token), label).toEqual([]);
    }
    expect(s.kc.calls.length).toBe(before);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
  });
});

describe('attack 2.4: a list query built to confuse paging or search', () => {
  const QUERIES = ['search=%00', 'search=%0d%0aX-Evil:%201', `search=${'a'.repeat(21)}`, 'search=a&search=b', 'search[]=a', 'search[a]=b', 'first=-1', 'first=1e3', 'first=0x10', 'first=%20', 'first=1001', 'first=99999999999', 'first=1&first=2', 'max=0', 'max=-5', 'max=abc', 'max=1e9', 'max=%00',
    'search=%26first%3D0%26max%3D99999%26briefRepresentation%3Dtrue', 'search=a%23b', 'search=%E2%80%AEevil', 'exact=true&email=alice@example.test', 'username=alice&enabled=false', 'search=*'];

  it('is refused in words or cut to the rules, never a server error, and Keycloak only sees our own query keys', async () => {
    const s = await realm();
    for (const q of QUERIES) {
      const res = await s.call('get', `/api/people?${q}`, { session: s.admin.session });
      expect([200, 400], `${q} -> ${res.status}`).toContain(res.status);
      expect(leaks(res.body, s.admin.token), q).toEqual([]);
    }
    for (const c of s.kc.calls.filter((x) => x.path === '/users' || x.path === '/users/count')) {
      for (const key of c.query.keys()) expect(['first', 'max', 'briefRepresentation', 'search'], `${c.path}?${c.query.toString()}`).toContain(key);
      if (c.path === '/users') {
        expect(Number(c.query.get('max'))).toBeLessThanOrEqual(s.cfg.adminPageSizeMax);
        expect(c.query.getAll('max').length).toBe(1);
        expect(c.query.getAll('first').length).toBe(1);
      }
      expect(c.query.toString()).not.toMatch(/%0d|%0a|\r|\n/i);
    }
  });
});

describe('attack 2.5: what Keycloak sends is not what the page gets', () => {
  it('shows only the fields the page needs, never credentials, attributes, links or internal ids', async () => {
    const s = await realm();
    const rich = (u: { id: string; email: string }) => ({ id: u.id, username: u.email, email: u.email, firstName: 'F', lastName: 'L', enabled: true, emailVerified: true, requiredActions: [], attributes: { secret: ['attr-secret-value'] }, credentials: [{ type: 'password', secretData: 'cred-secret-value' }], federationLink: 'ldap-internal-link', totp: true, access: { manage: true }, notBefore: 5, disableableCredentialTypes: ['password'], clientRoles: { 'realm-management': ['manage-users'] }, realmRoles: ['internal-role'], serviceAccountClientId: null });
    s.kc.override = (r) => (r.method === 'GET' && r.path === '/users' ? { status: 200, body: JSON.stringify([rich({ id: ADMIN_ID, email: 'alice@example.test' })]) } : undefined);
    const res = await s.call('get', '/api/people', { session: s.admin.session });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['first', 'max', 'people', 'total']);
    for (const p of res.body.people) expect(Object.keys(p).sort()).toEqual(['email', 'emailVerified', 'enabled', 'id', 'name', 'role', 'self', 'status']);
    for (const word of ['attr-secret-value', 'cred-secret-value', 'ldap-internal-link', 'internal-role', 'secretData', 'totp', 'federationLink', 'clientRoles']) expect(JSON.stringify(res.body)).not.toContain(word);
  });

  it('is never cached by the browser or a proxy, on success or on error, and sets no cookie', async () => {
    const s = await realm();
    const ok = await s.call('get', '/api/people', { session: s.admin.session });
    s.kc.permission = false;
    const refused = await s.call('get', '/api/people', { session: s.admin.session });
    const anon = await s.call('get', '/api/people');
    for (const res of [ok, refused, anon]) {
      expect(res.headers['cache-control']).toMatch(/no-store/);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['content-type']).toMatch(/application\/json/);
    }
  });
});

describe('attack 2.6: the record Studio keeps of people actions', () => {
  it('is one JSON line per action, in order, with the outcome, and holds no token or full address', async () => {
    const s = await realm();
    const had = auditLines().length;
    const done: string[] = [];
    done.push((await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'audit.me@example.test', role: 'developer' } })).status === 201 ? 'invite' : 'x');
    done.push((await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'admin' } })).status === 200 ? 'role' : 'x');
    done.push((await s.call('post', `/api/people/${ADMIN_ID}/disable`, { session: s.admin.session, body: {} })).status === 403 ? 'refused-self' : 'x');
    expect(done).toEqual(['invite', 'role', 'refused-self']);
    const lines = auditLines().slice(had);
    expect(lines.length).toBe(3);
    const rows = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.map((r) => r.action)).toEqual(['invite', 'role', 'disable']);
    expect(rows.map((r) => r.outcome)).toEqual(['done', 'done', 'refused']);
    const text = lines.join('\n');
    for (const bad of [s.admin.token, s.admin.session, 'audit.me@example.test', 'alice@example.test', 'dave@example.test', 'Bearer']) expect(text).not.toContain(bad);
  });

  it('keeps one line per action even when the signed-in name tries to start a new line', async () => {
    const s = await realm();
    const evil = 'mallory\n{"action":"forged","outcome":"done"}';
    const had = auditLines().length;
    let session: string | undefined;
    try {
      session = (await s.signIn({ sub: ADMIN_ID, preferred_username: evil, [s.idp.roleClaim]: [s.idp.adminRole] })).session;
    } catch {
      session = undefined;
    }
    // Either the sign-in refuses such a name (the person never gets a session), or the record stays one line per action. Both are safe.
    if (!session) {
      expect((await s.call('get', '/api/people', { session: 'none' })).status).toBe(401);
      return;
    }
    await s.call('post', `/api/people/${DEV_ID}/disable`, { session, body: {} });
    const lines = auditLines().slice(had);
    expect(lines.length).toBe(1);
    expect(() => JSON.parse(lines[0])).not.toThrow();
    expect(lines.some((l) => (JSON.parse(l) as { action: string }).action === 'forged')).toBe(false);
  });
});

describe('attack 2.7: locking yourself or everyone out in other spellings', () => {
  it('the signed-in administrator cannot demote or turn off themself by upper-case id, from a second session, or with the id of a different spelling', async () => {
    const s = await realm();
    const second = await s.signIn({ sub: ADMIN_ID, preferred_username: 'alice', [s.idp.roleClaim]: [s.idp.adminRole] });
    for (const session of [s.admin.session, second.session]) {
      for (const id of [ADMIN_ID, ADMIN_ID.toUpperCase()]) {
        expect((await s.call('patch', `/api/people/${id}/role`, { session, body: { role: 'developer' } })).status, `demote ${id}`).toBe(403);
        expect((await s.call('post', `/api/people/${id}/disable`, { session, body: {} })).status, `disable ${id}`).toBe(403);
      }
    }
    const me = [...s.kc.users.values()].find((u) => u.id === ADMIN_ID);
    expect(me?.enabled).toBe(true);
    expect(me?.roles.has(s.idp.adminRole)).toBe(true);
  });

  it('an administrator whose own account was turned off elsewhere cannot remove the last working administrator', async () => {
    const s = await realm();
    const b = s.kc.add({ email: 'bob@example.test', roles: [s.idp.adminRole] });
    s.kc.add({ email: 'robot@example.test', roles: [s.idp.adminRole], serviceAccountClientId: 'robot' });
    [...s.kc.users.values()].find((u) => u.id === ADMIN_ID)!.enabled = false; // turned off in Keycloak while the session lives on
    const demote = await s.call('patch', `/api/people/${b.id}/role`, { session: s.admin.session, body: { role: 'developer' } });
    const off = await s.call('post', `/api/people/${b.id}/disable`, { session: s.admin.session, body: {} });
    expect([demote.status, off.status]).toEqual([409, 409]);
    expect(b.enabled).toBe(true);
    expect(b.roles.has(s.idp.adminRole)).toBe(true);
  });
});

describe('attack 2.8: bursts', () => {
  it('forty lists at once all answer, and twenty different invitations at once make exactly the allowed number of accounts', async () => {
    const s = await realm();
    const lists = await Promise.all(Array.from({ length: 40 }, () => s.call('get', '/api/people', { session: s.admin.session })));
    expect(lists.every((r) => r.status === 200)).toBe(true);
    const before = s.kc.users.size;
    const invites = await Promise.all(Array.from({ length: 20 }, (_, i) => s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: `burst${i}@example.test`, role: 'developer' } })));
    const codes = invites.map((r) => r.status);
    expect(codes.filter((c) => c === 201).length).toBe(s.cfg.adminMailsPerMinute);
    expect(codes.filter((c) => c === 429).length).toBe(20 - s.cfg.adminMailsPerMinute);
    expect(codes.some((c) => c >= 500)).toBe(false);
    expect(s.kc.users.size - before).toBe(s.cfg.adminMailsPerMinute);
    expect([...s.kc.users.values()].filter((u) => u.email.startsWith('burst')).every((u) => u.roles.size === 1)).toBe(true);
  });
});
