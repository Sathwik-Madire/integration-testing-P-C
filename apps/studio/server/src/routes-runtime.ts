import type express from 'express';
import type { Router } from 'express';
import { clockSettings } from './camunda-restart.js';
import { runtimeFamilyOf } from './engines.js';
import { HttpError } from './errors.js';
import { isRuntimeFamily, restartRuntime, runtimeStatus, startRuntime, stopRuntime, versionFromBody, type RuntimeDeps, type RuntimeFamily, type RuntimeOptions, type RuntimeResult, type RuntimeStatus } from './runtime.js';

/** Only one start, stop or restart runs at a time across both runtimes: they share a port. */
export interface RuntimeLock {
  busy: boolean;
}

export interface RuntimeRouteDeps {
  runtime: RuntimeDeps;
  lock: RuntimeLock;
  exists: (slug: string) => boolean;
  /** The engine and the version a project records (its record, else its state file). */
  project: (slug: string) => { engine: string | null; engineVersion: string | null };
  /** The version a request without one is about: the registry's default of the engines that use the family. */
  defaultVersion: (family: RuntimeFamily) => string | null;
  /** The connector secrets Camunda 8 Run is started with for a project. Passed to the start only; never part of an answer. */
  secrets: (slug: string) => Record<string, string>;
  /** The same for the project an agent's request names; throws when the name is not a project. */
  agentSecrets: (body: unknown) => Record<string, string>;
}

const ACTIONS = ['start', 'stop', 'restart'] as const;
type Action = (typeof ACTIONS)[number];
const isAction = (value: unknown): value is Action => typeof value === 'string' && (ACTIONS as readonly string[]).includes(value);

/** Runs one lifecycle action under the lock, so a second request while the first still runs is refused in plain words. */
async function locked<T>(lock: RuntimeLock, run: () => Promise<T>): Promise<T> {
  if (lock.busy) throw new HttpError('A Camunda runtime is being stopped or started right now. Wait for that to finish.', 409);
  lock.busy = true;
  try {
    return await run();
  } finally {
    lock.busy = false;
  }
}

function perform(action: Action, family: RuntimeFamily, wanted: string | null, deps: RuntimeDeps, options: RuntimeOptions): Promise<RuntimeResult> {
  return action === 'start' ? startRuntime(family, wanted, deps, options) : action === 'stop' ? stopRuntime(family, wanted, deps, options) : restartRuntime(family, wanted, deps, options);
}

/**
 * Starting, stopping and restarting the local Camunda runtime of a project's engine (Camunda 8 Run or Camunda 7 Run):
 * `/agent/runtime/:family/<start|stop|restart|status>` for the coding agent (Studio does what the agent's tool rules refuse), and
 * `/projects/:slug/runtime` for the person. A project's family comes from its engine's own requirements, never from an id.
 * Studio ends only processes that run from a Camunda Run install folder, and a request names no path, only an optional version.
 */
export function registerRuntimeRoutes(api: Router, deps: RuntimeRouteDeps): void {
  api.post('/agent/runtime/:family/:action', async (req: express.Request, res: express.Response) => {
    const { family, action } = req.params;
    if (!isRuntimeFamily(family)) throw new HttpError('Unknown runtime. Use c8 (Camunda 8 Run) or c7 (Camunda 7 Run).', 404);
    if (action !== 'status' && !isAction(action)) throw new HttpError('Unknown action. Use start, stop, restart or status.', 404);
    const wanted = versionFromBody(req.body) ?? deps.defaultVersion(family);
    if (action === 'status') {
      res.json(await runtimeStatus(family, wanted, deps.runtime));
      return;
    }
    const env = clockSettings(req.body);
    const secrets = family === 'c8' && action !== 'stop' ? deps.agentSecrets(req.body) : {};
    res.json(await locked(deps.lock, () => perform(action as Action, family, wanted, deps.runtime, { env, secrets })));
  });

  api.get('/projects/:slug/runtime', async (req, res) => {
    const slug = String(req.params.slug);
    if (!deps.exists(slug)) throw new HttpError('That project does not exist.', 404);
    const { engine, engineVersion } = deps.project(slug);
    const family = runtimeFamilyOf(engine);
    // A project whose engine needs no local runtime has nothing to show.
    if (family === null) {
      res.json({ available: false });
      return;
    }
    const status: RuntimeStatus = await runtimeStatus(family, engineVersion ?? deps.defaultVersion(family), deps.runtime);
    res.json({ available: true, ...status });
  });

  api.post('/projects/:slug/runtime/:action', async (req, res) => {
    const { action } = req.params;
    const slug = String(req.params.slug);
    if (!isAction(action)) throw new HttpError('Unknown action. Use start, stop or restart.', 404);
    if (!deps.exists(slug)) throw new HttpError('That project does not exist.', 404);
    const { engine, engineVersion } = deps.project(slug);
    const family = runtimeFamilyOf(engine);
    if (family === null) throw new HttpError('This project does not run on a local Camunda runtime.', 404);
    const wanted = engineVersion ?? deps.defaultVersion(family);
    const secrets = family === 'c8' && action !== 'stop' ? deps.secrets(slug) : {};
    res.json(await locked(deps.lock, () => perform(action, family, wanted, deps.runtime, { secrets })));
  });
}
