import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Router } from 'express';
import type { RequiredEnvHelp, RequiredEnvSource } from '../../../shared/types.js';
import { LAYOUT } from '../config.js';
import { HttpError } from '../errors.js';
import { isSecretName, URL_WITH_LOGIN } from '../lean-env.js';
import { realPathBelow } from '../safe-path.js';
import { isCentralMode, secretStore } from './store.js';
import { studioFolder } from '../studio-folder.js';
import { SLUG_PATTERN } from '../slug.js';

/**
 * The settings a generated project needs from the person (an e-mail password, a database password, an API key): declared by NAME in the project, and kept by
 * VALUE in the secret store on this computer (store.ts) when the person types it in the Studio card.
 *
 *   projects/<slug>/requirements/<slug>-required-env.json   written by the agent: names, plain purposes, never a value
 *   secret store, <mount>/<slug> and <mount>/shared          the person's values for this project and for all projects
 *   <studio folder>/env/<slug>.env                           older typed values: read only by the move command (move.ts), which copies them into the store
 *                                                            (folder, suffix and limits: configuration/required-env.json)
 *   <repo>/.env                                              written by the person, git-ignored; read fresh here
 *
 * A value is never returned, logged or put in an error by this file. Same rules as .claude/skills/orkest-core/scripts/required_env.py.
 * Order of use, for presence and for the agent's environment: the project's saved value, then the value saved for all projects. A name that is not a secret
 * (a host, a user name) then falls back to the repository .env, then Studio's own environment; a secret name never does.
 */
interface RequiredEnvConfig { folderName: string; fileSuffix: string; maxValueLength: number; fileMode: number; folderMode: number }

function loadRequiredEnvConfig(): RequiredEnvConfig {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'configuration', 'required-env.json');
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>; } catch { throw new Error(`Cannot read ${file}. It names where typed settings are kept; restore it from the repository.`); }
  const text = (k: string): string => { const v = raw[k]; if (typeof v !== 'string' || v === '') throw new Error(`${file}: "${k}" must be a non-empty string.`); return v; };
  const mode = (k: string): number => { const v = text(k); if (!/^[0-7]{3}$/.test(v)) throw new Error(`${file}: "${k}" must be three octal digits.`); return parseInt(v, 8); };
  const max = raw.maxValueLength;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) throw new Error(`${file}: "maxValueLength" must be a whole number above 0.`);
  const folderName = text('folderName');
  if (!/^[A-Za-z0-9_-]+$/.test(folderName)) throw new Error(`${file}: "folderName" must be one plain folder name.`);
  const fileSuffix = text('fileSuffix');
  if (!/^\.[A-Za-z0-9]+$/.test(fileSuffix)) throw new Error(`${file}: "fileSuffix" must be a dot and letters, such as .env.`);
  return { folderName, fileSuffix, maxValueLength: max, fileMode: mode('fileModeOctal'), folderMode: mode('folderModeOctal') };
}
export const REQUIRED_ENV_CONFIG = loadRequiredEnvConfig();

interface BuiltInHelp { id: string; match: RegExp; help: RequiredEnvHelp }
interface HelpConfig { limits: { maxSteps: number; maxStepLength: number; maxFormatLength: number }; entries: BuiltInHelp[]; skipFolders: Set<string>; maxScanDepth: number }

/** configuration/env-help.json: the limits on an agent's howToGet and the built-in help for well-known settings. The one place that holds either. */
function loadHelpConfig(): HelpConfig {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', 'configuration', 'env-help.json');
  let raw: { limits?: Record<string, unknown>; entries?: Array<Record<string, unknown>>; exampleFiles?: { skipFolders?: unknown; maxScanDepth?: unknown } };
  try { raw = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { throw new Error(`Cannot read ${file}. It holds the help shown under each setting; restore it from the repository.`); }
  const n = (k: string): number => { const v = raw.limits?.[k]; if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`${file}: limits.${k} must be a whole number above 0.`); return v; };
  const entries = (raw.entries ?? []).map((e): BuiltInHelp => {
    const steps = e.steps;
    if (typeof e.id !== 'string' || typeof e.match !== 'string' || !Array.isArray(steps) || steps.length === 0 || !steps.every((x) => typeof x === 'string')) throw new Error(`${file}: every entry needs an id, a match pattern and steps.`);
    const source = typeof e.source === 'string' ? e.source : null;
    if (source === null && e.unverified !== true) throw new Error(`${file}: entry ${e.id} needs a source or "unverified": true.`);
    return { id: e.id, match: new RegExp(e.match, 'i'), help: { steps: steps as string[], format: typeof e.format === 'string' ? e.format : null, link: source, unverified: e.unverified === true } };
  });
  const skip = raw.exampleFiles?.skipFolders;
  const depth = raw.exampleFiles?.maxScanDepth;
  if (!Array.isArray(skip) || !skip.every((x) => typeof x === 'string') || typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0) throw new Error(`${file}: exampleFiles needs skipFolders and maxScanDepth.`);
  return { limits: { maxSteps: n('maxSteps'), maxStepLength: n('maxStepLength'), maxFormatLength: n('maxFormatLength') }, entries, skipFolders: new Set(skip as string[]), maxScanDepth: depth };
}
export const HELP_CONFIG = loadHelpConfig();

/** The built-in help for a setting NAME, or null. First matching entry wins. */
export function builtInHelp(name: string): RequiredEnvHelp | null {
  return HELP_CONFIG.entries.find((e) => e.match.test(name))?.help ?? null;
}

/** An https address with a host and no user name or password; same rule as .claude/skills/orkest-core/scripts/required_env.py. */
function safeLink(link: unknown): link is string {
  if (typeof link !== 'string' || link !== link.trim() || /[\s\u0000-\u001f]/.test(link)) return false;
  try { const u = new URL(link); return u.protocol === 'https:' && u.hostname !== '' && u.username === '' && u.password === ''; } catch { return false; }
}

/** The agent's howToGet when it is valid, null when absent, and `false` when it is invalid (the whole file is then ignored). */
function readHelp(o: unknown): RequiredEnvHelp | null | false {
  if (o === undefined) return null;
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return false;
  const h = o as Record<string, unknown>;
  if (Object.keys(h).some((k) => k !== 'steps' && k !== 'link' && k !== 'format')) return false;
  const { maxSteps, maxStepLength, maxFormatLength } = HELP_CONFIG.limits;
  if (!Array.isArray(h.steps) || h.steps.length < 1 || h.steps.length > maxSteps) return false;
  if (!h.steps.every((x) => typeof x === 'string' && x.trim() !== '' && x.length <= maxStepLength)) return false;
  if (h.link !== undefined && !safeLink(h.link)) return false;
  if (h.format !== undefined && (typeof h.format !== 'string' || h.format.trim() === '' || h.format.length > maxFormatLength)) return false;
  return { steps: h.steps as string[], format: typeof h.format === 'string' ? h.format : null, link: typeof h.link === 'string' ? h.link : null, unverified: false };
}

export const ENV_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const ALLOWED_KEYS = new Set(['name', 'purpose', 'neededFor', 'optional', 'howToGet']);

export interface RequiredEnvRow { name: string; purpose: string; neededFor: string; optional: boolean; howToGet: RequiredEnvHelp | null }
export interface RequiredEnvStatus extends Omit<RequiredEnvRow, 'howToGet'> { present: boolean; source: RequiredEnvSource | null; help: RequiredEnvHelp | null; /** A value is saved for all projects under this name, and a person has not yet approved it for this project. */ sharedWaiting?: boolean }

export function requiredEnvFile(projectsDir: string, slug: string): string {
  return path.join(projectsDir, slug, LAYOUT.requirements, `${slug}-required-env.json`);
}

/** The declared names, or [] when the file is missing or invalid (a file that holds anything but names is ignored whole). */
export function readRequiredEnv(projectsDir: string, slug: string): RequiredEnvRow[] {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(requiredEnvFile(projectsDir, slug), 'utf-8')); } catch { return []; }
  const list = (parsed as { variables?: unknown } | null)?.variables;
  if (!Array.isArray(list)) return [];
  const rows: RequiredEnvRow[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return [];
    const o = item as Record<string, unknown>;
    if (Object.keys(o).some((k) => !ALLOWED_KEYS.has(k))) return [];
    if (typeof o.name !== 'string' || !ENV_NAME.test(o.name) || seen.has(o.name)) return [];
    if (typeof o.purpose !== 'string' || o.purpose.trim() === '') return [];
    if (o.neededFor !== undefined && typeof o.neededFor !== 'string') return [];
    if (o.optional !== undefined && typeof o.optional !== 'boolean') return [];
    const help = readHelp(o.howToGet);
    if (help === false) return [];
    seen.add(o.name);
    rows.push({ name: o.name, purpose: o.purpose.trim().slice(0, 300), neededFor: typeof o.neededFor === 'string' ? o.neededFor.trim().slice(0, 200) : '', optional: o.optional === true, howToGet: help });
  }
  return rows;
}

/** The KEY=value lines of the repo's .env, read fresh from disk. Internal: callers must only use the values to fill the agent's environment. */
export function readEnvFile(repoRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  let text = '';
  try { text = fs.readFileSync(path.join(repoRoot, '.env'), 'utf-8'); } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v) && v.length >= 2) v = v.slice(1, -1);
    out.set(m[1], v);
  }
  return out;
}

export const EXAMPLE_FILE_NAME = '.env.example';

/** Whether the generated project already holds a .env.example (searched as far down as .claude/skills/orkest-core/scripts/required_env.py looks). Reads names only, never the file. */
export function exampleFileFound(projectsDir: string, slug: string): boolean {
  const walk = (dir: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    if (entries.some((e) => e.isFile() && e.name === EXAMPLE_FILE_NAME)) return true;
    if (depth >= HELP_CONFIG.maxScanDepth) return false;
    return entries.some((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.') && !HELP_CONFIG.skipFolders.has(e.name) && walk(path.join(dir, e.name), depth + 1));
  };
  return walk(path.join(projectsDir, slug), 0);
}

/** The folder that holds the per-project files. */
export function projectEnvFolder(studioDir: string): string {
  return path.join(studioDir, REQUIRED_ENV_CONFIG.folderName);
}

/** The per-project file. A slug that is not a plain project slug is refused, so no path can leave the folder. */
export function projectEnvFile(studioDir: string, slug: string): string {
  if (!SLUG_PATTERN.test(slug) || slug.length > 48) throw new HttpError('There is no such project.', 404);
  return path.join(projectEnvFolder(studioDir), `${slug}${REQUIRED_ENV_CONFIG.fileSuffix}`);
}

// One line per name: NAME="value", with a backslash before every backslash and double quote. A line break cannot occur (checkValue refuses it), so a value can
// never start another line or another variable, and the same pattern that writes a line reads it back.
const STORED_LINE = /^([A-Z][A-Z0-9_]{2,63})="((?:[^"\\]|\\.)*)"$/;
const quote = (v: string): string => `"${v.replace(/[\\"]/g, '\\$&')}"`;
const unquote = (v: string): string => v.replace(/\\(.)/g, '$1');

/** A plain address: name@domain.tld, no spaces or display name, no doubled or edge dots in the name, a top-level domain of letters (gmail.com, company.co.in). */
const EMAIL_ADDRESS = /^[A-Za-z0-9_%+'-]+(?:\.[A-Za-z0-9_%+'-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;
export const isEmailAddress = (v: string): boolean => v.length <= 254 && v.indexOf('@') > 0 && v.indexOf('@') <= 64 && EMAIL_ADDRESS.test(v);
/** Names that hold an e-mail address (CHECKER_GROUP_EMAIL, MAIL_FROM, MAIL_USERNAME, SENDER_ADDRESS...): such a value must be a valid address, or the mail step it feeds fails. */
export const holdsEmailAddress = (name: string): boolean => /(^|_)(EMAIL|E_MAIL|MAIL_FROM|MAIL_TO|MAIL_USERNAME|MAIL_USER|SENDER_ADDRESS)$/.test(name);

/** Why a value cannot be stored, in plain words; null when it can. Never repeats the value. */
export function checkValue(value: unknown, name?: string): string | null {
  if (typeof value !== 'string' || value === '') return 'Type a value first, or use Remove to clear this setting.';
  if (/[\r\n\0]/.test(value)) return 'A value must be on one line and cannot contain line breaks.';
  if (value.length > REQUIRED_ENV_CONFIG.maxValueLength) return `That value is too long. Keep it under ${REQUIRED_ENV_CONFIG.maxValueLength} characters.`;
  if (name !== undefined && holdsEmailAddress(name) && !isEmailAddress(value.trim())) return 'This setting must be a valid e-mail address, for example name@gmail.com.';
  return null;
}

/** The values typed for one project, read with the same pattern that wrote them. Internal: only to fill the agent's environment. */
export function readProjectEnv(studioDir: string, slug: string): Map<string, string> {
  const out = new Map<string, string>();
  let text = '';
  try { text = fs.readFileSync(projectEnvFile(studioDir, slug), 'utf-8'); } catch { return out; }
  // A file saved by another program (an editor or a script on Windows) may start with a byte order mark and end its lines with CR LF; either made
  // every line unreadable, so every value looked missing and the next Save wrote the file again with only that one value.
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = STORED_LINE.exec(line);
    if (m) out.set(m[1], unquote(m[2]));
  }
  return out;
}

/** Atomic: a temporary file in the same folder, then a rename. Private to the user where the operating system supports it. */
function writeProjectEnv(studioDir: string, slug: string, values: Map<string, string>): void {
  const file = projectEnvFile(studioDir, slug);
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const body = [...values].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${k}=${quote(v)}`).join('\n');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: REQUIRED_ENV_CONFIG.folderMode });
    fs.writeFileSync(temporary, body === '' ? '' : `${body}\n`, { encoding: 'utf-8', mode: REQUIRED_ENV_CONFIG.fileMode, flag: 'wx' });
    fs.renameSync(temporary, file);
    // Windows ignores the mode: the file keeps the permissions of the user's profile folder.
    try { fs.chmodSync(file, REQUIRED_ENV_CONFIG.fileMode); } catch { /* not supported here */ }
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* nothing left to clean */ }
    throw new HttpError('Studio could not save that on this computer. Check that its settings folder can be written to, then try again.', 500);
  }
}

/** Takes one name out of the older project file (the move command only). */
export function removeProjectValue(studioDir: string, slug: string, name: string): void {
  const values = readProjectEnv(studioDir, slug);
  if (!values.delete(name)) return;
  writeProjectEnv(studioDir, slug, values);
}

// Audit STUDIO-14: the agent writes the list of names a project asks for, so a name it declares must not by itself pull a value saved for ALL projects into its
// environment. A value saved for all projects is used for a project only for the names a person approved for that project. The approvals are a file in Studio's
// own folder (the agent may not read or write it: see guard-settings.json), written only by the two routes below.
const SHARED_SUFFIX = '.shared-names.json';

/** The file of the names a person approved to use the all-projects value for this project. A slug that is not a plain project slug is refused. */
export function sharedApprovalFile(studioDir: string, slug: string): string {
  if (!SLUG_PATTERN.test(slug) || slug.length > 48) throw new HttpError('There is no such project.', 404);
  return path.join(projectEnvFolder(studioDir), `${slug}${SHARED_SUFFIX}`);
}

/** The approved names; empty when there is no file or it is not what Studio wrote (nothing is then approved). */
export function readSharedApproved(studioDir: string, slug: string): Set<string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(sharedApprovalFile(studioDir, slug), 'utf-8')) as { names?: unknown };
    return new Set(Array.isArray(parsed.names) ? parsed.names.filter((n): n is string => typeof n === 'string' && ENV_NAME.test(n)) : []);
  } catch {
    return new Set();
  }
}

/** Approves or withdraws one name. Atomic and private to the user, like the per-project value file. */
export function setSharedApproved(studioDir: string, slug: string, name: string, approved: boolean): void {
  const names = readSharedApproved(studioDir, slug);
  if (approved) names.add(name); else names.delete(name);
  const file = sharedApprovalFile(studioDir, slug);
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: REQUIRED_ENV_CONFIG.folderMode });
    fs.writeFileSync(temporary, JSON.stringify({ names: [...names].sort() }, null, 2) + '\n', { encoding: 'utf-8', mode: REQUIRED_ENV_CONFIG.fileMode, flag: 'wx' });
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, REQUIRED_ENV_CONFIG.fileMode); } catch { /* not supported here */ }
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* nothing left to clean */ }
    throw new HttpError('Studio could not save that on this computer. Check that its settings folder can be written to, then try again.', 500);
  }
}

type Sources = [ReadonlyMap<string, string>, RequiredEnvSource][];

/** Where a project's values are looked for, first place first. The all-projects values are only those a person approved for this project. */
function sourcesFor(repoRoot: string, studioDir: string, slug: string): Sources {
  const store = secretStore();
  const approved = readSharedApproved(studioDir, slug);
  const shared = new Map([...store.shared()].filter(([name]) => approved.has(name)));
  return [[store.project(slug), 'this project'], [shared, 'all projects'], [readEnvFile(repoRoot), 'Orkest .env']];
}

/**
 * The value of one declared name and where it comes from: the first of `sources` that holds it. A secret name (isSecretName) is looked for in the secret store
 * ONLY: never in the repository .env or in Studio's own environment. Any other name falls back to both, as before. Internal.
 */
function resolveValue(name: string, sources: Sources, env: NodeJS.ProcessEnv): { value: string; source: RequiredEnvSource } | null {
  const secret = isSecretName(name);
  // With the shared vault a credential comes from the vault only: not a secret-named variable from this computer, and not any value from this computer that
  // carries a login (a web or database address with a user name and password in it), whatever the variable is called.
  const central = isCentralMode();
  const fromComputer = (value: string): boolean => !(central && URL_WITH_LOGIN.test(value));
  for (const [values, source] of sources) {
    if (secret && source === 'Orkest .env') continue;
    const value = values.get(name) ?? '';
    if (value !== '' && (source !== 'Orkest .env' || fromComputer(value))) return { value, source };
  }
  if (secret) return null;
  const fromEnv = env[name] ?? '';
  if (fromEnv !== '' && fromComputer(fromEnv)) return { value: fromEnv, source: 'computer environment' };
  return null;
}

/** Each declared name with whether it has a non-empty value and where from. Never carries a value. */
export function requiredEnvStatus(projectsDir: string, repoRoot: string, slug: string, env: NodeJS.ProcessEnv, studioDir: string = studioFolder()): RequiredEnvStatus[] {
  const rows = readRequiredEnv(projectsDir, slug);
  if (rows.length === 0) return [];
  const sources = sourcesFor(repoRoot, studioDir, slug);
  return rows.map((r) => {
    const hit = resolveValue(r.name, sources, env);
    const { howToGet, ...rest } = r;
    // A value is saved for all projects under this name but nobody approved it for this project: the person is offered to use it.
    const sharedWaiting = hit === null && (secretStore().shared().get(r.name) ?? '') !== '' && isInjectableSecretName(r.name);
    return { ...rest, present: hit !== null, source: hit?.source ?? null, help: howToGet ?? builtInHelp(r.name), ...(sharedWaiting ? { sharedWaiting: true } : {}) };
  });
}

/** For the agent's environment: ONLY the project's declared names are set here, from the first place that holds each (see sourcesFor), else as they already are. */
export function withDeclaredEnv(env: NodeJS.ProcessEnv, projectsDir: string, repoRoot: string, slug: string, studioDir: string = studioFolder()): NodeJS.ProcessEnv {
  const rows = readRequiredEnv(projectsDir, slug);
  if (rows.length === 0) return env;
  const sources = sourcesFor(repoRoot, studioDir, slug);
  const next = { ...env };
  for (const r of rows) {
    const hit = resolveValue(r.name, sources, env);
    if (hit) next[r.name] = hit.value;
    else if (isSecretName(r.name)) delete next[r.name];
  }
  return next;
}

/** `{{secrets.NAME}}`, as a connector's field names a secret in a model. */
const SECRET_REFERENCE = /\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g;
/** Camunda 8 Run's connector runtime reads a secret only from an environment variable with this prefix: `{{secrets.NAME}}` is SECRET_NAME (.claude/docs/env-c8run.md). */
const SECRET_ENV_PREFIX = 'SECRET_';

/** The secret names the .bpmn files below a folder use. Links are not followed; comments do not count. */
function referencedSecrets(folder: string, into: Set<string> = new Set()): Set<string> {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return into; }
  for (const entry of entries) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) referencedSecrets(file, into);
    else if (entry.isFile() && entry.name.endsWith('.bpmn')) {
      try {
        for (const m of fs.readFileSync(file, 'utf-8').replace(/<!--[\s\S]*?-->/g, '').matchAll(SECRET_REFERENCE)) into.add(m[1]);
      } catch { /* a model that cannot be read names nothing */ }
    }
  }
  return into;
}

/**
 * Names that are platform secrets and never go into a project's run, whatever the project declares: the desktop skills key, the approval-signing key,
 * the vault and desktop tokens, the hub and identity-provider client secrets. Matched on the name with any case and with - or . read as _.
 */
const NEVER_INJECTED = /(^|_)(DESKTOP_SKILLS|SKILLS_KEY|SKILLS|APPROVAL|APPROVALS|BAO|VAULT|OPENBAO|DESKTOP_TOKEN|ORKEST_HUB|HUB_CLIENT|KEYCLOAK|OIDC)(_|$)/;
export function isInjectableSecretName(name: string): boolean {
  return !NEVER_INJECTED.test(name.toUpperCase().replace(/[-.]/g, '_'));
}

/** The declared names a project's models use as `{{secrets.NAME}}`. [] for a name that is not a project slug, or models outside the projects folder. */
export function connectorSecretNames(projectsDir: string, slug: string): string[] {
  if (!SLUG_PATTERN.test(slug)) return [];
  let models: string;
  try { models = realPathBelow(projectsDir, path.join(projectsDir, slug, LAYOUT.resources)); } catch { return []; }
  const used = referencedSecrets(models);
  return used.size === 0 ? [] : readRequiredEnv(projectsDir, slug).map((r) => r.name).filter((name) => used.has(name));
}

/**
 * For a Camunda 8 Run that Studio itself starts or restarts for a project: SECRET_<NAME> for each name the project's models use as `{{secrets.NAME}}`
 * AND the project declared, with the value from the same places as the agent's environment. Nothing for a name that is not a project slug, or for models
 * outside the projects folder. The result goes only into the environment of the program being started, never into an answer, a log, an event or a file.
 */
export function connectorSecrets(projectsDir: string, repoRoot: string, slug: string, env: NodeJS.ProcessEnv, studioDir: string = studioFolder()): Record<string, string> {
  const out: Record<string, string> = {};
  // A value with a null byte cannot be an environment variable, and the system's refusal would quote it.
  const give = (name: string, value: string): void => { if (!value.includes('\0')) out[name] = value; };
  // PT-06: nothing is injected just because it is saved for all projects: only the names this project declares AND its models use (below).
  const names = connectorSecretNames(projectsDir, slug).filter(isInjectableSecretName);
  if (names.length === 0) return out;
  const sources = sourcesFor(repoRoot, studioDir, slug);
  for (const name of names) {
    const hit = resolveValue(name, sources, env);
    if (hit) give(`${SECRET_ENV_PREFIX}${name}`, hit.value);
  }
  return out;
}

const GENERIC = /(password|passwd|app password|secret|api[_ -]?key|token)\s*[:=]\s*\S{6,}/i;
const GMAIL_APP_PASSWORD = /\b[a-z]{4}([ -]?)[a-z]{4}\1[a-z]{4}\1[a-z]{4}\b/;

/** True when a chat message looks like a pasted credential. Conservative: ordinary talk about passwords is allowed. */
export function looksLikeSecret(text: string, declaredNames: string[] = []): boolean {
  if (GENERIC.test(text)) return true;
  // Four groups of four lowercase letters (a Gmail app password). Four short words in a sentence are not one, so it must be the whole message
  // (written as 16 letters or with hyphens), or sit in a message that talks about a password or Gmail.
  const g = GMAIL_APP_PASSWORD.exec(text);
  if (g && ((text.trim() === g[0] && g[1] !== ' ') || (g[1] !== '' && /password|passcode|gmail/i.test(text)))) return true;
  const names = new Set(declaredNames);
  return text.split(/\r?\n/).some((line) => {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(\S.*)$/.exec(line);
    return m !== null && names.has(m[1]);
  });
}

export const SECRET_IN_CHAT_NOTICE = 'That looks like a password or key, so Studio did not send it. Type it under Environment variables (Settings in the top bar, or the Environment variables button of this project) instead, then tell me when it is saved.';

export interface RequiredEnvRouteDeps {
  projectsDir: string;
  repoRoot: string;
  exists: (slug: string) => boolean;
  env?: NodeJS.ProcessEnv;
  /** Studio's own folder (the one settings.json is in); the older per-project files live in a folder inside it. */
  studioDir?: string;
}

/**
 * GET /projects/:slug/required-env: the declared names with `present` and `source`. PUT and DELETE /projects/:slug/required-env/:name save a value in the
 * secret store, or remove it, for a DECLARED name only. When the store cannot be used the change is refused with the next step; a value is never written to a
 * file instead. Nothing here returns, logs or puts a value in an error; every answer is the same safe view.
 */
export function registerRequiredEnvRoute(api: Router, deps: RequiredEnvRouteDeps): void {
  const studioDir = deps.studioDir ?? studioFolder();
  const view = (slug: string) => ({
    variables: requiredEnvStatus(deps.projectsDir, deps.repoRoot, slug, deps.env ?? process.env, studioDir),
    maxLength: REQUIRED_ENV_CONFIG.maxValueLength,
    storedIn: secretStore().where(slug),
    store: secretStore().view(),
    exampleFound: exampleFileFound(deps.projectsDir, slug),
    connectorNames: connectorSecretNames(deps.projectsDir, slug),
  });
  const known = (slug: string): void => { if (!SLUG_PATTERN.test(slug) || !deps.exists(slug)) throw new HttpError('There is no such project.', 404); };
  const declared = (slug: string, name: string): void => {
    if (!readRequiredEnv(deps.projectsDir, slug).some((r) => r.name === name)) throw new HttpError('This project did not ask for that setting.', 400);
  };

  api.get('/projects/:slug/required-env', async (req, res) => {
    const slug = String(req.params.slug);
    known(slug);
    await secretStore().refresh(slug, true);
    res.json(view(slug));
  });

  api.put('/projects/:slug/required-env/:name', async (req, res) => {
    const slug = String(req.params.slug);
    const name = String(req.params.name);
    known(slug);
    declared(slug, name);
    if (!req.is('application/json')) throw new HttpError('Send the value as JSON.', 415);
    const value: unknown = (req.body as { value?: unknown } | undefined)?.value;
    const why = checkValue(value, name);
    if (why) throw new HttpError(why, 400);
    await secretStore().saveProject(slug, { [name]: value as string });
    res.json(view(slug));
  });

  api.delete('/projects/:slug/required-env/:name', async (req, res) => {
    const slug = String(req.params.slug);
    const name = String(req.params.name);
    known(slug);
    declared(slug, name);
    await secretStore().saveProject(slug, { [name]: null });
    res.json(view(slug));
  });

  // STUDIO-14: a person lets this project use the value saved for all projects under a declared name, or takes that back. Nothing else reaches the agent from there.
  api.post('/projects/:slug/required-env/:name/use-shared', async (req, res) => {
    const slug = String(req.params.slug);
    const name = String(req.params.name);
    known(slug);
    declared(slug, name);
    if (!isInjectableSecretName(name)) throw new HttpError('That setting belongs to Orkest-AI itself and is never given to a project.', 400);
    await secretStore().refresh(slug, true);
    if ((secretStore().shared().get(name) ?? '') === '') throw new HttpError('No value is saved for all projects under that name.', 409);
    setSharedApproved(studioDir, slug, name, true);
    res.json(view(slug));
  });

  api.delete('/projects/:slug/required-env/:name/use-shared', async (req, res) => {
    const slug = String(req.params.slug);
    const name = String(req.params.name);
    known(slug);
    declared(slug, name);
    setSharedApproved(studioDir, slug, name, false);
    res.json(view(slug));
  });
}
