import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeMigration, migratePegaProjects, PEGA_SCHEMA_VERSION, runLoggedAsActive } from '../src/pega-migrate.js';
import { LEGACY_ENGINE, pegaEngineOnLegacy } from '../src/engines.js';
import { makeEnv, REPO_ROOT, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const ENGINE_JS = path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
const STATE = (slug: string) => path.join(env.store.projectPath(slug), '.agents', 'generation-state.json');
const META = (slug: string) => path.join(env.store.brdPath(slug), '.studio.json');
const readState = (slug: string) => JSON.parse(fs.readFileSync(STATE(slug), 'utf-8')) as { engine: string; stages: Record<string, unknown> };
const deps = (over: Record<string, unknown> = {}) => ({ cfg: { ...env.cfg, repoRoot: REPO_ROOT }, store: env.store, busy: () => false, now: () => new Date('2026-11-15T10:00:00Z'), ...over });

/** An old-style handed-over Pega project: engine `camunda`, the Pega flags, a state written by the real engine.js. */
function legacy(slug = 'cable', { state = true, handedOver = true } = {}) {
  env.store.create(slug, 'Cable', handedOver ? { engine: LEGACY_ENGINE, engineVersion: '8.9' } : {});
  env.store.update(slug, { pega: true, ...(handedOver ? { pegaHandedOver: true } : {}) });
  if (state && handedOver) {
    fs.mkdirSync(env.store.projectPath(slug), { recursive: true });
    execFileSync(process.execPath, [ENGINE_JS, 'init', '--project', env.store.projectPath(slug), '--engine', LEGACY_ENGINE, '--name', 'Cable', '--engine-version', '8.9', '--agentic', 'no'], { cwd: REPO_ROOT });
  }
}

describe('migratePegaProjects', () => {
  it('moves a handed-over project to the Pega engine, with a backup, a state that still validates, and a schema version', () => {
    env = makeEnv();
    legacy();
    const before = fs.readFileSync(STATE('cable'), 'utf-8');
    const stagesBefore = Object.keys(readState('cable').stages);
    const [out] = migratePegaProjects(deps());
    expect(out).toMatchObject({ slug: 'cable', status: 'migrated' });
    expect(readState('cable').engine).toBe(pegaEngineOnLegacy);
    expect(Object.keys(readState('cable').stages)).toEqual(stagesBefore);
    expect(env.store.get('cable')).toMatchObject({ engine: pegaEngineOnLegacy, schemaVersion: PEGA_SCHEMA_VERSION, pega: true, pegaHandedOver: true, engineVersion: '8.9' });
    // The real state engine reads it as the new engine.
    expect(execFileSync(process.execPath, [ENGINE_JS, 'status', '--project', env.store.projectPath('cable'), '--json'], { cwd: REPO_ROOT, encoding: 'utf-8' })).toContain(pegaEngineOnLegacy as string);
    const backup = out.backup as string;
    expect(path.dirname(backup)).toBe(env.cfg.backupsDir);
    expect(backup).toContain('20261115T100000Z');
    expect(fs.readFileSync(path.join(backup, 'generation-state.json'), 'utf-8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(path.join(backup, 'studio.json'), 'utf-8')).engine).toBe(LEGACY_ENGINE);
  });

  it('is idempotent: a second run skips it and writes nothing', () => {
    env = makeEnv();
    legacy();
    migratePegaProjects(deps());
    const state = fs.readFileSync(STATE('cable'), 'utf-8');
    const meta = fs.readFileSync(META('cable'), 'utf-8');
    const backups = fs.readdirSync(env.cfg.backupsDir);
    const [out] = migratePegaProjects(deps());
    expect(out).toMatchObject({ status: 'skipped' });
    expect(out.reason).toContain('already at schema version');
    expect(fs.readFileSync(STATE('cable'), 'utf-8')).toBe(state);
    expect(fs.readFileSync(META('cable'), 'utf-8')).toBe(meta);
    expect(fs.readdirSync(env.cfg.backupsDir)).toEqual(backups);
  });

  it('refuses to touch a project while a run is active, and says why', () => {
    env = makeEnv();
    legacy();
    const state = fs.readFileSync(STATE('cable'), 'utf-8');
    const meta = fs.readFileSync(META('cable'), 'utf-8');
    const [out] = migratePegaProjects(deps({ busy: () => true }));
    expect(out).toMatchObject({ status: 'skipped' });
    expect(out.reason).toContain('run is active');
    expect(fs.readFileSync(STATE('cable'), 'utf-8')).toBe(state);
    expect(fs.readFileSync(META('cable'), 'utf-8')).toBe(meta);
    expect(fs.existsSync(env.cfg.backupsDir)).toBe(false);
  });

  it('leaves a project with a corrupted state untouched, keeps a backup of what was there and reports the failure', () => {
    env = makeEnv();
    legacy();
    fs.writeFileSync(STATE('cable'), '{ half written');
    const meta = fs.readFileSync(META('cable'), 'utf-8');
    const [out] = migratePegaProjects(deps());
    expect(out).toMatchObject({ status: 'failed' });
    expect(out.reason).toContain('not usable');
    expect(fs.readFileSync(STATE('cable'), 'utf-8')).toBe('{ half written');
    expect(fs.readFileSync(META('cable'), 'utf-8')).toBe(meta);
    expect(fs.readFileSync(path.join(out.backup as string, 'generation-state.json'), 'utf-8')).toBe('{ half written');
    // It stays visible: the next run reports it again.
    expect(migratePegaProjects(deps())[0]).toMatchObject({ status: 'failed' });
  });

  it('puts the old files back when the state does not validate after the change', () => {
    env = makeEnv();
    legacy();
    const state = fs.readFileSync(STATE('cable'), 'utf-8');
    const meta = fs.readFileSync(META('cable'), 'utf-8');
    const [out] = migratePegaProjects(deps({ verify: () => 'engine.js status failed: made-up reason' }));
    expect(out).toMatchObject({ status: 'failed' });
    expect(out.reason).toContain('made-up reason');
    expect(out.reason).toContain('put back');
    expect(fs.readFileSync(STATE('cable'), 'utf-8')).toBe(state);
    expect(fs.readFileSync(META('cable'), 'utf-8')).toBe(meta);
  });

  it('leaves a Pega project that is not handed over yet alone: it has no engine and the person chooses at build time', () => {
    env = makeEnv();
    legacy('early', { handedOver: false });
    const meta = fs.readFileSync(META('early'), 'utf-8');
    const [out] = migratePegaProjects(deps());
    expect(out).toMatchObject({ slug: 'early', status: 'skipped' });
    expect(out.reason).toContain('not handed over');
    expect(fs.readFileSync(META('early'), 'utf-8')).toBe(meta);
    expect(env.store.get('early').engine).toBeNull();
  });

  it('migrates the record alone when the build never wrote a state', () => {
    env = makeEnv();
    legacy('nostate', { state: false });
    const [out] = migratePegaProjects(deps());
    expect(out).toMatchObject({ status: 'migrated' });
    expect(env.store.get('nostate')).toMatchObject({ engine: pegaEngineOnLegacy, schemaVersion: PEGA_SCHEMA_VERSION });
  });

  it('dry run reports what would happen and writes nothing at all', () => {
    env = makeEnv();
    legacy();
    legacy('early', { handedOver: false });
    fs.writeFileSync(path.join(env.store.brdPath('early'), 'note.txt'), 'x');
    const snapshot = () => [STATE('cable'), META('cable'), META('early')].map((f) => fs.readFileSync(f, 'utf-8'));
    const before = snapshot();
    const out = migratePegaProjects(deps({ dryRun: true }));
    expect(out.find((o) => o.slug === 'cable')).toMatchObject({ status: 'migrated' });
    expect(out.find((o) => o.slug === 'cable')?.reason).toContain('would move');
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(env.cfg.backupsDir)).toBe(false);
  });

  it('ignores projects that are not Pega projects, and reports one line per Pega project', () => {
    env = makeEnv();
    env.store.create('plain', 'Plain', { engine: LEGACY_ENGINE });
    legacy();
    const out = migratePegaProjects(deps());
    expect(out.map((o) => o.slug)).toEqual(['cable']);
    expect(describeMigration(out)).toEqual([expect.stringContaining('Pega engine migration: cable: migrated')]);
  });

  it('treats a run the chat log still shows as going as active', () => {
    const hub = { read: () => [{ seq: 1, event: { type: 'run', status: 'running' } }] } as never;
    expect(runLoggedAsActive(hub, 'x')).toBe(true);
    expect(runLoggedAsActive({ read: () => [{ seq: 1, event: { type: 'run', status: 'complete' } }] } as never, 'x')).toBe(false);
    expect(runLoggedAsActive({ read: () => [] } as never, 'x')).toBe(false);
  });
});
