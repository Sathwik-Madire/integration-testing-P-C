import { createHmac, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { BaoError, SECRET_PATH, type SecretClient, type StoreState } from './client.js';
import { LOGICAL_ROLES, type CentralConfig, type LogicalRole, type VaultSettings } from './central-config.js';
import { httpsTransport, isAllowedUrl, loadCaFile, TransportError, type Transport } from './central-transport.js';

/**
 * The shared (central) OpenBao as Studio uses it: a login with the signed-in person's Keycloak access token (`auth/<jwt mount>/login`), then the same
 * key-value (version 2) layout as the local store (<mount>/data/<slug|shared>, check-and-set) and the transit key that signs approvals.
 *
 * Every operation takes the person it is for (`VaultPerson`), so a call without one does not compile; a person who is not signed in (the token provider
 * answers null) gets "not signed in". When the vault cannot be used the answer says so: nothing falls back to the local store or any other source.
 * No token, value or server text is ever put in an error, a log line or JSON.
 */

export interface VaultPerson { readonly id: string; readonly role: LogicalRole }
/** Answers the signed-in person's verified Keycloak access token, or null when that person is not signed in. */
export type TokenProvider = (personId: string) => Promise<string | null>;

export type VaultFailureState = Exclude<StoreState, 'ready'>;
/** The stable answer of every operation: a value, or the plain state that stopped it and the sentence to show. */
export type VaultOutcome<T> = { ok: true; value: T } | { ok: false; state: VaultFailureState; message: string };

export interface Signature { signature: string; keyVersion: number | null }

/** The operations the Studio store needs, in both modes. The local store ignores the person (it is this computer's own); the shared vault never does. */
export interface Vault {
  readonly mode: 'local' | 'central';
  status(person: VaultPerson): Promise<VaultOutcome<null>>;
  read(person: VaultPerson, name: string): Promise<VaultOutcome<{ values: Map<string, string>; version: number }>>;
  update(person: VaultPerson, name: string, changes: Record<string, string | null>): Promise<VaultOutcome<null>>;
  remove(person: VaultPerson, name: string): Promise<VaultOutcome<null>>;
  list(person: VaultPerson): Promise<VaultOutcome<string[]>>;
  sign(person: VaultPerson, payload: string): Promise<VaultOutcome<Signature>>;
  verify(person: VaultPerson, payload: string, signature: string): Promise<VaultOutcome<{ valid: boolean }>>;
  /**
   * The public half of every version of the approval signing key, as base64 of the raw 32 bytes (public values only). Studio exports them beside its own public key
   * (vault-keys-export.ts) so the engine can check a vault signature offline. Only the shared vault has them.
   */
  publicKeys?(person: VaultPerson): Promise<VaultOutcome<Record<number, string>>>;
  /** The person signed out: their vault login is dropped (and ended on the vault, best effort). With a role, only that role's login (their other role's session lives on). */
  forget(personId: string, role?: LogicalRole): Promise<void>;
  /** A client for the Studio secret store (store.ts), bound to this person. */
  client(person: VaultPerson): SecretClient;
}

export const CENTRAL_TEXT: Record<StoreState, string> = {
  ready: 'Values are saved in the shared vault.',
  'no-token': 'You are not signed in. Sign in, then try again.',
  unreachable: 'The shared vault cannot be reached. Check your network connection and try again. Nothing was read or saved, and Studio does not use another place for these values.',
  'not-set-up': 'The shared vault has not been set up for Orkest AI yet. Ask the person who runs it.',
  locked: 'The shared vault is sealed. Ask the person who unseals it.',
  refused: 'The shared vault did not accept this for your role. Only an administrator can change this.',
};

const ONLY_ADMIN_CHANGES = 'Only an administrator can change this.';
const ONLY_ADMIN_SIGNS = 'Only an administrator can sign this.';
const DETAIL = {
  timeout: 'The shared vault did not answer in time. Nothing was read or saved. Try again.',
  untrusted: 'The shared vault\'s certificate is not trusted by the certificate file Studio was given. Ask the person who runs the vault.',
  large: 'The shared vault gave an answer that is too large, so Studio ignored it.',
  odd: 'The shared vault gave an answer Studio does not understand, so it ignored it.',
  redirect: 'The shared vault tried to send Studio somewhere else, which Studio never does.',
  name: 'That is not a name the secret store keeps values under.',
} as const;

/** Why the shared vault could not do something. The message is a plain sentence: never a value, a token or the server's own text. */
export class CentralError extends BaoError {
  constructor(state: StoreState, readonly detail: string = CENTRAL_TEXT[state]) {
    super(state);
  }
}

interface Reply { status: number; body: Record<string, unknown> }
interface Login { token: string; refreshAt: number; expiresAt: number; personId: string; role: LogicalRole }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Protocol shape of a transit signature (vault:v<version>:<base64>). */
const SIGNATURE = /^vault:v(\d+):[A-Za-z0-9+/=_-]+$/;
const LIST_QUERY = '?list=true';

export interface CentralDeps {
  tokenProvider: TokenProvider;
  /** The network. The default is node:https trusting only the configured certificate authority. */
  transport?: Transport;
  /** The clock in milliseconds, for a test. */
  now?: () => number;
}

export class CentralVault implements Vault {
  readonly mode = 'central' as const;
  readonly #config: CentralConfig;
  readonly #provider: TokenProvider;
  readonly #transport: Transport;
  readonly #now: () => number;
  /** Makes the cache keys a hash that cannot be recomputed from outside this process. */
  readonly #salt = randomBytes(32);
  readonly #logins = new Map<string, Login>();
  readonly #pending = new Map<string, Promise<Login>>();
  /** Grows each time a person is forgotten, so a login that was still in flight then is ended instead of kept. */
  readonly #generation = new Map<string, number>();
  #forgets = 0;

  /** Reads the certificate authority file now and fails clearly when it is missing, unreadable or not a certificate. */
  constructor(config: CentralConfig, deps: CentralDeps) {
    const ca = loadCaFile(config.caFile);
    this.#config = config;
    this.#provider = deps.tokenProvider;
    this.#transport = deps.transport ?? httpsTransport(ca);
    this.#now = deps.now ?? Date.now;
  }

  toJSON(): { mode: 'central'; address: string } { return { mode: 'central', address: this.#config.address }; }
  [inspect.custom](): string { return '[CentralVault]'; }

  /** The keys of the login cache (keyed hashes), so a test can check that none holds a token or a name. */
  cacheKeysForTest(): string[] { return [...this.#logins.keys()]; }

  // ---- the wire -----------------------------------------------------------------------------------------------------------------------------------

  async #raw(method: 'GET' | 'POST' | 'DELETE', route: string, body?: unknown, token?: string): Promise<Reply> {
    const url = `${this.#config.address}/v1/${route}`;
    if (!isAllowedUrl(this.#config.address, url)) throw new CentralError('unreachable', DETAIL.odd);
    const text = body === undefined ? undefined : JSON.stringify(body);
    if (text !== undefined && Buffer.byteLength(text) > this.#config.maxRequestBytes) throw new CentralError('refused', 'That is too large to send to the shared vault.');
    let reply;
    try {
      reply = await this.#transport({
        method,
        url,
        headers: { Accept: 'application/json', ...(token ? { 'X-Vault-Token': token } : {}), ...(text === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(text === undefined ? {} : { body: text }),
        signal: AbortSignal.timeout(this.#config.requestTimeoutMs),
        maxBytes: this.#config.maxResponseBytes,
      });
    } catch (error) {
      const kind = error instanceof TransportError ? error.kind : 'network';
      throw new CentralError('unreachable', kind === 'timeout' ? DETAIL.timeout : kind === 'untrusted' ? DETAIL.untrusted : kind === 'too-large' ? DETAIL.large : CENTRAL_TEXT.unreachable);
    }
    if (reply.status >= 300 && reply.status < 400) throw new CentralError('unreachable', DETAIL.redirect);
    if (Buffer.byteLength(reply.body) > this.#config.maxResponseBytes) throw new CentralError('unreachable', DETAIL.large);
    let parsed: unknown = {};
    if (reply.body.trim() !== '') {
      try { parsed = JSON.parse(reply.body); } catch { throw new CentralError('unreachable', DETAIL.odd); }
    }
    return { status: reply.status, body: isObject(parsed) ? parsed : {} };
  }

  /** What a sealed or not-yet-initialised vault says, from its own (unauthenticated) seal status. */
  async #sealState(): Promise<StoreState> {
    const reply = await this.#raw('GET', 'sys/seal-status');
    if (reply.status !== 200 || typeof reply.body.sealed !== 'boolean' || typeof reply.body.initialized !== 'boolean') throw new CentralError('unreachable', DETAIL.odd);
    if (!reply.body.initialized) return 'not-set-up';
    return reply.body.sealed ? 'locked' : 'ready';
  }

  async #fail(status: number, refusal: string): Promise<never> {
    if (status === 403) throw new CentralError('refused', refusal);
    if (status === 503) {
      const state = await this.#sealState();
      throw new CentralError(state === 'ready' ? 'unreachable' : state);
    }
    throw new CentralError('unreachable', DETAIL.odd);
  }

  // ---- the person's login -------------------------------------------------------------------------------------------------------------------------

  #check(person: VaultPerson): void {
    if (!isObject(person) || typeof person.id !== 'string' || person.id === '' || person.id.length > 256 || !LOGICAL_ROLES.includes(person.role)) throw new CentralError('no-token');
  }

  /** The cache key: a keyed hash of the person and role, never the token. */
  #key(person: VaultPerson): string {
    return createHmac('sha256', this.#salt).update(`${person.id}\0${person.role}`).digest('hex');
  }

  async #login(person: VaultPerson, jwt: string): Promise<Login> {
    const reply = await this.#raw('POST', `auth/${this.#config.jwtMount}/login`, { role: this.#config.roles[person.role], jwt });
    const auth = reply.body.auth;
    if (reply.status === 200 && isObject(auth) && typeof auth.client_token === 'string' && auth.client_token !== '' && typeof auth.lease_duration === 'number' && auth.lease_duration > 0) {
      const lease = auth.lease_duration * 1000;
      const margin = this.#config.renewBeforeSeconds * 1000;
      const now = this.#now();
      return { token: auth.client_token, expiresAt: now + lease, refreshAt: now + Math.max(lease - margin, Math.floor(lease / 2)), personId: person.id, role: person.role };
    }
    if (reply.status === 200) throw new CentralError('unreachable', DETAIL.odd);
    if (reply.status === 400 || reply.status === 401 || reply.status === 403) throw new CentralError('refused', 'The shared vault did not accept your sign-in for your role. Ask an administrator to check your role.');
    if (reply.status === 404) throw new CentralError('not-set-up');
    return this.#fail(reply.status, CENTRAL_TEXT.refused);
  }

  /** The vault client token for this person: from the cache while its lease allows, otherwise by a new login with the person's current Keycloak token. */
  async #clientToken(person: VaultPerson, fresh: boolean): Promise<string> {
    this.#check(person);
    const jwt = await this.#provider(person.id);
    const key = this.#key(person);
    if (typeof jwt !== 'string' || jwt === '') { this.#drop(key); throw new CentralError('no-token'); }
    const held = this.#logins.get(key);
    if (!fresh && held && this.#now() < held.refreshAt) return held.token;
    if (fresh) this.#drop(key);
    let pending = this.#pending.get(key);
    if (!pending) {
      const generation = this.#generation.get(person.id) ?? 0;
      pending = this.#login(person, jwt).then(async (login) => {
        // Signed out (forgotten) while the vault was answering: the new token is ended at once and never kept.
        if ((this.#generation.get(person.id) ?? 0) !== generation) {
          await this.#raw('POST', 'auth/token/revoke-self', {}, login.token).catch(() => undefined);
          throw new CentralError('no-token');
        }
        this.#remember(key, login);
        return login;
      }).finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    return (await pending).token;
  }

  #remember(key: string, login: Login): void {
    this.#logins.delete(key);
    this.#logins.set(key, login);
    while (this.#logins.size > this.#config.maxCachedLogins) {
      const oldest = this.#logins.keys().next();
      if (oldest.done) break;
      this.#logins.delete(oldest.value);
    }
  }

  #drop(key: string): void {
    this.#logins.delete(key);
    this.#pending.delete(key);
  }

  /** One request as the person. A 403 may mean the token ran out or was ended: one new login and one retry, then the refusal stands. */
  async #call(person: VaultPerson, method: 'GET' | 'POST' | 'DELETE', route: string, body?: unknown): Promise<Reply> {
    let reply = await this.#raw(method, route, body, await this.#clientToken(person, false));
    if (reply.status === 403) reply = await this.#raw(method, route, body, await this.#clientToken(person, true));
    return reply;
  }

  async #outcome<T>(work: () => Promise<T>): Promise<VaultOutcome<T>> {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      if (error instanceof CentralError) return { ok: false, state: error.state as VaultFailureState, message: error.detail };
      if (error instanceof BaoError) return { ok: false, state: error.state as VaultFailureState, message: CENTRAL_TEXT[error.state] };
      return { ok: false, state: 'unreachable', message: CENTRAL_TEXT.unreachable };
    }
  }

  // ---- operations ---------------------------------------------------------------------------------------------------------------------------------

  #route(name: string): string {
    if (!SECRET_PATH.test(name)) throw new CentralError('refused', DETAIL.name);
    return `${this.#config.mount}/data/${name}`;
  }

  async #read(person: VaultPerson, name: string): Promise<{ values: Map<string, string>; version: number }> {
    const reply = await this.#call(person, 'GET', this.#route(name));
    const data = reply.body.data as { data?: Record<string, unknown> | null; metadata?: { version?: number } } | undefined;
    if (reply.status === 404) {
      if (JSON.stringify(reply.body.errors ?? []).includes('no handler for route')) throw new CentralError('not-set-up');
      return { values: new Map(), version: data?.metadata?.version ?? 0 };
    }
    if (reply.status !== 200) return this.#fail(reply.status, CENTRAL_TEXT.refused);
    const values = Object.entries(data?.data ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    return { values: new Map(values), version: data?.metadata?.version ?? 0 };
  }

  async #update(person: VaultPerson, name: string, changes: Record<string, string | null>): Promise<null> {
    for (let attempt = 0; attempt < this.#config.casAttempts; attempt++) {
      const { values, version } = await this.#read(person, name);
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) values.delete(key);
        else values.set(key, value);
      }
      const reply = await this.#call(person, 'POST', this.#route(name), { data: Object.fromEntries(values), options: { cas: version } });
      if (reply.status === 200) return null;
      if (!(reply.status === 400 && JSON.stringify(reply.body.errors ?? []).includes('check-and-set'))) return this.#fail(reply.status, ONLY_ADMIN_CHANGES);
    }
    throw new CentralError('unreachable', 'Someone else kept changing the same values. Try again.');
  }

  async status(person: VaultPerson): Promise<VaultOutcome<null>> {
    return this.#outcome(async () => {
      this.#check(person);
      const seal = await this.#sealState();
      if (seal !== 'ready') throw new CentralError(seal);
      await this.#clientToken(person, false);
      return null;
    });
  }

  read(person: VaultPerson, name: string): Promise<VaultOutcome<{ values: Map<string, string>; version: number }>> {
    return this.#outcome(() => this.#read(person, name));
  }

  update(person: VaultPerson, name: string, changes: Record<string, string | null>): Promise<VaultOutcome<null>> {
    return this.#outcome(() => this.#update(person, name, changes));
  }

  remove(person: VaultPerson, name: string): Promise<VaultOutcome<null>> {
    return this.#outcome(async () => {
      const reply = await this.#call(person, 'DELETE', this.#route(name));
      if (reply.status === 200 || reply.status === 204 || reply.status === 404) return null;
      return this.#fail(reply.status, ONLY_ADMIN_CHANGES);
    });
  }

  list(person: VaultPerson): Promise<VaultOutcome<string[]>> {
    return this.#outcome(async () => {
      const reply = await this.#call(person, 'GET', `${this.#config.mount}/metadata/${LIST_QUERY}`);
      if (reply.status === 404) {
        if (JSON.stringify(reply.body.errors ?? []).includes('no handler for route')) throw new CentralError('not-set-up');
        return [];
      }
      if (reply.status !== 200) return this.#fail(reply.status, CENTRAL_TEXT.refused);
      const keys = isObject(reply.body.data) && Array.isArray(reply.body.data.keys) ? reply.body.data.keys : [];
      return keys.filter((k): k is string => typeof k === 'string').filter((k) => SECRET_PATH.test(k));
    });
  }

  sign(person: VaultPerson, payload: string): Promise<VaultOutcome<Signature>> {
    return this.#outcome(async () => {
      const reply = await this.#call(person, 'POST', `${this.#config.transitMount}/sign/${this.#config.approvalKey}`, { input: Buffer.from(payload, 'utf-8').toString('base64') });
      if (reply.status !== 200) return this.#fail(reply.status, ONLY_ADMIN_SIGNS);
      const data = reply.body.data;
      if (!isObject(data) || typeof data.signature !== 'string' || !SIGNATURE.test(data.signature)) throw new CentralError('unreachable', DETAIL.odd);
      return { signature: data.signature, keyVersion: Number(SIGNATURE.exec(data.signature)?.[1] ?? NaN) || null };
    });
  }

  verify(person: VaultPerson, payload: string, signature: string): Promise<VaultOutcome<{ valid: boolean }>> {
    return this.#outcome(async () => {
      if (!SIGNATURE.test(signature)) return { valid: false };
      const reply = await this.#call(person, 'POST', `${this.#config.transitMount}/verify/${this.#config.approvalKey}`, { input: Buffer.from(payload, 'utf-8').toString('base64'), signature });
      if (reply.status !== 200) return this.#fail(reply.status, CENTRAL_TEXT.refused);
      const data = reply.body.data;
      if (!isObject(data) || typeof data.valid !== 'boolean') throw new CentralError('unreachable', DETAIL.odd);
      return { valid: data.valid };
    });
  }

  publicKeys(person: VaultPerson): Promise<VaultOutcome<Record<number, string>>> {
    return this.#outcome(async () => {
      const reply = await this.#call(person, 'GET', `${this.#config.transitMount}/keys/${this.#config.approvalKey}`);
      if (reply.status !== 200) return this.#fail(reply.status, CENTRAL_TEXT.refused);
      const data = reply.body.data;
      const keys = isObject(data) && isObject(data.keys) ? data.keys : null;
      if (!keys) throw new CentralError('unreachable', DETAIL.odd);
      const out: Record<number, string> = {};
      for (const [version, entry] of Object.entries(keys)) {
        // Only a plain version number and a 32 byte Ed25519 public key are taken; anything else is an answer Studio does not understand.
        if (!/^[1-9]\d{0,8}$/.test(version) || !isObject(entry) || typeof entry.public_key !== 'string' || Buffer.from(entry.public_key, 'base64').length !== 32) throw new CentralError('unreachable', DETAIL.odd);
        out[Number(version)] = entry.public_key;
      }
      if (Object.keys(out).length === 0) throw new CentralError('unreachable', DETAIL.odd);
      return out;
    });
  }

  async forget(personId: string, only?: LogicalRole): Promise<void> {
    // A login of this person that is still being made will find the number changed when it finishes (see #clientToken). The numbers kept are bounded by the logins allowed.
    this.#generation.set(personId, ++this.#forgets);
    while (this.#generation.size > this.#config.maxCachedLogins * 4) {
      const oldest = this.#generation.keys().next();
      if (oldest.done) break;
      this.#generation.delete(oldest.value);
    }
    const ended: string[] = [];
    for (const [key, login] of [...this.#logins]) {
      if (login.personId !== personId || (only !== undefined && login.role !== only)) continue;
      ended.push(login.token);
      this.#drop(key);
    }
    for (const role of LOGICAL_ROLES) if (only === undefined || role === only) this.#pending.delete(this.#key({ id: personId, role }));
    await Promise.all(ended.map((token) => this.#raw('POST', 'auth/token/revoke-self', {}, token).catch(() => undefined)));
  }

  client(person: VaultPerson): SecretClient {
    const c = this.#config;
    const unwrap = <T>(outcome: VaultOutcome<T>): T => {
      if (!outcome.ok) throw new CentralError(outcome.state, outcome.message);
      return outcome.value;
    };
    return {
      config: { mount: c.mount, sharedName: c.sharedName, cacheMs: c.cacheMs, refreshMs: c.refreshMs, renewEveryMs: c.renewEveryMs, maxCachedNames: c.maxCachedNames },
      check: async () => { const outcome = await this.status(person); return outcome.ok ? 'ready' : outcome.state; },
      read: async (name) => unwrap(await this.read(person, name)),
      update: async (name, changes) => { unwrap(await this.update(person, name, changes)); },
      renew: async () => (await this.status(person)).ok,
    };
  }
}

/** The vault of this computer (the existing store's client), as a `Vault`. The person is not used: it is this computer's own, on loopback. */
export class LocalVault implements Vault {
  readonly mode = 'local' as const;
  constructor(private readonly local: SecretClient) {}

  toJSON(): { mode: 'local' } { return { mode: 'local' }; }
  [inspect.custom](): string { return '[LocalVault]'; }

  private async run<T>(work: () => Promise<T>): Promise<VaultOutcome<T>> {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      const state = (error instanceof BaoError ? error.state : 'unreachable') as VaultFailureState;
      return { ok: false, state, message: error instanceof CentralError ? error.detail : CENTRAL_TEXT[state] };
    }
  }

  private unsupported<T>(): VaultOutcome<T> { return { ok: false, state: 'not-set-up', message: 'This needs the shared vault. It is not available with the vault on this computer.' }; }

  status(_person: VaultPerson): Promise<VaultOutcome<null>> {
    return this.run(async () => { const state = await this.local.check(); if (state !== 'ready') throw new BaoError(state); return null; });
  }
  read(_person: VaultPerson, name: string): Promise<VaultOutcome<{ values: Map<string, string>; version: number }>> { return this.run(() => this.local.read(name)); }
  update(_person: VaultPerson, name: string, changes: Record<string, string | null>): Promise<VaultOutcome<null>> { return this.run(async () => { await this.local.update(name, changes); return null; }); }
  async remove(_person: VaultPerson, _name: string): Promise<VaultOutcome<null>> { return this.unsupported(); }
  async list(_person: VaultPerson): Promise<VaultOutcome<string[]>> { return this.unsupported(); }
  async sign(_person: VaultPerson, _payload: string): Promise<VaultOutcome<Signature>> { return this.unsupported(); }
  async verify(_person: VaultPerson, _payload: string, _signature: string): Promise<VaultOutcome<{ valid: boolean }>> { return this.unsupported(); }
  async forget(_personId: string, _role?: LogicalRole): Promise<void> { /* nothing is held per person */ }
  client(_person: VaultPerson): SecretClient { return this.local; }
}

export interface CreateVaultDeps extends Partial<CentralDeps> {
  /** The existing local store's client. Used only in the local mode: the shared mode never touches it, even when the shared vault fails. */
  local?: SecretClient;
}

/** The vault the configuration asks for. The shared mode needs a token provider; the local mode needs the local client. */
export function createVault(settings: VaultSettings, deps: CreateVaultDeps): Vault {
  if (settings.mode === 'local') {
    if (!deps.local) throw new Error('The vault on this computer needs its client.');
    return new LocalVault(deps.local);
  }
  if (!deps.tokenProvider) throw new Error('The shared vault needs a way to get the signed-in person\'s token.');
  return new CentralVault(settings.central, { tokenProvider: deps.tokenProvider, ...(deps.transport ? { transport: deps.transport } : {}), ...(deps.now ? { now: deps.now } : {}) });
}
