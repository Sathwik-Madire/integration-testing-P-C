import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelInfo, ModelList } from '../../shared/types.js';
import { HttpError } from './errors.js';
import { needSecret } from './openbao/store.js';
import { providerById, type LlmProvider } from './engines.js';

/**
 * Lists the models a provider offers for one key, cheapest first, for the agentic popup.
 *
 * The key lives in memory for the one request: it is sent in a header to the provider's own fixed address (taken from
 * .claude/skills/orkest-core/scripts/llm-providers.json, never from the caller), redirects are refused so it cannot be forwarded, and it is
 * never logged, stored, put in an address or echoed in an error. This file writes nothing and logs nothing.
 */

export interface PriceRow {
  provider: string; model: string; inputPerMillion: number; outputPerMillion: number;
  sourceUrl: string; date: string; verified: boolean; note?: string;
}
export interface PriceTable { checkedAt: string; rows: PriceRow[] }

export interface ModelsRequest { provider: string; apiKey?: string; baseUrl?: string }

const KEY_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// A name that looks like a secret, the same words Settings treats as one; the lookup reads nothing else.
const SECRET_LIKE = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

/**
 * The key a person saved in the secret store (for all projects) by the NAME of its variable (the variable itself or its SECRET_ form). Never read from
 * Studio's own environment, the repository .env or Windows settings. Only a name that looks like a secret is read, so the lookup cannot be used to send any
 * other value to a provider. When the store cannot be used the error says what to do. The value goes to the one caller that sends it to the provider; the
 * error names the variable, never a value.
 */
export function keyFromEnvironment(secretName: string): string {
  if (!KEY_VARIABLE.test(secretName) || !SECRET_LIKE.test(secretName) || secretName.startsWith('SECRET_')) {
    throw new HttpError('That is not a name Studio can read a key from. Use the name of the variable that holds your key.', 400);
  }
  const value = needSecret(secretName);
  if (value === undefined || value === '') {
    throw new HttpError(`Studio has no saved value for ${secretName}. Save the key in Studio (Settings), or type the key.`, 400);
  }
  return value;
}
export interface ModelsDeps {
  /** Replaces the provider address; only tests use it, to point at a fake provider on this computer. */
  endpointFor?: (provider: LlmProvider, baseUrl?: string) => string;
  timeoutMs?: number;
  prices?: PriceTable;
}
export type ListModels = (request: ModelsRequest, deps?: ModelsDeps) => Promise<ModelList>;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_KEY = 500;
// Anthropic requires a version header; this is the long-standing stable value of its API versioning.
const ANTHROPIC_VERSION = '2023-06-01';
// Models that cannot chat: embeddings, speech, images, moderation and safety classifiers.
// Where a provider gives no capability field (Groq, OpenAI, OpenCode Zen, Anthropic), this id check is a heuristic.
const NOT_CHAT = /(embed|whisper|tts|dall-e|moderation|image|imagen|audio|realtime|transcribe|speech|rerank|guard|orpheus|veo|lyria)/i;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The order uses prices behind the scenes (output price, then input price); the page shows no figure. */
export const SORTED_BY = 'Listed from the lowest to the highest cost.';

const PRICES_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '.claude', 'skills', 'orkest-core', 'scripts', 'model-prices.json');
const loadPrices = (): PriceTable => JSON.parse(fs.readFileSync(PRICES_FILE, 'utf-8')) as PriceTable;

/** The fixed address a provider's list is read from. Only Ollama may take another address, and only one on this computer. */
export function resolveEndpoint(providerId: string, baseUrl?: string): string {
  const provider = providerById(providerId);
  if (!provider) throw new HttpError('Choose one of the listed providers.', 400);
  if (baseUrl === undefined) return provider.modelsUrl;
  if (!provider.local) throw new HttpError(`${provider.label} is always reached at its own address; an address cannot be given for it.`, 400);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HttpError('The Ollama address is not a web address Studio can use.', 400);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !LOOPBACK.has(url.hostname)) {
    throw new HttpError('Studio only talks to Ollama on this computer (localhost, 127.0.0.1 or ::1).', 400);
  }
  return `${url.origin}/api/tags`;
}

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asRecord = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** A token limit only when the provider gave a positive whole number; anything else is "not reported", never a guess. */
const limit = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);

interface Parsed { id: string; input?: number; output?: number; inputTokenLimit?: number; outputTokenLimit?: number }

/** The token limits the provider's own list names, by the field names in its documentation (see docs/agentic-option.md). */
function limitsOf(provider: LlmProvider, item: Record<string, unknown>): Pick<Parsed, 'inputTokenLimit' | 'outputTokenLimit'> {
  let pair: [unknown, unknown] = [undefined, undefined];
  if (provider.id === 'gemini') pair = [item.inputTokenLimit, item.outputTokenLimit];
  else if (provider.id === 'openrouter') pair = [item.context_length, asRecord(item.top_provider).max_completion_tokens];
  else if (provider.id === 'groq') pair = [item.context_window, item.max_completion_tokens];
  else if (provider.id === 'anthropic') pair = [item.max_input_tokens, item.max_tokens];
  const [inputTokenLimit, outputTokenLimit] = [limit(pair[0]), limit(pair[1])];
  return { ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}), ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}) };
}

/** The ids of the chat models in a provider's answer, with a price and token limits when the answer itself carries them. */
function parse(provider: LlmProvider, body: unknown): Parsed[] | null {
  const root = asRecord(body);
  const list = provider.id === 'gemini' ? root.models : provider.id === 'ollama' ? root.models : root.data;
  if (!Array.isArray(list)) return null;
  const found: Parsed[] = [];
  for (const raw of list) {
    const item = asRecord(raw);
    let id: unknown;
    if (provider.id === 'gemini') {
      if (!asArray(item.supportedGenerationMethods).includes('generateContent')) continue;
      id = typeof item.name === 'string' ? item.name.replace(/^models\//, '') : undefined;
    } else if (provider.id === 'ollama') {
      id = item.name;
    } else {
      id = item.id;
    }
    if (typeof id !== 'string' || id === '' || NOT_CHAT.test(id)) continue;
    if (provider.id === 'groq' && item.active === false) continue;
    if (provider.id === 'anthropic' && item.lifecycle !== undefined && item.lifecycle !== 'active') continue;
    const limits = limitsOf(provider, item);
    if (provider.id === 'openrouter') {
      const out = asArray(asRecord(item.architecture).output_modalities);
      if (out.length > 0 && !out.includes('text')) continue;
      const pricing = asRecord(item.pricing);
      const [input, output] = [pricing.prompt, pricing.completion].map((v) => (typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN));
      // OpenRouter reports -1 for a model whose price depends on the route; that is "not listed", not a price.
      if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) {
        found.push({ id, input: round(input * 1_000_000), output: round(output * 1_000_000), ...limits });
        continue;
      }
    }
    found.push({ id, ...limits });
  }
  return found;
}

// Per-token prices times a million carry float noise (0.0000005 * 1e6); six decimals are far finer than any price.
const round = (n: number): number => Math.round(n * 1e6) / 1e6;

const price = (m: ModelInfo): [number, number] => [m.outputPerMillion ?? Infinity, m.inputPerMillion ?? Infinity];

/** Cheapest to most expensive by output price, then input price, then name; a model with no price goes last. */
export function compareModels(a: ModelInfo, b: ModelInfo): number {
  const [ao, ai] = price(a);
  const [bo, bi] = price(b);
  if (ao !== bo) return ao < bo ? -1 : 1;
  if (ai !== bi) return ai < bi ? -1 : 1;
  return a.id.localeCompare(b.id);
}

/** Gemini answers a wrong key with HTTP 400 and the reason API_KEY_INVALID, not 401, so a 400 is read before it is called a provider fault. The body is only looked at, never passed on. */
async function saysKeyInvalid(response: Response): Promise<boolean> {
  try {
    return /API_KEY_INVALID|API key not valid/i.test((await response.text()).slice(0, 4096));
  } catch {
    return false;
  }
}

function headersFor(provider: LlmProvider, key: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (!key || provider.auth === 'none') return headers;
  if (provider.auth === 'bearer') headers.Authorization = `Bearer ${key}`;
  else if (provider.auth === 'x-goog-api-key') headers['x-goog-api-key'] = key;
  else if (provider.auth === 'anthropic') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = ANTHROPIC_VERSION;
  }
  return headers;
}

export const listModels: ListModels = async (request, deps = {}) => {
  const provider = providerById(request.provider);
  if (!provider) throw new HttpError('Choose one of the listed providers.', 400);
  const key = request.apiKey;
  if (!provider.local) {
    if (typeof key !== 'string' || key === '') throw new HttpError(`Type the ${provider.label} key first.`, 400);
    if (key.length > MAX_KEY || !/^[\x21-\x7E]+$/.test(key)) throw new HttpError('That key has characters a key cannot have (spaces or line breaks). Paste it again.', 400);
  }
  const url = (deps.endpointFor ?? ((p, base) => resolveEndpoint(p.id, base)))(provider, request.baseUrl);

  let response: Response;
  try {
    response = await fetch(url, { headers: headersFor(provider, key), redirect: 'error', signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new HttpError(`${provider.label} took too long to answer. Try again.`, 504);
    throw new HttpError(provider.local ? 'Studio could not reach Ollama on this computer. Start Ollama and try again.' : `Studio could not reach ${provider.label}. Check your internet connection.`, 502);
  }
  if (response.status === 401 || response.status === 403 || (response.status === 400 && await saysKeyInvalid(response))) throw new HttpError(`${provider.label} did not accept that key. Check it and try again.`, 400);
  if (!response.ok) throw new HttpError(`${provider.label} is not answering right now. Try again in a few minutes.`, 502);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const parsed = parse(provider, body);
  if (parsed === null) throw new HttpError(`${provider.label} answered in a way Studio does not understand.`, 502);
  if (parsed.length === 0) throw new HttpError(`${provider.label} listed no models that can chat with this key.`, 422);

  const table = deps.prices ?? loadPrices();
  const rows = new Map(table.rows.filter((r) => r.provider === provider.id).map((r) => [r.model, r]));
  let priceDate: string | null = null;
  const models: ModelInfo[] = parsed.map((m) => {
    const limits = { ...(m.inputTokenLimit !== undefined ? { inputTokenLimit: m.inputTokenLimit } : {}), ...(m.outputTokenLimit !== undefined ? { outputTokenLimit: m.outputTokenLimit } : {}) };
    if (provider.local) return { id: m.id, inputPerMillion: 0, outputPerMillion: 0, priceSource: 'local', ...limits };
    if (m.input !== undefined && m.output !== undefined) return { id: m.id, inputPerMillion: m.input, outputPerMillion: m.output, priceSource: 'provider', ...limits };
    const row = rows.get(m.id);
    if (!row) return { id: m.id, inputPerMillion: null, outputPerMillion: null, priceSource: null, ...limits };
    if (priceDate === null || row.date > priceDate) priceDate = row.date;
    return { id: m.id, inputPerMillion: row.inputPerMillion, outputPerMillion: row.outputPerMillion, priceSource: 'table', priceVerified: row.verified, ...limits };
  });
  models.sort(compareModels);
  return { models, sortedBy: SORTED_BY, priceDate };
};
