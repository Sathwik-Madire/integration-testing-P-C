import { sandboxExecutable } from './sandbox.js';
import fs from 'node:fs';
import { getAgent } from './agents/index.js';
import { cleanPastedPath, resolveProgram, SCRIPT_PROBLEM } from './agents/exec.js';
import { wslUnsupportedText } from './agents/launch.js';
import { HttpError } from './errors.js';
import type { ProbeTarget } from './settings-probe.js';
import { versionsFor } from './engines.js';
import { CAMUNDA7_ENGINE, CAMUNDA_ENGINE, normalizeSettings, type StudioSettings } from './settings.js';

const DISTRO = /^[A-Za-z0-9._-]+$/;
const MAX_PATH = 1024;
const MODEL = /^[A-Za-z0-9.\-_:/\[\]]{1,80}$/;

type Body = Record<string, unknown>;
const bodyOf = (raw: unknown): Body => (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Body) : {});
const unset = (value: unknown): boolean => value === undefined || value === null || value === '';

const MAX_PASTE = 8 * MAX_PATH;

/**
 * A path typed or pasted by a person; null when left empty. Quotes and spaces around it are removed, and when several
 * lines were pasted (a command such as where.exe prints one per match) the first line that is a real file is used.
 * Error messages never repeat what was typed.
 */
function pathOf(value: unknown, what: string): string | null {
  if (unset(value)) return null;
  if (typeof value !== 'string' || value.includes('\0') || value.length > MAX_PASTE) throw new HttpError(`${what} must be a path written as text.`, 400);
  const cleaned = cleanPastedPath(value);
  if (cleaned === null) return null;
  if (cleaned.length > MAX_PATH) throw new HttpError(`${what} is too long.`, 400);
  return cleaned;
}

function existingFile(file: string, what: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new HttpError(`${what} does not exist.`, 400);
  }
  if (stat.isDirectory()) throw new HttpError(`${what} is a folder, not the program file.`, 400);
  if (!stat.isFile()) throw new HttpError(`${what} is not a program file.`, 400);
}

function wslOf(value: unknown): { distro: string } | null {
  if (unset(value)) return null;
  const distro = (value as { distro?: unknown } | null)?.distro;
  if (typeof distro !== 'string' || !DISTRO.test(distro)) {
    throw new HttpError('Write the WSL distro name with only letters, numbers, dots, dashes and underscores.', 400);
  }
  return { distro };
}

/** A model id typed by a person: letters, digits and . - _ : / [ ] only; null (the agent's own default) when left empty. */
function modelOf(value: unknown): string | null {
  if (unset(value) || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'string' || !MODEL.test(value.trim())) {
    throw new HttpError('Write the model with only letters, numbers and . - _ : / [ ] (up to 80 characters), or leave it empty.', 400);
  }
  return value.trim();
}

/** The Camunda version chosen in Settings: one the version table lists, or null for its default. */
function camundaVersionOf(value: unknown): string | null {
  if (unset(value)) return null;
  const versions = versionsFor(CAMUNDA_ENGINE);
  if (typeof value !== 'string' || !versions.includes(value)) throw new HttpError(`Choose one of the Camunda versions in the list: ${versions.join(', ')}.`, 400);
  return value;
}

/** The Camunda 7 version chosen in Settings: one the Camunda 7 table lists, or null for its default. */
function camunda7VersionOf(value: unknown): string | null {
  if (unset(value)) return null;
  const versions = versionsFor(CAMUNDA7_ENGINE);
  if (typeof value !== 'string' || !versions.includes(value)) throw new HttpError(`Choose one of the Camunda 7 versions in the list: ${versions.join(', ')}.`, 400);
  return value;
}

/** The switch that allows runs outside the protected environment: only true or false; left out means false (runs are refused there). */
function allowUnprotectedOf(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new HttpError('The setting for runs outside the protected environment must be on or off.', 400);
  return value;
}

function agentOf(value: unknown): string | null {
  if (unset(value)) return null;
  if (typeof value !== 'string' || !getAgent(value)) throw new HttpError('Choose one of the coding agents in the list.', 400);
  return value;
}

/** Inside WSL the program is a Linux path that Windows cannot check; outside it must be a real file. */
function checkProgram(executablePath: string, wsl: { distro: string } | null): void {
  if (wsl) {
    if (!executablePath.startsWith('/')) throw new HttpError('Inside WSL the program needs a Linux path that starts with /.', 400);
    return;
  }
  existingFile(executablePath, 'That program file');
  // A launcher Windows cannot start (a plain script) is refused here with the reason, rather than failing at the first run.
  if (resolveProgram(executablePath).kind === 'unusable') throw new HttpError(SCRIPT_PROBLEM, 400);
}

/** The body of PUT /api/settings as settings that are safe to save. Anything beyond the known fields, such as a key or an old c8runPath, is dropped. */
export function parseSettingsInput(raw: unknown): StudioSettings {
  const body = bodyOf(raw);
  const agentId = agentOf(body.agentId);
  const wsl = wslOf(body.wsl);
  // Choosing the protected environment needs no path typed: the program is where the environment put it.
  const executablePath = pathOf(body.executablePath, 'The program path') ?? (wsl && agentId ? sandboxExecutable(agentId) : null);
  const camundaVersion = camundaVersionOf(body.camundaVersion);
  const camunda7Version = camunda7VersionOf(body.camunda7Version);
  const model = modelOf(body.model);
  const allowUnprotectedRuns = allowUnprotectedOf(body.allowUnprotectedRuns);
  const effortRaw = typeof body.effort === 'string' ? body.effort.trim().toLowerCase() : '';
  if (agentId !== null && executablePath === null) {
    throw new HttpError(`Add where ${getAgent(agentId)?.label} is installed.`, 400);
  }
  const adapter = getAgent(agentId);
  if (wsl && executablePath !== null && adapter && !adapter.supportsWsl) throw new HttpError(wslUnsupportedText(adapter.label), 400);
  if (executablePath !== null) checkProgram(executablePath, wsl);
  // The version a successful test reported; anything that does not look like a version is ignored.
  const cliVersion = executablePath === null ? undefined : normalizeSettings({ cliVersion: body.cliVersion }).cliVersion;
  // Only a plain word is kept. Which words a CLI accepts is what the CLI itself reports (the screen offers only those), so a fixed list is not kept here.
  const effort = adapter?.catalog && /^[a-z]{3,12}$/.test(effortRaw) ? effortRaw : null;
  return { agentId, executablePath, wsl: executablePath === null ? null : wsl, camundaVersion, ...(camunda7Version !== null ? { camunda7Version } : {}), ...(model !== null ? { model } : {}), ...(effort !== null ? { effort } : {}), ...(cliVersion ? { cliVersion } : {}), ...(allowUnprotectedRuns ? { allowUnprotectedRuns } : {}) };
}

/** The body of POST /api/settings/test: an agent program, with an optional WSL distro. */
export function parseProbeInput(raw: unknown): ProbeTarget {
  const body = bodyOf(raw);
  const executablePath = pathOf(body.executablePath, 'The program path');
  if (executablePath === null) throw new HttpError('Write the path to the program first.', 400);
  const agentId = agentOf(body.agentId);
  if (agentId === null) throw new HttpError('Choose one of the coding agents in the list.', 400);
  const wsl = wslOf(body.wsl);
  if (wsl && !executablePath.startsWith('/')) throw new HttpError('Inside WSL the program needs a Linux path that starts with /.', 400);
  return { agentId, executablePath, wsl };
}

/** The body of POST /api/settings/detect. */
export function parseDetectInput(raw: unknown): string {
  const agentId = agentOf(bodyOf(raw).agentId);
  if (agentId === null) throw new HttpError('Choose one of the coding agents in the list.', 400);
  return agentId;
}
