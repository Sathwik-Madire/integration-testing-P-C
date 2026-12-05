import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './errors.js';
import { needSecret, type SecretStore } from './openbao/store.js';
import type { StudioSettings } from './settings.js';

/**
 * The provider key a coding agent run needs, as the ONE environment variable that agent's CLI reads, taken from the secret store only (never from Studio's own
 * environment, the repository .env or Windows settings) and for that run only. Which agents take a key, and the store name and variable name of each provider, are
 * data: configuration/agent-provider-keys.json. An agent not listed there (Claude Code, Codex and the others) signs in with its own login and gets nothing.
 */
interface ProviderEntry { store: string; env: string; optionalForModel?: string }
type Table = Record<string, { providers: Record<string, ProviderEntry> }>;

const TABLE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'configuration', 'agent-provider-keys.json');

function loadTable(file: string): Table {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf-8')) as { agents?: Table }).agents ?? {};
  } catch {
    throw new Error(`Cannot read ${file}. It names which provider key each coding agent gets; restore it from the repository.`);
  }
}

/** {} when the run needs no key, else {NAME: value}. Throws an HttpError with a plain sentence when the store cannot be used or holds no key for the provider. */
export function providerKeyEnv(settings: Pick<StudioSettings, 'agentId' | 'model'>, store: SecretStore, table: Table = loadTable(TABLE_FILE)): Record<string, string> {
  const agent = settings.agentId ? table[settings.agentId] : undefined;
  const model = settings.model ?? '';
  const provider = model.includes('/') ? model.slice(0, model.indexOf('/')) : '';
  const entry = agent && Object.hasOwn(agent.providers, provider) ? agent.providers[provider] : undefined;
  if (!entry) return {};
  const value = needSecret(entry.store, store);
  if (value !== undefined && value !== '') return { [entry.env]: value };
  if (entry.optionalForModel && new RegExp(entry.optionalForModel).test(model)) return {};
  throw new HttpError(`The model ${model} needs a key, and none is saved for ${entry.store}. Save the key in Studio (Settings, model providers); it goes to the secret store. Then start the run again.`, 409);
}
