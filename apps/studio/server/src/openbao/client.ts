import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOOPBACK_HOST } from '../config.js';

/**
 * The client of the local OpenBao that keeps credentials (configuration/openbao.json). It speaks the HTTP API of OpenBao 2.7: seal status, the token's own
 * lookup and renewal, and a key-value (version 2) store with check-and-set. The address is always this computer, redirects are refused, and no error or log
 * made here holds a value or the token. .claude/skills/orkest-core/scripts/secrets_run.py is the same client for Python.
 */

/** The variables that hold a token. A token is read from the first of them only, is never written anywhere, and is kept from every program Studio starts. */
export const TOKEN_VARIABLES = ['BAO_TOKEN', 'VAULT_TOKEN'] as const;
const isTokenVariable = (name: string): boolean => (TOKEN_VARIABLES as readonly string[]).includes(name.toUpperCase());

/** The environment without any token, for a program that is started. The same object when there is none. Windows ignores the case of a name. */
export function withoutBaoToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!Object.keys(env).some(isTokenVariable)) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isTokenVariable(name)));
}

/** Reads the token and removes it from this environment, so nothing started later inherits it. */
export function takeBaoToken(env: NodeJS.ProcessEnv): string | null {
  let token: string | null = null;
  for (const name of Object.keys(env).filter(isTokenVariable)) {
    if (name.toUpperCase() === TOKEN_VARIABLES[0]) token = env[name]?.trim() || null;
    delete env[name];
  }
  return token;
}

export interface BaoConfig {
  address: string;
  mount: string;
  sharedName: string;
  /** The folder of the server's configuration, data and log, in the person's user folder. */
  home: string;
  policyName: string;
  tokenPeriod: string;
  keyShares: number;
  keyThreshold: number;
  requestTimeoutMs: number;
  mountDescription: string;
  /** The file, in the store's folder, that records every request made to it (values are recorded only as hashes). */
  auditFile: string;
  /** How often, and how long apart in milliseconds, a new store is asked again before setup gives up. */
  mountRetries: number;
  mountRetryMs: number;
  startTimeoutMs: number;
  cacheMs: number;
  refreshMs: number;
  renewEveryMs: number;
  /** The most project names a store keeps values for at once; the oldest read goes first. */
  maxCachedNames: number;
  /** Whether a name of the repository .env or of the Windows user settings holds a credential. */
  isCredential: (name: string, value: string) => boolean;
}

const CONFIG_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'configuration', 'openbao.json');
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.:-]*:\/\/[^/@\s]*:[^/@\s]+@/i;

/** The port named "openbao" in configuration/ports.json, the one file that holds ports. */
function storePort(): number {
  const file = path.join(path.dirname(CONFIG_FILE), 'ports.json');
  let value: unknown;
  try { value = (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>).openbao; } catch { throw new Error(`Cannot read ${file}. It names the port of the secret store; restore it from the repository.`); }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${file}: "openbao" must be a whole number from 1 to 65535.`);
  return value;
}

export function loadBaoConfig(env: NodeJS.ProcessEnv = process.env): BaoConfig {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')) as Record<string, unknown>; } catch { throw new Error(`Cannot read ${CONFIG_FILE}. It says where the secret store is; restore it from the repository.`); }
  const text = (key: string, pattern: RegExp = /./): string => { const v = raw[key]; if (typeof v !== 'string' || !pattern.test(v)) throw new Error(`${CONFIG_FILE}: "${key}" is missing or not usable.`); return v; };
  const count = (key: string): number => { const v = raw[key]; if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`${CONFIG_FILE}: "${key}" must be a whole number above 0.`); return v; };
  const patterns = raw.credentialNamePatterns;
  if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every((p) => typeof p === 'string')) throw new Error(`${CONFIG_FILE}: "credentialNamePatterns" must be a list of patterns.`);
  const names = (patterns as string[]).map((p) => new RegExp(p, 'i'));
  const hosts = raw.localHosts;
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((h) => typeof h === 'string')) throw new Error(`${CONFIG_FILE}: "localHosts" must be a list of host names.`);

  const typed = env.BAO_ADDR?.trim() || `http://${LOOPBACK_HOST}:${storePort()}`;
  let url: URL | null = null;
  try { url = new URL(typed); } catch { /* reported below */ }
  if (!url || url.protocol !== 'http:' || !hosts.includes(url.hostname) || url.username !== '' || url.password !== '' || url.pathname !== '/') {
    throw new Error(`The secret store must be on this computer, at an address such as http://${LOOPBACK_HOST}:${storePort()}. Check BAO_ADDR and configuration/ports.json.`);
  }
  const mount = env.ORKEST_BAO_MOUNT?.trim() || text('mount');
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(mount)) throw new Error('The name of the secret store mount must be letters, digits, dashes and underscores (ORKEST_BAO_MOUNT, configuration/openbao.json).');
  return {
    address: url.origin,
    mount,
    sharedName: text('sharedName', /^[a-z0-9][a-z0-9-]*$/),
    home: env.ORKEST_BAO_HOME?.trim() ? path.resolve(env.ORKEST_BAO_HOME.trim()) : path.join(os.homedir(), text('homeFolder', /^[A-Za-z0-9._-]+$/)),
    policyName: text('policyName', /^[a-z0-9][a-z0-9-]*$/),
    tokenPeriod: text('tokenPeriod', /^\d+[smh]$/),
    keyShares: count('keyShares'),
    keyThreshold: count('keyThreshold'),
    requestTimeoutMs: count('requestTimeoutMs'),
    mountDescription: text('mountDescription'),
    auditFile: text('auditFile', /^[A-Za-z0-9._-]+$/),
    mountRetries: count('mountRetries'),
    mountRetryMs: count('mountRetryMs'),
    startTimeoutMs: count('startTimeoutMs'),
    cacheMs: count('cacheMs'),
    refreshMs: count('refreshMs'),
    renewEveryMs: count('renewEveryMs'),
    maxCachedNames: count('maxCachedNames'),
    isCredential: (name, value) => !isTokenVariable(name) && (names.some((p) => p.test(name)) || URL_WITH_PASSWORD.test(value)),
  };
}

export type StoreState = 'ready' | 'no-token' | 'unreachable' | 'not-set-up' | 'locked' | 'refused';

/** Why the store could not do something. The message names the state only: never a value, a path of a value or the server's own text. */
export class BaoError extends Error {
  constructor(readonly state: StoreState) {
    super(`secret store: ${state}`);
  }
}

export interface SealStatus { initialized: boolean; sealed: boolean; progress: number; t: number }

/** One path below the mount: a project's slug or the shared name. Nothing that could reach another path. */
export const SECRET_PATH = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CAS_TRIES = 5;

/** What the secret store (store.ts) needs of a client: the local BaoClient, or a shared-vault client bound to one signed-in person (central-vault.ts). */
export interface SecretClient {
  readonly config: Pick<BaoConfig, 'mount' | 'sharedName' | 'cacheMs' | 'refreshMs' | 'renewEveryMs' | 'maxCachedNames'>;
  check(): Promise<StoreState>;
  read(name: string): Promise<{ values: Map<string, string>; version: number }>;
  update(name: string, changes: Record<string, string | null>): Promise<void>;
  renew(): Promise<boolean>;
}

export class BaoClient implements SecretClient {
  constructor(readonly config: BaoConfig, private readonly token: string | null, private readonly fetchImpl: typeof fetch = fetch) {}

  /** One request. `as` is another token than the client's own (setup uses the person's administrator token for a few calls). */
  async request(method: string, route: string, body?: unknown, as: string | null = this.token): Promise<{ status: number; body: Record<string, unknown> }> {
    try {
      const res = await this.fetchImpl(`${this.config.address}/v1/${route}`, {
        method,
        headers: { ...(as ? { 'X-Vault-Token': as } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
    } catch {
      throw new BaoError('unreachable');
    }
  }

  async sealStatus(): Promise<SealStatus> {
    const res = await this.request('GET', 'sys/seal-status', undefined, null);
    if (res.status !== 200 || typeof res.body.sealed !== 'boolean') throw new BaoError('unreachable');
    return res.body as unknown as SealStatus;
  }

  /** Whether values can be read and saved now, or the first thing that stops it. */
  async check(): Promise<StoreState> {
    const status = await this.sealStatus();
    if (!status.initialized) return 'not-set-up';
    if (status.sealed) return 'locked';
    if (!this.token) return 'no-token';
    return (await this.request('GET', 'auth/token/lookup-self')).status === 200 ? 'ready' : 'refused';
  }

  /** Keeps a periodic token alive. False when it was not accepted. */
  async renew(): Promise<boolean> {
    return this.token !== null && (await this.request('POST', 'auth/token/renew-self', {})).status === 200;
  }

  private route(name: string): string {
    if (!SECRET_PATH.test(name)) throw new Error('That is not a name the secret store keeps values under.');
    return `${this.config.mount}/data/${name}`;
  }

  private async fail(status: number): Promise<never> {
    if (status === 403) throw new BaoError('refused');
    if (status === 503) {
      const seal = await this.sealStatus();
      throw new BaoError(seal.initialized ? 'locked' : 'not-set-up');
    }
    throw new BaoError('unreachable');
  }

  /** The values under one name, and the version a change must be based on. A name that holds nothing is empty. */
  async read(name: string): Promise<{ values: Map<string, string>; version: number }> {
    const res = await this.request('GET', this.route(name));
    const data = res.body.data as { data?: Record<string, unknown> | null; metadata?: { version?: number } } | undefined;
    if (res.status === 404) {
      // The same code says "nothing saved here" and "there is no store mounted here".
      if (JSON.stringify(res.body.errors ?? []).includes('no handler for route')) throw new BaoError('not-set-up');
      return { values: new Map(), version: data?.metadata?.version ?? 0 };
    }
    if (res.status !== 200) return this.fail(res.status);
    const values = Object.entries(data?.data ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    return { values: new Map(values), version: data?.metadata?.version ?? 0 };
  }

  /** Sets or (with null) removes names, keeping the others. A change made by someone else in between is read again, never overwritten. */
  async update(name: string, changes: Record<string, string | null>): Promise<void> {
    for (let attempt = 0; attempt < CAS_TRIES; attempt++) {
      const { values, version } = await this.read(name);
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) values.delete(key);
        else values.set(key, value);
      }
      const res = await this.request('POST', this.route(name), { data: Object.fromEntries(values), options: { cas: version } });
      if (res.status === 200) return;
      if (!(res.status === 400 && JSON.stringify(res.body.errors ?? []).includes('check-and-set'))) return this.fail(res.status);
    }
    throw new BaoError('unreachable');
  }
}
