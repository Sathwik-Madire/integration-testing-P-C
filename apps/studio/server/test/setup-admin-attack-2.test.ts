import { describe, expect, it } from 'vitest';
import type { HttpRequest, Transport } from '../src/auth/http.js';
import { loadLoginProtectionConfig } from '../src/auth/login-protection.js';
import { runSetup, SetupRefusal, type SetupIO, type SetupOptions } from '../../../../deploy/keycloak/setup-admin-lib.js';
import { FakeTerminal, StubKeycloak } from './setup-admin-harness.js';

const protection = loadLoginProtectionConfig();
const options = (over: Partial<SetupOptions> = {}): SetupOptions => ({ user: 'pavansai', applyProtection: false, dryRun: false, makeAdmin: false, verbose: false, adminRealm: 'master', ...over });
const NO_STACK = /\n\s+at\s|node_modules|\.ts:\d+|Error:|TypeError|undefined|\[object/;

async function go(kc: StubKeycloak, over: Partial<SetupOptions> = {}, transport: Transport = kc.transport, cfgOver: Record<string, unknown> = {}) {
  const term = new FakeTerminal([kc.adminName, kc.adminSecret]);
  const code = await runSetup(options(over), { cfg: { ...kc.cfg, ...cfgOver }, protection, transport, io: term });
  return { code, term };
}

describe('attack round 2: the terminal misbehaves', () => {
  const failing = (where: 'ask' | 'askHidden', error: Error): SetupIO => {
    const term = new FakeTerminal(['kc-admin', 'secret-value']);
    return {
      isTTY: () => true,
      write: (l) => term.write(l),
      writeError: (l) => term.writeError(l),
      ask: async (q) => { if (where === 'ask') throw error; return term.ask(q); },
      askHidden: async (q) => { if (where === 'askHidden') throw error; return term.askHidden(q); },
    };
  };

  for (const where of ['ask', 'askHidden'] as const) {
    it(`Ctrl-C at the ${where === 'ask' ? 'name' : 'password'} prompt stops cleanly, calls nothing`, async () => {
      const kc = new StubKeycloak();
      const out: string[] = [];
      const io = failing(where, new SetupRefusal('Cancelled.'));
      const wrapped: SetupIO = { ...io, writeError: (l) => { out.push(l); } };
      const code = await runSetup(options(), { cfg: kc.cfg, protection, transport: kc.transport, io: wrapped });
      expect(code).toBe(1);
      expect(kc.calls).toEqual([]);
      expect(out.join('\n')).toMatch(/cancelled/i);
      expect(out.join('\n')).toMatch(/nothing was changed/i);
    });

    it(`a strange error from the terminal (${where}) shows a plain sentence, no stack`, async () => {
      const kc = new StubKeycloak();
      const out: string[] = [];
      const io = failing(where, new Error(`boom ${kc.adminSecret}`));
      const wrapped: SetupIO = { ...io, writeError: (l) => { out.push(l); } };
      const code = await runSetup(options(), { cfg: kc.cfg, protection, transport: kc.transport, io: wrapped });
      expect(code).toBe(1);
      expect(out.join('\n')).not.toMatch(NO_STACK);
      expect(out.join('\n')).not.toContain('boom');
      expect(out.join('\n')).not.toContain(kc.adminSecret);
    });
  }
});

describe('attack round 2: the network misbehaves', () => {
  it('shows none of a transport error that carries the password in its own text', async () => {
    const kc = new StubKeycloak();
    const t: Transport = async (req: HttpRequest) => { throw new Error(`socket hang up while sending ${req.body}`); };
    const { code, term } = await go(kc, {}, t);
    expect(code).toBe(1);
    expect(term.all()).not.toContain(kc.adminSecret);
    expect(term.all()).not.toContain('socket hang up');
  });

  it('survives an answer whose body is not text', async () => {
    const kc = new StubKeycloak();
    for (const body of [undefined, 42, null, { a: 1 }] as unknown[]) {
      const t: Transport = async () => ({ status: 200, body: body as string });
      const { code, term } = await go(kc, {}, t);
      expect(code).toBe(1);
      expect(term.all()).not.toMatch(NO_STACK);
      expect(term.all()).not.toContain(kc.adminSecret);
    }
  });

  it('gives up on an answer that never comes, after the set time, and does not hang', async () => {
    const kc = new StubKeycloak();
    const never: Transport = () => new Promise(() => undefined);
    const started = Date.now();
    const { code, term } = await go(kc, {}, never, { requestTimeoutSeconds: 1 });
    expect(code).toBe(1);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(term.all()).toMatch(/could not be reached/i);
  });

  it('says the sign-in stopped working when the token is refused half way (401), and does not go on', async () => {
    const kc = new StubKeycloak();
    const t: Transport = async (req) => (req.url.includes('/role-mappings/') ? { status: 401, body: '{}' } : kc.transport(req));
    const { code, term } = await go(kc, {}, t);
    expect(code).toBe(1);
    expect(term.all()).toMatch(/stopped accepting this sign-in/i);
    expect(kc.writes()).toEqual([]);
  });

  it('says so plainly when a step answers "not found"', async () => {
    const kc = new StubKeycloak();
    const t: Transport = async (req) => (req.url.includes('/clients?') ? { status: 404, body: '{}' } : kc.transport(req));
    const { code, term } = await go(kc, {}, t);
    expect(code).toBe(1);
    expect(term.all()).toMatch(/could not do that step/i);
  });

  it('makes a bounded number of calls and signs in only once, whatever happens', async () => {
    const kc = new StubKeycloak();
    kc.mode = 'server-error';
    await go(kc);
    expect(kc.calls.length).toBeLessThanOrEqual(1);
    const ok = new StubKeycloak();
    await go(ok, { applyProtection: true });
    expect(ok.calls.length).toBeLessThan(25);
    expect(ok.calls.filter((c) => c.url.includes('/protocol/openid-connect/token'))).toHaveLength(1);
  });
});

describe('attack round 2: names and passwords that need careful handling', () => {
  it('signs in with a password full of characters that need escaping', async () => {
    const kc = new StubKeycloak();
    kc.adminSecret = 'p&ss=w+rd%20ü€ #?/\\"\'<>é';
    kc.adminName = 'kc admin@x+y';
    const { code } = await go(kc);
    expect(code).toBe(0);
  });

  it('refuses two people whose names differ only in capital letters', async () => {
    const kc = new StubKeycloak();
    kc.ignoreExact = true; // a looser Keycloak than the real one, so the tool's own exact check is what is tested
    kc.addUser('PavanSai', { realmRoles: [kc.cfg.adminRole] });
    const { code, term } = await go(kc);
    expect(code).toBe(1);
    expect(term.all()).toMatch(/more than one/i);
    expect(kc.writes()).toEqual([]);
  });

  it('never takes a single look-alike for the person when Keycloak answers a loose search', async () => {
    for (const lookalike of ['pavansai-other', 'xpavansai', 'pavansai2', 'pavan']) {
      const kc = new StubKeycloak();
      kc.ignoreExact = true;
      kc.users = [];
      kc.addUser(lookalike, { realmRoles: [kc.cfg.adminRole] });
      const { code, term } = await go(kc, { user: 'pavansai' });
      expect(code).toBe(1);
      expect(term.all()).toMatch(/no person named/i);
      expect(kc.writes()).toEqual([]);
      expect(kc.user(lookalike).clientRoles.size).toBe(0);
    }
  });

  it('tells you when the person is turned off in Keycloak, and still does the work', async () => {
    const kc = new StubKeycloak();
    kc.user('pavansai').enabled = false;
    const { code, term } = await go(kc);
    expect(code).toBe(0);
    expect(term.all()).toMatch(/turned off/i);
  });

  it('gives a person who gets the administrator role through a group the permissions too', async () => {
    const kc = new StubKeycloak();
    kc.users = [];
    kc.addUser('grouped', { realmRoles: [kc.cfg.adminRole] });
    const { code } = await go(kc, { user: 'grouped' });
    expect(code).toBe(0);
    expect(kc.user('grouped').clientRoles.size).toBe(5);
  });
});

describe('attack round 2: the address in the settings', () => {
  it('follows a path in front of /realms (an older Keycloak address) for the sign-in and for the admin calls', async () => {
    const kc = new StubKeycloak();
    const seen: string[] = [];
    const strip: Transport = async (req) => {
      seen.push(req.url);
      return kc.transport({ ...req, url: req.url.replace('/auth/', '/') });
    };
    const origin = new URL(kc.cfg.issuer).origin;
    const { code } = await go(kc, {}, strip, { issuer: `${origin}/auth/realms/test-realm` });
    expect(code).toBe(0);
    expect(seen[0]).toBe(`${origin}/auth/realms/master/protocol/openid-connect/token`);
    expect(seen.slice(1).every((u) => u.startsWith(`${origin}/auth/admin/realms/test-realm`))).toBe(true);
  });

  it('refuses an address that is not a realm address, before asking for anything', async () => {
    for (const issuer of ['http://127.0.0.1:1/', 'http://127.0.0.1:1/realms', 'not a url', 'http://127.0.0.1:1/realms/a/b']) {
      const kc = new StubKeycloak();
      const term = new FakeTerminal([kc.adminName, kc.adminSecret]);
      const code = await runSetup(options(), { cfg: { ...kc.cfg, issuer }, protection, transport: kc.transport, io: term });
      expect(code).toBe(1);
      expect(term.asked).toEqual([]);
      expect(kc.calls).toEqual([]);
    }
  });

  it('uses the administrators\' realm that was asked for', async () => {
    const kc = new StubKeycloak();
    const seen: string[] = [];
    const t: Transport = async (req) => { seen.push(req.url); return kc.transport({ ...req, url: req.url.replace('/realms/ops/', '/realms/master/') }); };
    const { code } = await go(kc, { adminRealm: 'ops' }, t);
    expect(code).toBe(0);
    expect(seen[0]).toContain('/realms/ops/protocol/openid-connect/token');
  });
});

describe('attack round 2: the sign-in limit', () => {
  it('stops with the reason when the realm cannot be read, and says what was already done', async () => {
    const kc = new StubKeycloak();
    const t: Transport = async (req) => (req.url.endsWith(`/admin/realms/${kc.realm}`) && req.method === 'GET' ? { status: 500, body: '{}' } : kc.transport(req));
    const { code, term } = await go(kc, { applyProtection: true }, t);
    expect(code).toBe(1);
    expect(term.all()).toMatch(/already changed before it stopped/i);
    expect(term.all()).not.toMatch(NO_STACK);
  });

  it('does not turn anything on in a dry run, even with --apply-protection', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await go(kc, { applyProtection: true, dryRun: true });
    expect(code).toBe(0);
    expect(kc.writes()).toEqual([]);
    expect(term.all()).toMatch(/would turn on/i);
  });

  it('keeps every other realm setting through the change, including ones it does not know', async () => {
    const kc = new StubKeycloak();
    kc.realmRep = { ...kc.realmRep, someFutureSetting: { nested: [1, 2, 3] }, loginTheme: 'custom' };
    const { code } = await go(kc, { applyProtection: true });
    expect(code).toBe(0);
    expect(kc.realmRep.someFutureSetting).toEqual({ nested: [1, 2, 3] });
    expect(kc.realmRep.loginTheme).toBe('custom');
    const put = kc.calls.find((c) => c.method === 'PUT');
    expect(Object.keys(JSON.parse(put?.body ?? '{}') as object).sort()).toEqual(['bruteForceProtected', 'failureFactor', 'maxDeltaTimeSeconds', 'maxFailureWaitSeconds', 'maxTemporaryLockouts', 'minimumQuickLoginWaitSeconds', 'permanentLockout', 'quickLoginCheckMilliSeconds', 'waitIncrementSeconds']);
  });
});
