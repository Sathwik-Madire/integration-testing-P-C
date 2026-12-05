import fs from 'node:fs';
import type { StudioSettings } from '../settings.js';
import { resolveProgram, spawnSpec, type SpawnSpec } from './exec.js';
import type { AgentLaunch } from './types.js';

/**
 * How to start the chosen agent, or null when nothing usable is set. An agent inside WSL is started through
 * wsl.exe, which changes into the working folder first; its executable is a Linux path that Windows cannot check.
 * On Windows a .cmd launcher is unwrapped to the program behind it; one that cannot be unwrapped keeps `program`,
 * and {@link spawnCommandFor} then builds the cmd.exe command line (see agents/exec.ts).
 */
export function launchFor(settings: StudioSettings, cwd: string, platform: NodeJS.Platform = process.platform): AgentLaunch | null {
  const exe = settings.executablePath;
  if (exe === null) return null;
  if (settings.wsl) return { file: 'wsl.exe', prefixArgs: ['-d', settings.wsl.distro, '--cd', linuxPathOf(cwd), '-e', exe] };
  try {
    if (!fs.statSync(exe).isFile()) return null;
  } catch {
    return null;
  }
  const program = resolveProgram(exe, { platform });
  return program.kind === 'direct' ? { file: program.file, prefixArgs: program.args } : { file: exe, prefixArgs: [], program };
}

/**
 * `U:\a\b` becomes `/mnt/u/a/b`. WSL would translate a Windows path itself, but in a protected environment the folder is mounted out of the agent's reach and
 * the translation lands there, so the run would start in `/`. A path that is not a drive path is left as it is.
 */
export function linuxPathOf(p: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, '/').replace(/\/+$/, '')}` : p;
}

/** The file and arguments to spawn for a launch plus the agent's own arguments; a plain sentence when it cannot be started. */
export function spawnCommandFor(launch: AgentLaunch, agentArgs: string[], env: NodeJS.ProcessEnv = process.env): SpawnSpec {
  if (launch.program) return spawnSpec(launch.program, agentArgs, env);
  return { file: launch.file, args: [...launch.prefixArgs, ...agentArgs], verbatim: false };
}

/**
 * True when the agent would run inside the protected environment (the WSL sandbox): WSL is chosen, the agent supports it, and the computer is Windows.
 * Linux and macOS have no protected environment yet, so a run there is never protected.
 */
export function runsProtected(settings: StudioSettings, agent: { supportsWsl: boolean }, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && settings.wsl !== null && agent.supportsWsl;
}

/** What a person is told when a coding agent would start outside the protected environment and they have not allowed that. */
export const UNPROTECTED_RUN_TEXT = 'Nothing was started: this run would happen outside the protected environment. Approvals are verified only inside the protected environment. To fix it, turn on "Run through WSL" in Settings (Windows, with a coding agent that supports it). Linux and macOS have no protected environment yet, and some coding agents cannot run in one. For local development only, you can instead turn on "Allow runs outside the protected environment" in Settings.';

/** What a person is told when WSL is chosen for an agent whose run passes Windows paths to it. */
export const wslUnsupportedText = (label: string): string => `${label} has to be the Windows install; WSL is not supported for it.`;
