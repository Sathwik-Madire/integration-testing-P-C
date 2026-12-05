import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What a person types about their own model server (the "Custom model" coding agent), and the rules for it. Pure: no network, no settings file, so
 * settings.ts and the adapter can both use it. The fixed names (provider id, package, timeouts) are read from configuration/custom-model.json.
 */
export interface CustomModel {
  /** The server's OpenAI-compatible address, usually ending in /v1. No user name, password, query or fragment. */
  baseUrl: string;
  /** The model's id exactly as the server lists it. */
  modelId: string;
  /** The NAME of the environment variable that holds the key (never the key). Absent for a server that needs none. */
  keyEnvName?: string;
}

export interface CustomModelConfig {
  agentId: string;
  agentLabel: string;
  providerId: string;
  npmPackage: string;
  envFolderPseudoProject: string;
  listTimeoutMs: number;
  toolProbeTimeoutMs: number;
  maxModelsListed: number;
  toolProbe: { prompt: string; toolName: string; toolDescription: string; maxTokens: number };
}

function loadConfig(): CustomModelConfig {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'configuration', 'custom-model.json');
  let raw: Record<string, any>;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, any>; } catch { throw new Error(`Cannot read ${file}. It names how the custom model is connected; restore it from the repository.`); }
  const text = (o: Record<string, any>, k: string): string => { const v = o[k]; if (typeof v !== 'string' || v === '') throw new Error(`${file}: "${k}" must be a non-empty string.`); return v; };
  const whole = (o: Record<string, any>, k: string): number => { const v = o[k]; if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`${file}: "${k}" must be a whole number above 0.`); return v; };
  const probe = (raw.toolProbe ?? {}) as Record<string, any>;
  return {
    agentId: text(raw, 'agentId'), agentLabel: text(raw, 'agentLabel'), providerId: text(raw, 'providerId'), npmPackage: text(raw, 'npmPackage'),
    envFolderPseudoProject: text(raw, 'envFolderPseudoProject'), listTimeoutMs: whole(raw, 'listTimeoutMs'), toolProbeTimeoutMs: whole(raw, 'toolProbeTimeoutMs'), maxModelsListed: whole(raw, 'maxModelsListed'),
    toolProbe: { prompt: text(probe, 'prompt'), toolName: text(probe, 'toolName'), toolDescription: text(probe, 'toolDescription'), maxTokens: whole(probe, 'maxTokens') },
  };
}

export const CUSTOM_MODEL_CONFIG: CustomModelConfig = loadConfig();

/** The name of a variable that holds a key: capital letters, digits and underscores, and it must look like a secret (so it can never be PATH or another system variable). */
export const KEY_ENV_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const LOOKS_SECRET = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/;
/** The model id as a server lists it: letters, digits and . _ : / @ + - only. */
export const CUSTOM_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;

export type Checked<T> = { ok: true; value: T } | { ok: false; problem: string };

/** The server address: http or https, a host, no user name or password in it, no query or fragment. A trailing slash is removed. Error texts never repeat what was typed. */
export function cleanBaseUrl(raw: unknown): Checked<string> {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, problem: 'Write the address of your model server, for example the one your team gave you.' };
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return { ok: false, problem: 'That is not a web address. Start it with http:// or https://.' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, problem: 'The address must start with http:// or https://.' };
  if (url.username !== '' || url.password !== '') return { ok: false, problem: 'Do not put a user name or password in the address. The key is kept separately, below.' };
  if (url.search !== '' || url.hash !== '') return { ok: false, problem: 'Leave out everything after a ? or a # in the address.' };
  // The stored key travels to this address: plain http only to this computer, and never to a link-local address (cloud metadata services live there).
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  if (url.protocol === 'http:' && !loopback) return { ok: false, problem: 'Use https:// for a model server on another computer. Plain http is allowed only for one on this computer.' };
  // The address parser writes ::ffff:169.254.169.254 as ::ffff:a9fe:a9fe, so the mapped form is refused too, as are the "this host" addresses.
  if (/^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || /^::ffff:a9fe:/.test(host) || host === '0.0.0.0' || host === '::') return { ok: false, problem: 'That address is not one a model server is reached at.' };
  if (url.href.length > 300) return { ok: false, problem: 'That address is too long.' };
  return { ok: true, value: url.href.replace(/\/+$/, '') };
}

export function cleanModelId(raw: unknown): Checked<string> {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (id === '') return { ok: false, problem: 'Write the model name exactly as your server lists it, or pick it from the list.' };
  if (!CUSTOM_MODEL_ID.test(id)) return { ok: false, problem: 'The model name may only hold letters, numbers and . _ : / @ + - (up to 120 characters).' };
  return { ok: true, value: id };
}

/** The key's variable NAME; null when left empty (a server without a key). */
export function cleanKeyName(raw: unknown): Checked<string | null> {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return { ok: true, value: null };
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!KEY_ENV_NAME.test(name)) return { ok: false, problem: 'Write only the NAME of the variable that holds the key, in capital letters, digits and underscores (for example MY_MODEL_API_KEY). Never type the key itself here.' };
  if (!LOOKS_SECRET.test(name)) return { ok: false, problem: 'The name of a key variable must contain KEY, TOKEN, SECRET, PASSWORD or CREDENTIAL, so a system setting can never be picked by mistake.' };
  return { ok: true, value: name };
}

/** All three fields, strictly: used when a person saves. */
export function parseCustomModel(raw: unknown): Checked<CustomModel> {
  const body = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const url = cleanBaseUrl(body.baseUrl);
  if (!url.ok) return url;
  const model = cleanModelId(body.modelId);
  if (!model.ok) return model;
  const key = cleanKeyName(body.keyEnvName);
  if (!key.ok) return key;
  return { ok: true, value: { baseUrl: url.value, modelId: model.value, ...(key.value !== null ? { keyEnvName: key.value } : {}) } };
}

/** Lenient: for reading the settings file. Anything invalid gives null, so a bad file never reaches a run. */
export function normalizeCustomModel(raw: unknown): CustomModel | null {
  const checked = parseCustomModel(raw);
  return checked.ok ? checked.value : null;
}
