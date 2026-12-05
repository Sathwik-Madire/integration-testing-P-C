import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import { HUB_CREDENTIAL_NAMES } from '../../../shared/hub-credentials.js';
import type { SecretStoreView } from '../../../shared/types.js';
import { CUSTOM_MODEL_CONFIG } from '../custom-model-shape.js';
import { HttpError } from '../errors.js';
import { isSecretName, withoutSecretNames } from '../lean-env.js';
import { BaoClient, BaoError, loadBaoConfig, takeBaoToken, TOKEN_VARIABLES, withoutBaoToken, type BaoConfig, type SecretClient, type StoreState } from './client.js';
import { SLUG_PATTERN } from '../slug.js';
import { RESERVED_SECRET_NAMES } from './reserved.js';
import { CENTRAL_TEXT } from './central-vault.js';

/**
 * What Studio holds of the secret store: the values read from it, in this process's memory only, so the code that fills a program's environment can use them.
 * They are read again when they are asked for and are older than a few seconds, and are forgotten as soon as the store is locked, stopped or refuses the token.
 * A change goes to the store and is read back; it is never written into a file instead. Nothing here returns a value to a browser or puts one in a message.
 */

export const STORE_TEXT: Record<StoreState, string> = {
  ready: 'Values are saved in the secret store on this computer.',
  'no-token': 'Studio was started without its secret store token, so it cannot read or save values. Stop Studio, set BAO_TOKEN in your terminal, and start Studio again.',
  unreachable: 'The secret store on this computer is not running. In a terminal, in the apps/studio folder, run: npm run secrets:start. Then try again.',
  'not-set-up': 'The secret store on this computer has not been set up yet. In a terminal, in the apps/studio folder, run: npm run secrets:setup',
  locked: 'The secret store is locked. In a terminal, in the apps/studio folder, run: npm run secrets:start and type your unlock keys. Then try again.',
  refused: 'The secret store did not accept the token Studio was started with. In a terminal, in the apps/studio folder, run: npm run secrets:setup to make a new one, then set BAO_TOKEN to it and start Studio again.',
};

type Changes = Record<string, string | null>;
interface StoreOptions { cacheMs?: number; /** Shared vault: a vault that cannot be reached for a moment does not make the store forget values read recently (within the refresh interval). */ keepWhenUnreachable?: boolean; /** The words for each state; the shared vault's own (central-vault.ts) instead of the local store's. */ text?: Record<StoreState, string> }

export class SecretStore {
  private readonly cache = new Map<string, Map<string, string>>();
  private readonly readAt = new Map<string, number>();
  private state: StoreState = 'no-token';
  /** Grows with every change, so a read that began before a change never replaces what the change left. */
  private changes = 0;
  private renewedAt = 0;
  private revoked = false;
  /** When the last attempt failed, so a failure is answered from memory for a moment instead of asking again for every request. */
  private failedAt = -Infinity;
  /** One read of the same names at a time: whoever asks while it runs waits for it and gets its answer. */
  private readonly inflight = new Map<string, Promise<SecretStoreView>>();
  private readonly keepWhenUnreachable: boolean;
  private readonly cacheMs: number;
  private readonly text: Record<StoreState, string>;
  private readonly names: Pick<BaoConfig, 'mount' | 'sharedName'>;

  /** `always` are read beside the shared values on every refresh. A null client reaches nothing: the store of a program that was not given one. */
  constructor(private readonly client: SecretClient | null, private readonly always: string[] = [], options: StoreOptions = {}) {
    this.cacheMs = options.cacheMs ?? client?.config.cacheMs ?? 0;
    this.text = options.text ?? STORE_TEXT;
    this.keepWhenUnreachable = options.keepWhenUnreachable === true;
    this.names = client?.config ?? loadBaoConfig({});
  }

  private get sharedName(): string {
    return this.names.sharedName;
  }

  /** Where a project's values are, in the words the settings screen shows under Technical details. */
  where(project: string): string {
    return `${this.names.mount}/${project}`;
  }

  view(): SecretStoreView {
    return { ready: this.state === 'ready', state: this.state, message: this.text[this.state] };
  }

  private isProject(name: string): boolean {
    return SLUG_PATTERN.test(name) && name !== this.sharedName && !RESERVED_SECRET_NAMES.has(name);
  }

  shared(): ReadonlyMap<string, string> {
    return this.cache.get(this.sharedName) ?? new Map();
  }

  /** One project's own values. Nothing for the shared name: a project can never be it. */
  project(slug: string): ReadonlyMap<string, string> {
    return (this.isProject(slug) ? this.cache.get(slug) : undefined) ?? new Map();
  }

  /** The values used by all projects that a program Studio starts is given. The Camunda Hub sign-in is Studio's own, and a token is never given. */
  forChildren(): Record<string, string> {
    const kept = [...this.shared()].filter(([name, value]) => !HUB_CREDENTIAL_NAMES.includes(name) && !value.includes('\0'));
    return withoutBaoToken(Object.fromEntries(kept)) as Record<string, string>;
  }

  async refresh(project?: string, force = false): Promise<SecretStoreView> {
    const names = [...new Set([this.sharedName, ...this.always, ...(project !== undefined && this.isProject(project) ? [project] : [])])];
    const fresh = (name: string): boolean => Date.now() - (this.readAt.get(name) ?? -Infinity) < this.cacheMs;
    if (!force && this.state !== 'ready' && Date.now() - this.failedAt < this.cacheMs) return this.view();
    return force || this.state !== 'ready' || !names.every(fresh) ? this.load(names) : this.view();
  }

  /** The person this store was for signed out (or it was dropped): nothing it held is kept, and it never reads or saves again. */
  revoke(): void {
    this.revoked = true;
    this.inflight.clear();
    this.lose('no-token');
  }

  /** One read per set of names at a time (single flight): a hundred requests at once make one trip to the vault, not a hundred. */
  private load(names: string[]): Promise<SecretStoreView> {
    const key = JSON.stringify([...names].sort());
    const running = this.inflight.get(key);
    if (running) return running;
    const started = this.read(names).finally(() => { if (this.inflight.get(key) === started) this.inflight.delete(key); });
    this.inflight.set(key, started);
    return started;
  }

  private async read(names: string[]): Promise<SecretStoreView> {
    const client = this.client;
    if (this.revoked) return this.lose('no-token');
    if (!client) return this.view();
    const before = this.changes;
    try {
      const state = await client.check();
      if (state !== 'ready') return this.lose(state);
      const read = await Promise.all(names.map(async (name) => [name, (await client.read(name)).values] as const));
      // Signed out while the vault was answering: nothing it said is kept or handed on.
      if (this.revoked) return this.lose('no-token');
      if (before !== this.changes) return this.view();
      for (const [name, values] of read) this.keep(name, values);
      this.state = 'ready';
      return this.view();
    } catch (error) {
      return this.lose(error instanceof BaoError ? error.state : 'unreachable');
    }
  }

  /** Holds one name's values, and keeps no more names than the configuration allows: the oldest read project goes first (never the shared values or the always-read ones). */
  private keep(name: string, values: Map<string, string>): void {
    this.cache.set(name, values);
    this.readAt.set(name, Date.now());
    const limit = this.client?.config.maxCachedNames;
    if (limit === undefined) return;
    const pinned = new Set([this.sharedName, ...this.always]);
    while (this.cache.size > limit) {
      let oldest: string | null = null;
      for (const held of this.cache.keys()) if (!pinned.has(held) && held !== name && (oldest === null || (this.readAt.get(held) ?? 0) < (this.readAt.get(oldest) ?? 0))) oldest = held;
      if (oldest === null) break;
      this.cache.delete(oldest);
      this.readAt.delete(oldest);
    }
  }

  /**
   * The store could not be used. The answer is that state, and for a short while nothing asks the vault again. Values are forgotten at once for every reason but a
   * vault that merely did not answer in the shared mode, which keeps what was read within the refresh interval.
   */
  private lose(state: StoreState): SecretStoreView {
    this.state = state;
    this.failedAt = Date.now();
    if (state === 'unreachable' && this.keepWhenUnreachable && !this.revoked) {
      const horizon = this.client?.config.refreshMs ?? 0;
      for (const [name, at] of [...this.readAt]) if (Date.now() - at > horizon) { this.cache.delete(name); this.readAt.delete(name); }
    } else {
      this.cache.clear();
      this.readAt.clear();
    }
    return this.view();
  }

  saveShared(changes: Changes): Promise<void> {
    return this.save(this.sharedName, changes);
  }

  async saveProject(slug: string, changes: Changes): Promise<void> {
    if (!this.isProject(slug)) throw new HttpError(`A project cannot be called "${slug.slice(0, 48)}" in the secret store. Use another project name.`, 400);
    return this.save(slug, changes);
  }

  private async save(name: string, changes: Changes): Promise<void> {
    if (Object.keys(changes).some((key) => (TOKEN_VARIABLES as readonly string[]).includes(key.toUpperCase()))) throw new HttpError('The secret store token is never saved.', 400);
    const view = await this.load([...new Set([this.sharedName, ...this.always, name])]);
    if (!this.client || !view.ready) throw new HttpError(view.message, 409);
    try {
      this.changes++;
      await this.client.update(name, changes);
      const { values } = await this.client.read(name);
      if (Object.entries(changes).some(([key, value]) => (values.get(key) ?? null) !== value)) throw new HttpError('The secret store did not keep that value. Try again.', 502);
      this.changes++;
      if (this.revoked) throw new HttpError(this.lose('no-token').message, 409);
      this.keep(name, values);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(this.lose(error instanceof BaoError ? error.state : 'unreachable').message, 409);
    }
  }

  /** Reads everything read so far again, now and then, and keeps the token alive. It never keeps the process running. */
  startRefreshing(): void {
    if (!this.client) return;
    const { refreshMs, renewEveryMs } = this.client.config;
    const tick = async (): Promise<void> => {
      const view = await this.load([...new Set([this.sharedName, ...this.always, ...this.readAt.keys()])]);
      if (view.ready && Date.now() - this.renewedAt >= renewEveryMs && (await this.client!.renew().catch(() => false))) this.renewedAt = Date.now();
    };
    void tick();
    setInterval(() => void tick(), refreshMs).unref();
  }
}

let active = new SecretStore(null);
/** The person whose request (or run) is being handled, in the shared-vault mode: that person's own store. */
const scope = new AsyncLocalStorage<SecretStore>();
/** With the shared vault there is no store of this computer. Work that has no signed-in person behind it gets this one, which reaches nothing and says to sign in. */
let central: SecretStore | null = null;

/**
 * The store this process uses. Local mode: the one store opened at start (until one is opened it reaches nothing and refuses every change). Shared-vault mode:
 * the store of the person behind the request or run being handled; with nobody behind it, a store that reaches nothing. It never falls back to the local one.
 */
export const secretStore = (): SecretStore => scope.getStore() ?? central ?? active;

/** Makes `store` the one in use and gives back the one before it. */
export function useSecretStore(store: SecretStore): SecretStore {
  const before = active;
  active = store;
  return before;
}

/** Switches the whole process to the shared vault (true) or back to the store of this computer (false). Called once, where the server is built. */
export function useCentralMode(on: boolean): void {
  central = on ? new SecretStore(null, [], { text: CENTRAL_TEXT }) : null;
}

/** The store of the person whose request is being handled (shared-vault mode only), for work that is kept for later: a run. */
export const currentPersonStore = (): SecretStore | undefined => scope.getStore();

/** True in the shared-vault mode. */
export const isCentralMode = (): boolean => central !== null;

/**
 * Runs `work` so that everything it starts uses `store`. In the shared-vault mode a missing store means "nobody signed in" and work gets the store that reaches
 * nothing (never one that an outer request left behind); in local mode there is one store and this just runs `work`.
 */
export function withSecretStore<T>(store: SecretStore | undefined, work: () => T): T {
  if (central === null) return work();
  return scope.run(store ?? central, work);
}

/**
 * A value Studio itself uses. A secret name is read from the values saved for all projects ONLY: never from `env`, the repository .env or the computer's
 * environment. Any other name (a port, a host) still comes from `env`.
 */
export const savedOr = (name: string, env: NodeJS.ProcessEnv): string | undefined => (isSecretName(name) ? secretStore().shared().get(name) : secretStore().shared().get(name) ?? env[name]);

/**
 * The value saved for all projects under a secret name (or its SECRET_ form), for something that cannot go on without it. When the store cannot be used the
 * answer is the plain sentence that says what to do (STORE_TEXT), never a value from anywhere else. undefined when the store works and holds nothing.
 */
export function needSecret(name: string, from: SecretStore = secretStore()): string | undefined {
  const view = from.view();
  if (!view.ready) throw new HttpError(view.message, 409);
  return from.shared().get(name) ?? from.shared().get(`SECRET_${name}`);
}

/** The environment a program for a project starts from: `env` without any credential, and over it the values saved for all projects, without the secret store token. */
export const childSecretEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => withoutBaoToken({ ...withoutSecretNames(env), ...secretStore().forChildren() });

/**
 * What a request may start or show uses the saved values, so they are read first when the ones held are more than a few seconds old: those for all projects,
 * and those of the project the address or the body names. It never fails a request: when the store cannot be used, nothing is held and the screens say why.
 */
export function refreshSecrets(projectExists: (slug: string) => boolean): RequestHandler {
  return async (req, _res, next) => {
    // A request that needs no secret never waits on the store (a silent vault must not slow down a project list or a file view).
    if (!needsSecrets(req.path)) return next();
    const named = /^\/projects\/([^/]+)/.exec(req.path)?.[1] ?? (req.body as { project?: unknown } | undefined)?.project;
    // Only a project that exists is read: an address that merely looks like a project name costs nothing and leaves nothing behind.
    await secretStore().refresh(typeof named === 'string' && projectExists(named) ? named : undefined);
    next();
  };
}

/**
 * The routes that read or save a secret, start something that is given secrets, or show whether a secret is set: everything else answers without the store.
 * A path is matched without its /api prefix.
 */
const SECRET_PATHS: readonly RegExp[] = [
  /^\/projects\/[^/]+\/(messages|approvals|runtime|secrets|required-env|database|connector-choices|pega-to-camunda|permissions)(\/|$)/,
  /^\/(settings|doctor|connectors|models|vault|pega-to-camunda|migration|suggest-title)(\/|$)/,
  /^\/agent\//,
];
export const needsSecrets = (path: string): boolean => SECRET_PATHS.some((p) => p.test(path));

/** Takes the token out of the environment (nothing started later inherits it) and opens the store the configuration names. */
export function openSecretStore(env: NodeJS.ProcessEnv = process.env): SecretStore {
  const token = takeBaoToken(env);
  try {
    return new SecretStore(new BaoClient(loadBaoConfig(env), token), [CUSTOM_MODEL_CONFIG.envFolderPseudoProject]);
  } catch {
    console.warn('OpenBao is not used: check BAO_ADDR and configuration/openbao.json.');
    return new SecretStore(null);
  }
}
