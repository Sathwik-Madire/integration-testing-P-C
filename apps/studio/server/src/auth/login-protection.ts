import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthConfig } from './config.js';
import { AuthError, send, UNREACHABLE_MESSAGE, type Transport } from './http.js';
import { adminBaseOf, NEEDS_PERMISSION_CODE, PeopleError, type Actor, type Audit } from './keycloak-admin.js';

/**
 * Sign-in protection against password guessing. A password is typed on Keycloak's own sign-in page and never reaches Studio, so the limit ("after N wrong tries
 * a person waits S seconds") is Keycloak's brute-force detection. Studio reads the realm's nine brute-force fields and, when an administrator asks, writes
 * exactly those nine, as that administrator (their own access token, kept nowhere). The values come from configuration/login-protection.json.
 *
 * Checked against Keycloak 26 (RealmRepresentation; the brute-force documentation; RepresentationToModel / DefaultExportImportManager.updateRealm): a realm
 * update sets each field only when the request holds it, so a request with just these fields cannot reset any other realm setting. That is why only these
 * fields are sent, never the whole realm that was read.
 */
export class LoginProtectionConfigError extends Error {}

const FILE_NAME = 'login-protection.json';
const SHOWN = `configuration/${FILE_NAME}`;
const DEFAULT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'configuration', FILE_NAME);

export interface LoginProtectionConfig {
  /** Wrong tries before the lock (Keycloak: failureFactor). */
  failedAttempts: number;
  /** How long every lock lasts, in seconds (Keycloak: waitIncrementSeconds, maxFailureWaitSeconds and minimumQuickLoginWaitSeconds, all the same so a lock never grows). */
  lockSeconds: number;
  /** Two failures closer together than this many milliseconds are a script, not a person (Keycloak: quickLoginCheckMilliSeconds). */
  quickLoginCheckMilliSeconds: number;
  /** Failures older than this are forgotten (Keycloak: maxDeltaTimeSeconds); it must be longer than a lock. */
  failureResetSeconds: number;
  /** Temporary locks before a person is locked for good (Keycloak: maxTemporaryLockouts); 0 means never for good. */
  maxTemporaryLockouts: number;
}

const KEYS = ['failedAttempts', 'lockSeconds', 'quickLoginCheckMilliSeconds', 'failureResetSeconds', 'maxTemporaryLockouts'] as const;
const KNOWN = new Set<string>(['_comment', 'schema', ...KEYS]);
/** What is still believable for each setting. A value outside is a typing mistake, not a choice. */
const LIMITS: Record<(typeof KEYS)[number], [min: number, max: number]> = {
  failedAttempts: [1, 20],
  lockSeconds: [10, 3600],
  quickLoginCheckMilliSeconds: [0, 60_000],
  failureResetSeconds: [11, 86_400],
  maxTemporaryLockouts: [0, 100],
};

const fail = (message: string): never => {
  throw new LoginProtectionConfigError(`The sign-in protection settings (${SHOWN}) ${message}`);
};

/** Checks a parsed settings file strictly. Returns it or throws a LoginProtectionConfigError in plain words. */
export function checkLoginProtectionConfig(raw: unknown): LoginProtectionConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be a JSON object.');
  const given = raw as Record<string, unknown>;
  const unknown = Object.keys(given).filter((key) => !KNOWN.has(key));
  if (unknown.length > 0) fail(`hold settings Studio does not know: ${unknown.join(', ')}.`);
  if (given.schema !== 1) fail('must say "schema": 1.');
  for (const key of KEYS) {
    const value = given[key];
    const [min, max] = LIMITS[key];
    if (!(key in given)) fail(`are missing "${key}".`);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(`need "${key}" to be a whole number from ${min} to ${max}.`);
  }
  const out = Object.fromEntries(KEYS.map((key) => [key, given[key]])) as unknown as LoginProtectionConfig;
  if (out.failureResetSeconds <= out.lockSeconds) fail('need "failureResetSeconds" to be longer than "lockSeconds", or a lock could never reach its length.');
  return out;
}

/** Reads and checks the settings file. A missing, unreadable or broken file is an error in plain words; nothing is assumed. */
export function loadLoginProtectionConfig(file: string = DEFAULT_FILE): LoginProtectionConfig {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    return fail((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'was not found. Restore it from the repository.' : 'exists but could not be read.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('is not valid JSON.');
  }
  return checkLoginProtectionConfig(parsed);
}

/** The realm fields (Keycloak's own names) that the settings stand for. Exactly these nine are ever written. */
export function realmFieldsOf(cfg: LoginProtectionConfig): Record<string, boolean | number> {
  return {
    bruteForceProtected: true,
    permanentLockout: false,
    maxTemporaryLockouts: cfg.maxTemporaryLockouts,
    failureFactor: cfg.failedAttempts,
    waitIncrementSeconds: cfg.lockSeconds,
    maxFailureWaitSeconds: cfg.lockSeconds,
    minimumQuickLoginWaitSeconds: cfg.lockSeconds,
    quickLoginCheckMilliSeconds: cfg.quickLoginCheckMilliSeconds,
    maxDeltaTimeSeconds: cfg.failureResetSeconds,
  };
}

export interface LoginProtectionStatus {
  /** Keycloak limits wrong tries at all. */
  on: boolean;
  /** The realm holds exactly what the settings file asks for. */
  matches: boolean;
  /** The numbers the realm holds now (null when it holds none we understand). */
  failedAttempts: number | null;
  lockSeconds: number | null;
  /** The numbers the settings file asks for. */
  wanted: { failedAttempts: number; lockSeconds: number };
  /** One plain sentence for the page. */
  summary: string;
  /** For the fold: which fields differ. Field names and numbers only. */
  technical: string[];
}
export interface LoginProtectionResult extends LoginProtectionStatus { changed: boolean }

/** The roles Keycloak's own realm-management client uses for reading and changing realm settings. They are Keycloak's fixed names. */
export const REQUIRED_REALM_ROLES = ['manage-realm', 'view-realm'] as const;

const WRONG_FORM = 'Keycloak answered in a form Studio does not understand, so nothing was changed. Try again; if it keeps happening, check Keycloak.';
const MAX_ANSWER = 1024 * 1024;

export interface LoginProtectionDeps { cfg: AuthConfig; transport: Transport; protection: LoginProtectionConfig; audit?: Audit; now?: () => number }

export class LoginProtection {
  private readonly base: string | null;
  private readonly realmName: string | null;
  private readonly audit: Audit;
  private readonly now: () => number;
  private readonly wanted: Record<string, boolean | number>;
  /** Changes run one after the other, so two administrators pressing the button together make one write and one "already on". */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LoginProtectionDeps) {
    this.base = adminBaseOf(deps.cfg.issuer);
    const name = this.base === null ? null : this.base.slice(this.base.lastIndexOf('/') + 1);
    this.realmName = name === null ? null : safeDecode(name);
    this.audit = deps.audit ?? (() => undefined);
    this.now = deps.now ?? Date.now;
    this.wanted = realmFieldsOf(deps.protection);
  }

  // ------------------------------------------------------------------ calls to Keycloak
  private async call(token: string, method: 'GET' | 'PUT', body?: unknown): Promise<{ status: number; body: string }> {
    if (this.base === null) throw new PeopleError(503, 'Sign-in protection is not available: the sign-in address in the settings does not look like a Keycloak realm address (…/realms/<name>).', undefined, 'issuer has no /realms/<name> part');
    let result;
    try {
      result = await send(this.deps.transport, {
        url: this.base, method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }, this.deps.cfg.requestTimeoutSeconds);
    } catch (error) {
      if (error instanceof AuthError) throw new PeopleError(503, UNREACHABLE_MESSAGE, undefined, `${method} realm: no answer`);
      throw error;
    }
    if (result.status === 200 || result.status === 204) return result;
    throw this.refusal(result.status, method);
  }

  private refusal(status: number, method: string): PeopleError {
    const detail = `${method} realm: Keycloak answered ${status}`;
    if (status === 401) return new PeopleError(502, 'Keycloak no longer accepts your sign-in. Sign out of Orkest-AI, sign in again and retry.', undefined, detail);
    if (status === 403) {
      return new PeopleError(403, 'Keycloak will not let your account see or change the realm settings yet. Ask whoever looks after Keycloak to allow your account to manage the realm, then sign out of Orkest-AI and sign in again.', NEEDS_PERMISSION_CODE,
        `${detail}. In Keycloak, give the "${this.deps.cfg.adminRole}" role (or your account) these realm-management roles: ${REQUIRED_REALM_ROLES.join(', ')}.`);
    }
    if (status === 404) return new PeopleError(404, 'Keycloak does not have the realm named in the sign-in settings, so nothing was changed.', undefined, detail);
    return new PeopleError(502, 'Keycloak could not do that. Try again; if it keeps failing, check Keycloak.', undefined, detail);
  }

  /** The realm as Keycloak holds it now, reduced to what is judged. A wrong answer (not JSON, not an object, another realm) stops the work. */
  private async read(token: string): Promise<Record<string, unknown>> {
    const answer = await this.call(token, 'GET');
    if (answer.body.length > MAX_ANSWER) throw new PeopleError(502, WRONG_FORM);
    let parsed: unknown;
    try { parsed = JSON.parse(answer.body); } catch { throw new PeopleError(502, WRONG_FORM); }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new PeopleError(502, WRONG_FORM);
    const rep = parsed as Record<string, unknown>;
    if (typeof rep.realm !== 'string' || rep.realm !== this.realmName) {
      throw new PeopleError(502, 'Keycloak answered with a realm other than the one named in the sign-in settings, so nothing was changed.', undefined, 'the realm name in the answer differs from the settings');
    }
    return rep;
  }

  private judge(rep: Record<string, unknown>): LoginProtectionStatus {
    const technical = Object.entries(this.wanted)
      .filter(([field, want]) => rep[field] !== want)
      .map(([field, want]) => `${field}: ${typeof rep[field] === 'boolean' || typeof rep[field] === 'number' ? String(rep[field]) : 'not set'} (wanted ${String(want)})`);
    const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const wanted = { failedAttempts: this.deps.protection.failedAttempts, lockSeconds: this.deps.protection.lockSeconds };
    const on = rep.bruteForceProtected === true;
    const matches = technical.length === 0;
    const failedAttempts = number(rep.failureFactor);
    const lockSeconds = number(rep.waitIncrementSeconds);
    const says = (n: number, s: number): string => `After ${n} wrong ${n === 1 ? 'try' : 'tries'} a person must wait ${s} seconds before trying again.`;
    let summary: string;
    if (matches) summary = says(wanted.failedAttempts, wanted.lockSeconds);
    else if (!on) summary = 'Wrong passwords are not limited. Anyone can keep guessing.';
    else if (rep.permanentLockout === true) summary = 'A person who types a wrong password too often is locked until an administrator unlocks them. Turn it on to use a short wait instead.';
    else summary = `Wrong passwords are limited, but not the way Orkest-AI wants it (${failedAttempts ?? 'an unknown number of'} wrong tries, then ${lockSeconds ?? 'an unknown number of'} seconds). ${says(wanted.failedAttempts, wanted.lockSeconds)} is what turning it on sets.`;
    return { on, matches, failedAttempts, lockSeconds, wanted, summary, technical };
  }

  // ------------------------------------------------------------------ what the page asks for
  async status(token: string): Promise<LoginProtectionStatus> {
    return this.judge(await this.read(token));
  }

  /** Turns the limit on (or corrects it): reads the realm, writes the nine fields if they differ, reads the realm back and checks that it took. */
  async apply(token: string, actor: Actor): Promise<LoginProtectionResult> {
    const work = async (): Promise<LoginProtectionResult> => {
      try {
        const before = this.judge(await this.read(token));
        if (before.matches) {
          this.record(actor, { changed: 'false' }, 'done');
          return { ...before, changed: false };
        }
        await this.call(token, 'PUT', this.wanted);
        const after = this.judge(await this.read(token));
        if (!after.matches) {
          throw new PeopleError(502, 'Keycloak said yes but did not keep the change, so sign-in protection is not on. Try again; if it keeps happening, check Keycloak.', undefined, `fields still different after the change: ${after.technical.map((t) => t.split(':')[0]).join(', ')}`);
        }
        this.record(actor, { changed: 'true', failedAttempts: String(after.wanted.failedAttempts), lockSeconds: String(after.wanted.lockSeconds) }, 'done');
        return { ...after, changed: true };
      } catch (error) {
        this.record(actor, {}, error instanceof PeopleError && error.status === 403 ? 'refused' : 'failed');
        throw error;
      }
    };
    const turn = this.queue.then(work, work);
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private record(actor: Actor, detail: Record<string, string>, outcome: 'done' | 'refused' | 'failed'): void {
    try {
      this.audit({ at: new Date(this.now()).toISOString(), actor: actor.username, actorId: actor.subject, action: 'login-protection.apply', target: null, targetLabel: null, detail, outcome });
    } catch {
      // A record that cannot be written must not undo or hide the change that was made; the page still gets its answer.
    }
  }
}

function safeDecode(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}
