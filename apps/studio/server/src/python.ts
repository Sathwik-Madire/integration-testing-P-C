import { createRequire } from 'node:module';
import path from 'node:path';

/** A Python that works: the program to start and the arguments that come before the script (`py -3`). */
export interface PythonCommand {
  file: string;
  args: string[];
  version: string;
  /** Where it came from, in words: "ORKEST_PYTHON", "the .venv folder", "py -3", "python3", "python". */
  label: string;
}

export type PythonLookup = { found: PythonCommand } | { found: null; tried: string[] };

interface Shared {
  resolvePython(options: { repoRoot?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): {
    file: string | null; args: string[]; version: string | null; label: string | null; tried: string[];
  };
  NOT_FOUND_TEXT: string;
}

// The one resolution lives in .claude/skills/orkest-core/scripts/python-resolve.js, so the pipeline's engine.js and Studio always agree.
const shared = createRequire(import.meta.url)(path.resolve(import.meta.dirname, '..', '..', '..', '..', '.claude', 'skills', 'orkest-core', 'scripts', 'python-resolve.js')) as Shared;

/** Said whenever no Python 3 can be found; the same sentence the pipeline's engine prints. */
export const PYTHON_MISSING_TEXT: string = shared.NOT_FOUND_TEXT;

const cache = new Map<string, PythonCommand>();

/** The Python for this repository. A working answer is remembered for the life of the server; a failure is looked up again next time. */
export function findPython(repoRoot: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): PythonLookup {
  const key = `${repoRoot}|${env.ORKEST_PYTHON ?? ''}|${platform}`;
  const known = cache.get(key);
  if (known) return { found: known };
  const result = shared.resolvePython({ repoRoot, env, platform });
  if (!result.file) return { found: null, tried: result.tried };
  const found: PythonCommand = { file: result.file, args: result.args, version: result.version ?? '', label: result.label ?? '' };
  cache.set(key, found);
  return { found };
}
