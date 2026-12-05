import { inspect } from 'node:util';
import { CENTRAL_TEXT, createVault, type Signature, type TokenProvider, type Vault, type VaultOutcome, type VaultPerson } from './central-vault.js';
import { loadVaultSettings, type LoadOptions, type LogicalRole } from './central-config.js';
import { BaoError, loadBaoConfig, type SecretClient } from './client.js';
import type { Transport } from './central-transport.js';
import { CUSTOM_MODEL_CONFIG } from '../custom-model-shape.js';
import { PersonStores, type PersonAuth } from './person-stores.js';

/**
 * Chooses the secret source from configuration/openbao.json (merged with openbao.local.json) once, where the server is built.
 *  - mode "local": nothing here; the store of this computer works as it always did.
 *  - mode "central": the shared vault, one store per signed-in person (person-stores.ts).
 *  - mode "central" but the settings or the certificate file cannot be used: a vault that answers "not set up" to everything. Studio still starts and says so in
 *    plain words; it never falls back to the store of this computer or to any other source.
 */

const NOT_SET_UP: VaultOutcome<never> = { ok: false, state: 'not-set-up', message: CENTRAL_TEXT['not-set-up'] };

/** The shared vault when it is not set up: every operation answers "not set up". */
export class NotSetUpVault implements Vault {
  readonly mode = 'central' as const;
  toJSON(): { mode: 'central'; setUp: false } { return { mode: 'central', setUp: false }; }
  [inspect.custom](): string { return '[NotSetUpVault]'; }
  async status(_person: VaultPerson): Promise<VaultOutcome<null>> { return NOT_SET_UP; }
  async read(_person: VaultPerson, _name: string): Promise<VaultOutcome<{ values: Map<string, string>; version: number }>> { return NOT_SET_UP; }
  async update(_person: VaultPerson, _name: string, _changes: Record<string, string | null>): Promise<VaultOutcome<null>> { return NOT_SET_UP; }
  async remove(_person: VaultPerson, _name: string): Promise<VaultOutcome<null>> { return NOT_SET_UP; }
  async list(_person: VaultPerson): Promise<VaultOutcome<string[]>> { return NOT_SET_UP; }
  async sign(_person: VaultPerson, _payload: string): Promise<VaultOutcome<Signature>> { return NOT_SET_UP; }
  async verify(_person: VaultPerson, _payload: string, _signature: string): Promise<VaultOutcome<{ valid: boolean }>> { return NOT_SET_UP; }
  async forget(_personId: string, _role?: LogicalRole): Promise<void> { /* nothing is held */ }
  client(_person: VaultPerson): SecretClient {
    const fail = async (): Promise<never> => { throw new BaoError('not-set-up'); };
    return { config: loadBaoConfig({}), check: async () => 'not-set-up', read: fail, update: fail, renew: async () => false };
  }
}

export interface VaultSetupDeps {
  auth: PersonAuth;
  /** Where openbao.json is, and the network and clock, for a test. */
  load?: LoadOptions;
  transport?: Transport;
  now?: () => number;
}

export interface VaultSetup {
  /** Null in the local mode. */
  secrets: { vault: Vault; people: PersonStores } | null;
  /** Why the shared vault is not set up, for the Studio window only (never for a browser). Null when it is, or in the local mode. */
  problem: string | null;
}

export function buildVaultSetup(deps: VaultSetupDeps): VaultSetup {
  const tokenProvider: TokenProvider = (personId) => deps.auth.accessTokenForPerson(personId);
  const people = (vault: Vault, max: number) => ({ vault, people: new PersonStores(vault, deps.auth, { max, always: [CUSTOM_MODEL_CONFIG.envFolderPseudoProject] }) });
  let maxStores = 1;
  try {
    const settings = loadVaultSettings(deps.load);
    if (settings.mode === 'local') return { secrets: null, problem: null };
    maxStores = settings.central.maxCachedLogins;
    return { secrets: people(createVault(settings, { tokenProvider, ...(deps.transport ? { transport: deps.transport } : {}), ...(deps.now ? { now: deps.now } : {}) }), maxStores), problem: null };
  } catch (error) {
    return { secrets: people(new NotSetUpVault(), maxStores), problem: error instanceof Error ? error.message : 'The shared vault settings could not be used.' };
  }
}
