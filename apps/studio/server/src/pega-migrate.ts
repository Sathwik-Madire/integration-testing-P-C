import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT, type StudioConfig } from './config.js';
import { LEGACY_ENGINE, pegaEngineOnLegacy } from './engines.js';
import type { EventHub } from './hub.js';
import type { ProjectMeta, ProjectStore } from './projects.js';

/**
 * One-time, versioned move of the Pega projects that were handed over before the Pega engines existed. They were tracked as engine `camunda` plus the `pega` and
 * `pegaHandedOver` flags; from schema version 2 their engine is `pega-camunda8` (the stages are identical, so nothing else changes). Each project is handled on its own:
 * a backup of the two files first, the state checked with `engine.js status` after the change, and the old files put back if anything fails. Safe to run again: a project
 * already at the version is skipped. Nothing is changed silently: every project gets a line saying what happened and why.
 */
export const PEGA_SCHEMA_VERSION = 2;
/** The engine old handed-over projects were recorded as, and the Pega engine built on it; both from the engine registry. */
const FROM_ENGINE: string = LEGACY_ENGINE;
export const PEGA_MIGRATED_ENGINE: string = pegaEngineOnLegacy ?? '';
if (PEGA_MIGRATED_ENGINE === '') throw new Error(`The engine registry has no Pega engine built on "${LEGACY_ENGINE}", so handed-over Pega projects cannot be migrated.`);

export type MigrationStatus = 'migrated' | 'skipped' | 'failed';
export interface MigrationOutcome { slug: string; status: MigrationStatus; reason: string; backup?: string }

export interface PegaMigrationDeps {
  cfg: Pick<StudioConfig, 'brdDir' | 'projectsDir' | 'backupsDir' | 'repoRoot'>;
  store: ProjectStore;
  /** True while the project has a run going, waiting or queued; such a project is not touched. */
  busy: (slug: string) => boolean;
  /** Writes nothing when true: reports what would happen. */
  dryRun?: boolean;
  now?: () => Date;
  /** Checks that the state still validates; the default runs `engine.js status`. Returns null when fine, else the reason. */
  verify?: (projectDir: string) => string | null;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function verifyWithEngine(repoRoot: string): (projectDir: string) => string | null {
  return (projectDir) => {
    const r = spawnSync(process.execPath, [path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), 'status', '--project', projectDir], { cwd: repoRoot, encoding: 'utf-8', timeout: 30_000, windowsHide: true });
    if (r.error) return `engine.js status could not run: ${r.error.message}`;
    return r.status === 0 ? null : `engine.js status failed: ${`${r.stderr ?? ''}${r.stdout ?? ''}`.trim().slice(-300)}`;
  };
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
}

export function migratePegaProjects(deps: PegaMigrationDeps): MigrationOutcome[] {
  const { cfg, store } = deps;
  const now = deps.now ?? (() => new Date());
  const verify = deps.verify ?? verifyWithEngine(cfg.repoRoot);
  const outcomes: MigrationOutcome[] = [];
  const done = (slug: string, status: MigrationStatus, reason: string, backup?: string) => outcomes.push({ slug, status, reason, ...(backup !== undefined && { backup }) });

  for (const listed of store.list()) {
    const slug = listed.slug;
    if (listed.pega !== true) continue;
    let meta: ProjectMeta;
    try { meta = store.get(slug); } catch { done(slug, 'failed', 'the project record could not be read'); continue; }
    if (meta.pegaHandedOver !== true) { done(slug, 'skipped', 'not handed over yet: it has no engine, and the person chooses the target when building'); continue; }
    if ((meta.schemaVersion ?? 0) >= PEGA_SCHEMA_VERSION) { done(slug, 'skipped', `already at schema version ${meta.schemaVersion} (engine ${meta.engine})`); continue; }
    if (meta.engine !== FROM_ENGINE) { done(slug, 'failed', `its engine is ${meta.engine === null ? 'not set' : `"${meta.engine}"`}, not "${FROM_ENGINE}", so Studio does not know how to move it`); continue; }
    if (deps.busy(slug)) { done(slug, 'skipped', 'a run is active; it is tried again at the next start'); continue; }

    const metaFile = path.join(store.brdPath(slug), '.studio.json');
    const projectDir = store.projectPath(slug);
    const stateFile = path.join(projectDir, LAYOUT.state, 'generation-state.json');
    const hasState = fs.existsSync(stateFile);
    let backupDir = '';
    const backup = (): void => {
      backupDir = path.join(cfg.backupsDir, `${slug}-pega-engine-migration-${stamp(now())}`);
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(metaFile, path.join(backupDir, 'studio.json'));
      if (hasState) fs.copyFileSync(stateFile, path.join(backupDir, 'generation-state.json'));
      fs.writeFileSync(path.join(backupDir, 'README.txt'), `Before moving "${slug}" from engine "${FROM_ENGINE}" to "${PEGA_MIGRATED_ENGINE}" (schema version ${PEGA_SCHEMA_VERSION}).\nstudio.json was ${path.relative(cfg.repoRoot, metaFile)}; generation-state.json was ${path.relative(cfg.repoRoot, stateFile)}. Copy them back to restore.\n`);
    };

    let newState: string | null = null;
    if (hasState) {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as Record<string, unknown>;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || typeof parsed.stages !== 'object' || parsed.stages === null) throw new Error('it has no stages');
        // A state file with no engine predates engines and describes Camunda 8, as the state engine reads it.
        if (parsed.engine !== undefined && parsed.engine !== FROM_ENGINE) throw new Error(`its engine is "${String(parsed.engine)}"`);
        newState = JSON.stringify({ ...parsed, engine: PEGA_MIGRATED_ENGINE, updatedAt: now().toISOString() }, null, 2) + '\n';
      } catch (e) {
        // The files are backed up although nothing is changed, so the person has them beside the reason.
        if (!deps.dryRun) {
          try { backup(); } catch { /* the reason below stands */ }
        }
        done(slug, 'failed', `the generation state is not usable (${messageOf(e)}); the project was left as it is`, backupDir === '' ? undefined : backupDir);
        continue;
      }
    }
    if (deps.dryRun) {
      done(slug, 'migrated', `would move engine "${FROM_ENGINE}" to "${PEGA_MIGRATED_ENGINE}" and set schema version ${PEGA_SCHEMA_VERSION}${hasState ? '' : ' (no generation state yet; only the project record changes)'}`);
      continue;
    }
    try {
      backup();
    } catch (e) {
      done(slug, 'failed', `the backup could not be written (${messageOf(e)}); the project was left as it is`);
      continue;
    }
    const original = hasState ? fs.readFileSync(stateFile, 'utf-8') : null;
    try {
      if (newState !== null) {
        writeAtomic(stateFile, newState);
        const problem = verify(projectDir);
        if (problem !== null) throw new Error(problem);
      }
      store.update(slug, { engine: PEGA_MIGRATED_ENGINE, schemaVersion: PEGA_SCHEMA_VERSION });
      done(slug, 'migrated', `engine "${FROM_ENGINE}" is now "${PEGA_MIGRATED_ENGINE}" (schema version ${PEGA_SCHEMA_VERSION})`, backupDir);
    } catch (e) {
      let restored = true;
      try { if (original !== null) writeAtomic(stateFile, original); } catch { restored = false; }
      try { fs.copyFileSync(path.join(backupDir, 'studio.json'), metaFile); } catch { restored = false; }
      done(slug, 'failed', `${messageOf(e)}; the previous files were put back${restored ? '' : ' (but not all of them could be: restore them from the backup)'}`, backupDir);
    }
  }
  return outcomes;
}

/** One line per project for the log; none when there was no Pega project. */
export const describeMigration = (outcomes: MigrationOutcome[]): string[] =>
  outcomes.map((o) => `Pega engine migration: ${o.slug}: ${o.status}: ${o.reason}${o.backup ? ` (backup ${o.backup})` : ''}`);

/** True when the project's chat log says a run is going or queued; the command line cannot see a running Studio's memory, only this record. */
export function runLoggedAsActive(hub: Pick<EventHub, 'read'>, slug: string): boolean {
  const last = hub.read(slug).filter((item) => item.event.type === 'run').at(-1)?.event;
  return last?.type === 'run' && (last.status === 'running' || last.status === 'queued');
}
