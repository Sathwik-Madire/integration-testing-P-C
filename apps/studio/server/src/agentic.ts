import type { AgenticChoice, AgenticProvider, Engine, EngineChoice } from '../../shared/types.js';
import { HttpError } from './errors.js';
import { agenticFor, AUTO, defaultVersionFor, providerById } from './engines.js';

/** The same rules as `engine.js init --agentic`: the state engine refuses what this lets through. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const ALLOWED_FIELDS = new Set(['enabled', 'provider', 'model', 'secretName', 'baseUrl', 'providers']);
const PROVIDER_FIELDS = new Set(['provider', 'model', 'secretName', 'baseUrl']);
/** A workflow uses the primary provider and at most three backups. */
export const MAX_PROVIDERS = 4;

const KEY_PREFIX = /^(?:(?:sk|gsk|pk|rk|xai|ghp|gho)[-_][A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,})$/;

/**
 * True for a "secret name" that is really a key someone pasted into the wrong box: a well known key prefix, or a long
 * unbroken run of letters and digits with both lower case and digits (environment variable names are upper case words).
 */
export function isKeyLike(name: string): boolean {
  return KEY_PREFIX.test(name) || (/[A-Za-z0-9]{24,}/.test(name) && /\d/.test(name) && /[a-z]/.test(name));
}

const versionBefore = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
};

/** True for an http(s) address with no user name, password, query or fragment. */
export function isPlainBaseUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/**
 * Audit STUDIO-15: Studio loads every saved connector secret into Camunda for any project, so a project may not name just any secret or send the
 * request to just any address. A provider keeps its own secret name and address; a different one is accepted only when an administrator saved that
 * exact provider (same secret name and address) in Settings, the admin-only list. `approved` is that list; without it nothing is restricted
 * (the administrator's own list, and callers that have none).
 */
function checkApproved(entry: AgenticProvider, approved: readonly AgenticProvider[] | undefined): void {
  if (approved === undefined) return;
  const provider = providerById(entry.provider);
  if (!provider) return; // providerEntry has already refused an unknown provider
  const ownSecret = provider.secretName;
  const defaultAddress = provider.camundaProvider === 'openai-compatible' ? (provider.baseUrl ?? null) : null;
  const address = entry.baseUrl ?? null;
  if (entry.secretName === ownSecret && address === defaultAddress) return;
  const saved = approved.some((a) => a.provider === entry.provider && a.secretName === entry.secretName && (a.baseUrl ?? null) === address);
  if (!saved) {
    throw new HttpError(`The secret name ${entry.secretName}${address ? ` with the address ${address}` : ''} is not one an administrator has approved for ${entry.provider}. Use ${ownSecret}, or ask an administrator to add this provider in Settings.`, 403);
  }
}

/** One provider, checked the same way for the primary and every backup. Names only: a key is refused wherever it is typed. */
function providerEntry(value: unknown): AgenticProvider {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError('Each model provider needs a provider, a model and a secret name.', 400);
  const given = value as Record<string, unknown>;
  if (Object.keys(given).some((k) => !PROVIDER_FIELDS.has(k))) {
    throw new HttpError('Only the provider, model, secret name and address are kept for a model provider. A key is never stored.', 400);
  }
  const provider = providerById(given.provider);
  if (!provider) throw new HttpError('Choose one of the listed providers.', 400);
  if (typeof given.model !== 'string' || !MODEL_ID.test(given.model)) throw new HttpError('Choose a model from the list (the model name has characters that are not allowed).', 400);
  const secretName = given.secretName === undefined ? provider.secretName : given.secretName;
  if (typeof secretName !== 'string' || !ENV_NAME.test(secretName)) {
    throw new HttpError('The secret name must be an environment variable name: letters, digits and underscores, not starting with a digit.', 400);
  }
  if (isKeyLike(secretName)) throw new HttpError('That looks like a key, not a name. Type the NAME of an environment variable (for example OPENAI_API_KEY) and keep the key in your environment.', 400);
  const entry: AgenticProvider = { provider: provider.id, model: given.model, secretName };
  if (given.baseUrl !== undefined) {
    if (typeof given.baseUrl !== 'string' || !isPlainBaseUrl(given.baseUrl)) throw new HttpError('The address must start with http:// or https:// and must not contain a user name, password or query.', 400);
    entry.baseUrl = given.baseUrl;
  } else if (provider.camundaProvider === 'openai-compatible' && provider.baseUrl) {
    entry.baseUrl = provider.baseUrl;
  }
  return entry;
}

/**
 * An ordered list of model providers (entry 0 is the primary): each entry valid, no secret name used twice, at most four.
 * `allowEmpty` is for the default list in Settings, where none chosen is fine.
 */
export function validateProviders(value: unknown, { allowEmpty = false, approved }: { allowEmpty?: boolean; approved?: readonly AgenticProvider[] } = {}): AgenticProvider[] {
  if (!Array.isArray(value)) throw new HttpError('Send the model providers as a list.', 400);
  if (value.length === 0) {
    if (allowEmpty) return [];
    throw new HttpError('Choose at least one model provider.', 400);
  }
  if (value.length > MAX_PROVIDERS) throw new HttpError(`A workflow can use at most ${MAX_PROVIDERS} model providers: the main one and ${MAX_PROVIDERS - 1} backups.`, 400);
  const list = value.map(providerEntry);
  const seen = new Set<string>();
  for (const { secretName } of list) {
    if (seen.has(secretName)) throw new HttpError(`The secret name ${secretName} is already used by another provider; each provider needs its own environment variable.`, 400);
    seen.add(secretName);
  }
  // Last, so a malformed or repeated entry is reported as that, not as an approval problem.
  for (const entry of list) checkApproved(entry, approved);
  return list;
}

/**
 * The agentic choice sent with a message: absent, or well formed for an engine that offers it. Fields beyond the six
 * listed are refused, so a key typed into the wrong place is never kept. `version` is the Camunda version the project builds on.
 * With `providers` the first entry is the primary and the flat fields are its alias.
 */
export function agenticChoice(value: unknown, engine: EngineChoice, version: string | null, approved?: readonly AgenticProvider[]): AgenticChoice | null {
  if (value === undefined || value === null) return null;
  const option = engine === AUTO ? null : agenticFor(engine as Engine);
  if (!option) throw new HttpError('This engine has no agentic option.', 400);
  if (typeof value !== 'object' || Array.isArray(value)) throw new HttpError('Choose Yes or No for the agentic workflow.', 400);
  const given = value as Record<string, unknown>;
  const stray = Object.keys(given).filter((k) => !ALLOWED_FIELDS.has(k));
  if (stray.length > 0) throw new HttpError('Only the provider, model and the secret name are kept for the agentic workflow. A key is never stored.', 400);
  if (given.enabled === false) return { enabled: false };
  if (given.enabled !== true) throw new HttpError('Choose Yes or No for the agentic workflow.', 400);
  const effective = version ?? defaultVersionFor(engine as Engine);
  if (option.minVersion && effective && versionBefore(effective, option.minVersion)) {
    throw new HttpError(`The AI Agent connector needs Camunda ${option.minVersion} or newer. Choose a newer Camunda version to use an agentic workflow.`, 400);
  }
  const { providers: list, ...primaryFields } = given;
  if (list === undefined) {
    const entry = providerEntry({ provider: given.provider, model: given.model, secretName: given.secretName, baseUrl: given.baseUrl });
    checkApproved(entry, approved);
    return { enabled: true, ...entry };
  }
  const providers = validateProviders(list, { approved });
  const flat = Object.entries({ provider: primaryFields.provider, model: primaryFields.model, secretName: primaryFields.secretName }).filter(([, v]) => v !== undefined);
  if (flat.some(([k, v]) => v !== (providers[0] as unknown as Record<string, unknown>)[k])) {
    throw new HttpError('The first provider in the list is the main one; the provider, model and secret name sent next to the list must be the same as it.', 400);
  }
  return { enabled: true, ...providers[0], providers };
}

/** `provider:model:SECRET[:address]`, the form `engine.js --agentic-fallback` takes. */
const fallbackSpec = (p: AgenticProvider): string => `${p.provider}:${p.model}:${p.secretName}${p.baseUrl ? `:${p.baseUrl}` : ''}`;

/** The `engine.js init` arguments for a choice, one array item per argument (for a program started without a shell). Names only, never a key. */
export function agenticArgv(choice: AgenticChoice | null): string[] {
  if (choice === null) return [];
  if (!choice.enabled) return ['--agentic', 'no'];
  return [
    '--agentic', 'yes', '--agentic-provider', choice.provider, '--agentic-model', choice.model, '--agentic-secret-name', choice.secretName,
    ...(choice.baseUrl ? ['--agentic-base-url', choice.baseUrl] : []),
    ...(choice.providers ?? []).slice(1).flatMap((p) => ['--agentic-fallback', fallbackSpec(p)]),
  ];
}

/** The slash-command arguments for a choice (with a leading space), or nothing before the person chose. */
export function agenticArgs(choice: AgenticChoice | null): string {
  const argv = agenticArgv(choice);
  return argv.length === 0 ? '' : ` ${argv.join(' ')}`;
}

/** What the first prompt says about the choice. Studio asked the person before the run, so the agent never asks it in chat. */
export function agenticStatements(choice: AgenticChoice | null): string[] {
  if (choice === null) return [];
  if (!choice.enabled) return ['Agentic workflow: no (chosen by the user; do not ask)'];
  const backups = (choice.providers ?? []).slice(1);
  return [
    `Agentic workflow: yes (provider ${choice.provider}, model ${choice.model}, secret name ${choice.secretName}) (chosen by the user; do not ask)`,
    ...(choice.baseUrl ? [`OpenAI-compatible base URL: ${choice.baseUrl}`] : []),
    ...(backups.length > 0
      ? [
          'Backup model providers, in order (the workflow switches to the next one when a provider runs out of quota, stays on and never stops for it):',
          ...backups.map((p, i) => `${i + 1}. ${p.provider}, model ${p.model}, secret name ${p.secretName}${p.baseUrl ? `, base URL ${p.baseUrl}` : ''}`),
          'Build the provider failover chain with this list in this order (camunda-ai-agents references/provider-fallback.md). If the generation state or the bindings llm.providers differ from this list, update them with `node .claude/skills/orkest-core/scripts/generation-state/engine.js set-agentic` and regenerate what depends on them.',
        ]
      : []),
  ];
}

/**
 * The valid entries of a saved list, in order, skipping any that fail the rules (a hand-edited file, an older Studio) and
 * stopping at four. Used where a bad entry should be dropped rather than refuse the whole file.
 */
export function lenientProviders(value: unknown): AgenticProvider[] {
  if (!Array.isArray(value)) return [];
  const kept: AgenticProvider[] = [];
  for (const item of value) {
    if (kept.length >= MAX_PROVIDERS) break;
    try {
      const picked = typeof item === 'object' && item !== null ? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([k]) => PROVIDER_FIELDS.has(k))) : item;
      const entry = providerEntry(picked);
      if (!kept.some((p) => p.secretName === entry.secretName)) kept.push(entry);
    } catch {
      // not a usable entry: left out
    }
  }
  return kept;
}
