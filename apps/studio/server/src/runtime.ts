import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { c7ShutdownScript, c7StartScript, type CamundaInstall, detectCamunda7Installs, detectCamundaInstalls, installMatching, launcherPath, minorOf, runtimeInstallNote } from './camunda-install.js';
import { LOOPBACK_HOST } from './config.js';
import { C8_TOPOLOGY_PATH, isCamundaRun, killProcess, listProcesses, type ProcessInfo, type RestartDeps, startCamunda, stopCamunda } from './camunda-restart.js';
import type { RuntimeActionResult, RuntimeFamily, RuntimeState } from '../../shared/types.js';
import { HttpError } from './errors.js';
import { withoutBaoToken } from './openbao/client.js';

/**
 * The local Camunda runtime a project's engine needs, started, stopped and restarted by Studio: Camunda 8 Run (`c8`) and Camunda 7 Run (`c7`).
 * Both answer on port 8080 by default, so they run one at a time: starting one stops the other first and says so in its result. Nothing is
 * ever ended except a process whose command line names a Camunda Run install folder (Camunda 8: the c8run rules in camunda-restart.ts;
 * Camunda 7: the folder of the install being stopped), and every side effect is behind RuntimeDeps so tests run with fakes.
 */

export type { RuntimeFamily };
export const runtimeFamilies: RuntimeFamily[] = ['c8', 'c7'];
export const isRuntimeFamily = (value: unknown): value is RuntimeFamily => typeof value === 'string' && (runtimeFamilies as string[]).includes(value);

/** What each family is called, how a person opens it, and where it is asked whether it runs. The port itself is configuration (see runtimePort). */
interface FamilySpec {
  label: string;
  /** The environment variable that tells Studio the port the runtime answers on. */
  portEnv: string;
  /** The page a person opens, relative to the port. */
  openPath: string;
  /** The address that answers when the engine is up. */
  probePath: string;
  /** Reads the engine's version out of the answer of probePath, or null when the answer does not say. */
  versionOf: (body: unknown) => string | null;
}
const FAMILIES: Record<RuntimeFamily, FamilySpec> = {
  c8: { label: 'Camunda 8 Run', portEnv: 'C8RUN_PORT', openPath: '/operate', probePath: C8_TOPOLOGY_PATH, versionOf: (b) => (typeof (b as { gatewayVersion?: unknown } | null)?.gatewayVersion === 'string' ? (b as { gatewayVersion: string }).gatewayVersion : null) },
  c7: { label: 'Camunda 7 Run', portEnv: 'C7RUN_PORT', openPath: '/camunda/app/', probePath: '/engine-rest/version', versionOf: (b) => (typeof (b as { version?: unknown } | null)?.version === 'string' ? (b as { version: string }).version : null) },
};
/** The port a runtime answers on: its environment variable (a whole number from 1 to 65535), else the shared default (`camundaRun` in configuration/ports.json). */
export function runtimePort(family: RuntimeFamily, defaultPort: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[FAMILIES[family].portEnv]?.trim();
  const port = raw ? Number(raw) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : defaultPort;
}

/** The version a request names: a full version such as 7.24.0 or a minor such as 8.9. Anything else is not a version. */
export const RUNTIME_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
export const versionFromBody = (body: unknown): string | null => {
  const wanted = (body as { version?: unknown } | null)?.version;
  if (wanted === undefined || wanted === null) return null;
  if (typeof wanted !== 'string' || !RUNTIME_VERSION.test(wanted)) throw new HttpError('version must be a version number such as 8.9 or 7.24.0.', 400);
  return wanted;
};

export interface Probe {
  up: boolean;
  /** The version the running engine reports, when it says. */
  version: string | null;
}

export interface RuntimeDeps {
  installs: (family: RuntimeFamily) => CamundaInstall[];
  /** Every running Java or c8run process. */
  processes: () => ProcessInfo[];
  /** Runs the install's own stop (the launcher's `stop`, or the shutdown script) and says whether it ended on its own. */
  runStop: (family: RuntimeFamily, install: CamundaInstall) => boolean;
  kill: (pid: number) => void;
  /** Asks the engine on its local port whether it answers, and which version it says it is. */
  probe: (family: RuntimeFamily) => Promise<Probe>;
  /** True when something accepts connections on the runtime's port. */
  portBusy: (family: RuntimeFamily) => Promise<boolean>;
  start: (family: RuntimeFamily, install: CamundaInstall, env: Record<string, string>, secrets?: Record<string, string>) => void;
  port: (family: RuntimeFamily) => number;
  sleep: (ms: number) => Promise<void>;
}

export type StoppedOther = NonNullable<RuntimeActionResult['stoppedOther']>;
export type RuntimeResult = RuntimeActionResult;
export type RuntimeStatus = RuntimeState;

const other = (family: RuntimeFamily): RuntimeFamily => (family === 'c8' ? 'c7' : 'c8');
const norm = (s: string): string => s.replace(/\\/g, '/').toLowerCase();
const addressOf = (deps: RuntimeDeps, family: RuntimeFamily): string => `http://localhost:${deps.port(family)}${FAMILIES[family].openPath}`;

/** The Camunda 7 Run processes of the installs Studio knows: a command line that holds the install's own folder, and nothing else. */
export function camunda7Processes(processes: ProcessInfo[], installs: CamundaInstall[]): { process: ProcessInfo; install: CamundaInstall }[] {
  const out: { process: ProcessInfo; install: CamundaInstall }[] = [];
  for (const p of processes) {
    const command = norm(p.command);
    const install = installs.find((i) => command.includes(`${norm(i.dir)}/`));
    if (install) out.push({ process: p, install });
  }
  return out;
}

function c8Deps(deps: RuntimeDeps): RestartDeps {
  return {
    installs: () => deps.installs('c8'),
    processes: deps.processes,
    stopWithLauncher: (install) => deps.runStop('c8', install),
    kill: deps.kill,
    isUp: async () => (await deps.probe('c8')).up,
    start: (install, env, secrets) => deps.start('c8', install, env, secrets),
    sleep: deps.sleep,
  };
}

/** What runs now: asked of the port, and of the process list so a Camunda that has not opened its port yet is still seen. */
async function isRunning(family: RuntimeFamily, deps: RuntimeDeps): Promise<{ running: boolean; probe: Probe }> {
  const probe = await deps.probe(family);
  const installs = deps.installs(family);
  const processes = deps.processes();
  const running = probe.up || (family === 'c8' ? processes.some((p) => isCamundaRun(p.command, installs)) : camunda7Processes(processes, installs).length > 0);
  return { running, probe };
}

const SCRIPT_FAILED_GRACE_MS = 5_000;

/** Stops Camunda 7 Run: the install's shutdown script first, then, if it is still alive after the wait, only the processes that run from that install's folder. */
export async function stopCamunda7(wanted: string | null, deps: RuntimeDeps, waitMs = 30_000): Promise<{ version: string | null; stopped: number[]; wasRunning: boolean }> {
  const installs = deps.installs('c7');
  const mine = () => camunda7Processes(deps.processes(), installs);
  const alive = async () => mine().length > 0 || (await deps.probe('c7')).up;
  const before = mine();
  if (before.length === 0 && !(await deps.probe('c7')).up) return { version: null, stopped: [], wasRunning: false };
  // What runs decides which install is stopped: each running install's own shutdown script is used, whatever version the project wants.
  const running = [...new Set(before.map((b) => b.install))];
  const targets = running.length > 0 ? running : [installMatching(installs, wanted) ?? installs.find((i) => i.runnable) ?? null];
  if (targets.some((t) => !t?.runnable)) throw new HttpError('Camunda 7 Run is answering, but Studio did not find the install it runs from, so it cannot stop it. Close it by hand, then ask again.', 409);
  // A shutdown script that fails (on Windows it looks for a console window titled "Camunda Run", which Windows Terminal hides) gets a short grace, not the whole wait.
  const ended = (targets as CamundaInstall[]).map((target) => deps.runStop('c7', target)).every(Boolean);
  const grace = ended ? waitMs : Math.min(waitMs, SCRIPT_FAILED_GRACE_MS);
  for (let waited = 0; waited < grace && (await alive()); waited += 500) await deps.sleep(500);
  const stopped: number[] = [];
  if (await alive()) {
    // The shutdown script did not end it: end only what runs from an install folder.
    for (const { process: p } of mine()) {
      deps.kill(p.pid);
      stopped.push(p.pid);
    }
    for (let waited = 0; waited < 10_000 && (await alive()); waited += 500) await deps.sleep(500);
  }
  if (await alive()) throw new HttpError('Camunda 7 Run did not stop within 30 seconds. Close it by hand, then ask again.', 409);
  return { version: (targets as CamundaInstall[]).map((t) => t.version).join(' and '), stopped, wasRunning: true };
}

/** Starts Camunda 7 Run from its own folder and waits until its REST API answers with the version of that install. */
export async function startCamunda7(wanted: string | null, deps: RuntimeDeps, waitMs = 180_000): Promise<{ version: string; ready: boolean }> {
  const installs = deps.installs('c7');
  const install = wanted === null ? installs.find((i) => i.runnable) ?? null : installMatching(installs, wanted);
  if (!install?.runnable) throw new HttpError(runtimeInstallNote(FAMILIES.c7.label, installs, wanted) ?? 'Camunda 7 Run was not found on this computer.', 409);
  const current = await deps.probe('c7');
  if (current.up) throw new HttpError(current.version === install.version ? `Camunda 7 Run ${install.version} is already running.` : `Camunda 7 Run${current.version ? ` ${current.version}` : ''} is already running. Ask for a restart to run ${install.version}.`, 409);
  deps.start('c7', install, {});
  let ready = false;
  for (let waited = 0; waited < waitMs && !ready; waited += 2000) {
    await deps.sleep(2000);
    const probe = await deps.probe('c7');
    ready = probe.up && probe.version === install.version;
  }
  return { version: install.version, ready };
}

/** Stops the other runtime when it is running, so both never share the port. Never ends a program that is not a Camunda Run. */
async function stopOther(family: RuntimeFamily, deps: RuntimeDeps, waitMs: number): Promise<StoppedOther | null> {
  const o = other(family);
  const { running, probe } = await isRunning(o, deps);
  if (!running) return null;
  // The version that answers says which install runs; Camunda 8 Run's own stop is then the one of that minor version, not just the newest.
  const done = o === 'c8' ? await stopCamunda(probe.version === null ? null : minorOf(probe.version), c8Deps(deps), waitMs) : await stopCamunda7(null, deps, waitMs);
  return { family: o, label: FAMILIES[o].label, version: probe.version ?? done.version, stopped: done.stopped };
}

/** The plain sentence that names the runtime that was stopped to make room, or an empty string. */
const otherNote = (family: RuntimeFamily, stopped: StoppedOther | null, port: number): string =>
  stopped ? `${stopped.label}${stopped.version ? ` ${stopped.version}` : ''} was running and was stopped first, because ${FAMILIES[family].label} uses the same port (${port}) and only one runs at a time. ` : '';

export interface RuntimeOptions {
  /** Camunda 8 only: Zeebe's controllable clock. Answered back as `clock`. */
  env?: Record<string, string>;
  /** Camunda 8 only: the project's connector secrets. Only the started program gets them; never part of a result. */
  secrets?: Record<string, string>;
  /** Refuse an install that is not the version asked for (the default). The agent's older Camunda 8 routes keep the earlier behaviour of using the newest. */
  strict?: boolean;
  waitMs?: { stop: number; start: number };
}

const WAIT = { stop: 30_000, start: 180_000 };

function requireMatching(family: RuntimeFamily, wanted: string | null, deps: RuntimeDeps, strict: boolean): void {
  if (!strict || wanted === null) return;
  const installs = deps.installs(family);
  if (!installMatching(installs, wanted)?.runnable) throw new HttpError(runtimeInstallNote(FAMILIES[family].label, installs, wanted) ?? `${FAMILIES[family].label} was not found on this computer.`, 409);
}

/** Refuses a start when something that is not a Camunda Run holds the port: Studio never stops a program it does not know. */
async function requirePortFree(family: RuntimeFamily, deps: RuntimeDeps): Promise<void> {
  if (await deps.probe(family).then((p) => p.up)) return;
  if (await deps.portBusy(family)) throw new HttpError(`Port ${deps.port(family)} is used by another program that is not ${FAMILIES[family].label}. Studio will not stop it; close it or set ${FAMILIES[family].portEnv} to another port, then ask again.`, 409);
}

export async function startRuntime(family: RuntimeFamily, wanted: string | null, deps: RuntimeDeps, options: RuntimeOptions = {}, action: 'start' | 'restart' = 'start'): Promise<RuntimeResult> {
  const wait = options.waitMs ?? WAIT;
  const env = options.env ?? {};
  if (family === 'c7' && Object.keys(env).length > 0) throw new HttpError('Camunda 7 Run takes no settings from here.', 400);
  requireMatching(family, wanted, deps, options.strict ?? true);
  const stoppedOther = await stopOther(family, deps, wait.stop);
  await requirePortFree(family, deps);
  const done = family === 'c8' ? await startCamunda(wanted === null ? null : minorOf(wanted), env, c8Deps(deps), wait.start, options.secrets) : await startCamunda7(wanted, deps, wait.start);
  const url = addressOf(deps, family);
  const label = FAMILIES[family].label;
  const note = otherNote(family, stoppedOther, deps.port(family));
  const message = done.ready ? `${note}${label} ${done.version} is running at ${url}.` : `${note}${label} ${done.version} was started but did not answer within ${wait.start / 1000} seconds. Ask for its status in a minute.`;
  return { family, action, version: done.version, ready: done.ready, stopped: [], stoppedOther, clock: env, url: done.ready ? url : null, message };
}

export async function stopRuntime(family: RuntimeFamily, wanted: string | null, deps: RuntimeDeps, options: RuntimeOptions = {}): Promise<RuntimeResult> {
  const wait = options.waitMs ?? WAIT;
  const label = FAMILIES[family].label;
  if (family === 'c8') {
    const { running } = await isRunning('c8', deps);
    if (!running) return { family, action: 'stop', version: null, ready: false, stopped: [], stoppedOther: null, clock: {}, url: null, message: `${label} is not running.` };
    const done = await stopCamunda(wanted === null ? null : minorOf(wanted), c8Deps(deps), wait.stop);
    return { family, action: 'stop', version: done.version, ready: false, stopped: done.stopped, stoppedOther: null, clock: {}, url: null, message: `${label} ${done.version} was stopped.` };
  }
  const done = await stopCamunda7(wanted, deps, wait.stop);
  return { family, action: 'stop', version: done.version, ready: false, stopped: done.stopped, stoppedOther: null, clock: {}, url: null, message: done.wasRunning ? `${label} ${done.version} was stopped.` : `${label} is not running.` };
}

export async function restartRuntime(family: RuntimeFamily, wanted: string | null, deps: RuntimeDeps, options: RuntimeOptions = {}): Promise<RuntimeResult> {
  requireMatching(family, wanted, deps, options.strict ?? true);
  const stopped = await stopRuntime(family, wanted, deps, options);
  const started = await startRuntime(family, wanted, deps, options, 'restart');
  return { ...started, stopped: stopped.stopped };
}

/** What runs, which version, and whether it is the one the project needs; asks, never changes anything. */
export async function runtimeStatus(family: RuntimeFamily, wanted: string | null, deps: RuntimeDeps): Promise<RuntimeStatus> {
  const label = FAMILIES[family].label;
  const installs = deps.installs(family);
  const { running, probe } = await isRunning(family, deps);
  const match = installMatching(installs, wanted);
  const problem = runtimeInstallNote(label, installs, wanted);
  const runningVersion = probe.version ?? (running ? (family === 'c7' ? camunda7Processes(deps.processes(), installs)[0]?.install.version : installs.find((i) => deps.processes().some((p) => isCamundaRun(p.command, [i])))?.version) ?? null : null);
  const runningMismatch = running && wanted !== null && runningVersion !== null && (RUNTIME_VERSION.test(wanted) && wanted.split('.').length >= 3 ? runningVersion !== wanted : minorOf(runningVersion) !== minorOf(wanted));
  const o = other(family);
  const otherState = running ? { running: false, probe: { up: false, version: null } as Probe } : await isRunning(o, deps);
  const otherRunning = otherState.running ? { family: o, label: FAMILIES[o].label, version: otherState.probe.version } : null;
  const message = running
    ? runningMismatch
      ? `${label} ${runningVersion} is running, but this project needs ${wanted}.`
      : `${label}${runningVersion ? ` ${runningVersion}` : ''} is running.`
    : problem ?? (otherRunning ? `${label} is not running. ${otherRunning.label} is using port ${deps.port(family)}; starting ${label} stops it first.` : `${label} is not running.`);
  return {
    family, label, port: deps.port(family), running, runningVersion,
    url: running ? addressOf(deps, family) : null,
    wanted, installedVersions: installs.map((i) => i.version), install: match?.runnable ? match.version : null,
    problem, runningMismatch, otherRunning, message,
  };
}

// ---- The real thing: how the above is done on this computer. ----

async function probeUrl(family: RuntimeFamily, port: number): Promise<Probe> {
  try {
    const answer = await fetch(`http://${LOOPBACK_HOST}:${port}${FAMILIES[family].probePath}`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!answer.ok) return { up: false, version: null };
    const body: unknown = await answer.json().catch(() => null);
    return { up: true, version: FAMILIES[family].versionOf(body) };
  } catch {
    return { up: false, version: null };
  }
}

function portAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: LOOPBACK_HOST, port });
    const done = (busy: boolean) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Starts Camunda 7 Run detached from its own folder, with no browser window: start.bat and start.sh open the welcome page only when given no argument. */
function startCamunda7Run(install: CamundaInstall, port: number, defaultPort: number): void {
  // The port is the one thing the scripts take from the environment: Spring reads -Dserver.port from JAVA_OPTS.
  const javaOptions = [process.env.JAVA_OPTS, port !== defaultPort ? `-Dserver.port=${port}` : undefined].filter(Boolean).join(' ');
  const env = withoutBaoToken({ ...process.env, ...(javaOptions ? { JAVA_OPTS: javaOptions } : {}) });
  const script = c7StartScript(install).replace(/\//g, path.sep);
  const child =
    process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', `""${script}" --detached"`], { cwd: install.dir, env, detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true })
      : spawn('bash', [script, '--detached'], { cwd: install.dir, env, detached: true, stdio: 'ignore' });
  child.unref();
}

export function realRuntimeDeps(options: { defaultPort: number; env?: NodeJS.ProcessEnv; installs?: (family: RuntimeFamily) => CamundaInstall[] }): RuntimeDeps {
  const env = options.env ?? process.env;
  const port = (family: RuntimeFamily) => runtimePort(family, options.defaultPort, env);
  return {
    installs: options.installs ?? ((family) => (family === 'c8' ? detectCamundaInstalls({ env }) : detectCamunda7Installs({ env }))),
    processes: listProcesses,
    runStop: (family, install) => {
      const script = family === 'c8' ? launcherPath(install) : c7ShutdownScript(install);
      const result =
        family === 'c8'
          ? spawnSync(script, ['stop'], { cwd: install.dir, timeout: 60_000, windowsHide: true, stdio: 'ignore' })
          : process.platform === 'win32'
            ? spawnSync('cmd.exe', ['/d', '/s', '/c', `""${script.replace(/\//g, path.sep)}""`], { cwd: install.dir, timeout: 60_000, windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true })
            : spawnSync('bash', [script], { cwd: install.dir, timeout: 60_000, stdio: 'ignore' });
      return result.status === 0;
    },
    kill: killProcess,
    probe: (family) => probeUrl(family, port(family)),
    portBusy: (family) => portAccepts(port(family)),
    start: (family, install, startEnv, secrets) => {
      if (family === 'c7') return startCamunda7Run(install, port(family), options.defaultPort);
      const child = spawn(path.join(install.dir, process.platform === 'win32' ? 'c8run.exe' : 'c8run'), ['start'], { cwd: install.dir, env: withoutBaoToken({ ...process.env, ...startEnv, ...secrets }), detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    },
    port,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
