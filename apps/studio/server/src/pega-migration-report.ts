import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.js';
import { findPython, PYTHON_MISSING_TEXT } from './python.js';

/**
 * The migration report of a Pega project: what was carried over into the Camunda workflow and how it performs on the chosen runtime.
 * The repository's own tool (.claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py) writes it; Studio asks it to refresh only when an input changed
 * (`--if-stale`), then reads the file back and checks its shape. The tool only reads the project and writes the one report file.
 */
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const SCHEMA_VERSION = 1;
const UNREADABLE = 'The migration report could not be read. Try again in a moment.';

/** One run of the tool: `code` 0 on success, 2 when the project is not a Pega build; `stderr` is shown to the person only for code 2. */
export type ReportRunner = (args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stderr: string }>;

export interface ReportDeps {
  repoRoot: string;
  brdDir: string;
  projectsDir: string;
  slug: string;
  run?: ReportRunner;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function defaultRunner(repoRoot: string): ReportRunner {
  return async (args, env) => {
    const python = findPython(repoRoot).found;
    if (!python) throw new HttpError(PYTHON_MISSING_TEXT, 503);
    const script = path.join(repoRoot, '.claude', 'skills', 'pega-camunda8-e2e-pipeline', 'scripts', 'pega_migration_report.py');
    return new Promise((resolve, reject) => {
      // Arguments go as a list, never through a shell; the slug was already checked by the project store.
      execFile(python.file, [...python.args, '-I', script, ...args], { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf-8', env: { ...process.env, ...env } }, (error, _stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0;
        if (error && (error as { killed?: boolean }).killed) reject(new HttpError('The migration report took too long to prepare. Try again.', 504));
        else resolve({ code, stderr: String(stderr) });
      });
    });
  };
}

/** Throws a plain 500 unless the file has the shape the page draws. Returns the same object. */
export function validateReport(raw: unknown): Record<string, unknown> {
  if (!isObject(raw) || raw.schemaVersion !== SCHEMA_VERSION) throw new HttpError(UNREADABLE, 500);
  const needs = raw.needs;
  const ok = typeof raw.state === 'string' && typeof raw.verdict === 'string' && typeof raw.title === 'string' && isObject(raw.summary) && Array.isArray(raw.workflows)
    && isObject(raw.operational) && Array.isArray((raw.operational as Record<string, unknown>).items) && isObject(raw.performance)
    && isObject((raw.performance as Record<string, unknown>).scenarios) && isObject((raw.performance as Record<string, unknown>).unitTests)
    && Array.isArray(needs) && isObject(raw.technical);
  if (!ok) throw new HttpError(UNREADABLE, 500);
  return raw;
}

/** Refreshes the report when needed and returns it, checked. */
export async function pegaMigrationReport(deps: ReportDeps): Promise<Record<string, unknown>> {
  const projectDir = path.join(deps.projectsDir, deps.slug);
  const graph = path.join(deps.brdDir, deps.slug, 'pega-graph.json');
  const run = deps.run ?? defaultRunner(deps.repoRoot);
  const env = { BRD_DIR: deps.brdDir, PROJECTS_DIR: deps.projectsDir };
  const result = await run(['--project', projectDir, '--pega-graph', graph, '--if-stale'], env);
  if (result.code === 2) throw new HttpError('The Camunda build of this Pega project has not started yet, so there is no migration to report. Build it first.', 409);
  if (result.code !== 0) throw new HttpError('The migration report could not be prepared. Try again; if it keeps failing, run the checks from the Tests tab.', 500);
  const file = path.join(projectDir, `${deps.slug}-pega-migration-report.json`);
  let raw: unknown;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('size');
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    throw new HttpError(UNREADABLE, 500);
  }
  return validateReport(raw);
}
