import type { Router } from 'express';
import { CUSTOM_MODEL_CONFIG as CONFIG, cleanBaseUrl, cleanKeyName, cleanModelId, parseCustomModel, type CustomModel } from './custom-model-shape.js';
import { keySource, storedKey } from './custom-model-run.js';
import { HttpError } from './errors.js';
import { checkValue } from './openbao/required-env.js';
import { secretStore } from './openbao/store.js';
import { studioFolder, type StudioSettings } from './settings.js';

/** The connection check and the Settings routes of the Custom model agent. How a run uses the entry is in custom-model-run.ts. */

// ------------------------------------------------------------------ the connection check

export interface ConnectionCheck {
  /** True when the server answered, accepted the key and (when the model was given) lists it and does not refuse tools. */
  ok: boolean;
  reachable: boolean;
  /** The ids the server lists, when it lists them. */
  models: string[];
  /** Null when no model was given or the server gave no list. */
  modelListed: boolean | null;
  /** `yes`: the server accepted a request with a tool. `no`: it refused one. `unknown`: not found out. */
  tools: 'yes' | 'no' | 'unknown';
  /** Plain words for the person. Never holds the key, the address or the server's own text. */
  message: string;
}

type Fetch = typeof fetch;
export interface CheckDeps { fetchImpl?: Fetch; env?: NodeJS.ProcessEnv; studioDir?: string }

const headersFor = (key: string | undefined, json: boolean): Record<string, string> => ({ Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}), ...(key ? { Authorization: `Bearer ${key}` } : {}) });

async function call(fetchImpl: Fetch, url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; body: string } | 'unreachable'> {
  try {
    const res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: (await res.text()).slice(0, 20_000) };
  } catch {
    return 'unreachable';
  }
}

function listedIds(body: string): string[] | null {
  try {
    const parsed = JSON.parse(body) as { data?: unknown; models?: unknown };
    const rows = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed.models) ? parsed.models : null;
    if (rows === null) return null;
    const ids = rows.map((r) => (typeof r === 'string' ? r : typeof (r as { id?: unknown })?.id === 'string' ? (r as { id: string }).id : typeof (r as { name?: unknown })?.name === 'string' ? (r as { name: string }).name : null)).filter((x): x is string => x !== null);
    return [...new Set(ids)].slice(0, CONFIG.maxModelsListed);
  } catch {
    return null;
  }
}

/**
 * "Check the connection": GET <address>/models with the key, then (when a model is named) one tiny chat request that carries a tool, because the build
 * needs a model that can call tools. Short timeouts. The key is only ever sent to the address the person typed, and nothing returned holds it.
 */
export async function checkConnection(input: { baseUrl: string; modelId?: string; keyEnvName?: string }, deps: CheckDeps = {}): Promise<ConnectionCheck> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const key = input.keyEnvName ? storedKey(input.keyEnvName, deps.studioDir) ?? secretStore().shared().get(input.keyEnvName) : undefined;
  const listed = await call(fetchImpl, `${input.baseUrl}/models`, { method: 'GET', headers: headersFor(key, false) }, CONFIG.listTimeoutMs);
  const fail = (message: string, reachable: boolean): ConnectionCheck => ({ ok: false, reachable, models: [], modelListed: null, tools: 'unknown', message });
  if (listed === 'unreachable') return fail('Studio could not reach your model server. Check the address, that the server is running, that this computer is allowed to connect to it, and, if OpenCode runs inside WSL, that the address also works from inside WSL.', false);
  if (listed.status === 401 || listed.status === 403) {
    return fail(input.keyEnvName ? 'The server answered but did not accept the key. Check that the key you saved here is the one this server expects.' : 'The server answered but wants a key. Fill in the name of the key setting and save the key.', true);
  }
  if (listed.status === 404) return fail('The server answered, but it has no model list at this address. Many servers expect the address to end in /v1. Check it with whoever runs the server.', true);
  if (listed.status < 200 || listed.status >= 300) return fail(`The server answered with an error (code ${listed.status}). Try again, or ask whoever runs it.`, true);
  const models = listedIds(listed.body) ?? [];
  const modelListed = input.modelId ? (models.length > 0 ? models.includes(input.modelId) : null) : null;
  const base = { reachable: true, models, modelListed };
  if (!input.modelId) return { ...base, ok: true, tools: 'unknown', message: `Connected. The server lists ${models.length} model${models.length === 1 ? '' : 's'}. Pick one, then check again to see whether it can use tools.` };
  if (modelListed === false) return { ...base, ok: false, tools: 'unknown', message: 'Connected, but the server does not list that model. Pick one from the list or fix the name.' };

  const probe = CONFIG.toolProbe;
  const body = JSON.stringify({
    model: input.modelId,
    messages: [{ role: 'user', content: probe.prompt }],
    max_tokens: probe.maxTokens,
    stream: false,
    tools: [{ type: 'function', function: { name: probe.toolName, description: probe.toolDescription, parameters: { type: 'object', properties: {} } } }],
  });
  const tried = await call(fetchImpl, `${input.baseUrl}/chat/completions`, { method: 'POST', headers: headersFor(key, true), body }, CONFIG.toolProbeTimeoutMs);
  if (tried !== 'unreachable' && tried.status >= 200 && tried.status < 300) return { ...base, ok: true, tools: 'yes', message: 'Connected. The server accepted a request that uses tools, so this model can do the build work.' };
  if (tried !== 'unreachable' && (tried.status === 400 || tried.status === 422) && /tool|function/i.test(tried.body)) {
    return { ...base, ok: false, tools: 'no', message: 'Connected, but this model cannot use tools, and the build needs a model that can. Choose a model that supports tool use, or ask whoever runs the server to switch tool use on (for vLLM, the server must be started with automatic tool choice enabled).' };
  }
  return { ...base, ok: true, tools: 'unknown', message: 'Connected. Studio could not find out whether this model can use tools (the test request did not finish). The build needs one that can; if the first build step fails, check this with whoever runs the server.' };
}

// ------------------------------------------------------------------ routes

export interface CustomModelRouteDeps {
  readSettings: () => StudioSettings;
  writeSettings: (settings: StudioSettings) => StudioSettings;
  env?: NodeJS.ProcessEnv;
  studioDir?: string;
  fetchImpl?: Fetch;
}

export interface CustomModelView {
  customModel: CustomModel | null;
  /** Where the key comes from now; null when none is set or none is needed. */
  keySource: 'studio' | 'environment' | null;
  keyNeeded: boolean;
}

/** Saved apart from the coding agent form, like the default model providers. Never carries a key value. */
export function registerCustomModelRoutes(api: Router, deps: CustomModelRouteDeps): void {
  const studioDir = deps.studioDir ?? studioFolder();
  const env = deps.env ?? process.env;
  const view = (): CustomModelView => {
    const model = deps.readSettings().customModel ?? null;
    return { customModel: model, keySource: model ? keySource(model, env, studioDir) : null, keyNeeded: Boolean(model?.keyEnvName) };
  };
  const bad = (problem: string): never => { throw new HttpError(problem, 400); };

  api.get('/settings/custom-model', (_req, res) => void res.json(view()));

  api.put('/settings/custom-model', (req, res) => {
    const parsed = parseCustomModel(req.body);
    if (!parsed.ok) return bad(parsed.problem);
    deps.writeSettings({ ...deps.readSettings(), customModel: parsed.value });
    res.json(view());
  });

  api.delete('/settings/custom-model', (_req, res) => {
    const { customModel: _removed, ...rest } = deps.readSettings();
    deps.writeSettings(rest);
    res.json(view());
  });

  // The key is typed here once and kept in the secret store on this computer. It is never returned, logged or put in an error.
  api.put('/settings/custom-model/key', async (req, res) => {
    const name = deps.readSettings().customModel?.keyEnvName;
    if (!name) return bad('Save the details of your model, including the name of the key setting, before saving the key.');
    const value: unknown = (req.body as { value?: unknown } | undefined)?.value;
    const why = checkValue(value, name);
    if (why) return bad(why);
    await secretStore().saveProject(CONFIG.envFolderPseudoProject, { [name]: value as string });
    res.json(view());
  });

  api.delete('/settings/custom-model/key', async (_req, res) => {
    const name = deps.readSettings().customModel?.keyEnvName;
    if (name) {
      await secretStore().saveProject(CONFIG.envFolderPseudoProject, { [name]: null });
    }
    res.json(view());
  });

  api.post('/settings/custom-model/check', async (req, res) => {
    const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const url = cleanBaseUrl(body.baseUrl);
    if (!url.ok) return bad(url.problem);
    const key = cleanKeyName(body.keyEnvName);
    if (!key.ok) return bad(key.problem);
    let modelId: string | undefined;
    if (typeof body.modelId === 'string' && body.modelId.trim() !== '') {
      const model = cleanModelId(body.modelId);
      if (!model.ok) return bad(model.problem);
      modelId = model.value;
    }
    res.json(await checkConnection({ baseUrl: url.value, ...(modelId ? { modelId } : {}), ...(key.value ? { keyEnvName: key.value } : {}) }, { fetchImpl: deps.fetchImpl, env, studioDir }));
  });
}
