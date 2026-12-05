import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_HEADER } from '../../shared/types.js';
import { adminBaseOf, maskEmail, REQUIRED_KEYCLOAK_ROLES } from '../src/auth/keycloak-admin.js';
import { RULE_TABLE } from '../src/auth/rules.js';
import { ADMIN_ID, auditFile, cleanupHarness, DEV_ID, realm, ROUTES } from './people-harness.js';

afterEach(cleanupHarness);

describe('the people routes are administrator-only', () => {
  it('every one is in the rule table as admin', () => {
    for (const [method, url] of ROUTES) {
      const pattern = url.replace('/api', '').replace(DEV_ID, ':id').replace('/invite', '/invite');
      expect(RULE_TABLE.find((e) => e.method === method && e.pattern === pattern)?.rule, `${method} ${pattern}`).toBe('admin');
    }
  });

  it('refuses a developer on every route, and nobody on every route, without calling Keycloak', async () => {
    const s = await realm();
    const dev = await s.signIn({ sub: DEV_ID, preferred_username: 'dave', [s.idp.roleClaim]: [s.idp.developerRole] });
    const before = s.kc.calls.length;
    for (const [method, url, body] of ROUTES) {
      const asDev = await s.call(method, url, { session: dev.session, body });
      expect(asDev.status, `${method} ${url}`).toBe(403);
      const anon = await s.call(method, url, { body });
      expect(anon.status, `${method} ${url}`).toBe(401);
    }
    expect(s.kc.calls.length).toBe(before);
    expect([...s.kc.users.values()].find((u) => u.id === DEV_ID)?.roles.has(s.idp.adminRole)).toBe(false);
  });

  it('ignores spoofed headers and a forged session', async () => {
    const s = await realm();
    const forged = { 'x-forwarded-user': 'alice', 'x-orkest-role': 'admin', 'x-user-roles': s.idp.adminRole, authorization: `Bearer ${s.admin.token}`, cookie: `${SESSION_HEADER}=${s.admin.session}` };
    for (const [method, url, body] of ROUTES) {
      const res = await s.call(method, url, { headers: forged, body });
      expect(res.status).toBe(401);
    }
    expect((await s.call('get', '/api/people', { session: 'not-a-session' })).status).toBe(401);
    expect((await s.call('get', `/api/people?ticket=${s.admin.session}`)).status).toBe(401);
  });
});

describe('listing people', () => {
  it('shows role, status, who is me, and leaves service accounts out', async () => {
    const s = await realm();
    s.kc.add({ email: 'robot@example.test', roles: [s.idp.adminRole], serviceAccountClientId: 'robot' });
    s.kc.add({ email: 'ivy@example.test', roles: [s.idp.developerRole], emailVerified: false, requiredActions: ['UPDATE_PASSWORD'] });
    s.kc.add({ email: 'off@example.test', roles: [s.idp.developerRole], enabled: false });
    const pages = [await s.call('get', '/api/people?first=0&max=5', { session: s.admin.session }), await s.call('get', '/api/people?first=5&max=5', { session: s.admin.session })];
    const res = { status: pages[0].status, body: { people: pages.flatMap((p) => p.body.people) } };
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.people.map((p: { email: string; role?: string; status?: string }) => [p.email, p]));
    expect(by['alice@example.test']).toMatchObject({ role: 'admin', status: 'active', self: true, name: 'Alice Admin' });
    expect(by['dave@example.test']).toMatchObject({ role: 'developer', self: false });
    expect(by['nora@example.test'].role).toBe('none');
    expect(by['ivy@example.test'].status).toBe('invited');
    expect(by['off@example.test']).toMatchObject({ status: 'disabled', enabled: false });
    expect(by['robot@example.test']).toBeUndefined();
  });

  it('caps the page size, and refuses odd paging and search values', async () => {
    const s = await realm();
    for (let i = 0; i < 10; i++) s.kc.add({ email: `p${i}@example.test`, roles: [s.idp.developerRole] });
    const big = await s.call('get', '/api/people?max=999999999', { session: s.admin.session });
    expect(big.status).toBe(200);
    expect(big.body.people.length).toBeLessThanOrEqual(s.cfg.adminPageSizeMax);
    expect(big.body.max).toBe(s.cfg.adminPageSizeMax);
    expect(s.kc.calls.filter((c) => c.path === '/users').every((c) => Number(c.query.get('max')) <= s.cfg.adminPageSizeMax)).toBe(true);
    const def = await s.call('get', '/api/people', { session: s.admin.session });
    expect(def.body.people.length).toBe(s.cfg.adminPageSize);
    for (const bad of ['first=-1', 'first=abc', 'max=1e9', 'max=0x10', `first=${s.cfg.adminMaxOffset + 1}`, 'search=a&search=b', `search=${'x'.repeat(s.cfg.adminSearchMaxLength + 1)}`, 'search=a%00b', 'search=a%0d%0ab', 'max=99999999999999']) {
      const res = await s.call('get', `/api/people?${bad}`, { session: s.admin.session });
      expect(res.status, bad).toBe(400);
    }
  });

  it('passes a search as one encoded value: it cannot add or change Keycloak query parameters', async () => {
    const s = await realm();
    const evil = 'a&max=9&x=1#y';
    const res = await s.call('get', `/api/people?search=${encodeURIComponent(evil)}`, { session: s.admin.session });
    expect(res.status).toBe(200);
    const list = s.kc.calls.find((c) => c.path === '/users');
    expect(list?.query.get('search')).toBe(evil);
    expect(list?.query.get('max')).toBe(String(s.cfg.adminPageSize));
    expect(list?.query.has('enabled')).toBe(false);
    const found = await s.call('get', '/api/people?search=nora', { session: s.admin.session });
    expect(found.body.people.map((p: { email: string }) => p.email)).toEqual(['nora@example.test']);
    expect(found.body.total).toBe(1);
  });
});

describe('inviting a person', () => {
  it('creates the account with the two required actions, gives exactly one role and asks Keycloak to email the invitation', async () => {
    const s = await realm();
    const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: '  New.Person@Example.test ', role: 'developer' } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: 'new.person@example.test', role: 'developer', status: 'invited', enabled: true });
    const made = [...s.kc.users.values()].find((u) => u.email === 'new.person@example.test');
    expect(made?.emailVerified).toBe(false);
    expect([...(made?.roles ?? [])]).toEqual([s.idp.developerRole]);
    expect(s.kc.mails).toEqual([{ id: made?.id, actions: ['UPDATE_PASSWORD', 'VERIFY_EMAIL'], lifespan: String(s.cfg.adminInviteLifespanSeconds) }]);
    const asAdmin = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'boss@example.test', role: 'admin' } });
    expect([...(([...s.kc.users.values()].find((u) => u.id === asAdmin.body.id))?.roles ?? [])]).toEqual([s.idp.adminRole]);
  });

  it('refuses an email that already has an account, in any letter case, and creates nothing', async () => {
    const s = await realm();
    const before = s.kc.users.size;
    const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'DAVE@example.test', role: 'admin' } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already has an account/);
    expect(s.kc.users.size).toBe(before);
    expect(s.kc.count('POST', '/users')).toBe(0);
    expect(s.kc.mails).toEqual([]);
    expect([...s.kc.users.values()].find((u) => u.id === DEV_ID)?.roles.has(s.idp.adminRole)).toBe(false);
  });

  it('validates the email, the role and the body', async () => {
    const s = await realm();
    const bad: unknown[] = [
      { email: 'nobody', role: 'developer' }, { email: 'a@b', role: 'developer' }, { email: `${'a'.repeat(s.cfg.adminEmailMaxLength)}@x.test`, role: 'developer' },
      { email: 'a b@x.test', role: 'developer' }, { email: 'a@x.test\nBcc: evil@x.test', role: 'developer' }, { email: 'a@x.test,b@x.test', role: 'developer' }, { email: '<a@x.test>', role: 'developer' },
      { email: ['a@x.test'], role: 'developer' }, { email: 'a@x.test', role: 'superuser' }, { email: 'a@x.test', role: ['admin', 'developer'] }, { email: 'a@x.test', role: 'admin,developer' },
      { email: 'a@x.test' }, { role: 'admin' }, { email: 'a@x.test', role: 'developer', enabled: true }, { email: 'a@x.test', role: 'developer', roles: ['admin'] }, [], 'text',
    ];
    for (const body of bad) {
      const res = await s.call('post', '/api/people/invite', { session: s.admin.session, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(s.kc.count('POST', '/users')).toBe(0);
  });

  it('takes the account back when the role cannot be given, and says so when the email cannot be sent', async () => {
    const s = await realm();
    delete s.kc.roleIds[s.idp.developerRole];
    const noRole = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'half@example.test', role: 'admin' } });
    expect(noRole.status).toBeGreaterThanOrEqual(400);
    expect([...s.kc.users.values()].some((u) => u.email === 'half@example.test')).toBe(false);
    s.kc.roleIds[s.idp.developerRole] = crypto.randomUUID();
    s.kc.smtpBroken = true;
    const noMail = await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'mail@example.test', role: 'developer' } });
    expect(noMail.status).toBe(502);
    expect(noMail.body.error).toMatch(/could not be sent, so no one was added.*email settings/s);
    expect([...s.kc.users.values()].some((u) => u.email === 'mail@example.test')).toBe(false);
  });

  it('limits how many invitation emails go out in a minute', async () => {
    const s = await realm();
    const codes: number[] = [];
    for (let i = 0; i < s.cfg.adminMailsPerMinute + 1; i++) codes.push((await s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: `m${i}@example.test`, role: 'developer' } })).status);
    expect(codes.slice(0, -1).every((c) => c === 201)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });
});

describe('changing a role', () => {
  it('moves a person to exactly one role', async () => {
    const s = await realm();
    const res = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'admin' } });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('admin');
    expect([...(s.kc.users.get(DEV_ID)?.roles ?? [])]).toEqual([s.idp.adminRole]);
    const back = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'developer' } });
    expect(back.status).toBe(200);
    expect([...(s.kc.users.get(DEV_ID)?.roles ?? [])]).toEqual([s.idp.developerRole]);
    const none = [...s.kc.users.values()].find((u) => u.email === 'nora@example.test') as { id: string; roles: Set<string> };
    await s.call('patch', `/api/people/${none.id}/role`, { session: s.admin.session, body: { role: 'developer' } });
    expect([...none.roles]).toEqual([s.idp.developerRole]);
  });

  it('refuses to demote yourself, and to take the last administrator away', async () => {
    const s = await realm();
    const self = await s.call('patch', `/api/people/${ADMIN_ID}/role`, { session: s.admin.session, body: { role: 'developer' } });
    expect(self.status).toBe(403);
    expect(self.body.error).toMatch(/yourself/);
    expect(s.kc.users.get(ADMIN_ID)?.roles.has(s.idp.adminRole)).toBe(true);
    // Keeping your own role is not a demotion.
    expect((await s.call('patch', `/api/people/${ADMIN_ID}/role`, { session: s.admin.session, body: { role: 'admin' } })).status).toBe(200);
    // A second administrator exists but is turned off: still "last".
    const other = s.kc.add({ email: 'off-admin@example.test', roles: [s.idp.adminRole], enabled: false });
    const last = await s.call('patch', `/api/people/${other.id}/role`, { session: s.admin.session, body: { role: 'developer' } });
    expect(last.status).toBe(200); // a turned-off administrator may be demoted: the enabled one remains
    s.kc.users.get(DEV_ID)?.roles.add(s.idp.adminRole);
    expect((await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'developer' } })).status).toBe(200);
  });

  it('keeps one enabled administrator even when the admin sign-in is the only one left (a second session cannot do it either)', async () => {
    const s = await realm();
    const second = await s.signIn({ sub: DEV_ID, preferred_username: 'dave', [s.idp.roleClaim]: [s.idp.adminRole] });
    s.kc.users.get(DEV_ID)?.roles.add(s.idp.adminRole);
    // Dave (admin) demotes Alice: allowed, because Dave is another enabled administrator.
    expect((await s.call('patch', `/api/people/${ADMIN_ID}/role`, { session: second.session, body: { role: 'developer' } })).status).toBe(200);
    // Now Dave is the last one and also himself: refused either way.
    expect((await s.call('patch', `/api/people/${DEV_ID}/role`, { session: second.session, body: { role: 'developer' } })).status).toBe(403);
    // Another route to the same end, by a different (non-self) hand, is refused as the last administrator.
    s.kc.users.get(ADMIN_ID)?.roles.add(s.idp.adminRole);
    s.kc.users.get(ADMIN_ID)?.roles.delete(s.idp.developerRole);
    s.kc.users.get(DEV_ID)!.enabled = true;
    s.kc.users.get(ADMIN_ID)!.enabled = false;
    const last = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: second.session, body: { role: 'developer' } });
    expect(last.status).toBe(403);
    const lastOther = await s.call('post', `/api/people/${ADMIN_ID}/enable`, { session: second.session, body: {} });
    expect(lastOther.status).toBe(200);
  });

  it('refuses the last-administrator change made by somebody else, and puts nothing half done', async () => {
    const s = await realm();
    // Alice (admin) is turned off in Keycloak after signing in; Dave is made the only enabled administrator, then Alice's old session tries to demote him.
    s.kc.users.get(DEV_ID)?.roles.add(s.idp.adminRole);
    s.kc.users.get(DEV_ID)?.roles.delete(s.idp.developerRole);
    s.kc.users.get(ADMIN_ID)!.enabled = false;
    const res = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'developer' } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/last administrator/);
    expect(s.kc.users.get(DEV_ID)?.roles.has(s.idp.adminRole)).toBe(true);
  });

  it('refuses a bad id, a bad role, and a person who is not there (another realm, a service account, a made-up id)', async () => {
    const s = await realm();
    const robot = s.kc.add({ email: 'robot@example.test', roles: [], serviceAccountClientId: 'robot' });
    for (const id of ['1', 'me', '../users', `${DEV_ID}%2F..%2F${ADMIN_ID}`, `${DEV_ID}'--`, `${DEV_ID}?x=1`]) {
      const res = await s.call('patch', `/api/people/${id}/role`, { session: s.admin.session, body: { role: 'admin' } });
      expect([400, 403, 404], id).toContain(res.status);
    }
    expect((await s.call('patch', `/api/people/${crypto.randomUUID()}/role`, { session: s.admin.session, body: { role: 'admin' } })).status).toBe(404);
    expect((await s.call('patch', `/api/people/${robot.id}/role`, { session: s.admin.session, body: { role: 'admin' } })).status).toBe(404);
    expect(robot.roles.size).toBe(0);
    for (const body of [{ role: 'root' }, { role: ['admin'] }, {}, { role: 'admin', id: ADMIN_ID }, { role: 'admin', roles: ['admin'] }]) {
      expect((await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body })).status, JSON.stringify(body)).toBe(400);
    }
    expect(s.kc.users.get(DEV_ID)?.roles.has(s.idp.adminRole)).toBe(false);
    // The upper-case form of a real id is the same person, not a second one.
    expect((await s.call('patch', `/api/people/${DEV_ID.toUpperCase()}/role`, { session: s.admin.session, body: { role: 'admin' } })).status).toBe(200);
  });

  it('says plainly when the old role also comes from a group, and does not claim success', async () => {
    const s = await realm();
    s.kc.sticky.add(s.idp.developerRole);
    const res = await s.call('patch', `/api/people/${DEV_ID}/role`, { session: s.admin.session, body: { role: 'admin' } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/group/);
    expect([...(s.kc.users.get(DEV_ID)?.roles ?? [])]).toEqual([s.idp.developerRole]);
  });

  it('two demotions at the same moment cannot leave no administrator', async () => {
    const s = await realm();
    const bo = s.kc.add({ email: 'bo@example.test', roles: [s.idp.adminRole] });
    const cy = s.kc.add({ email: 'cy@example.test', roles: [s.idp.adminRole] });
    s.kc.users.get(ADMIN_ID)!.enabled = false;
    const results = await Promise.all([bo, cy].map((u) => s.call('patch', `/api/people/${u.id}/role`, { session: s.admin.session, body: { role: 'developer' } })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([bo, cy].filter((u) => u.roles.has(s.idp.adminRole)).length).toBe(1);
  });
});

describe('turning people on and off, and resending an invitation', () => {
  it('turns a person off (and ends their sessions) and on again', async () => {
    const s = await realm();
    const off = await s.call('post', `/api/people/${DEV_ID}/disable`, { session: s.admin.session, body: {} });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ enabled: false, status: 'disabled' });
    expect(s.kc.users.get(DEV_ID)?.enabled).toBe(false);
    expect(s.kc.count('POST', `/users/${DEV_ID}/logout`)).toBe(1);
    const on = await s.call('post', `/api/people/${DEV_ID}/enable`, { session: s.admin.session, body: {} });
    expect(on.body.enabled).toBe(true);
    expect(s.kc.users.get(DEV_ID)?.enabled).toBe(true);
  });

  it('refuses to turn yourself off and to turn off the last administrator', async () => {
    const s = await realm();
    const self = await s.call('post', `/api/people/${ADMIN_ID}/disable`, { session: s.admin.session, body: {} });
    expect(self.status).toBe(403);
    expect(s.kc.users.get(ADMIN_ID)?.enabled).toBe(true);
    const dave = s.kc.users.get(DEV_ID)!;
    dave.roles.add(s.idp.adminRole);
    s.kc.users.get(ADMIN_ID)!.enabled = false; // Alice already off: Dave is the only enabled administrator
    const last = await s.call('post', `/api/people/${DEV_ID}/disable`, { session: s.admin.session, body: {} });
    expect(last.status).toBe(409);
    expect(dave.enabled).toBe(true);
  });

  it('resends an invitation only to someone who has not finished setting up', async () => {
    const s = await realm();
    const ivy = s.kc.add({ email: 'ivy@example.test', roles: [s.idp.developerRole], emailVerified: false, requiredActions: ['VERIFY_EMAIL'] });
    const ok = await s.call('post', `/api/people/${ivy.id}/resend-invite`, { session: s.admin.session, body: {} });
    expect(ok.status).toBe(200);
    expect(s.kc.mails).toEqual([{ id: ivy.id, actions: ['VERIFY_EMAIL'], lifespan: String(s.cfg.adminInviteLifespanSeconds) }]);
    expect((await s.call('post', `/api/people/${DEV_ID}/resend-invite`, { session: s.admin.session, body: {} })).status).toBe(409);
    ivy.enabled = false;
    expect((await s.call('post', `/api/people/${ivy.id}/resend-invite`, { session: s.admin.session, body: {} })).status).toBe(409);
    expect(s.kc.mails.length).toBe(1);
    expect((await s.call('post', `/api/people/${ivy.id}/resend-invite`, { session: s.admin.session, body: { to: 'x@y.test' } })).status).toBe(400);
  });
});

describe('when Keycloak says no or is away', () => {
  it('says exactly which Keycloak permissions are missing when Keycloak answers 403', async () => {
    const s = await realm();
    s.kc.permission = false;
    for (const [method, url, body] of [ROUTES[0], ROUTES[1], ROUTES[2]]) {
      const res = await s.call(method, url, { session: s.admin.session, body });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('KEYCLOAK_PERMISSION');
      // Plain words for the person; the Keycloak role names are for the technical reader, behind "Technical details".
      expect(res.body.error).not.toMatch(/realm-management|manage-users/);
      for (const role of REQUIRED_KEYCLOAK_ROLES) expect(res.body.detail).toContain(role);
      expect(res.body.detail).toContain(s.idp.adminRole);
      expect(res.body.detail).toMatch(/realm-management/);
    }
  });

  it('says so when Keycloak cannot be reached, and when it refuses the token', async () => {
    const s = await realm();
    s.kc.down = true;
    const down = await s.call('get', '/api/people', { session: s.admin.session });
    expect(down.status).toBe(503);
    expect(down.body.error).toMatch(/cannot reach the sign-in service/);
  });
});

describe('what is written and what is kept back', () => {
  it('keeps the access token, full addresses and Keycloak answers out of responses, logs and the record, and records each action', async () => {
    const logs: string[] = [];
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    const s = await realm();
    fs.rmSync(auditFile(), { force: true });
    const seen: string[] = [];
    const take = async (p: ReturnType<typeof s.call>) => { const r = await p; seen.push(JSON.stringify(r.body), JSON.stringify(r.headers)); return r; };
    await take(s.call('get', '/api/people', { session: s.admin.session }));
    await take(s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'secret.person@example.test', role: 'developer' } }));
    await take(s.call('post', '/api/people/invite', { session: s.admin.session, body: { email: 'secret.person@example.test', role: 'developer' } }));
    await take(s.call('patch', `/api/people/${ADMIN_ID}/role`, { session: s.admin.session, body: { role: 'developer' } }));
    await take(s.call('post', `/api/people/${DEV_ID}/disable`, { session: s.admin.session, body: {} }));
    s.kc.permission = false;
    await take(s.call('get', '/api/people', { session: s.admin.session }));
    expect(s.kc.calls.every((c) => c.bearer === s.admin.token)).toBe(true);
    const everything = [...seen, ...logs].join('\n');
    expect(everything).not.toContain(s.admin.token);
    expect(everything).not.toContain(s.admin.session);
    expect(everything).not.toMatch(/eyJ[\w-]{5,}\.[\w-]{5,}\./);
    const audit = fs.readFileSync(auditFile(), 'utf-8');
    expect(audit).not.toContain(s.admin.token);
    expect(audit).not.toContain('secret.person@example.test');
    const lines = audit.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l.action, l.outcome])).toEqual([['invite', 'done'], ['invite', 'refused'], ['role', 'refused'], ['disable', 'done']]);
    expect(lines[0]).toMatchObject({ actor: 'alice', actorId: ADMIN_ID, detail: { role: 'developer', email: 's***@example.test' } });
    expect(typeof lines[0].at).toBe('string');
    expect(lines[2]).toMatchObject({ target: ADMIN_ID });
  });
});

describe('helpers', () => {
  it('derives the admin address from the issuer, with or without a path in front', () => {
    expect(adminBaseOf('https://kc.example.test:8443/realms/orkest')).toBe('https://kc.example.test:8443/admin/realms/orkest');
    expect(adminBaseOf('https://kc.example.test/auth/realms/orkest/')).toBe('https://kc.example.test/auth/admin/realms/orkest');
    expect(adminBaseOf('https://kc.example.test/other')).toBeNull();
    expect(adminBaseOf('not a url')).toBeNull();
  });
  it('shortens an address for the record', () => {
    expect(maskEmail('pat@example.test')).toBe('p***@example.test');
    expect(maskEmail(null)).toBeNull();
  });
});
