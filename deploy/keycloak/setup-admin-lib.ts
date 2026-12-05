import { AuthConfigError, loadAuthConfig, type AuthConfig } from '../../apps/studio/server/src/auth/config.js';
import { AuthError, realTransport, send, type Transport } from '../../apps/studio/server/src/auth/http.js';
import { adminBaseOf, PeopleError, REQUIRED_KEYCLOAK_ROLES } from '../../apps/studio/server/src/auth/keycloak-admin.js';
import { LoginProtection, LoginProtectionConfigError, loadLoginProtectionConfig, REQUIRED_REALM_ROLES, type LoginProtectionConfig } from '../../apps/studio/server/src/auth/login-protection.js';

/**
 * The logic of deploy/keycloak/setup-admin.ts, kept apart from the terminal so tests can drive it. It does one job for the owner, in the owner's own terminal:
 * give a person who already is an Orkest-AI administrator the Keycloak permissions Studio needs (the People page and the sign-in protection card), and
 * optionally switch the sign-in limit on. It signs in as a Keycloak administrator with a password typed (hidden) into the terminal. The password and the
 * token live in memory for the length of the run and are never written anywhere: not to a file, not to an argument or environment variable, not to the
 * screen, not into an error text. It only ever ADDS permissions. It reads Studio's own settings (address, certificate authority file, realm) through Studio's
 * loader; nothing about the site is written in this file.
 */

/** Keycloak's own fixed names: the built-in public client for administrators, the built-in realm that holds the first administrator, the built-in client of a realm's management roles. */
const ADMIN_CLIENT = 'admin-cli';
export const DEFAULT_ADMIN_REALM = 'master';
const MANAGEMENT_CLIENT = 'realm-management';

/** Every permission the two pages need, each once. */
export const NEEDED_ROLES: readonly string[] = [...new Set<string>([...REQUIRED_KEYCLOAK_ROLES, ...REQUIRED_REALM_ROLES])];

const MAX_ANSWER = 1024 * 1024;
const SAFE_PERSON = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/;
const SAFE_REALM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KEYCLOAK_ID = /^[A-Za-z0-9-]{8,64}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{16,16384}$/;
const hasControl = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);

const CANNOT_REACH = 'Keycloak could not be reached (or its certificate is not the one Orkest-AI trusts). Check that this computer is connected to the server, then try again.';
const WRONG_FORM = 'Keycloak answered in a form this tool does not understand, so it stopped.';
const BAD_LOGIN = 'Keycloak did not accept that administrator name and password (or the account asks for a one-time code, which this tool cannot enter). Run it again to try once more; use the steps in docs/keycloak-admin-setup.md if the account needs a code.';
const TOO_BROAD = 'Keycloak does not allow this administrator account to do that. Use the administrator account of Keycloak itself (the one you use to open the Keycloak console).';
const GENERIC = 'Something unexpected stopped the tool. Nothing secret was shown. Try again; if it keeps happening, use the steps in docs/keycloak-admin-setup.md.';

/** A stop with a reason in plain words. Never holds a password, a token or an answer body. */
export class SetupRefusal extends Error {}

export interface SetupIO {
  isTTY(): boolean;
  write(line: string): void;
  writeError(line: string): void;
  ask(question: string): Promise<string>;
  /** Like ask, but nothing typed is shown. */
  askHidden(question: string): Promise<string>;
}

export interface SetupOptions { user: string; applyProtection: boolean; dryRun: boolean; makeAdmin: boolean; verbose: boolean; adminRealm: string }
export interface SetupDeps { cfg: AuthConfig; protection: LoginProtectionConfig; transport: Transport; io: SetupIO }

export const USAGE = [
  'Gives a person who is an Orkest-AI administrator the Keycloak permissions Studio needs, and can switch on the sign-in limit.',
  '',
  '  npx tsx ../../deploy/keycloak/setup-admin.ts --user <the person\'s Keycloak user name> [options]',
  '',
  'Options:',
  '  --dry-run            Show what would change. Changes nothing (it still asks you to sign in, to read).',
  '  --apply-protection   Also switch on the sign-in limit (the numbers are in configuration/login-protection.json).',
  '  --make-admin         Also give the person the Orkest-AI administrator role if they do not have it. Without this the tool stops instead.',
  '  --verbose            Also show the technical names (roles and settings). Never a password or a token.',
  '  --admin-realm <name> The Keycloak realm your administrator account belongs to (default: master).',
  '',
  'The tool asks for your Keycloak administrator name and password in this window. The password is never taken from the command line.',
].join('\n');

const FORBIDDEN_FLAG = /^--(admin-)?(password|passwd|pass|pwd|secret|token)(=|$)/i;

export function parseArgs(argv: string[]): SetupOptions {
  const out: SetupOptions = { user: '', applyProtection: false, dryRun: false, makeAdmin: false, verbose: false, adminRealm: DEFAULT_ADMIN_REALM };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FORBIDDEN_FLAG.test(arg)) throw new SetupRefusal('A password is never taken from the command line, because other programs on this computer can read it. The tool asks for it in this terminal window instead.');
    if (arg === '--user' || arg === '--admin-realm') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new SetupRefusal(`${arg} needs a value.`);
      if (arg === '--user') out.user = value; else out.adminRealm = value;
      i += 1;
    } else if (arg === '--apply-protection') out.applyProtection = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--make-admin') out.makeAdmin = true;
    else if (arg === '--verbose') out.verbose = true;
    else throw new SetupRefusal(`This tool does not know "${arg.length > 40 ? `${arg.slice(0, 40)}…` : arg}". Run it with --help to see what it accepts.`);
  }
  if (out.user === '') throw new SetupRefusal('Say whose permissions to set up with --user <Keycloak user name>.');
  return out;
}

interface Parts { origin: string; prefix: string; realm: string }

/** The pieces of the sign-in address (…/realms/<name>): where Keycloak is, any path in front of it, and the Orkest-AI realm. */
function issuerParts(issuer: string): Parts {
  let url: URL;
  try { url = new URL(issuer); } catch { throw new SetupRefusal('The sign-in address in configuration/auth.json is not a web address.'); }
  const found = /^(.*)\/realms\/([^/]+)$/.exec(url.pathname.replace(/\/+$/, ''));
  if (!found) throw new SetupRefusal('The sign-in address in configuration/auth.json does not look like a Keycloak realm address (…/realms/<name>).');
  let realm = found[2];
  try { realm = decodeURIComponent(realm); } catch { /* keep the text as it is */ }
  return { origin: url.origin, prefix: found[1], realm };
}

async function exchange(deps: SetupDeps, request: Parameters<Transport>[0]): Promise<{ status: number; body: string }> {
  try {
    const result = await send(deps.transport, request, deps.cfg.requestTimeoutSeconds);
    if (typeof result.body === 'string' && result.body.length > MAX_ANSWER) throw new SetupRefusal(WRONG_FORM);
    return result;
  } catch (error) {
    if (error instanceof AuthError) throw new SetupRefusal(CANNOT_REACH);
    throw error;
  }
}

/** Signs in on the administrators' realm with the password typed in the terminal. One attempt only: a wrong password is never tried again by itself. */
async function signIn(deps: SetupDeps, parts: Parts, adminRealm: string, name: string, password: string): Promise<string> {
  const url = `${parts.origin}${parts.prefix}/realms/${encodeURIComponent(adminRealm)}/protocol/openid-connect/token`;
  const answer = await exchange(deps, {
    url, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: ADMIN_CLIENT, grant_type: 'password', username: name, password }).toString(),
  });
  if (answer.status === 400 || answer.status === 401) throw new SetupRefusal(BAD_LOGIN);
  if (answer.status !== 200) throw new SetupRefusal('Keycloak would not sign you in right now. Try again in a moment.');
  let parsed: unknown;
  try { parsed = JSON.parse(answer.body); } catch { throw new SetupRefusal(WRONG_FORM); }
  const token = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).access_token : undefined;
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) throw new SetupRefusal(WRONG_FORM);
  return token;
}

/** Calls to the realm's admin API as the signed-in administrator. Paths are built here from fixed words and from ids Keycloak itself gave (checked), never from typed text. */
class Admin {
  constructor(private readonly deps: SetupDeps, private readonly base: string, private readonly token: string) {}

  async call(method: 'GET' | 'POST', path: string, ok: number[], body?: unknown): Promise<unknown> {
    const answer = await exchange(this.deps, {
      url: `${this.base}${path}`, method,
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!ok.includes(answer.status)) {
      if (answer.status === 401) throw new SetupRefusal('Keycloak stopped accepting this sign-in. Run the tool again.');
      if (answer.status === 403) throw new SetupRefusal(TOO_BROAD);
      throw new SetupRefusal('Keycloak could not do that step (it answered with an error), so the tool stopped.');
    }
    if (answer.status === 204 || answer.body.trim() === '') return null;
    try { return JSON.parse(answer.body) as unknown; } catch { throw new SetupRefusal(WRONG_FORM); }
  }
}

const rows = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value)) throw new SetupRefusal(WRONG_FORM);
  return value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item));
};
const names = (value: unknown): Set<string> => new Set(rows(value).map((r) => r.name).filter((n): n is string => typeof n === 'string'));
const okId = (value: unknown): string => {
  if (typeof value !== 'string' || !KEYCLOAK_ID.test(value)) throw new SetupRefusal(WRONG_FORM);
  return value;
};

export async function runSetup(opts: SetupOptions, deps: SetupDeps): Promise<number> {
  const { io, cfg } = deps;
  const changes: string[] = [];
  let password: string | null = null;
  let token: string | null = null;
  const detail = (line: string): void => { if (opts.verbose) io.write(`  (${line})`); };
  try {
    if (!io.isTTY()) throw new SetupRefusal(NOT_A_TERMINAL);
    if (!SAFE_PERSON.test(opts.user)) throw new SetupRefusal('That user name has characters a Keycloak user name does not use here (letters, numbers and . _ @ + - only, up to 128). Nothing was changed.');
    if (!SAFE_REALM.test(opts.adminRealm)) throw new SetupRefusal('That realm name is not valid. Nothing was changed.');
    const parts = issuerParts(cfg.issuer);
    const base = adminBaseOf(cfg.issuer);
    if (base === null) throw new SetupRefusal('The sign-in address in configuration/auth.json does not look like a Keycloak realm address (…/realms/<name>).');

    io.write(`Orkest-AI sign-in setup for the Keycloak realm "${parts.realm}".${opts.dryRun ? ' This is a dry run: nothing will be changed.' : ''}`);
    io.write('Sign in as a Keycloak administrator. Your password is not shown and is not saved anywhere.');
    const adminName = (await io.ask('Keycloak administrator user name: ')).trim();
    if (adminName === '' || adminName.length > 256 || hasControl(adminName)) throw new SetupRefusal('That administrator name cannot be used. Nothing was changed.');
    password = await io.askHidden('Keycloak administrator password (typing is hidden): ');
    if (password === '' || password.length > 1024 || hasControl(password)) throw new SetupRefusal('That password cannot be used. Nothing was changed.');
    token = await signIn(deps, parts, opts.adminRealm, adminName, password);
    password = null;
    io.write('Signed in to Keycloak.');

    const admin = new Admin(deps, base, token);
    const wanted = opts.user.toLowerCase();

    // 1. The person.
    const found = rows(await admin.call('GET', `/users?username=${encodeURIComponent(opts.user)}&exact=true&max=10`, [200]))
      .filter((u) => typeof u.username === 'string' && u.username.toLowerCase() === wanted);
    if (found.length === 0) throw new SetupRefusal(`There is no person named "${opts.user}" in the realm "${parts.realm}". Check the spelling of the Keycloak user name.`);
    if (found.length > 1) throw new SetupRefusal(`Keycloak found more than one person that matches "${opts.user}". Nothing was changed; use the Keycloak console for this one.`);
    const person = found[0];
    if (typeof person.serviceAccountClientId === 'string' && person.serviceAccountClientId !== '') throw new SetupRefusal(`"${opts.user}" is a machine account, not a person. Nothing was changed.`);
    const userId = okId(person.id);
    if (person.enabled === false) io.write(`Note: "${opts.user}" is turned off in Keycloak, so they cannot sign in until you turn them on.`);

    // 2. Are they an Orkest-AI administrator? Stop before changing anything if not, unless asked.
    const realmRoles = names(await admin.call('GET', `/users/${userId}/role-mappings/realm/composite`, [200]));
    const isAdmin = realmRoles.has(cfg.adminRole);
    if (!isAdmin && !opts.makeAdmin) throw new SetupRefusal(`"${opts.user}" does not have the Orkest-AI administrator role, so they would not see the People page. Nothing was changed. Add --make-admin to give them that role as well.`);
    detail(`administrator role "${cfg.adminRole}": ${isAdmin ? 'present' : 'missing'}`);

    // 3. The Keycloak permissions they need.
    const clients = rows(await admin.call('GET', `/clients?clientId=${encodeURIComponent(MANAGEMENT_CLIENT)}&max=5`, [200])).filter((c) => c.clientId === MANAGEMENT_CLIENT);
    if (clients.length !== 1) throw new SetupRefusal('Keycloak does not show the management permissions of this realm, so the tool stopped.');
    const clientId = okId(clients[0].id);
    const have = names(await admin.call('GET', `/users/${userId}/role-mappings/clients/${clientId}/composite`, [200]));
    const missing = NEEDED_ROLES.filter((role) => !have.has(role));
    detail(`already held: ${NEEDED_ROLES.filter((r) => have.has(r)).join(', ') || 'none'}; missing: ${missing.join(', ') || 'none'}`);

    if (!isAdmin) {
      if (opts.dryRun) io.write(`Would give "${opts.user}" the Orkest-AI administrator role.`);
      else {
        const role = await admin.call('GET', `/roles/${encodeURIComponent(cfg.adminRole)}`, [200]);
        const rep = typeof role === 'object' && role !== null ? (role as Record<string, unknown>) : {};
        if (rep.name !== cfg.adminRole) throw new SetupRefusal(WRONG_FORM);
        await admin.call('POST', `/users/${userId}/role-mappings/realm`, [204], [{ id: okId(rep.id), name: cfg.adminRole }]);
        if (!names(await admin.call('GET', `/users/${userId}/role-mappings/realm/composite`, [200])).has(cfg.adminRole)) throw new SetupRefusal('Keycloak said yes but did not keep the administrator role.');
        changes.push('gave the Orkest-AI administrator role');
        io.write(`Gave "${opts.user}" the Orkest-AI administrator role.`);
      }
    }

    if (missing.length === 0) io.write(`"${opts.user}" already has all the Keycloak permissions Orkest-AI needs. Nothing to add.`);
    else if (opts.dryRun) io.write(`Would give "${opts.user}" ${missing.length} more Keycloak permission${missing.length === 1 ? '' : 's'} (to manage people and the sign-in settings).`);
    else {
      const reps: { id: string; name: string }[] = [];
      for (const role of missing) {
        const one = await admin.call('GET', `/clients/${clientId}/roles/${encodeURIComponent(role)}`, [200]);
        const rep = typeof one === 'object' && one !== null ? (one as Record<string, unknown>) : {};
        if (rep.name !== role) throw new SetupRefusal(WRONG_FORM);
        reps.push({ id: okId(rep.id), name: role });
      }
      await admin.call('POST', `/users/${userId}/role-mappings/clients/${clientId}`, [204], reps);
      const after = names(await admin.call('GET', `/users/${userId}/role-mappings/clients/${clientId}/composite`, [200]));
      if (!NEEDED_ROLES.every((r) => after.has(r))) throw new SetupRefusal('Keycloak said yes but did not keep all the permissions.');
      changes.push(`gave ${missing.length} Keycloak permission${missing.length === 1 ? '' : 's'}`);
      io.write(`Gave "${opts.user}" ${missing.length} more Keycloak permission${missing.length === 1 ? '' : 's'} (to manage people and the sign-in settings).`);
      detail(`added: ${missing.join(', ')}`);
    }

    // 4. The sign-in limit.
    const limit = new LoginProtection({ cfg, transport: deps.transport, protection: deps.protection });
    if (opts.applyProtection && !opts.dryRun) {
      const done = await limit.apply(token, { subject: 'setup-admin-tool', username: adminName });
      io.write(done.changed ? `Turned on the sign-in limit. ${done.summary}` : `The sign-in limit is already set. ${done.summary}`);
      if (done.changed) changes.push('turned on the sign-in limit');
      for (const line of done.technical) detail(line);
    } else {
      try {
        const now = await limit.status(token);
        if (opts.applyProtection) io.write(now.matches ? `The sign-in limit is already set. ${now.summary}` : `Would turn on the sign-in limit. Now: ${now.summary}`);
        else {
          io.write(`Sign-in limit now: ${now.summary}`);
          if (!now.matches) io.write('To switch it on, run this again with --apply-protection.');
        }
      } catch (error) {
        io.write(`The sign-in limit could not be read (${error instanceof PeopleError ? error.message : 'unknown reason'}).`);
        if (opts.applyProtection) throw error;
      }
    }

    if (opts.dryRun) io.write('Dry run finished. Nothing was changed.');
    else if (changes.length === 0) io.write('Nothing needed changing.');
    else io.write(`Done. ${opts.user} must sign out of Orkest-AI and sign in again for the new permissions to apply.`);
    return 0;
  } catch (error) {
    const message = error instanceof SetupRefusal || error instanceof PeopleError ? error.message : error instanceof AuthError ? CANNOT_REACH : GENERIC;
    io.writeError(message);
    io.writeError(changes.length > 0 ? `Already changed before it stopped: ${changes.join('; ')}.` : 'Nothing was changed.');
    return 1;
  } finally {
    password = null;
    token = null;
  }
}

/**
 * Studio's own settings, read the way Studio reads them: the sign-in address, the certificate authority file and the realm from configuration/auth.json
 * (and the git-ignored local file laid over it), and the sign-in limit from configuration/login-protection.json. The tool never prints any of those values.
 */
export function loadContext(repoRoot: string, protectionFile?: string): { cfg: AuthConfig; protection: LoginProtectionConfig; transport: Transport } {
  try {
    const cfg = loadAuthConfig(repoRoot);
    const protection = loadLoginProtectionConfig(protectionFile);
    return { cfg, protection, transport: realTransport(cfg) };
  } catch (error) {
    if (error instanceof AuthConfigError || error instanceof LoginProtectionConfigError) throw new SetupRefusal(`${error.message} Nothing was changed.`);
    throw new SetupRefusal('The sign-in settings or the certificate authority file could not be read. Nothing was changed.');
  }
}

export const NOT_A_TERMINAL = 'This tool asks for a password, so it has to be run by you in a terminal window, typing. Nothing was changed.';
