import { execFile } from 'node:child_process';
import type { Router } from 'express';
import { HUB_CREDENTIAL_NAMES } from '../../../shared/hub-credentials.js';
import type { AgenticProvider, KeyState } from '../../../shared/types.js';
import { ENV_NAME } from '../agentic.js';
import { llmProviders } from '../engines.js';
import { HttpError } from '../errors.js';
import { SECRET_NAME, type StudioSettings } from '../settings.js';
import { loadBaoConfig } from './client.js';
import { secretStore } from './store.js';

/**
 * Model keys and the Camunda Hub credentials: whether a name is set, and "Save key on this computer".
 *
 * A name is looked at by existence only: its value is never read, returned or logged. 'found' is saved in the secret store; 'missing' is not. Studio's own
 * environment, the repository .env and Windows settings are never looked at (npm run secrets:move copies them into the store).
 *
 * Saving happens only on a person's click and goes to the values saved for all projects, as <NAME> and SECRET_<NAME> (read by the Camunda connector
 * runtime). Rules that keep the key safe:
 *  - the name must be a model key name Studio already knows (a provider's default name or one saved in Settings), so the
 *    route cannot set PATH or any other variable that a program Studio starts would obey;
 *  - the value is never logged, returned, put in an error, written to a file or put into Studio's own environment;
 *  - when the store cannot be used the person is told the next step; any other failure is answered with a fixed sentence.
 * Windows user variables are not changed here; only the one-time move command (move.ts) removes them, after they were read back from the store and the person typed yes.
 */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const REG_LOCATIONS = ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'] as const;

/** Runs a program with fixed arguments and says whether it exited with 0; its output is thrown away. */
export type RunExists = (file: string, args: string[]) => Promise<boolean>;

const defaultRun: RunExists = (file, args) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: loadBaoConfig().requestTimeoutMs, windowsHide: true, shell: false }, (error) => resolve(error === null));
    } catch {
      resolve(false);
    }
  });

/** Windows only: the name exists in the user's or the computer's persistent environment. */
export async function registryKeyExists(name: string, run: RunExists = defaultRun, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== 'win32' || !VARIABLE_NAME.test(name)) return false;
  for (const location of REG_LOCATIONS) if (await run('reg', ['query', location, '/v', name])) return true;
  return false;
}

export interface KeyStateDeps {
  /** Not used: kept so callers need no change. */
  env?: NodeJS.ProcessEnv;
  persistent?: (name: string) => Promise<boolean>;
}

export async function keyStates(names: string[], _deps?: KeyStateDeps): Promise<Record<string, KeyState>> {
  const out: Record<string, KeyState> = {};
  for (const name of names) {
    const forms = [name, `SECRET_${name}`];
    // Only the secret store counts: a key in Studio's environment, the repository .env or Windows settings is ignored (so there is no 'restart' state either).
    out[name] = forms.some((n) => secretStore().shared().has(n)) ? 'found' : 'missing';
  }
  return out;
}

export interface KeyWriter {
  save(names: string[], value: string): Promise<void>;
  remove(names: string[]): Promise<void>;
}

export const storeKeyWriter: KeyWriter = {
  save: (names, value) => secretStore().saveShared(Object.fromEntries(names.map((name) => [name, value]))),
  remove: (names) => secretStore().saveShared(Object.fromEntries(names.map((name) => [name, null]))),
};

const FAILED = 'Studio could not make that change to the secret store. Try again.';

/** A key value: printable ASCII with no spaces or line breaks, 8 to 512 characters. */
export const KEY_VALUE = /^[\x21-\x7E]{8,512}$/;
const SUFFIX = /^_\d{1,2}$/;

/**
 * Whether Studio may write this name: an environment variable name that looks like a secret, that is a provider's default
 * name (or that name with the _2, _3 ... Studio adds for a second row of the same provider) or one saved in Settings.
 */
export function isSavableKeyName(name: unknown, saved: AgenticProvider[]): name is string {
  // The Camunda Hub credentials of the Connectors section: exactly these two names, nothing that merely starts like them.
  if (typeof name === 'string' && HUB_CREDENTIAL_NAMES.includes(name)) return true;
  if (typeof name !== 'string' || !ENV_NAME.test(name) || !SECRET_NAME.test(name) || name.startsWith('SECRET_')) return false;
  if (saved.some((p) => p.secretName === name)) return true;
  return llmProviders.some((p) => name === p.secretName || (name.startsWith(p.secretName) && SUFFIX.test(name.slice(p.secretName.length))));
}

/** Whatever a writer throws that is not an answer of Studio's own is replaced by one fixed sentence: its text could hold the value and is never passed on or logged. */
async function attempt(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (error instanceof HttpError) throw new HttpError(error.message, error.status);
    throw new HttpError(FAILED, 500);
  }
}

/** A model key is saved under its own name and its SECRET_ form (the connector runtime reads that one); a Hub credential only under its own name. */
const forms = (name: string): string[] => (HUB_CREDENTIAL_NAMES.includes(name) ? [name] : [name, `SECRET_${name}`]);

export interface KeySaveDeps {
  readSettings: () => StudioSettings;
  env: NodeJS.ProcessEnv;
  persistentKey?: (name: string) => Promise<boolean>;
  /** Replaced in tests; the secret store otherwise. */
  keyWriter?: KeyWriter;
}

/** POST saves a key for a known name; DELETE removes it. Both answer {name, state}, never a value. */
export function registerKeySaveRoutes(api: Router, deps: KeySaveDeps): void {
  const writer = deps.keyWriter ?? storeKeyWriter;

  const knownName = (value: unknown): string => {
    if (!isSavableKeyName(value, deps.readSettings().modelProviders ?? [])) {
      throw new HttpError("Studio only saves a key under a name it knows: a provider's usual name, or one saved in Settings. If you just changed the name, save the model providers first.", 400);
    }
    return value;
  };
  const stateOf = async (name: string): Promise<KeyState> => (await keyStates([name], { env: deps.env, persistent: deps.persistentKey }))[name];

  api.post('/settings/provider-keys/save', async (req, res) => {
    const name = knownName(req.body?.name);
    const value: unknown = req.body?.value;
    if (typeof value !== 'string' || !KEY_VALUE.test(value)) {
      throw new HttpError('That key has characters a key cannot have, or it is too short or too long (8 to 512 characters, no spaces or line breaks). Paste it again.', 400);
    }
    await attempt(() => writer.save(forms(name), value));
    res.json({ name, state: await stateOf(name) });
  });

  api.delete('/settings/provider-keys/:name', async (req, res) => {
    const name = knownName(req.params.name);
    await attempt(() => writer.remove(forms(name)));
    res.json({ name, state: await stateOf(name) });
  });
}
