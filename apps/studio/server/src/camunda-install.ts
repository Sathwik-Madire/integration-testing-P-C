import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** One Camunda 8 Run distribution found on this computer. `dir` is the Camunda 8 Run folder that holds it and the start program. */
export interface CamundaInstall {
  version: string;
  minor: string;
  dir: string;
  /** False when the folder has the distribution but not the program that starts it. */
  runnable: boolean;
}

export interface DetectOptions {
  /** Folders to look in; the usual places on this computer unless a test supplies its own. */
  roots?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** The repository folder; an install found inside it is not used (a test supplies its own). */
  repoRoot?: string;
}

// Audit STUDIO-17: Studio starts the program of the install it finds, outside the command guard. A run builds inside this repository, where its Edit and Write
// tools can create any file, so a folder there that only looks like an install (a `c8run` program next to a `camunda-zeebe-8.9.0` folder) must not count. The
// person's own C8RUN_DIR / C7RUN_DIR is the exception: it is set in Studio's own environment, not by a run.
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');

const fold = (p: string): string => (process.platform === 'linux' ? p : p.toLowerCase());

/** The real path of a folder, or its plain absolute path when it cannot be resolved. */
function realFolder(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

const within = (dir: string, parent: string): boolean => {
  const d = fold(realFolder(dir));
  const p = fold(realFolder(parent));
  return d === p || d.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

/** True for a folder a run could have created: inside the repository, unless it is inside the folder the person named by variable. */
export function plantable(dir: string, explicit: string | undefined, repoRoot: string = REPO_ROOT): boolean {
  if (explicit && within(dir, explicit)) return false;
  return within(dir, repoRoot);
}

/** Camunda 8 Run unpacks each release into `camunda-zeebe-<version>` next to its start program. */
const DISTRIBUTION = /^camunda-zeebe-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?)$/;
const LAUNCHER = 'c8run';
/** Below the first level of a root, only folders named like this are entered, down to MAX_DEPTH levels. */
const LIKELY_FOLDER = /c8run|camunda/i;
const MAX_DEPTH = 4;
/** First-level folders that never hold an install and are slow or noisy to read. */
const SKIPPED = /^(node_modules|windows|\$recycle\.bin|system volume information|appdata|library|proc|sys|dev)$/i;
/** Names a person may set to point Studio at their Camunda 8 Run folder (or the folder that holds it) when it is somewhere unusual. */
export const C8RUN_ENV = 'C8RUN_DIR';
/** The same for Camunda 7 Run: the `camunda-bpm-run-<version>` folder itself, or the folder that holds it. */
export const C7RUN_ENV = 'C7RUN_DIR';
const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const UNIX_ROOTS = ['/opt', '/usr/local', '/Applications'];

/** "8.9.19" and "8.10.0-alpha1" belong to the minor versions "8.9" and "8.10". */
export const minorOf = (version: string): string => version.split('.').slice(0, 2).join('.');

const launcherName = (platform: NodeJS.Platform): string => (platform === 'win32' ? `${LAUNCHER}.exe` : LAUNCHER);

function subfolders(dir: string, pattern?: RegExp): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && (!pattern || pattern.test(e.name))).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The usual places to look: the home folder with Downloads, Desktop and Documents, each drive on Windows, and the shared folders elsewhere. */
function defaultRoots(platform: NodeJS.Platform, homeDir: string): string[] {
  const common = [homeDir, ...['Downloads', 'Desktop', 'Documents'].map((name) => path.join(homeDir, name))];
  if (platform !== 'win32') return [...common, ...UNIX_ROOTS];
  return [...common, ...[...DRIVE_LETTERS].map((letter) => `${letter}:/`).filter((drive) => fs.existsSync(drive))];
}

/** Every folder worth reading below a root: the root, all of its first-level folders, and deeper only folders named like Camunda 8 Run. */
function foldersBelow(root: string, depth = 0): string[] {
  const here = [root];
  if (depth >= MAX_DEPTH) return here;
  for (const child of subfolders(root)) {
    const name = path.basename(child);
    if (depth === 0 ? !SKIPPED.test(name) : LIKELY_FOLDER.test(name)) here.push(...foldersBelow(child, depth + 1));
  }
  return here;
}

/** Compares dotted versions by number, so 8.10.1 is newer than 8.9.10. Newest first. */
function newestFirst(a: CamundaInstall, b: CamundaInstall): number {
  const x = a.version.split(/[.\-+]/).map(Number);
  const y = b.version.split(/[.\-+]/).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (y[i] || 0) - (x[i] || 0);
  return a.version.localeCompare(b.version);
}

/**
 * Finds the Camunda 8 Run installs on this computer by their folders alone: a `camunda-zeebe-<version>` folder inside
 * a Camunda 8 Run folder, whatever its patch version (8.9.19, 8.9.21, ...) and wherever it was unpacked (set C8RUN_DIR for an unusual place). It only reads folder names and never starts anything.
 */
export function detectCamundaInstalls({ roots, env = process.env, platform = process.platform, homeDir = os.homedir(), repoRoot = REPO_ROOT }: DetectOptions = {}): CamundaInstall[] {
  const searched = [...(env[C8RUN_ENV] ? [env[C8RUN_ENV] as string] : []), ...(roots ?? defaultRoots(platform, homeDir))];
  const launcher = launcherName(platform);
  const candidates = new Set<string>();
  for (const root of searched) for (const folder of foldersBelow(root)) candidates.add(folder);
  // A folder on the PATH that holds the start program is a Camunda 8 Run folder too.
  for (const folder of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) if (isFile(path.join(folder, launcher))) candidates.add(folder);

  const found = new Map<string, CamundaInstall>();
  for (const dir of candidates) {
    if (plantable(dir, env[C8RUN_ENV], repoRoot)) continue;
    for (const folder of subfolders(dir)) {
      const version = DISTRIBUTION.exec(path.basename(folder))?.[1];
      if (!version) continue;
      const resolved = path.resolve(dir);
      // The same folder reached by two routes counts once.
      found.set(`${process.platform === 'win32' ? resolved.toLowerCase() : resolved}|${version}`, { version, minor: minorOf(version), dir: resolved, runnable: isFile(path.join(dir, launcher)) });
    }
  }
  return [...found.values()].sort(newestFirst);
}

/** The Camunda 8 Run start program of an install, with forward slashes so a shell on any system reads it. */
export const launcherPath = (install: CamundaInstall, platform: NodeJS.Platform = process.platform): string => path.join(install.dir, launcherName(platform)).replace(/\\/g, '/');

/** The newest install of a minor version, or null when there is none (or no version is given). */
export const installFor = (installs: CamundaInstall[], minor: string | null): CamundaInstall | null =>
  (minor === null ? null : installs.filter((i) => i.minor === minor).sort(newestFirst)[0] ?? null);

const sentenceList = (items: string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/**
 * One plain sentence about why the install for a version cannot be used, or null when it can. It names what is
 * missing and, when something else is installed, what is there instead.
 */
export function installNote(installs: CamundaInstall[], minor: string): string | null {
  const install = installFor(installs, minor);
  if (install?.runnable) return null;
  if (install) return `Camunda 8 Run ${install.version} is installed, but its start program is missing. Install Camunda 8 Run ${minor} again to run this project.`;
  const missing = `Camunda 8 Run ${minor} is not installed on this computer. Install Camunda 8 Run ${minor} to run this project.`;
  const newestPerMinor = [...new Set(installs.map((i) => i.minor))].map((m) => installFor(installs, m)!.version);
  return newestPerMinor.length === 0 ? missing : `${missing} Camunda 8 Run ${sentenceList(newestPerMinor)} ${newestPerMinor.length === 1 ? 'is' : 'are'} installed.`;
}

// ---- Camunda 7 Run ----

/** Camunda 7 Run unpacks into one `camunda-bpm-run-<version>` folder that holds its own start and shutdown scripts. */
const C7_DISTRIBUTION = /^camunda-bpm-run-(\d+\.\d+\.\d+)$/;
const C7_CORE_JAR = ['internal', 'camunda-bpm-run-core.jar'];

const scriptExtension = (platform: NodeJS.Platform): string => (platform === 'win32' ? 'bat' : 'sh');
/** The start script of a Camunda 7 Run install (`start.bat` or `start.sh`), with forward slashes. */
export const c7StartScript = (install: CamundaInstall, platform: NodeJS.Platform = process.platform): string => path.join(install.dir, `start.${scriptExtension(platform)}`).replace(/\\/g, '/');
/** The shutdown script of a Camunda 7 Run install (`shutdown.bat` or `shutdown.sh`), with forward slashes. */
export const c7ShutdownScript = (install: CamundaInstall, platform: NodeJS.Platform = process.platform): string => path.join(install.dir, `shutdown.${scriptExtension(platform)}`).replace(/\\/g, '/');

/**
 * Finds the Camunda 7 Run installs on this computer by their folders alone, in the same places as Camunda 8 Run (set C7RUN_DIR for an unusual one).
 * Every version found is returned, newest first; `runnable` is true when the folder has the start and shutdown scripts and the program they start. Starts nothing.
 */
export function detectCamunda7Installs({ roots, env = process.env, platform = process.platform, homeDir = os.homedir(), repoRoot = REPO_ROOT }: DetectOptions = {}): CamundaInstall[] {
  const override = env[C7RUN_ENV];
  const searched = [...(override ? [override] : []), ...(roots ?? defaultRoots(platform, homeDir))];
  const candidates = new Set<string>();
  for (const root of searched) for (const folder of foldersBelow(root)) candidates.add(folder);
  // C7RUN_DIR may name the install folder itself: its parent is then the folder to read.
  if (override && C7_DISTRIBUTION.test(path.basename(override.replace(/[\\/]+$/, '')))) candidates.add(path.dirname(path.resolve(override)));

  const found = new Map<string, CamundaInstall>();
  for (const dir of candidates) {
    if (plantable(dir, override, repoRoot)) continue;
    for (const folder of subfolders(dir)) {
      const version = C7_DISTRIBUTION.exec(path.basename(folder))?.[1];
      if (!version) continue;
      const resolved = path.resolve(folder);
      const install: CamundaInstall = { version, minor: minorOf(version), dir: resolved, runnable: false };
      install.runnable = isFile(path.join(resolved, `start.${scriptExtension(platform)}`)) && isFile(path.join(resolved, `shutdown.${scriptExtension(platform)}`)) && isFile(path.join(resolved, ...C7_CORE_JAR));
      found.set(process.platform === 'win32' ? resolved.toLowerCase() : resolved, install);
    }
  }
  return [...found.values()].sort(newestFirst);
}

/** True for a version written in full ("7.24.0"): it then has to match exactly. A minor ("8.9") matches any patch of it. */
const isFullVersion = (wanted: string): boolean => wanted.split('.').length >= 3;

/** The install that is exactly what a project needs: its full version, or any patch of its minor version. Never another version. */
export const installMatching = (installs: CamundaInstall[], wanted: string | null): CamundaInstall | null =>
  wanted === null ? null : installs.filter((i) => (isFullVersion(wanted) ? i.version === wanted : i.minor === wanted)).sort(newestFirst)[0] ?? null;

/**
 * One plain sentence about why the install of a runtime ("Camunda 7 Run") cannot be used for a version, or null when it can: missing, its program
 * missing, or another version installed ("installed 7.23.0, but this project needs 7.24.0"). With no version given, any runnable install will do.
 */
export function runtimeInstallNote(label: string, installs: CamundaInstall[], wanted: string | null): string | null {
  if (wanted === null) return installs.some((i) => i.runnable) ? null : installs.length > 0 ? `${label} ${installs[0].version} is installed, but its start program is missing.` : `${label} is not installed on this computer.`;
  const match = installMatching(installs, wanted);
  if (match?.runnable) return null;
  if (match) return `${label} ${match.version} is installed, but its start program is missing. Install ${label} ${wanted} again to run this project.`;
  const versions = [...new Set(installs.map((i) => i.version))];
  if (versions.length === 0) return `${label} ${wanted} is not installed on this computer. Install ${label} ${wanted} to run this project.`;
  return `${label} ${sentenceList(versions)} ${versions.length === 1 ? 'is' : 'are'} installed, but this project needs ${wanted}. Install ${label} ${wanted} to run this project.`;
}
