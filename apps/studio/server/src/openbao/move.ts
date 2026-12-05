import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { isSecretName } from '../lean-env.js';
import { SLUG_PATTERN } from '../slug.js';
import { BaoError, TOKEN_VARIABLES, type BaoClient, type BaoConfig, type StoreState } from './client.js';
import type { Terminal } from './cli.js';
import { projectEnvFolder, readProjectEnv, REQUIRED_ENV_CONFIG, removeProjectValue } from './required-env.js';
import { STORE_TEXT } from './store.js';

/**
 * `npm run secrets:move` (dry run) and `secrets:move:apply`: copies the credentials still in files into the secret store and reads each one back, and removes
 * the file copy (the credential lines of the repository's .env too, nothing else in it) only after the person types yes. Only names are printed. A value the store already holds differently is never overwritten, and its file is
 * left as it is. The sources, first one first when two give the same name for the same place:
 *   <studio folder>/env/<project>.env      every value typed in Studio            -> <mount>/<project>
 *   backups/database/<project>/credentials.env   DB_USERNAME and DB_PASSWORD      -> <mount>/<project>
 *   <repository>/.env                      credential names only                  -> <mount>/shared
 *   Windows user variables (the user scope)    credential names only                  -> <mount>/shared, then removed from Windows only after the person types yes
 * A Windows variable is read from the user scope itself, never from this process's environment, and is removed only for a value that was read back from the
 * store as the same; the person is told that open terminals and programs keep the old value and that other programs lose the variable. Studio's settings file holds names, never values, and its signing key for connector
 * choices is not a person's credential: both stay where they are.
 */
export interface MoveDeps {
  client: BaoClient;
  terminal: Terminal;
  repoRoot: string;
  studioDir: string;
  backupsDir: string;
  /** The Windows user environment; absent on a system that has none. */
  windows?: WindowsEnvironment;
}

/** The credential-named variables of the Windows USER scope. Values are only held in memory for the move and are never printed or logged. */
export interface WindowsEnvironment {
  /** name -> value of the variables that are secrets (isWindowsCredential). */
  read(): Promise<Record<string, string>>;
  /** Removes one variable from the user scope; false when it could not. */
  remove(name: string): Promise<boolean>;
}

const WINDOWS_PLACE = 'the Windows user environment';
const WINDOWS_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;


interface Item {
  /** The file, as it is shown. */
  from: string;
  name: string;
  /** The path below the mount. */
  to: string;
  value: string;
  where: 'file' | 'windows';
  /** Takes this copy out of its file or out of Windows, only while it still holds the same value; false when it could not safely. */
  remove(): boolean | Promise<boolean>;
}

const DATABASE_NAMES = ['DB_USERNAME', 'DB_PASSWORD'];
const isToken = (name: string): boolean => (TOKEN_VARIABLES as readonly string[]).includes(name.toUpperCase());

/** The one shared definition of a secret name (lean-env.ts), apart from the secret store token. */
export const isWindowsCredential = (name: string): boolean => WINDOWS_NAME.test(name) && isSecretName(name) && !isToken(name);

const readText = (file: string): string => {
  try { return fs.readFileSync(file, 'utf-8'); } catch { return ''; }
};
const entries = (folder: string): string[] => {
  try { return fs.readdirSync(folder).sort(); } catch { return []; }
};

/** Rewrites a file without the lines `drop` picks, keeping every other byte and the file's permissions. */
function removeLines(file: string, drop: (line: string) => boolean): boolean {
  const lines = readText(file).split(/(?<=\n)/);
  const kept = lines.filter((line) => !drop(line.replace(/\r?\n$/, '')));
  if (kept.length === lines.length) return false;
  const temporary = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, kept.join(''), { encoding: 'utf-8', flag: 'wx', mode: fs.statSync(file).mode });
  fs.renameSync(temporary, file);
  return true;
}

const parsed = (text: string): Record<string, string | undefined> => parseEnv(text.replace(/^﻿/, ''));

function find(deps: MoveDeps, config: BaoConfig, windowsValues: Record<string, string>): { items: Item[]; notes: string[] } {
  const items: Item[] = [];
  const notes: string[] = [];

  const folder = projectEnvFolder(deps.studioDir);
  for (const file of entries(folder).filter((f) => f.endsWith(REQUIRED_ENV_CONFIG.fileSuffix))) {
    const slug = file.slice(0, -REQUIRED_ENV_CONFIG.fileSuffix.length);
    if (!SLUG_PATTERN.test(slug) || slug.length > 48 || slug === config.sharedName) {
      notes.push(`${path.join(folder, file)}: not a project's file, so it was left alone.`);
      continue;
    }
    for (const [name, value] of readProjectEnv(deps.studioDir, slug)) {
      if (value === '' || isToken(name)) continue;
      items.push({ from: path.join(folder, file), name, to: slug, value, where: 'file', remove: () => {
        if (readProjectEnv(deps.studioDir, slug).get(name) !== value) return false;
        removeProjectValue(deps.studioDir, slug, name);
        return true;
      } });
    }
  }

  const databases = path.join(deps.backupsDir, 'database');
  for (const slug of entries(databases).filter((s) => SLUG_PATTERN.test(s) && s !== config.sharedName)) {
    const file = path.join(databases, slug, 'credentials.env');
    const line = (name: string, text: string): string | undefined => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1].trim();
    for (const name of DATABASE_NAMES) {
      const value = line(name, readText(file));
      if (value) items.push({ from: file, name, to: slug, value, where: 'file', remove: () => removeLines(file, (l) => l.startsWith(`${name}=`) && line(name, l) === value) });
    }
  }

  const dotenv = path.join(deps.repoRoot, '.env');
  for (const [name, value = ''] of Object.entries(parsed(readText(dotenv)))) {
    if (isToken(name)) notes.push(`${dotenv} holds ${name}. Remove that line yourself: the token must not be in a file.`);
    else if (value !== '' && config.isCredential(name, value)) {
      items.push({ from: dotenv, name, to: config.sharedName, value, where: 'file', remove: () => removeLines(dotenv, (l) => parsed(l)[name] === value) });
    }
  }

  const windows = deps.windows;
  if (windows) {
    for (const [name, value] of Object.entries(windowsValues)) {
      if (value === '' || !isWindowsCredential(name)) continue;
      items.push({ from: WINDOWS_PLACE, name, to: config.sharedName, value, where: 'windows', remove: async () => (await windows.read())[name] === value && (await windows.remove(name)) });
    }
  }
  return { items, notes };
}

type Status = 'to save' | 'already saved' | 'differs' | 'not checked';
const STATUS_TEXT: Record<Status, string> = {
  'to save': 'will be saved',
  'already saved': 'already saved with the same value',
  differs: 'a different value is already saved for this name: it is left as it is',
  'not checked': 'not checked yet',
};

export async function moveCredentials(deps: MoveDeps, apply: boolean): Promise<number> {
  const { client, terminal } = deps;
  const { config } = client;
  const windowsValues = deps.windows ? await deps.windows.read().catch(() => ({} as Record<string, string>)) : {};
  const { items, notes } = find(deps, config, windowsValues);
  let state: StoreState;
  try { state = await client.check(); } catch (error) { if (!(error instanceof BaoError)) throw error; state = error.state; }
  const notReady = state === 'ready' ? null : STORE_TEXT[state];

  // What each place holds now; a second file that gives the same name for the same place is compared with the first.
  const held = new Map<string, Map<string, string>>();
  const status: Status[] = [];
  for (const item of items) {
    if (notReady) { status.push('not checked'); continue; }
    if (!held.has(item.to)) held.set(item.to, (await client.read(item.to)).values);
    const now = held.get(item.to)!.get(item.name);
    status.push(now === undefined ? 'to save' : now === item.value ? 'already saved' : 'differs');
    if (now === undefined) held.get(item.to)!.set(item.name, item.value);
  }

  terminal.say(items.length === 0 ? 'No credential was found in the files.' : 'Credentials found in files on this computer (names only):');
  items.forEach((item, i) => terminal.say(`  ${item.name}  from ${item.from}  to ${config.mount}/${item.to}  (${STATUS_TEXT[status[i]]})`));
  for (const note of notes) terminal.say(note);

  if (!apply) {
    if (notReady) terminal.say(notReady);
    terminal.say('Nothing was changed. To move them, run: npm run secrets:move:apply');
    return 0;
  }
  if (notReady) {
    terminal.say(`${notReady}\nNothing was changed.`);
    return 1;
  }
  if (items.length === 0) return 0;

  // Save only what is not there yet, one place at a time, then read every place back from the store.
  const saved = new Map<string, Map<string, string>>();
  for (const to of new Set(items.map((i) => i.to))) {
    const missing = Object.fromEntries(items.filter((item, i) => item.to === to && status[i] === 'to save').map((item) => [item.name, item.value]));
    if (Object.keys(missing).length > 0) await client.update(to, missing);
    saved.set(to, (await client.read(to)).values);
  }
  const verified = items.filter((item) => saved.get(item.to)?.get(item.name) === item.value);
  terminal.say(`Read back from the store and found the same: ${verified.length} of ${items.length}.`);
  if (verified.length === 0) return items.length === 0 ? 0 : 1;
  const yes = async (question: string): Promise<boolean> => terminal.interactive && (await terminal.ask(question)).trim().toLowerCase() === 'yes';
  const inFiles = verified.filter((item) => item.where === 'file');
  const inWindows = verified.filter((item) => item.where === 'windows');
  if (inFiles.length > 0) {
    if (!(await yes(`Remove those ${inFiles.length} copies from the files now? Type yes: `))) {
      terminal.say('The files were left as they are. Studio already uses the saved values; run this again to remove the file copies.');
    } else {
      const kept: Item[] = [];
      for (const item of inFiles) if (!(await item.remove())) kept.push(item);
      terminal.say(`Removed from the files: ${inFiles.length - kept.length}.`);
      for (const item of kept) terminal.say(`  ${item.name} could not be removed safely from ${item.from} (it changed, or spans several lines). Remove it yourself.`);
    }
  }
  if (inWindows.length > 0) {
    const names = inWindows.map((item) => item.name).join(', ');
    const question = `Remove these ${inWindows.length} variables from your Windows user settings now: ${names}? Terminals and programs that are already open keep the old value until you restart them, and any other program that reads these variables from Windows will no longer find them. Type yes: `;
    if (!(await yes(question))) {
      terminal.say('The Windows variables were left as they are. Studio already uses the saved values; run this again to remove them.');
    } else {
      const kept: Item[] = [];
      for (const item of inWindows) if (!(await item.remove())) kept.push(item);
      terminal.say(`Removed from Windows: ${inWindows.length - kept.length}. Restart open terminals and programs so they stop using the old values.`);
      for (const item of kept) terminal.say(`  ${item.name} could not be removed safely from ${item.from} (it changed, or Windows refused). Remove it yourself in the Windows environment variables settings.`);
    }
  }
  return 0;
}

/** The Windows user scope read and changed through PowerShell, started with an argument list and no shell. A variable name is checked first, so it can never carry other commands. */
export function windowsUserEnvironment(config: BaoConfig, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): WindowsEnvironment {
  const run = (script: string): Promise<string | null> => new Promise((resolve) => {
    if (platform !== 'win32') return resolve(null);
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env, timeout: config.startTimeoutMs, windowsHide: true, shell: false }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
  return {
    async read() {
      const out = await run("[Environment]::GetEnvironmentVariables('User') | ConvertTo-Json -Compress");
      let all: Record<string, unknown> = {};
      try { all = out ? (JSON.parse(out) as Record<string, unknown>) : {}; } catch { all = {}; }
      // Everything that is not a credential is dropped at once.
      return Object.fromEntries(Object.entries(all).filter(([name, value]) => typeof value === 'string' && isWindowsCredential(name)) as [string, string][]);
    },
    async remove(name) {
      if (!isWindowsCredential(name)) return false;
      return (await run(`[Environment]::SetEnvironmentVariable('${name}', $null, 'User')`)) !== null;
    },
  };
}
