import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The settings of the shared (central) OpenBao: the `mode` and `central` keys of configuration/openbao.json, over which the git-ignored
 * configuration/openbao.local.json is merged key by key. The tracked file holds only neutral placeholders (a value in angle brackets) that validation
 * refuses while the mode is "central"; the real address, certificate file and names go in the local file. Nothing here is read from the environment.
 */

export type LogicalRole = 'admin' | 'developer';
export const LOGICAL_ROLES: readonly LogicalRole[] = ['admin', 'developer'];

export interface CentralConfig {
  /** The origin (https, host and port) of the shared vault: the only place a request may go. */
  address: string;
  /** The certificate authority file, as a full path. It is the only authority trusted. */
  caFile: string;
  jwtMount: string;
  transitMount: string;
  approvalKey: string;
  /** The vault role each logical role signs in as. */
  roles: Record<LogicalRole, string>;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  maxRequestBytes: number;
  renewBeforeSeconds: number;
  maxCachedLogins: number;
  casAttempts: number;
  /** From the top level of configuration/openbao.json, shared with the local store. */
  mount: string;
  sharedName: string;
  cacheMs: number;
  refreshMs: number;
  renewEveryMs: number;
  maxCachedNames: number;
}

export type VaultSettings = { mode: 'local' } | { mode: 'central'; central: CentralConfig };

/** A configuration problem, in words for the person who sets the vault up. It never holds a secret. */
export class CentralConfigError extends Error {}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TEXT_KEYS = ['address', 'caFile', 'jwtMount', 'transitMount', 'approvalKey'] as const;
const NUMBER_KEYS = ['requestTimeoutMs', 'maxResponseBytes', 'maxRequestBytes', 'renewBeforeSeconds', 'maxCachedLogins', 'casAttempts'] as const;
const CENTRAL_KEYS = new Set<string>(['_comment', ...TEXT_KEYS, ...NUMBER_KEYS, 'roles']);
const LOCAL_TOP_KEYS = new Set(['mode', 'central']);
/** A name that is put in an address: letters, digits, dashes, underscores. Nothing that could reach another path. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const isPlaceholder = (value: string): boolean => /^<.*>$/s.test(value.trim());

const CONFIG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'configuration');

export interface LoadOptions {
  /** The folder with openbao.json and openbao.local.json. A test supplies its own. */
  configDir?: string;
}

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

function assertClean(value: unknown, file: string): void {
  if (Array.isArray(value)) value.forEach((v) => assertClean(v, file));
  else if (isObject(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new CentralConfigError(`${file} holds a key that is not allowed.`);
      assertClean(value[key], file);
    }
  }
}

/** The file's JSON object. A file that is not there is null; a file that is there but cannot be read or understood is an error, never "no file". */
function readObject(file: string, required: boolean): Obj | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new CentralConfigError(`Cannot read ${file}. ${required ? 'It says where the secret store is; restore it from the repository.' : 'Fix its permissions or remove it; Studio does not go on with placeholders.'}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new CentralConfigError(`${file} is not valid JSON.`); }
  if (!isObject(parsed)) throw new CentralConfigError(`${file} must hold one JSON object.`);
  assertClean(parsed, file);
  return parsed;
}

/** The known keys of the `central` section of one file; an unknown key is refused. */
function centralOf(file: string, raw: unknown): Obj {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new CentralConfigError(`${file}: "central" must be an object.`);
  for (const key of Object.keys(raw)) if (!CENTRAL_KEYS.has(key)) throw new CentralConfigError(`${file}: "central.${key.slice(0, 48)}" is not a setting of the shared vault.`);
  const roles = raw.roles;
  if (roles !== undefined) {
    if (!isObject(roles)) throw new CentralConfigError(`${file}: "central.roles" must be an object.`);
    for (const key of Object.keys(roles)) if (!(LOGICAL_ROLES as readonly string[]).includes(key)) throw new CentralConfigError(`${file}: "central.roles.${key.slice(0, 48)}" is not a role Studio knows.`);
  }
  return raw;
}

function checkAddress(address: string): string {
  let url: URL;
  try { url = new URL(address); } catch { throw new CentralConfigError('The shared vault address is not a web address. Set "central.address" in configuration/openbao.local.json.'); }
  if (url.protocol !== 'https:') throw new CentralConfigError('The shared vault address must start with https://. A plain http address is refused.');
  if (url.username !== '' || url.password !== '') throw new CentralConfigError('The shared vault address must not hold a user name or password.');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') throw new CentralConfigError('The shared vault address is only the host and port, nothing after it.');
  if (url.hostname === '') throw new CentralConfigError('The shared vault address has no host.');
  return url.origin;
}

/** Merges the local file over the tracked one key by key and checks the result. Pure: both files are already read. */
export function mergeVaultSettings(base: Obj, local: Obj | null, configDir: string = CONFIG_DIR, files = { base: 'configuration/openbao.json', local: 'configuration/openbao.local.json' }): VaultSettings {
  if (local) for (const key of Object.keys(local)) if (!LOCAL_TOP_KEYS.has(key)) throw new CentralConfigError(`${files.local}: "${key.slice(0, 48)}" cannot be set here. Only "mode" and "central" can.`);
  const baseCentral = centralOf(files.base, base.central);
  const localCentral = centralOf(files.local, local?.central);
  const mode = local && 'mode' in local ? local.mode : base.mode;
  if (mode !== 'local' && mode !== 'central') throw new CentralConfigError('"mode" in configuration/openbao.json must be "local" or "central".');
  if (mode === 'local') return { mode };

  const pick = (key: string): unknown => (key in localCentral ? localCentral[key] : baseCentral[key]);
  const text = (key: (typeof TEXT_KEYS)[number], pattern?: RegExp): string => {
    const value = pick(key);
    if (typeof value !== 'string' || value.trim() === '') throw new CentralConfigError(`"central.${key}" is missing. Set it in configuration/openbao.local.json.`);
    if (isPlaceholder(value)) throw new CentralConfigError(`"central.${key}" is still a placeholder. Set the real value in configuration/openbao.local.json.`);
    if (pattern && !pattern.test(value)) throw new CentralConfigError(`"central.${key}" is not usable: letters, digits, dashes and underscores only.`);
    return value.trim();
  };
  const count = (key: (typeof NUMBER_KEYS)[number]): number => {
    const value = pick(key);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new CentralConfigError(`"central.${key}" must be a whole number above 0.`);
    return value;
  };
  const roles = (name: LogicalRole): string => {
    const value = (key: string): unknown => { const r = (key === 'local' ? localCentral : baseCentral).roles; return isObject(r) && name in r ? r[name] : undefined; };
    const chosen = value('local') ?? value('base');
    if (typeof chosen !== 'string' || chosen.trim() === '' || isPlaceholder(chosen)) throw new CentralConfigError(`"central.roles.${name}" is not set. Set the vault role name in configuration/openbao.local.json.`);
    if (!NAME.test(chosen)) throw new CentralConfigError(`"central.roles.${name}" is not usable: letters, digits, dashes and underscores only.`);
    return chosen;
  };
  const topText = (key: string, pattern: RegExp): string => { const v = base[key]; if (typeof v !== 'string' || !pattern.test(v)) throw new CentralConfigError(`configuration/openbao.json: "${key}" is missing or not usable.`); return v; };
  const topCount = (key: string): number => { const v = base[key]; if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new CentralConfigError(`configuration/openbao.json: "${key}" must be a whole number above 0.`); return v; };

  const caFile = text('caFile');
  return {
    mode,
    central: {
      address: checkAddress(text('address')),
      caFile: path.isAbsolute(caFile) ? path.normalize(caFile) : path.resolve(configDir, '..', caFile),
      jwtMount: text('jwtMount', NAME),
      transitMount: text('transitMount', NAME),
      approvalKey: text('approvalKey', NAME),
      roles: { admin: roles('admin'), developer: roles('developer') },
      requestTimeoutMs: count('requestTimeoutMs'),
      maxResponseBytes: count('maxResponseBytes'),
      maxRequestBytes: count('maxRequestBytes'),
      renewBeforeSeconds: count('renewBeforeSeconds'),
      maxCachedLogins: count('maxCachedLogins'),
      casAttempts: count('casAttempts'),
      mount: topText('mount', NAME),
      sharedName: topText('sharedName', /^[a-z0-9][a-z0-9-]*$/),
      cacheMs: topCount('cacheMs'),
      refreshMs: topCount('refreshMs'),
      renewEveryMs: topCount('renewEveryMs'),
      maxCachedNames: topCount('maxCachedNames'),
    },
  };
}

/** Reads configuration/openbao.json and (when there) openbao.local.json, merges and checks them. An unreadable local file is an error, not "use the placeholders". */
export function loadVaultSettings(options: LoadOptions = {}): VaultSettings {
  const dir = options.configDir ?? CONFIG_DIR;
  const base = readObject(path.join(dir, 'openbao.json'), true) as Obj;
  const local = readObject(path.join(dir, 'openbao.local.json'), false);
  return mergeVaultSettings(base, local, dir);
}
