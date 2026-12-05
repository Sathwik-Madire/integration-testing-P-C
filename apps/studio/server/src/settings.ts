import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgenticProvider } from '../../shared/types.js';
import { agentIds } from './agents/index.js';
import { lenientProviders } from './agentic.js';
import { normalizeCustomModel, type CustomModel } from './custom-model-shape.js';
import { SETTINGS_ENGINES, versionsFor } from './engines.js';
import { settingsFile, studioFolder } from './studio-folder.js';

/** What a person chooses in Settings. Never an API key: each coding agent keeps its own sign-in. */
export interface StudioSettings {
  agentId: string | null;
  /** The agent's executable. Inside WSL this is a Linux path. */
  executablePath: string | null;
  /** Set when the agent runs inside WSL; the run is started through wsl.exe. */
  wsl: { distro: string } | null;
  /** The Camunda version new projects start with; null means the version table's default. */
  camundaVersion: string | null;
  /** The Camunda 7 version new Camunda 7 projects start with (7.24.0); absent means the version table's default. */
  camunda7Version?: string | null;
  /** The model the agent should use; empty means the agent CLI's own default. */
  model?: string | null;
  /** How hard the model should think: `low`, `medium` or `high`. Empty means the agent CLI's own default. Only meaningful for a CLI that has such a setting. */
  effort?: string | null;
  /** The version the program reported when it was last tested in Settings; used to warn when it is older than Studio was checked with. */
  cliVersion?: string | null;
  /** The model providers a new agentic workflow starts with, in order (names only, at most 4). Never a key. Absent when none were chosen. */
  modelProviders?: AgenticProvider[];
  /** The person's own OpenAI-compatible model server for the Custom model agent: address, model id and the NAME of the key variable (never the key). One entry, saved for Studio, not per project. */
  customModel?: CustomModel;
  /** For local development only: lets a coding agent start outside the protected environment. Absent or false means Studio refuses such a run (signed approvals are verified only inside the protected environment). */
  allowUnprotectedRuns?: boolean;
}

export const EMPTY_SETTINGS: StudioSettings = { agentId: null, executablePath: null, wsl: null, camundaVersion: null };

export { settingsFile, studioFolder };

/** Where the Organization Artifacts library is stored, once for every project. */
export const organizationFolder = (env: NodeJS.ProcessEnv = process.env): string => path.join(studioFolder(env), 'organization');

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);

/** The engine whose versions the Camunda setting chooses between. */
export const CAMUNDA_ENGINE = SETTINGS_ENGINES.minor;
export const CAMUNDA7_ENGINE = SETTINGS_ENGINES.full;

/** Names whose value must never be written to the settings file, even when a newer Studio put them there. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

const CLI_VERSION = /^\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?$/;
// `approverName` is retired (who approves is the signed-in person): an old stored value is neither an error nor read, and it is not kept when settings are saved.
const KNOWN_KEYS = new Set(['schemaVersion', 'agentId', 'executablePath', 'wsl', 'camundaVersion', 'camunda7Version', 'model', 'effort', 'cliVersion', 'modelProviders', 'approverName', 'customModel', 'allowUnprotectedRuns']);

/**
 * The version of the settings file's layout. Raise it only together with a step in MIGRATIONS.
 * Version 0 is a file that has no schemaVersion at all (every file written before versions existed).
 */
export const SETTINGS_SCHEMA_VERSION = 2;

type Migration = (raw: Record<string, unknown>) => Record<string, unknown>;

/** MIGRATIONS[n] turns a version-n file into a version-(n+1) file. */
export const MIGRATIONS: Migration[] = [
  // 0 -> 1: the version marker appears; installs of Camunda 8 Run are detected now, so the old c8runPath is dropped.
  ({ c8runPath: _dropped, ...rest }) => rest,
  // 1 -> 2: the default model providers appear. Whatever sits under modelProviders is cut down to the four fields that are kept (names only).
  ({ modelProviders, ...rest }) => (Array.isArray(modelProviders) ? { ...rest, modelProviders: lenientProviders(modelProviders) } : rest),
];

/** Applies the steps from `from` up to the end of `steps`, in order. A file already at or past the end is returned as it is. */
export function migrateSettings(raw: Record<string, unknown>, from: number, steps: Migration[] = MIGRATIONS): Record<string, unknown> {
  let current = raw;
  for (let version = from; version < steps.length; version++) current = steps[version](current);
  return current;
}

/** Keeps only valid fields: an unknown agent or version is unset, and anything that is not a string path is dropped. */
export function normalizeSettings(raw: unknown): StudioSettings {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const agentId = text(input.agentId);
  const model = text(input.model)?.trim() ?? null;
  const version = text(input.camundaVersion);
  const version7 = text(input.camunda7Version);
  const distro = text((input.wsl as { distro?: unknown } | null)?.distro);
  const cli = text(input.cliVersion)?.trim() ?? null;
  const effort = text(input.effort)?.trim().toLowerCase() ?? null;
  const providers = lenientProviders(input.modelProviders);
  const customModel = normalizeCustomModel(input.customModel);
  return {
    agentId: agentId !== null && agentIds.includes(agentId) ? agentId : null,
    executablePath: text(input.executablePath),
    wsl: distro ? { distro } : null,
    camundaVersion: version !== null && versionsFor(CAMUNDA_ENGINE).includes(version) ? version : null,
    ...(version7 !== null && versionsFor(CAMUNDA7_ENGINE).includes(version7) ? { camunda7Version: version7 } : {}),
    ...(model !== null ? { model } : {}),
    ...(effort !== null && /^[a-z]{3,10}$/.test(effort) ? { effort } : {}),
    ...(cli !== null && cli.length <= 40 && CLI_VERSION.test(cli) ? { cliVersion: cli } : {}),
    ...(providers.length > 0 ? { modelProviders: providers } : {}),
    ...(customModel !== null ? { customModel } : {}),
    ...(input.allowUnprotectedRuns === true ? { allowUnprotectedRuns: true } : {}),
  };
}

export interface SettingsFile {
  settings: StudioSettings;
  /** `missing`: no file yet. `ok`: read. `newer`: written by a newer Studio (read for what this one knows). `corrupt`: unreadable; the bad text is kept in `backup`. */
  status: 'missing' | 'ok' | 'newer' | 'corrupt';
  schemaVersion: number;
  /** Keys this version does not know (kept on save), already without anything that looks like a secret. */
  extras: Record<string, unknown>;
  backup: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Copies a file that cannot be read next to it as `.bak`, once per distinct content; returns where the copy is, or null when it could not be made. */
function keepBackup(file: string, content: string): string | null {
  const digest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);
  for (const candidate of [`${file}.bak`, `${file}.${digest}.bak`]) {
    try {
      if (!fs.existsSync(candidate)) {
        fs.writeFileSync(candidate, content, { mode: 0o600 });
        return candidate;
      }
      if (fs.readFileSync(candidate, 'utf-8') === content) return candidate;
    } catch {
      return null;
    }
  }
  return null;
}

/** Reads the settings file and says what state it is in. A file that cannot be read is copied to a .bak the first time it is seen. */
export function readSettingsFile(env: NodeJS.ProcessEnv = process.env): SettingsFile {
  const file = settingsFile(env);
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf-8');
  } catch {
    return { settings: { ...EMPTY_SETTINGS }, status: 'missing', schemaVersion: SETTINGS_SCHEMA_VERSION, extras: {}, backup: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) {
    return { settings: { ...EMPTY_SETTINGS }, status: 'corrupt', schemaVersion: SETTINGS_SCHEMA_VERSION, extras: {}, backup: keepBackup(file, content) };
  }
  const found = typeof parsed.schemaVersion === 'number' && Number.isInteger(parsed.schemaVersion) && parsed.schemaVersion >= 0 ? parsed.schemaVersion : 0;
  const migrated = migrateSettings(parsed, found);
  const extras = Object.fromEntries(Object.entries(migrated).filter(([key]) => !KNOWN_KEYS.has(key) && !SECRET_NAME.test(key)));
  return {
    settings: normalizeSettings(migrated),
    status: found > SETTINGS_SCHEMA_VERSION ? 'newer' : 'ok',
    schemaVersion: Math.max(found, SETTINGS_SCHEMA_VERSION),
    extras,
    backup: null,
  };
}

/** Reads the saved settings; a missing or unreadable file means nothing has been chosen yet (see {@link settingsProblem}). */
export function loadSettings(env: NodeJS.ProcessEnv = process.env): StudioSettings {
  return readSettingsFile(env).settings;
}

export type SettingsProblem = { kind: 'corrupt'; backup: string | null } | { kind: 'newer'; schemaVersion: number };

/** What is wrong with the settings file, for the "Check this computer" panel; null when it is fine or not there yet. */
export function settingsProblem(env: NodeJS.ProcessEnv = process.env): SettingsProblem | null {
  const file = readSettingsFile(env);
  if (file.status === 'corrupt') return { kind: 'corrupt', backup: file.backup };
  if (file.status === 'newer') return { kind: 'newer', schemaVersion: file.schemaVersion };
  return null;
}

/**
 * Writes through a temporary file and a rename, so a crash never leaves half a file. Mode 0600 where the OS has modes.
 * Keys this version does not know are kept from the file already on disk (never from the argument, and never a secret),
 * and a file written by a newer Studio keeps its version number.
 */
export function saveSettings(settings: StudioSettings, env: NodeJS.ProcessEnv = process.env): StudioSettings {
  const clean = normalizeSettings(settings);
  const file = settingsFile(env);
  const existing = readSettingsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  const body = { ...existing.extras, schemaVersion: existing.schemaVersion, ...clean };
  fs.writeFileSync(temporary, JSON.stringify(body, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, file);
  return clean;
}
