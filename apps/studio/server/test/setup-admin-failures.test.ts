import { execFile } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { realTransport } from '../src/auth/http.js';
import { loadLoginProtectionConfig } from '../src/auth/login-protection.js';
import { loadContext, runSetup, type SetupOptions } from '../../../../deploy/keycloak/setup-admin-lib.js';
import { FakeTerminal, StubKeycloak, type StubMode } from './setup-admin-harness.js';
import { hasOpenssl, makePki } from './vault-central-helpers.js';
import { REPO_ROOT } from './helpers.js';

const protection = loadLoginProtectionConfig();
const options = (over: Partial<SetupOptions> = {}): SetupOptions => ({ user: 'pavansai', applyProtection: true, dryRun: false, makeAdmin: false, verbose: true, adminRealm: 'master', ...over });

async function run(kc: StubKeycloak, over: Partial<SetupOptions> = {}, answers?: string[], tty = true) {
  const term = new FakeTerminal(answers ?? [kc.adminName, kc.adminSecret], tty);
  const code = await runSetup(options(over), { cfg: kc.cfg, protection, transport: kc.transport, io: term });
  return { code, term };
}

/** Everything that left the tool except the one sign-in request: what was shown, and every other call Keycloak saw. */
const exposed = (kc: StubKeycloak, term: FakeTerminal): string =>
  term.all() + JSON.stringify(kc.calls.filter((c) => !c.url.includes('/protocol/openid-connect/token')));

const NO_STACK = /\n\s+at\s|node_modules|\.ts:\d+|Error:|TypeError|undefined|\[object/;

describe('setup-admin: Keycloak that is down, wrong or hostile', () => {
  const modes: [StubMode, RegExp][] = [
    ['down', /could not be reached/i],
    ['server-error', /would not sign you in|could not/i],
    ['garbage', /does not understand|form/i],
    ['html', /does not understand|form/i],
    ['huge', /does not understand|form/i],
    ['redirect', /would not sign you in|could not/i],
  ];
  for (const [mode, words] of modes) {
    it(`stops in plain words and changes nothing when Keycloak is "${mode}"`, async () => {
      const kc = new StubKeycloak();
      kc.mode = mode;
      const { code, term } = await run(kc);
      expect(code).toBe(1);
      expect(term.all()).toMatch(words);
      expect(term.all()).toMatch(/nothing was changed/i);
      expect(term.all()).not.toMatch(NO_STACK);
      expect(term.all()).not.toContain(kc.adminSecret);
      expect(kc.writes()).toEqual([]);
    });
  }

  it('says the sign-in was not accepted for a wrong password, tries once, and shows no secret', async () => {
    const kc = new StubKeycloak();
    const wrong = `${kc.adminSecret}x`;
    const { code, term } = await run(kc, {}, [kc.adminName, wrong]);
    expect(code).toBe(1);
    expect(term.all()).toMatch(/did not accept that administrator name and password/i);
    expect(kc.calls.filter((c) => c.url.includes('/protocol/openid-connect/token'))).toHaveLength(1);
    expect(term.all()).not.toContain(wrong);
    expect(kc.writes()).toEqual([]);
  });

  it('answers a refusal from Keycloak (403) with advice, not a dump', async () => {
    const kc = new StubKeycloak();
    const inner = kc.transport;
    const blocked = async (req: Parameters<typeof inner>[0]) => (req.url.includes('/role-mappings/') ? { status: 403, body: '{"error":"forbidden"}' } : inner(req));
    const term = new FakeTerminal([kc.adminName, kc.adminSecret]);
    const code = await runSetup(options({ applyProtection: false }), { cfg: kc.cfg, protection, transport: blocked, io: term });
    expect(code).toBe(1);
    expect(term.all()).toMatch(/does not allow this administrator account/i);
    expect(term.all()).not.toContain('forbidden');
  });

  it('does not trust a user list that is not a list, or a person with a strange id', async () => {
    const kc = new StubKeycloak();
    const inner = kc.transport;
    const odd = async (req: Parameters<typeof inner>[0]) => (req.url.includes('/users?') ? { status: 200, body: JSON.stringify({ not: 'a list' }) } : inner(req));
    const term = new FakeTerminal([kc.adminName, kc.adminSecret]);
    expect(await runSetup(options(), { cfg: kc.cfg, protection, transport: odd, io: term })).toBe(1);
    const kc2 = new StubKeycloak();
    const inner2 = kc2.transport;
    const strange = async (req: Parameters<typeof inner2>[0]) => (req.url.includes('/users?') ? { status: 200, body: JSON.stringify([{ id: '../../../clients', username: 'pavansai', enabled: true }]) } : inner2(req));
    const term2 = new FakeTerminal([kc2.adminName, kc2.adminSecret]);
    expect(await runSetup(options(), { cfg: kc2.cfg, protection, transport: strange, io: term2 })).toBe(1);
    expect(kc2.calls.some((c) => c.url.includes('clients'))).toBe(false);
    expect(kc2.writes()).toEqual([]);
  });
});

describe('setup-admin: the password and the token', () => {
  it('never appear in anything shown or in any call except the one sign-in, on success', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await run(kc);
    expect(code).toBe(0);
    const tokens = kc.calls.map((c) => c.authorization).filter((a): a is string => typeof a === 'string').map((a) => a.replace('Bearer ', ''));
    expect(tokens.length).toBeGreaterThan(3);
    expect(term.all()).not.toContain(kc.adminSecret);
    for (const token of new Set(tokens)) expect(term.all()).not.toContain(token);
    expect(exposed(kc, term)).not.toContain(kc.adminSecret);
    // The password is sent exactly once, in the body of the sign-in request, and nowhere else.
    expect(kc.calls.filter((c) => c.body?.includes(kc.adminSecret))).toHaveLength(1);
    expect(kc.calls.filter((c) => c.url.includes(kc.adminSecret))).toEqual([]);
  });

  it('never appear in anything shown when the work fails half way', async () => {
    const kc = new StubKeycloak();
    kc.forgetWrites = true;
    const { code, term } = await run(kc);
    expect(code).toBe(1);
    expect(term.all()).not.toContain(kc.adminSecret);
    for (const token of kc.calls.map((c) => c.authorization?.replace('Bearer ', '')).filter(Boolean)) expect(term.all()).not.toContain(String(token));
    expect(term.all()).not.toMatch(NO_STACK);
  });

  it('are not in this process\'s command line or environment', async () => {
    const kc = new StubKeycloak();
    await run(kc);
    expect(process.argv.join(' ')).not.toContain(kc.adminSecret);
    expect(JSON.stringify(process.env)).not.toContain(kc.adminSecret);
  });

  it('a password with control characters, or an empty one, is refused before any call', async () => {
    for (const bad of ['', 'abc\u0000def', `a${'b'.repeat(1100)}`]) {
      const kc = new StubKeycloak();
      const { code } = await run(kc, {}, [kc.adminName, bad]);
      expect(code).toBe(1);
      expect(kc.calls).toEqual([]);
    }
  });
});

describe('setup-admin: a user name cannot change which address is called or who is matched', () => {
  const hostile = ['../../admin', 'a b', 'bob*', 'a'.repeat(200), 'x\r\ny', 'ünï', 'a/../b', '%2e%2e', '', ' ', 'a?b=c', 'a#b', 'a;b', "a'b", 'a\u0000b', '-rf', '.', 'a\\b', '{{x}}', 'a&exact=false'];
  for (const name of hostile) {
    it(`refuses ${JSON.stringify(name.length > 30 ? `${name.slice(0, 12)}…(${name.length})` : name)} before asking for anything or calling Keycloak`, async () => {
      const kc = new StubKeycloak();
      const { code, term } = await run(kc, { user: name });
      expect(code).toBe(1);
      expect(kc.calls).toEqual([]);
      expect(term.asked).toEqual([]);
      expect(term.all()).not.toMatch(NO_STACK);
    });
  }

  it('sends an allowed but odd name as a safely escaped value, to the one users address', async () => {
    const kc = new StubKeycloak();
    kc.users = [];
    kc.addUser('a.b-c_d@e.fg+tag', { realmRoles: [kc.cfg.adminRole] });
    const { code } = await run(kc, { user: 'a.b-c_d@e.fg+tag' });
    expect(code).toBe(0);
    const search = kc.calls.find((c) => c.url.includes('/users?'));
    const url = new URL(search?.url ?? '');
    expect(url.pathname).toBe(`/admin/realms/${kc.realm}/users`);
    expect(url.searchParams.get('username')).toBe('a.b-c_d@e.fg+tag');
    expect(url.searchParams.get('exact')).toBe('true');
    expect([...url.searchParams.keys()].sort()).toEqual(['exact', 'max', 'username']);
  });

  it('only calls addresses on the Keycloak it was set up for, and only fixed paths or ids Keycloak itself gave', async () => {
    const kc = new StubKeycloak();
    await run(kc);
    const origin = new URL(kc.cfg.issuer).origin;
    for (const call of kc.calls) {
      expect(call.url.startsWith(origin)).toBe(true);
      expect(call.url).not.toMatch(/\.\.|%2e|%2f|\\|\s/i);
    }
  });

  it('does not match a person by a looser search than the exact name, even if Keycloak answers loosely', async () => {
    const kc = new StubKeycloak();
    kc.ignoreExact = true;
    kc.users = [];
    kc.addUser('pavansai-other', { realmRoles: [kc.cfg.adminRole] });
    kc.addUser('xpavansai', { realmRoles: [kc.cfg.adminRole] });
    const { code } = await run(kc);
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
  });

  it('matches the user name without regard to capital letters, as Keycloak itself does', async () => {
    const kc = new StubKeycloak();
    const { code } = await run(kc, { user: 'PavanSai' });
    expect(code).toBe(0);
    expect(kc.user('pavansai').clientRoles.size).toBe(5);
  });
});

describe('setup-admin: it only runs for a person at a terminal', () => {
  it('refuses when it is not a terminal, asks for nothing and calls nothing', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await run(kc, {}, [], false);
    expect(code).toBe(1);
    expect(term.asked).toEqual([]);
    expect(kc.calls).toEqual([]);
    expect(term.all()).toMatch(/terminal window/i);
  });

  const studio = path.resolve(import.meta.dirname, '..', '..');
  const tool = path.resolve(REPO_ROOT, 'deploy', 'keycloak', 'setup-admin.ts');
  const spawn = (args: string[]): Promise<{ code: number; out: string; err: string }> =>
    new Promise((resolve) => {
      execFile(process.execPath, [path.join(studio, 'node_modules', 'tsx', 'dist', 'cli.mjs'), tool, ...args], { cwd: studio, timeout: 60_000, env: { ...process.env, OPENSSL_CONF: '' } }, (error, out, err) => {
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out, err });
      });
    });

  it('the real command refuses when its input is a pipe, and shows no stack', async () => {
    const r = await spawn(['--user', 'someone']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/terminal window/i);
    expect(r.out).toBe('');
    expect(r.err).not.toMatch(NO_STACK);
  });

  it('the real command refuses a password given on the command line and does not repeat it', async () => {
    const given = `pw-${Math.random().toString(36).slice(2)}`;
    const r = await spawn(['--user', 'someone', '--password', given]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/never taken from the command line/i);
    expect(r.err + r.out).not.toContain(given);
  });

  it('the real command prints what it accepts with --help and exits cleanly', async () => {
    const r = await spawn(['--help']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/--dry-run/);
    expect(r.out).toMatch(/never taken from the command line/i);
  });
});

describe('setup-admin: the certificate it trusts', () => {
  const cleanups: (() => void)[] = [];
  afterAll(() => cleanups.forEach((c) => c()));

  async function serve(pki: ReturnType<typeof makePki>, which: 'good' | 'signedByOther' | 'wrongName') {
    const server = https.createServer({ key: pki[which].key, cert: pki[which].cert }, (req, res) => {
      req.resume();
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => server.close());
    return (server.address() as { port: number }).port;
  }

  const attempt = async (port: number, caFile: string) => {
    const kc = new StubKeycloak();
    const cfg = { ...kc.cfg, issuer: `https://127.0.0.1:${port}/realms/test-realm`, caFile, requestTimeoutSeconds: 5 };
    const term = new FakeTerminal([kc.adminName, kc.adminSecret]);
    const code = await runSetup(options(), { cfg, protection, transport: realTransport(cfg), io: term });
    return { code, text: term.all(), secret: kc.adminSecret };
  };

  const pki = hasOpenssl() ? makePki() : null;
  afterAll(() => pki?.cleanup());

  it.skipIf(!pki)('talks to a server whose certificate comes from the pinned authority (and reaches the sign-in)', async () => {
    const port = await serve(pki!, 'good');
    const r = await attempt(port, pki!.caFile);
    expect(r.text).toMatch(/did not accept that administrator name and password/i);
  });

  it.skipIf(!pki)('refuses a server whose certificate comes from another authority, and shows no secret', async () => {
    const port = await serve(pki!, 'signedByOther');
    const r = await attempt(port, pki!.caFile);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/could not be reached/i);
    expect(r.text).not.toContain(r.secret);
  });

  it.skipIf(!pki)('refuses a certificate made for another name', async () => {
    const port = await serve(pki!, 'wrongName');
    const r = await attempt(port, pki!.caFile);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/could not be reached/i);
  });
});

describe('setup-admin: bad settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-admin-cfg-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const root = (() => {
    const kc = new StubKeycloak();
    fs.mkdirSync(path.join(dir, 'configuration'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'configuration', 'auth.json'), JSON.stringify(kc.cfg));
    return dir;
  })();
  const good = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'configuration', 'login-protection.json'), 'utf-8')) as Record<string, unknown>;
  const write = (over: Record<string, unknown>): string => {
    const file = path.join(dir, `protection-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...good, ...over }));
    return file;
  };

  it('accepts the shipped settings', () => {
    expect(() => loadContext(root, path.join(REPO_ROOT, 'configuration', 'login-protection.json'))).not.toThrow();
  });

  const bad: Record<string, unknown>[] = [
    { failedAttempts: 0 }, { failedAttempts: 1_000_000 }, { failedAttempts: 'three' }, { failedAttempts: -1 }, { failedAttempts: 2.5 },
    { lockSeconds: 0 }, { lockSeconds: 99_999 }, { lockSeconds: null }, { failureResetSeconds: 5 }, { maxTemporaryLockouts: -1 },
  ];
  for (const over of bad) {
    it(`refuses ${JSON.stringify(over)}`, () => {
      expect(() => loadContext(root, write(over))).toThrow(/sign-in protection settings|Nothing was changed/i);
    });
  }

  it('refuses a missing settings file and a missing sign-in settings file, in plain words', () => {
    expect(() => loadContext(root, path.join(dir, 'nope.json'))).toThrow(/not found|Nothing was changed/i);
    expect(() => loadContext(path.join(dir, 'empty'), undefined)).toThrow(/Nothing was changed/i);
  });
});
