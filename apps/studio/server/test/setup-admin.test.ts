import { describe, expect, it } from 'vitest';
import { loadLoginProtectionConfig } from '../src/auth/login-protection.js';
import { parseArgs, runSetup, type SetupOptions } from '../../../../deploy/keycloak/setup-admin-lib.js';
import { FakeTerminal, StubKeycloak } from './setup-admin-harness.js';

const protection = loadLoginProtectionConfig();
const ALL_FIVE = ['manage-users', 'view-users', 'query-users', 'manage-realm', 'view-realm'];
const options = (over: Partial<SetupOptions> = {}): SetupOptions => ({ user: 'pavansai', applyProtection: false, dryRun: false, makeAdmin: false, verbose: false, adminRealm: 'master', ...over });

/** One whole run as the owner would do it: type the Keycloak administrator's name and password, nothing else. */
async function run(kc: StubKeycloak, over: Partial<SetupOptions> = {}, answers?: string[]) {
  const term = new FakeTerminal(answers ?? [kc.adminName, kc.adminSecret]);
  const code = await runSetup(options(over), { cfg: kc.cfg, protection, transport: kc.transport, io: term });
  return { code, term };
}

describe('setup-admin: giving a person the Keycloak permissions Orkest-AI needs', () => {
  it('asks for the administrator name in the open and the password with typing hidden, and nothing else', async () => {
    const kc = new StubKeycloak();
    const { term } = await run(kc);
    expect(term.asked.map((a) => a.hidden)).toEqual([false, true]);
  });

  it('gives exactly the missing permissions, in one change, and says the person must sign in again', async () => {
    const kc = new StubKeycloak();
    kc.user('pavansai').clientRoles.add('view-users');
    const { code, term } = await run(kc);
    expect(code).toBe(0);
    expect([...kc.user('pavansai').clientRoles].sort()).toEqual([...ALL_FIVE].sort());
    const writes = kc.writes();
    expect(writes).toHaveLength(1);
    const sent = (JSON.parse(writes[0].body ?? '[]') as { name: string }[]).map((r) => r.name).sort();
    expect(sent).toEqual(['manage-realm', 'manage-users', 'query-users', 'view-realm']);
    expect(term.all()).toMatch(/sign out of Orkest-AI and sign in again/i);
  });

  it('a second run changes nothing', async () => {
    const kc = new StubKeycloak();
    await run(kc);
    const before = kc.writes().length;
    const { code, term } = await run(kc);
    expect(code).toBe(0);
    expect(kc.writes().length).toBe(before);
    expect(term.all()).toMatch(/already has/i);
  });

  it('a dry run reads and says what would change, and changes nothing', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await run(kc, { dryRun: true, applyProtection: true });
    expect(code).toBe(0);
    expect(kc.writes()).toEqual([]);
    expect(kc.user('pavansai').clientRoles.size).toBe(0);
    expect(kc.realmRep.bruteForceProtected).toBe(false);
    expect(term.all()).toMatch(/would/i);
    expect(term.all()).toMatch(/nothing was changed/i);
  });

  it('keeps the permissions a person already gets through realm-admin and adds none', async () => {
    const kc = new StubKeycloak();
    kc.user('pavansai').clientRoles.add('realm-admin');
    const { code } = await run(kc);
    expect(code).toBe(0);
    expect(kc.writes()).toEqual([]);
  });

  it('never removes anything', async () => {
    const kc = new StubKeycloak();
    kc.user('pavansai').clientRoles.add('view-clients');
    await run(kc);
    expect(kc.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(kc.user('pavansai').clientRoles.has('view-clients')).toBe(true);
  });
});

describe('setup-admin: the sign-in limit', () => {
  it('turns it on with the numbers from the settings file and keeps every other realm setting', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await run(kc, { applyProtection: true });
    expect(code).toBe(0);
    expect(kc.realmRep).toMatchObject({ bruteForceProtected: true, permanentLockout: false, failureFactor: protection.failedAttempts, waitIncrementSeconds: protection.lockSeconds, maxFailureWaitSeconds: protection.lockSeconds });
    expect(kc.realmRep).toMatchObject({ displayName: 'Test', sslRequired: 'external', registrationAllowed: false });
    expect(term.all()).toContain(`After ${protection.failedAttempts} wrong tries a person must wait ${protection.lockSeconds} seconds`);
  });

  it('says it is already on the second time and writes nothing', async () => {
    const kc = new StubKeycloak();
    await run(kc, { applyProtection: true });
    const before = kc.writes().length;
    const { code, term } = await run(kc, { applyProtection: true });
    expect(code).toBe(0);
    expect(kc.writes().length).toBe(before);
    expect(term.all()).toMatch(/already (on|set)/i);
  });

  it('only shows the current state when --apply-protection is not given, and does not write', async () => {
    const kc = new StubKeycloak();
    const { term } = await run(kc);
    expect(kc.realmRep.bruteForceProtected).toBe(false);
    expect(term.all()).toMatch(/not limited/i);
    expect(term.all()).toContain('--apply-protection');
  });

  it('stops with plain words when Keycloak says yes but does not keep the change', async () => {
    const kc = new StubKeycloak();
    kc.forgetWrites = true;
    const { code, term } = await run(kc, { applyProtection: true });
    expect(code).toBe(1);
    expect(term.all()).toMatch(/did not keep/i);
  });
});

describe('setup-admin: who it will and will not change', () => {
  it('stops when the person does not exist, and changes nothing', async () => {
    const kc = new StubKeycloak();
    const { code, term } = await run(kc, { user: 'nobody' });
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
    expect(term.all()).toMatch(/no person named/i);
  });

  it('matches the user name exactly: a longer name that merely contains it is not the person', async () => {
    const kc = new StubKeycloak();
    kc.addUser('pavansai.backup', { realmRoles: [kc.cfg.adminRole] });
    kc.users = kc.users.filter((u) => u.username !== 'pavansai');
    const { code } = await run(kc, { user: 'pavansai' });
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
  });

  it('refuses two matches', async () => {
    const kc = new StubKeycloak();
    kc.addUser('pavansai', { realmRoles: [kc.cfg.adminRole] });
    const { code, term } = await run(kc);
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
    expect(term.all()).toMatch(/more than one/i);
  });

  it('refuses a machine account', async () => {
    const kc = new StubKeycloak();
    kc.users = [];
    kc.addUser('service-bot', { serviceAccountClientId: 'bot' });
    const { code, term } = await run(kc, { user: 'service-bot' });
    expect(code).toBe(1);
    expect(term.all()).toMatch(/machine account|not a person/i);
  });

  it('stops before changing anything when the person is not an Orkest-AI administrator', async () => {
    const kc = new StubKeycloak();
    kc.users = [];
    kc.addUser('devperson', { realmRoles: [kc.cfg.developerRole] });
    const { code, term } = await run(kc, { user: 'devperson', applyProtection: true });
    expect(code).toBe(1);
    expect(kc.writes()).toEqual([]);
    expect(term.all()).toMatch(/administrator role/i);
    expect(term.all()).toContain('--make-admin');
  });

  it('gives the administrator role only when --make-admin is given', async () => {
    const kc = new StubKeycloak();
    kc.users = [];
    kc.addUser('devperson', { realmRoles: [kc.cfg.developerRole] });
    const { code } = await run(kc, { user: 'devperson', makeAdmin: true });
    expect(code).toBe(0);
    expect(kc.user('devperson').realmRoles.has(kc.cfg.adminRole)).toBe(true);
    expect([...kc.user('devperson').clientRoles].sort()).toEqual([...ALL_FIVE].sort());
  });
});

describe('setup-admin: command line', () => {
  it('reads the flags', () => {
    expect(parseArgs(['--user', 'pavansai', '--apply-protection', '--dry-run', '--verbose'])).toEqual({ user: 'pavansai', applyProtection: true, dryRun: true, makeAdmin: false, verbose: true, adminRealm: 'master' });
  });
  it('needs a user', () => {
    expect(() => parseArgs([])).toThrow(/--user/);
  });
  it('never takes a password from the command line, and says why', () => {
    for (const flag of ['--password', '--admin-password', '--pass', '--token']) expect(() => parseArgs(['--user', 'a', flag, 'x'])).toThrow(/never|not taken|terminal/i);
  });
  it('refuses a flag it does not know', () => {
    expect(() => parseArgs(['--user', 'a', '--force'])).toThrow(/does not know/i);
  });
});
