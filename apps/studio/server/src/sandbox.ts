import path from 'node:path';
import { execFile } from 'node:child_process';
import type { StudioSettings } from './settings.js';

/** Where the sandbox installs an agent's program for its user (.claude/skills/orkest-core/scripts/sandbox/toolchains: npm global prefix of the `agent` user). */
const AGENT_PATHS: Record<string, string> = {
  codex: '/usr/local/bin/orkest-codex',
  claude: '/usr/local/bin/orkest-claude',
};

/** Where the protected environment keeps an agent's program, or null for an agent it has none for. */
export const sandboxExecutable = (agentId: string): string | null => AGENT_PATHS[agentId] ?? null;

/** What a run in the protected environment needs beyond the agent itself: the Linux Python the tools run with, and no cache files written into the read-only tool folders. */
export const sandboxEnv = (): Record<string, string> => ({ ORKEST_PYTHON: '/home/agent/venv/bin/python', VIRTUAL_ENV: '/home/agent/venv', PYTHONDONTWRITEBYTECODE: '1', UV_LINK_MODE: 'copy' });

/** What a run in the protected environment is told about it, so the agent does not try what cannot work there. Python packages go through uv only: it is the fastest and the only installer set up. */
export const SANDBOX_STATEMENT = 'You are running inside a protected Linux environment. Install Python packages with uv only (uv pip install, uv venv, uv run), never pip, pip3 or python -m pip. System software cannot be installed here and is not needed; do not try apt or sudo.';

/** Settings with the agent's Linux path filled in when the person chose the sandbox and left the path empty, so nothing has to be typed. */
export function withSandboxDefaults(settings: StudioSettings): StudioSettings {
  if (!settings.wsl || settings.executablePath || !settings.agentId) return settings;
  const exe = AGENT_PATHS[settings.agentId];
  return exe ? { ...settings, executablePath: exe } : settings;
}

export interface SandboxRequest { distro: string; share: string; engine: string | null; version: string | null; agent: string; repoRoot: string; /** Studio's public approval key (a file on this computer), installed into the environment as root so signed answers can be checked there. */ publicKey?: string }

export const sandboxKey = (r: SandboxRequest): string => [r.distro, r.engine ?? '', r.version ?? '', r.agent].join('|');

/** Makes the sandbox ready (creates it, installs what the project needs, closes it). Answers null when ready, else a plain-words reason. */
export function ensureSandbox(r: SandboxRequest): Promise<string | null> {
  const args = [path.join(r.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'sandbox', 'ensure.js'), '--distro', r.distro, '--share', r.share, '--agent', r.agent, ...(r.engine ? ['--engine', r.engine] : []), ...(r.version ? ['--version', r.version] : []), ...(r.publicKey ? ['--public-key', r.publicKey] : [])];
  return new Promise((resolve) => {
    execFile(process.execPath, args, { timeout: 30 * 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, _out, stderr) => {
      if (!error) return resolve(null);
      resolve(`The protected environment could not be prepared: ${String(stderr).trim().split('\n').pop() || 'no reason given'}`);
    });
  });
}
