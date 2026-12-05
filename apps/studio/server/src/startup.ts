import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, type StudioConfig } from './config.js';
import { olderThan } from './version.js';

const FALLBACK_NODE = '22.18';

/** The oldest Node Studio runs on: `engines.node` of apps/studio/package.json, so there is one number to change. */
export function nodeMinimum(repoRoot: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps', 'studio', 'package.json'), 'utf-8')) as { engines?: { node?: string } };
    return /(\d+\.\d+(?:\.\d+)?)/.exec(pkg.engines?.node ?? '')?.[1] ?? FALLBACK_NODE;
  } catch {
    return FALLBACK_NODE;
  }
}

export interface PreflightOptions {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  /** Replaced in tests; read from package.json otherwise. */
  minimumNode?: string;
}

export interface PreflightResult {
  cfg: StudioConfig | null;
  /** One plain sentence (or two) saying what is wrong and what to do; null when all is well. */
  problem: string | null;
}

/**
 * Checks what Studio needs before it listens: Node, the settings in the environment, the repository folders and the
 * upload folder. Anything wrong comes back as plain words, never as a stack trace.
 */
export function preflight({ env = process.env, nodeVersion = process.versions.node, minimumNode }: PreflightOptions = {}): PreflightResult {
  let cfg: StudioConfig;
  try {
    cfg = loadConfig(env);
  } catch (error) {
    return { cfg: null, problem: (error as Error).message };
  }
  const minimum = minimumNode ?? nodeMinimum(cfg.repoRoot);
  if (olderThan(nodeVersion, minimum)) {
    return { cfg: null, problem: `Studio needs Node ${minimum} or newer, and this computer has Node ${nodeVersion}. Install a newer Node from nodejs.org (or run "nvm use" in the project folder) and start Studio again.` };
  }
  if (!fs.existsSync(path.join(cfg.repoRoot, '.claude', 'skills'))) {
    return { cfg: null, problem: `Studio cannot find the Orkest-AI skills folder (.claude/skills) in ${cfg.repoRoot}. Start Studio from the Orkest-AI repository, or set STUDIO_REPO_ROOT to its folder.` };
  }
  for (const [name, dir] of [['BRD_DIR', cfg.brdDir]] as const) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      return { cfg: null, problem: `Studio cannot create the folder for uploads (${name}) at ${dir}: ${(error as NodeJS.ErrnoException).code ?? 'unknown reason'}. Choose a folder you can write to by setting ${name}.` };
    }
  }
  return { cfg, problem: null };
}

/** A plain sentence for an error from listen(). */
export function describeListenError(error: NodeJS.ErrnoException, port: number, host: string): string {
  if (error.code === 'EADDRINUSE') {
    return `Port ${port} is already in use. Studio may already be running: try http://${host}:${port}. Otherwise set STUDIO_PORT to another number (for example ${port + 1}) and start Studio again.`;
  }
  if (error.code === 'EACCES') return `This computer does not allow Studio to use port ${port}. Set STUDIO_PORT to a number above 1024 and start Studio again.`;
  return `Studio could not start listening on ${host}:${port} (${error.code ?? 'unknown reason'}). Try another port by setting STUDIO_PORT.`;
}
