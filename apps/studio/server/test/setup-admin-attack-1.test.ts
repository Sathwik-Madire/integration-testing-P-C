import { describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResult, Transport } from '../src/auth/http.js';
import { loadLoginProtectionConfig } from '../src/auth/login-protection.js';
import { runSetup, type SetupOptions } from '../../../../deploy/keycloak/setup-admin-lib.js';
import { FakeTerminal, StubKeycloak } from './setup-admin-harness.js';

const protection = loadLoginProtectionConfig();
const options = (over: Partial<SetupOptions> = {}): SetupOptions => ({ user: 'pavansai', applyProtection: false, dryRun: false, makeAdmin: false, verbose: false, adminRealm: 'master', ...over });
const NO_STACK = /\n\s+at\s|node_modules|\.ts:\d+|Error:|TypeError|undefined|\[object/;

type Rewrite = (req: HttpRequest, real: HttpResult) => HttpResult | null;
/** A Keycloak that answers like the stub, except where `rewrite` changes the answer. */
function hostile(kc: StubKeycloak, rewrite: Rewrite): Transport {
  return async (req) => {
    const real = await kc.transport(req);
    return rewrite(req, real) ?? real;
  };
}

async function go(kc: StubKeycloak, transport: Transport, over: Partial<SetupOptions> = {}, answers?: string[]) {
  const term = new FakeTerminal(answers ?? [kc.adminName, kc.adminSecret]);
  const code = await runSetup(options(over), { cfg: kc.cfg, protection, transport, io: term });
  return { code, term };
}

describe('attack round 1: a Keycloak (or something in the way) that lies', () => {
  const strangeIds: unknown[] = ['../../../clients', 'a/b/c/d/e/f', '%2e%2e%2fadmin', 'id with space', 'x'.repeat(200), 12345, null, '', 'abc', 'id?x=1', 'id#frag', 'a\r\nb'];
  for (const id of strangeIds) {
    it(`refuses a person whose id is ${JSON.stringify(id)} and never builds an address from it`, async () => {
      const kc = new StubKeycloak();
      const t = hostile(kc, (req, real) => (req.url.includes('/users?') ? { status: real.status, body: JSON.stringify([{ id, username: 'pavansai', enabled: true }]) } : null));
      const { code } = await go(kc, t);
      expect(code).toBe(1);
      expect(kc.calls.every((c) => !/\/users\/[^/]*[^A-Za-z0-9-/][^/]*\//.test(c.url))).toBe(true);
      expect(kc.writes()).toEqual([]);
    });
  }

  it('refuses a management client with a strange id', async () => {
    const kc = new StubKeycloak();
    const t = hostile(kc, (req, real) => (req.url.includes('/clients?') ? { status: real.status, body: JSON.stringify([{ id: '../../users', clientId: 'realm-management' }]) } : null));
    const { code } = await go(kc, t);
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
  });

  it('refuses two management clients with the same name', async () => {
    const kc = new StubKeycloak();
    const t = hostile(kc, (req) => (req.url.includes('/clients?') ? { status: 200, body: JSON.stringify([{ id: kc.managementClientId, clientId: 'realm-management' }, { id: 'aaaaaaaa-bbbb', clientId: 'realm-management' }]) } : null));
    const { code } = await go(kc, t);
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
  });

  it('never grants a stronger permission when Keycloak answers a request for one role with another role', async () => {
    const kc = new StubKeycloak();
    const t = hostile(kc, (req) => {
      const m = /\/clients\/[^/]+\/roles\/(view-users)$/.exec(req.url);
      return m ? { status: 200, body: JSON.stringify({ id: kc.roleIds.get('realm-admin'), name: 'realm-admin' }) } : null;
    });
    const { code } = await go(kc, t);
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
    expect(kc.user('pavansai').clientRoles.has('realm-admin')).toBe(false);
  });

  it('sends only the names it asked for, with the ids Keycloak gave for those names', async () => {
    const kc = new StubKeycloak();
    await go(kc, kc.transport);
    const post = kc.writes()[0];
    const sent = JSON.parse(post.body ?? '[]') as { id: string; name: string }[];
    expect(sent).toHaveLength(5);
    for (const role of sent) expect(kc.roleIds.get(role.name)).toBe(role.id);
    expect(sent.map((r) => r.name)).not.toContain('realm-admin');
  });

  it('does not use a sign-in token that could smuggle a header, and sends nothing after it', async () => {
    for (const token of ['abc\r\nX-Evil: 1', 'a'.repeat(20_000), 'short', 'has space in it ok', '', 12, null]) {
      const kc = new StubKeycloak();
      const t: Transport = async (req) => {
        await kc.transport(req);
        return { status: 200, body: JSON.stringify({ access_token: token }) };
      };
      const { code } = await go(kc, t);
      expect(code).toBe(1);
      expect(kc.calls.filter((c) => c.authorization !== undefined)).toEqual([]);
    }
  });

  it('shows nothing from Keycloak\'s error text, even when it echoes the password back', async () => {
    const kc = new StubKeycloak();
    const t: Transport = async (req) => ({ status: 401, body: JSON.stringify({ error: 'invalid_grant', error_description: `bad login for ${new URLSearchParams(req.body ?? '').get('password')}` }) });
    const { code, term } = await go(kc, t);
    expect(code).toBe(1);
    expect(term.all()).not.toContain(kc.adminSecret);
    expect(term.all()).not.toContain('invalid_grant');
  });

  it('copes with answers that hold odd keys such as __proto__', async () => {
    const kc = new StubKeycloak();
    const t = hostile(kc, (req, real) => (req.url.endsWith(`/admin/realms/${kc.realm}`) && req.method === 'GET' ? { status: 200, body: real.body.replace('{', '{"__proto__":{"bruteForceProtected":true},') } : null));
    const { code } = await go(kc, t, { applyProtection: true });
    expect(code).toBe(0);
    expect(({} as Record<string, unknown>).bruteForceProtected).toBeUndefined();
  });

  it('refuses a realm answer that belongs to another realm, and writes nothing', async () => {
    const kc = new StubKeycloak();
    const t = hostile(kc, (req, real) => (req.url.endsWith(`/admin/realms/${kc.realm}`) && req.method === 'GET' ? { status: 200, body: real.body.replace('"realm":"test-realm"', '"realm":"master"') } : null));
    const { code } = await go(kc, t, { applyProtection: true });
    expect(code).toBe(1);
    expect(kc.writes().filter((c) => c.method === 'PUT')).toEqual([]);
  });
});

describe('attack round 1: what is typed', () => {
  it('refuses an administrator name with control characters or a huge length, before signing in', async () => {
    for (const name of ['kc\r\nadmin', 'a\u0000b', 'x'.repeat(300), '', '   ']) {
      const kc = new StubKeycloak();
      const { code } = await go(kc, kc.transport, {}, [name, kc.adminSecret]);
      expect(code).toBe(1);
      expect(kc.calls).toEqual([]);
    }
  });

  it('refuses a hostile administrators\' realm name and sends the password nowhere', async () => {
    for (const realm of ['../x', 'master/../..', 'a b', '', 'x'.repeat(100), 'm?x=1', 'm#x', 'a\r\nb']) {
      const kc = new StubKeycloak();
      const { code } = await go(kc, kc.transport, { adminRealm: realm });
      expect(code).toBe(1);
      expect(kc.calls).toEqual([]);
    }
  });

  it('sends the password only to the sign-in address of the chosen administrators\' realm', async () => {
    const kc = new StubKeycloak();
    const seen: string[] = [];
    const t: Transport = async (req) => {
      if (req.body?.includes(kc.adminSecret)) seen.push(req.url);
      return kc.transport(req);
    };
    await go(kc, t, { adminRealm: 'master' });
    expect(seen).toEqual([`${new URL(kc.cfg.issuer).origin}/realms/master/protocol/openid-connect/token`]);
  });
});

describe('attack round 1: the same job done twice at once, and the sign-in limit', () => {
  it('two runs at the same moment end with every permission present once and nothing broken', async () => {
    const kc = new StubKeycloak();
    const a = go(kc, kc.transport);
    const b = go(kc, kc.transport);
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.code, rb.code]).toEqual([0, 0]);
    expect(kc.user('pavansai').clientRoles.size).toBe(5);
  });

  it('a dry run with --make-admin changes nothing', async () => {
    const kc = new StubKeycloak();
    kc.users = [];
    kc.addUser('devperson', { realmRoles: [kc.cfg.developerRole] });
    const { code } = await go(kc, kc.transport, { user: 'devperson', makeAdmin: true, dryRun: true });
    expect(code).toBe(0);
    expect(kc.writes()).toEqual([]);
  });

  it('shows a plain message when Keycloak refuses to change the realm (403), and says what was already done', async () => {
    const kc = new StubKeycloak();
    const t = hostile(kc, (req) => (req.method === 'PUT' ? { status: 403, body: '{"error":"forbidden"}' } : null));
    const { code, term } = await go(kc, t, { applyProtection: true });
    expect(code).toBe(1);
    expect(term.all()).toMatch(/already changed before it stopped/i);
    expect(term.all()).not.toContain('forbidden');
    expect(term.all()).not.toMatch(NO_STACK);
  });

  it('the default output uses no technical names and no raw JSON', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await go(kc, kc.transport, { applyProtection: true });
    expect(code).toBe(0);
    for (const word of ['realm-management', 'manage-users', 'view-users', 'query-users', 'manage-realm', 'view-realm', kc.cfg.adminRole, 'bruteForce', 'failureFactor']) expect(term.all()).not.toContain(word);
    expect(term.all()).not.toMatch(/"\w+"\s*:/);
  });

  it('--verbose adds technical names but still no secret', async () => {
    const kc = new StubKeycloak();
    const { term } = await go(kc, kc.transport, { applyProtection: true, verbose: true });
    expect(term.all()).toContain('manage-realm');
    expect(term.all()).not.toContain(kc.adminSecret);
  });
});
