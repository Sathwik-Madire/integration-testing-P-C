import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgent } from './agents/index.js';
import { resolveProgram, spawnSpec, startProblem } from './agents/exec.js';
import type { AgentAdapter } from './agents/types.js';
import { olderThan } from './version.js';

type Spawn = typeof nodeSpawn;

/** What to check: a coding agent's executable, run with its version arguments. */
export interface ProbeTarget { agentId: string; executablePath: string; wsl: { distro: string } | null }

/** `warning` is set when the program works but is older than the earliest version Studio was checked with. */
export type ProbeResult = { ok: true; version: string | null; warning?: string } | { ok: false; reason: string };

export interface ProbeOptions {
  spawnImpl?: Spawn;
  timeoutMs?: number;
  /** The system to behave as; the real one by default. Tests simulate others. */
  platform?: NodeJS.Platform;
  /** Text written to the program's input before it is closed (for a CLI that answers a request on its input); none by default. */
  input?: string;
}

export interface Candidate {
  path: string;
  wsl?: { distro: string };
}

// The first start of a freshly installed program can be slow (a virus scan, an unpacking step), so be patient.
const PROBE_TIMEOUT_MS = 30_000;
/** The most a CLI may print in answer to a request sent to its input (a model list is long, and a cut-off answer cannot be read). */
const ANSWER_MAX_BYTES = 1024 * 1024;
const PROBE_MAX_BYTES = 4096;
const LOOKUP_MAX_BYTES = 64 * 1024;
const MAX_CANDIDATES = 20;
/** Names that are plain enough to put into a shell lookup inside WSL. */
const PLAIN_NAME = /^[A-Za-z0-9._-]+$/;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;
/** The first x.y.z in a text: how a CLI prints its version. */
export const VERSION = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?/;

const REASON = {
  missing: 'That file was not found.',
  folder: 'That path is a folder, not the program itself.',
  late: startProblem('ETIMEDOUT', ''),
  failed: 'The program started but exited with an error. Run it once yourself in a terminal to see why (it may need signing in).',
  different: 'This looks like a different program: it did not report a version.',
} as const;

/** A plain warning when the detected version is older than the adapter's documented minimum; null when fine or unknown. */
export function versionWarning(agent: AgentAdapter, version: string | null | undefined): string | null {
  if (!agent.minVersion || !version || !VERSION.test(version)) return null;
  return olderThan(version, agent.minVersion)
    ? `${agent.label} ${version} is older than ${agent.minVersion}, the earliest version Studio was checked with. Update it, or builds may fail in odd ways.`
    : null;
}

/** A copy of the environment for programs Studio only probes: nothing that looks like a key, token or password goes along. */
export function probeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
}

interface Finished {
  code: number | null;
  output: Buffer;
  timedOut: boolean;
  startError: NodeJS.ErrnoException | null;
}

/** Runs spawn(file, args) with no shell, a time limit and a cap on what is read; resolves whatever happens. `verbatim` is for a cmd.exe command line that is already quoted. */
export function runProgram(impl: Spawn, file: string, args: string[], timeoutMs: number, maxBytes: number, cwd?: string, verbatim = false, input?: string): Promise<Finished> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null, startError: NodeJS.ErrnoException | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output: Buffer.concat(chunks), timedOut, startError });
    };
    let child: ReturnType<Spawn>;
    try {
      child = impl(file, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true, env: probeEnv(), cwd, ...(verbatim ? { windowsVerbatimArguments: true } : {}) });
    } catch (error) {
      // Node refuses some files (for example scripts on Windows) before starting them.
      return finish(null, error as NodeJS.ErrnoException);
    }
    timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      finish(null);
    }, timeoutMs);
    const take = (chunk: Buffer) => {
      if (size >= maxBytes) return;
      const piece = chunk.subarray(0, maxBytes - size);
      chunks.push(piece);
      size += piece.length;
    };
    child.stdout?.on('data', take);
    if (input !== undefined) child.stdin?.end(input);
    child.stderr?.on('data', take);
    child.on('error', (error) => finish(null, error as NodeJS.ErrnoException));
    child.on('close', (code) => finish(code));
  });
}

const startFailure = (error: NodeJS.ErrnoException, file: string, platform: NodeJS.Platform): string => (error.code === 'ENOENT' ? REASON.missing : startProblem(error.code, file, platform));

/** The plain reason a native file cannot be used, or null when it is a file that can be run. */
function fileProblem(file: string, platform: NodeJS.Platform): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return REASON.missing;
  }
  if (stat.isDirectory()) return REASON.folder;
  if (!stat.isFile()) return startProblem(undefined, file, platform);
  if (platform !== 'win32') {
    try {
      fs.accessSync(file, fs.constants.X_OK);
    } catch {
      return startProblem('EACCES', file, platform);
    }
  }
  return null;
}

/**
 * Answers whether the chosen program works, in one plain sentence. A Windows .cmd shim is unwrapped to the program it
 * launches, or run through cmd.exe with quoted arguments; never `shell: true`, never more than the time limit, and
 * neither the output nor any path is passed back.
 */
export async function probeExecutable(target: ProbeTarget, { spawnImpl = nodeSpawn, timeoutMs = PROBE_TIMEOUT_MS, platform = process.platform }: ProbeOptions = {}): Promise<ProbeResult> {
  const agent = getAgent(target.agentId);
  if (!agent) return { ok: false, reason: REASON.different };
  let file = target.executablePath;
  let args = agent.probeArgs;
  let verbatim = false;
  if (target.wsl) {
    file = 'wsl.exe';
    args = ['-d', target.wsl.distro, '-e', target.executablePath, ...agent.probeArgs];
  } else {
    const problem = fileProblem(file, platform);
    if (problem) return { ok: false, reason: problem };
    const spec = spawnSpec(resolveProgram(file, { platform }), args, probeEnv());
    if ('problem' in spec) return { ok: false, reason: spec.problem };
    ({ file, args, verbatim } = spec);
  }
  const result = await runProgram(spawnImpl, file, args, timeoutMs, PROBE_MAX_BYTES, undefined, verbatim);
  if (result.timedOut) return { ok: false, reason: REASON.late };
  if (result.startError) return { ok: false, reason: startFailure(result.startError, target.executablePath, platform) };
  if (result.code !== 0) return { ok: false, reason: REASON.failed };
  const version = VERSION.exec(result.output.toString('utf-8'))?.[0];
  if (!version) return { ok: false, reason: REASON.different };
  const warning = versionWarning(agent, version);
  return warning ? { ok: true, version, warning } : { ok: true, version };
}

/**
 * Runs the agent's program with the given arguments and returns what it printed; null when it cannot be run or does not answer in time.
 * This is how Studio reads what a CLI says about itself (its help), the same way the connection test runs it.
 */
export async function askProgram(target: ProbeTarget, args: string[], { spawnImpl = nodeSpawn, timeoutMs = PROBE_TIMEOUT_MS, platform = process.platform, input }: ProbeOptions = {}): Promise<string | null> {
  let file = target.executablePath;
  let argv = args;
  let verbatim = false;
  if (target.wsl) {
    file = 'wsl.exe';
    argv = ['-d', target.wsl.distro, '-e', target.executablePath, ...args];
  } else {
    if (fileProblem(file, platform)) return null;
    const spec = spawnSpec(resolveProgram(file, { platform }), args, probeEnv());
    if ('problem' in spec) return null;
    ({ file, args: argv, verbatim } = spec);
  }
  const result = await runProgram(spawnImpl, file, argv, timeoutMs, input === undefined ? PROBE_MAX_BYTES * 8 : ANSWER_MAX_BYTES, undefined, verbatim, input);
  if (result.timedOut || result.startError || result.code !== 0) return null;
  return result.output.toString('utf-8');
}

/** wsl.exe prints UTF-16 for its own listings; anything else is read as UTF-8. */
const decode = (buffer: Buffer): string => (buffer.includes(0) ? buffer.toString('utf16le') : buffer.toString('utf-8')).replace(/\0/g, '');
const lines = (buffer: Buffer): string[] => decode(buffer).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

export interface DetectOptions extends ProbeOptions {
  env?: NodeJS.ProcessEnv;
  /** The home folder; the real one by default. */
  home?: string;
  /** The node that runs Studio; its folder is searched because a global npm install often lands next to it. */
  execPath?: string;
}

export interface DetectResult {
  candidates: Candidate[];
  /** Every folder that was looked in, in the order searched. */
  searched: string[];
}

const MAX_SEARCHED = 120;
/** Only these file types can be started: a native program, or a launcher that Studio can run (see agents/exec.ts). */
const RUNNABLE_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat'];
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/**
 * The folders a coding agent is usually installed in on this system, after the PATH: the native installers' folders,
 * Homebrew, npm's global folder and the folder of the node running Studio. Pure: nothing is read from disk.
 */
export function standardFolders(agent: AgentAdapter, { env, platform, home, execPath }: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; home: string; execPath: string }): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const prefix = env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX ?? env.PREFIX;
  const nodeDir = p.dirname(execPath);
  const folders: (string | undefined)[] = [p.join(home, '.local', 'bin'), p.join(home, '.opencode', 'bin')];
  if (platform === 'win32') {
    const roaming = env.APPDATA ?? p.join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA ?? p.join(home, 'AppData', 'Local');
    folders.push(p.join(roaming, 'npm'), p.join(local, 'Programs'), p.join(local, 'Microsoft', 'WinGet', 'Links'), prefix, nodeDir);
    for (const binary of agent.binaries) folders.push(p.join(local, binary), p.join(local, 'Programs', binary));
  } else {
    folders.push(p.join(home, '.npm-global', 'bin'), p.join(home, '.bun', 'bin'));
    if (platform === 'darwin') folders.push('/opt/homebrew/bin');
    else folders.push('/home/linuxbrew/.linuxbrew/bin');
    folders.push('/usr/local/bin', '/usr/bin', prefix ? p.join(prefix, 'bin') : undefined, nodeDir);
  }
  return folders.filter((folder): folder is string => typeof folder === 'string' && folder !== '');
}

/** The names a file of this agent may have in a folder: the bare name on Linux and macOS, name plus PATHEXT on Windows (without extensionless files, which Windows cannot start). */
function fileNames(agent: AgentAdapter, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return agent.binaries;
  const pathext = (env.PATHEXT ?? DEFAULT_PATHEXT).split(';').map((e) => e.trim().toLowerCase()).filter((e) => RUNNABLE_EXTENSIONS.includes(e));
  const extensions = [...new Set([...RUNNABLE_EXTENSIONS.filter((e) => e === '.exe' || e === '.com'), ...pathext, ...RUNNABLE_EXTENSIONS])];
  return agent.binaries.flatMap((binary) => extensions.map((ext) => binary + ext));
}

/**
 * True for the launcher of a desktop application (an Electron or Chromium app such as an IDE), which shares its name with a coding agent's command line
 * program but is a different thing: it opens a window, and cannot be driven the way a CLI is. Such an app ships its Chromium files beside (or one folder
 * above, for a `bin` launcher) the program, so their presence is the sign. It applies to every agent; none is named.
 */
export function isDesktopApp(file: string): boolean {
  const SIGNS = ['chrome_100_percent.pak', 'icudtl.dat', 'resources.pak', 'ffmpeg.dll', 'libffmpeg.so'];
  const folder = path.dirname(file);
  return [folder, path.dirname(folder)].some((dir) => SIGNS.some((sign) => fs.existsSync(path.join(dir, sign))));
}

/** The program files in the PATH folders and the usual install folders. A native .exe is listed before a .cmd launcher. */
function findFiles(agent: AgentAdapter, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string, execPath: string): DetectResult {
  const onPath = (env.PATH ?? env.Path ?? '').split(path.delimiter).map((f) => f.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const folders: string[] = [];
  const seenFolder = new Set<string>();
  for (const folder of [...onPath, ...standardFolders(agent, { env, platform, home, execPath })]) {
    const key = platform === 'win32' ? folder.toLowerCase() : folder;
    if (seenFolder.has(key)) continue;
    seenFolder.add(key);
    folders.push(folder);
  }
  const names = fileNames(agent, env, platform);
  const found: Candidate[] = [];
  const seen = new Set<string>();
  for (const folder of folders) {
    for (const name of names) {
      const file = path.join(folder, name);
      const key = platform === 'win32' ? file.toLowerCase() : file;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        if (isDesktopApp(file)) continue;
        found.push({ path: file });
      } catch {
        // Not here, or not runnable: keep looking.
      }
    }
  }
  const native = (c: Candidate) => /\.(exe|com)$/i.test(c.path) || platform !== 'win32';
  return { candidates: [...found.filter(native), ...found.filter((c) => !native(c))], searched: folders.slice(0, MAX_SEARCHED) };
}

/** The ids of the agents whose program is on this computer (the PATH and the usual folders; WSL is left to Detect, which is slower). */
export function installedAgents(agents: AgentAdapter[], { env = process.env, platform = process.platform, home = os.homedir(), execPath = process.execPath }: DetectOptions = {}): string[] {
  return agents.filter((agent) => findFiles(agent, env, platform, home, execPath).candidates.length > 0).map((agent) => agent.id);
}

/** The agent's command inside each WSL distribution, asked of a login shell so the person's own PATH applies. */
async function inWsl(agent: AgentAdapter, impl: Spawn, timeoutMs: number): Promise<Candidate[]> {
  const listed = await runProgram(impl, 'wsl.exe', ['-l', '-q'], timeoutMs, LOOKUP_MAX_BYTES);
  if (listed.startError || listed.timedOut || listed.code !== 0) return [];
  const distros = lines(listed.output).filter((name) => PLAIN_NAME.test(name) && !name.startsWith('docker-desktop'));
  const lookups = distros.flatMap((distro) =>
    agent.binaries.filter((binary) => PLAIN_NAME.test(binary)).map(async (binary): Promise<Candidate[]> => {
      const answer = await runProgram(impl, 'wsl.exe', ['-d', distro, '-e', 'bash', '-ilc', `command -v ${binary}`], timeoutMs, LOOKUP_MAX_BYTES);
      if (answer.startError || answer.timedOut || answer.code !== 0) return [];
      return lines(answer.output).filter((line) => /^\/\S+$/.test(line)).slice(0, 1).map((found) => ({ path: found, wsl: { distro } }));
    }));
  return (await Promise.all(lookups)).flat();
}

/** Where the agent seems to be installed: its files on the PATH and in the usual folders, and on Windows also inside WSL; and which folders were searched. */
export async function detectAgent(agent: AgentAdapter, { env = process.env, platform = process.platform, spawnImpl = nodeSpawn, timeoutMs = PROBE_TIMEOUT_MS, home = os.homedir(), execPath = process.execPath }: DetectOptions = {}): Promise<DetectResult> {
  const native = findFiles(agent, env, platform, home, execPath);
  const linux = platform === 'win32' && agent.supportsWsl !== false ? await inWsl(agent, spawnImpl, timeoutMs) : [];
  return { candidates: [...native.candidates, ...linux].slice(0, MAX_CANDIDATES), searched: native.searched };
}

/** The candidates alone, for callers that do not show the folders. */
export async function detectCandidates(agent: AgentAdapter, options: DetectOptions = {}): Promise<Candidate[]> {
  return (await detectAgent(agent, options)).candidates;
}
