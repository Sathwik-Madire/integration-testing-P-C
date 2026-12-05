import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { StudioConfig } from './config.js';
import { CURRENT_STATE_SCHEMA_VERSION } from './engines.js';
import type { ProjectStore } from './projects.js';
import type { MigrationOutcome } from './pega-migrate.js';

/**
 * The generation state's file layout is versioned by the state engine (`schemaVersion`). A state written before versions existed is "legacy":
 * every engine.js command refuses it, and the only way forward is `engine.js migrate-state` (idempotent, backs the file up, records what it
 * assumed, refuses an unknown engine, stage or future version). Studio never converts a file itself and never reads a legacy one as if it were
 * current: it asks the engine to do it, explicitly, at start, when a project is opened and before a run, and shows the result.
 */
export const STATE_FILE = ['.agents', 'generation-state.json'] as const;

export type StateFormat =
  | { kind: 'none' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'legacy' }
  | { kind: 'current'; version: number }
  /** A schemaVersion that is not a whole number from 1 up to the one this repository's engine understands. */
  | { kind: 'unsupported'; reason: string };

const stateFile = (projectDir: string) => path.join(projectDir, ...STATE_FILE);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reads (never writes) the state file far enough to tell which layout it has. */
export function inspectStateFormat(projectDir: string): StateFormat {
  let text: string;
  try {
    text = fs.readFileSync(stateFile(projectDir), 'utf-8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable', reason: `the generation state could not be read (${messageOf(e)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable', reason: 'the generation state is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'unreadable', reason: 'the generation state is not a JSON object' };
  const version = (parsed as Record<string, unknown>).schemaVersion;
  if (version === undefined) return { kind: 'legacy' };
  if (typeof version === 'number' && Number.isInteger(version) && version >= 1 && version <= CURRENT_STATE_SCHEMA_VERSION) return { kind: 'current', version };
  const shown = JSON.stringify(version);
  return {
    kind: 'unsupported',
    reason: typeof version === 'number' && Number.isInteger(version) && version > CURRENT_STATE_SCHEMA_VERSION
      ? `the generation state has schemaVersion ${shown}, newer than this repository's tools understand (${CURRENT_STATE_SCHEMA_VERSION}); update the Orkest-AI tools, the file is left untouched`
      : `the generation state has an invalid schemaVersion (${shown})`,
  };
}

/** What a project's snapshot shows when its state cannot be used as it is. */
export interface StateIssue { kind: 'needs-migration' | 'unsupported'; reason: string }

/** The last failed attempt per project folder, with the file it failed on: the same file is not retried on every page open, a changed one is. */
const failures = new Map<string, { reason: string; fingerprint: string }>();

function fingerprintOf(projectDir: string): string {
  try {
    const s = fs.statSync(stateFile(projectDir));
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

const NEEDS_MIGRATION = 'This project was started before its progress file was versioned, so the pipeline refuses it until it is converted. Studio converts it with `engine.js migrate-state` (a backup is kept) when it starts, when you open the project and before a run.';

/** The state's problem for the snapshot, or null when it is usable. Reads only. */
export function stateIssueOf(projectDir: string): StateIssue | null {
  const format = inspectStateFormat(projectDir);
  if (format.kind === 'legacy') {
    const failed = failures.get(projectDir);
    return { kind: 'needs-migration', reason: failed ? `Converting it failed: ${failed.reason}. The project was left as it was.` : NEEDS_MIGRATION };
  }
  if (format.kind === 'unsupported') return { kind: 'unsupported', reason: `${format.reason.charAt(0).toUpperCase()}${format.reason.slice(1)}.` };
  return null;
}

export type StateRunner = (args: string[]) => { status: number | null; output: string; error?: string };

function engineRunner(repoRoot: string): StateRunner {
  return (args) => {
    const r = spawnSync(process.execPath, [path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), ...args], { cwd: repoRoot, encoding: 'utf-8', timeout: 30_000, windowsHide: true });
    return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim(), ...(r.error ? { error: r.error.message } : {}) };
  };
}

export interface MigrateOneInput {
  repoRoot: string;
  projectDir: string;
  dryRun?: boolean;
  /** Replaces the call to engine.js (tests). */
  run?: StateRunner;
}
export type StateOutcome = Omit<MigrationOutcome, 'slug'>;

const lastLines = (text: string, n = 3) => text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, n).join(' ');

/**
 * Brings one project's state forward with `engine.js migrate-state`. The caller has already made sure no run is going. Nothing is done for a state
 * that is current or absent; a failure leaves the file as the engine left it (it writes only after its own validation) and is remembered for the snapshot.
 */
export function migrateProjectState(input: MigrateOneInput): StateOutcome {
  const { projectDir } = input;
  const format = inspectStateFormat(projectDir);
  if (format.kind === 'none') return { status: 'skipped', reason: 'no generation state yet' };
  if (format.kind === 'current') return { status: 'skipped', reason: `already at schemaVersion ${format.version}` };
  const run = input.run ?? engineRunner(input.repoRoot);
  const fingerprint = fingerprintOf(projectDir);
  const fail = (reason: string): StateOutcome => {
    if (!input.dryRun) failures.set(projectDir, { reason, fingerprint });
    return { status: 'failed', reason: `${reason}; the project was left as it is` };
  };
  if (format.kind === 'unreadable') return fail(format.reason);
  // Legacy, or a schemaVersion the engine alone judges (it refuses an invalid or newer one and says why).
  const result = run(['migrate-state', '--project', projectDir, ...(input.dryRun ? ['--dry-run'] : [])]);
  if (result.error) return fail(`engine.js migrate-state could not run: ${result.error}`);
  if (result.status !== 0) return fail(`engine.js migrate-state refused: ${lastLines(result.output) || `exit code ${result.status}`}`);
  if (input.dryRun) return { status: 'migrated', reason: `would convert the generation state to schemaVersion ${CURRENT_STATE_SCHEMA_VERSION}` };
  // Trust the file, not the exit code alone.
  const after = inspectStateFormat(projectDir);
  if (after.kind !== 'current') return fail('engine.js migrate-state reported success but the state is still not at a current schemaVersion');
  failures.delete(projectDir);
  const backup = /Backup:\s*(.+)/.exec(result.output)?.[1]?.trim();
  return { status: 'migrated', reason: `generation state converted to schemaVersion ${after.version}`, ...(backup ? { backup } : {}) };
}

export interface StateMigrationDeps {
  cfg: Pick<StudioConfig, 'repoRoot'>;
  store: ProjectStore;
  /** True while the project has a run going, waiting or queued; such a project is not touched. */
  busy: (slug: string) => boolean;
  dryRun?: boolean;
  run?: StateRunner;
}

/** Every project, one outcome each. Run before the Pega engine migration, which reads state through `engine.js status`. */
export function migrateStateProjects(deps: StateMigrationDeps): MigrationOutcome[] {
  const out: MigrationOutcome[] = [];
  for (const { slug } of deps.store.list()) {
    const projectDir = deps.store.projectPath(slug);
    const format = inspectStateFormat(projectDir);
    if (format.kind === 'none' || format.kind === 'current') {
      out.push({ slug, ...migrateProjectState({ repoRoot: deps.cfg.repoRoot, projectDir, dryRun: deps.dryRun, run: deps.run }) });
      continue;
    }
    if (deps.busy(slug)) {
      out.push({ slug, status: 'skipped', reason: 'a run is active; it is tried again when the project is opened or at the next start' });
      continue;
    }
    out.push({ slug, ...migrateProjectState({ repoRoot: deps.cfg.repoRoot, projectDir, dryRun: deps.dryRun, run: deps.run }) });
  }
  return out;
}

/**
 * The on-open check: converts this one project when its state is legacy, unless a run is active or the same unchanged file already failed (it is
 * not retried on every page load). Returns null when there was nothing to do.
 */
export function ensureStateCurrent(deps: Omit<StateMigrationDeps, 'store' | 'dryRun'> & { store: ProjectStore }, slug: string): MigrationOutcome | null {
  const projectDir = deps.store.projectPath(slug);
  if (inspectStateFormat(projectDir).kind !== 'legacy') return null;
  if (deps.busy(slug)) return { slug, status: 'skipped', reason: 'a run is active' };
  const known = failures.get(projectDir);
  if (known && known.fingerprint === fingerprintOf(projectDir)) return null;
  return { slug, ...migrateProjectState({ repoRoot: deps.cfg.repoRoot, projectDir, run: deps.run }) };
}

/** One line per project for the log. */
export const describeStateMigration = (outcomes: MigrationOutcome[]): string[] =>
  outcomes.map((o) => `State schema migration: ${o.slug}: ${o.status}: ${o.reason}${o.backup ? ` (backup ${o.backup})` : ''}`);
