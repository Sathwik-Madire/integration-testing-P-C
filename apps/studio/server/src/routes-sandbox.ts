import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Router } from 'express';
import { HttpError } from './errors.js';

export interface SandboxRouteDeps {
  repoRoot: string;
  exists: (slug: string) => boolean;
  /** The project's engine and chosen version, from Studio's own record. */
  engineOf: (slug: string) => { engine: string; version: string | null };
  /** The WSL distribution the agent runs in (Settings), or null when it runs on this computer as before. */
  distro: () => string | null;
  /** Runs a program without a shell and answers its output; replaced in tests. */
  run?: (file: string, args: string[]) => Promise<{ code: number; out: string }>;
}

const run = (file: string, args: string[], timeout: number): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });

/**
 * The install card for the agent's sandbox. GET says which tools this project's engine needs there; POST installs them after the person accepts. The agent
 * never calls this (it is outside /agent, so the person's proof is required), and the installer refuses anything that is not on the allow-list.
 */
export function registerSandboxRoutes(api: Router, deps: SandboxRouteDeps): void {
  const tool = (name: string) => path.join(deps.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'sandbox', name);
  const exec = deps.run ?? ((file, args) => run(file, args, 20 * 60_000));

  const needs = async (slug: string) => {
    if (!deps.exists(slug)) throw new HttpError('No such project.', 404);
    const { engine, version } = deps.engineOf(slug);
    const result = await exec(process.execPath, [tool('plan.js'), '--engine', engine, ...(version ? ['--version', version] : [])]);
    if (result.code !== 0) throw new HttpError(`Could not work out the tools for this project: ${result.out.split('\n').pop()}`, 500);
    return (JSON.parse(result.out) as { tools: string[] }).tools;
  };

  api.get('/projects/:slug/sandbox', async (req, res) => {
    const distro = deps.distro();
    res.json({ enabled: distro !== null, distro, tools: distro ? await needs(String(req.params.slug)) : [] });
  });

  api.post('/projects/:slug/sandbox/install', async (req, res) => {
    const distro = deps.distro();
    if (!distro) throw new HttpError('The agent is not set to run in a sandbox. Choose a WSL environment in Settings first.', 409);
    const tools = await needs(String(req.params.slug));
    const result = await exec(process.execPath, [tool('provision.js'), '--tools', tools.join(','), '--target', `wsl:${distro}`]);
    if (result.code !== 0) throw new HttpError(`The tools could not be installed: ${result.out.split('\n').slice(-3).join(' ')}`, 502);
    res.json({ installed: tools });
  });
}
