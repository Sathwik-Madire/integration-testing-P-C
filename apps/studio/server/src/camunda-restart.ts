import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { type CamundaInstall, installFor, launcherPath } from './camunda-install.js';
import { HttpError } from './errors.js';
import { LOOPBACK_HOST } from './config.js';
import { withoutBaoToken } from './openbao/client.js';

/**
 * Restarting the local Camunda 8 Run for the coding agent. The agent's tool rules refuse `kill` and `taskkill`, and the launcher's own `stop`
 * only finds a Camunda that was started from the launcher's folder. Studio does it instead, in its own code, and only to a process that is
 * clearly a Camunda 8 Run (a Java process whose command line names a `camunda-zeebe-<version>` folder inside a c8run folder, or the chosen
 * install's own folder). Nothing else is ever stopped, and the only setting the agent can choose is the clock.
 *
 * Connector secrets travel as a separate argument to the program Studio starts: `env` (the clock) is answered back to whoever asked, secrets never are.
 */

/** The only settings the agent may pass to the restarted Camunda: Zeebe's controllable clock (the reminder-timer tests need it). */
const CLOCK_SETTING = /^ZEEBE_(?:BROKER_)?CLOCK_CONTROLLED$/;

export interface ProcessInfo {
  pid: number;
  command: string;
}

export interface RestartDeps {
  installs: () => CamundaInstall[];
  /** Every running Java or c8run process. */
  processes: () => ProcessInfo[];
  /** Runs the launcher's own stop command in its folder and says whether it ended on its own. */
  stopWithLauncher: (install: CamundaInstall) => boolean;
  kill: (pid: number) => void;
  /** True when the engine answers on the local address. */
  isUp: () => Promise<boolean>;
  start: (install: CamundaInstall, env: Record<string, string>, secrets?: Record<string, string>) => void;
  sleep: (ms: number) => Promise<void>;
}

export interface RestartResult {
  version: string;
  stopped: number[];
  ready: boolean;
  clock: Record<string, string>;
}

const norm = (s: string): string => s.replace(/\\/g, '/').toLowerCase();

/** True for a process that is a Camunda 8 Run engine or its launcher, judged by its command line only. */
export function isCamundaRun(command: string, installs: CamundaInstall[]): boolean {
  const c = norm(command);
  // The engine, and the connectors runtime that Camunda 8 Run starts beside it, both run from a `c8run-<version>` folder.
  if ((/camunda-zeebe-\d+\.\d+\.\d+/.test(c) || /\/c8run-\d+\.\d+\.\d+[/*;"\s]/.test(c)) && c.includes('/c8run')) return true;
  // The connectors runtime also starts from the install's own folder (its classpath is the folder and its custom_connectors folder).
  return installs.some((i) => c.includes(`${norm(i.dir)}/camunda-zeebe-`) || c.includes(`${norm(i.dir)}/custom_connectors`) || c.includes(`${norm(i.dir)}/connectors-application.properties`));
}

/** The clock settings the agent asked for, or an error that names the one it may not set. */
export function clockSettings(body: unknown): Record<string, string> {
  const raw = (body as { env?: unknown } | null)?.env;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError('env must be an object such as {"ZEEBE_CLOCK_CONTROLLED":"true"}.', 400);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!CLOCK_SETTING.test(name) || (value !== 'true' && value !== 'false')) throw new HttpError(`Only the clock setting may be passed (ZEEBE_CLOCK_CONTROLLED set to "true" or "false"); "${name}" is not allowed.`, 400);
    out[name] = value;
  }
  return out;
}

function pick(minor: string | null, deps: RestartDeps): CamundaInstall {
  const installs = deps.installs();
  const install = installFor(installs, minor) ?? installs[0] ?? null;
  if (!install?.runnable) throw new HttpError('No Camunda 8 Run with its start program was found on this computer, so it cannot be controlled from here.', 409);
  return install;
}

/** Stops Camunda 8 Run: the launcher's own stop first, then whatever is still running of it. Returns the process ids Studio had to stop itself. */
export async function stopCamunda(minor: string | null, deps: RestartDeps, waitMs = 30_000): Promise<{ version: string; stopped: number[] }> {
  const install = pick(minor, deps);
  const mine = () => deps.processes().filter((p) => isCamundaRun(p.command, deps.installs()));
  deps.stopWithLauncher(install);
  const stopped: number[] = [];
  for (const p of mine()) {
    deps.kill(p.pid);
    stopped.push(p.pid);
  }
  for (let waited = 0; waited < waitMs && (mine().length > 0 || (await deps.isUp())); waited += 500) await deps.sleep(500);
  if (mine().length > 0 || (await deps.isUp())) throw new HttpError('Camunda 8 Run did not stop within 30 seconds. Close it by hand, then ask again.', 409);
  return { version: install.version, stopped };
}

/** Starts Camunda 8 Run from its own folder and waits until it answers. Refuses when one already answers, so a second copy is never started. */
export async function startCamunda(minor: string | null, env: Record<string, string>, deps: RestartDeps, waitMs = 180_000, secrets: Record<string, string> = {}): Promise<{ version: string; ready: boolean; clock: Record<string, string> }> {
  const install = pick(minor, deps);
  if (await deps.isUp()) throw new HttpError('Camunda 8 Run is already running. Ask for a restart to change its settings.', 409);
  deps.start(install, env, secrets);
  let ready = false;
  for (let waited = 0; waited < waitMs && !ready; waited += 2000) {
    await deps.sleep(2000);
    ready = await deps.isUp();
  }
  return { version: install.version, ready, clock: env };
}

export async function restartCamunda(minor: string | null, env: Record<string, string>, deps: RestartDeps, waitMs = { stop: 30_000, start: 180_000 }, secrets: Record<string, string> = {}): Promise<RestartResult> {
  const { stopped } = await stopCamunda(minor, deps, waitMs.stop);
  const started = await startCamunda(minor, env, deps, waitMs.start, secrets);
  return { ...started, stopped };
}

// ---- The real thing: how the above is done on this computer. ----

/** Every running Java or c8run process with its command line, as this computer reports it. */
export function listProcesses(): ProcessInfo[] {
  const out =
    process.platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'java|c8run' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"], { encoding: 'utf8', windowsHide: true }).stdout
      : spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout;
  if (!out?.trim()) return [];
  if (process.platform !== 'win32') {
    return out.split('\n').flatMap((line) => {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      return m ? [{ pid: Number(m[1]), command: m[2] }] : [];
    });
  }
  try {
    const parsed = JSON.parse(out) as { ProcessId: number; CommandLine: string | null } | { ProcessId: number; CommandLine: string | null }[];
    return (Array.isArray(parsed) ? parsed : [parsed]).filter((p) => p.CommandLine).map((p) => ({ pid: p.ProcessId, command: p.CommandLine as string }));
  } catch {
    return [];
  }
}

/** Ends one process and the processes it started. Only ever called with the id of a process the caller recognised as a Camunda Run. */
export function killProcess(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
}

/** Where Camunda 8 Run says whether it is up. */
export const C8_TOPOLOGY_PATH = '/v2/topology';
/** The address Camunda 8 Run's topology answers at, on the configured port (see runtimePort in runtime.ts). */
export const topologyUrlFor = (port: number): string => `http://${LOOPBACK_HOST}:${port}${C8_TOPOLOGY_PATH}`;

export const realRestartDeps = (installs: () => CamundaInstall[], port: number): RestartDeps => ({
  installs,
  processes: listProcesses,
  stopWithLauncher: (install) => spawnSync(launcherPath(install), ['stop'], { cwd: install.dir, timeout: 60_000, windowsHide: true, stdio: 'ignore' }).status === 0,
  kill: killProcess,
  isUp: async () => {
    try {
      return (await fetch(topologyUrlFor(port), { redirect: 'error', signal: AbortSignal.timeout(3000) })).ok;
    } catch {
      return false;
    }
  },
  start: (install, env, secrets) => {
    const child = spawn(path.join(install.dir, process.platform === 'win32' ? 'c8run.exe' : 'c8run'), ['start'], { cwd: install.dir, env: withoutBaoToken({ ...process.env, ...env, ...secrets }), detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});
