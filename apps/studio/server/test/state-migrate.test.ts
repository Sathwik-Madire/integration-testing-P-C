import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migratePegaProjects } from '../src/pega-migrate.js';
import { LEGACY_ENGINE, pegaEngineOnLegacy } from '../src/engines.js';
import { asActor } from '../src/auth/actor.js';
import { Runner } from '../src/runner.js';
import type { StudioSettings } from '../src/settings.js';
import { projectSnapshot } from '../src/snapshot.js';
import {
  describeStateMigration, ensureStateCurrent, inspectStateFormat, migrateProjectState, migrateStateProjects, stateIssueOf, type StateRunner,
} from '../src/state-migrate.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, REPO_ROOT, settle, writeLegacyState, writeState, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const ENGINE_JS = path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
const STATE = (slug: string) => path.join(env.store.projectPath(slug), '.agents', 'generation-state.json');
const read = (slug: string) => JSON.parse(fs.readFileSync(STATE(slug), 'utf-8')) as Record<string, any>;
const bytes = (slug: string) => fs.readFileSync(STATE(slug), 'utf-8');
const engine = (...args: string[]) => execFileSync(process.execPath, [ENGINE_JS, ...args], { cwd: REPO_ROOT, encoding: 'utf-8' });
const deps = (over: Record<string, unknown> = {}) => ({ cfg: { repoRoot: REPO_ROOT }, store: env.store, busy: () => false, ...over });

/** A project whose state the real engine.js made, then rewritten the way engines wrote it before versions: no schemaVersion (and optionally no engine). */
function legacyProject(slug = 'loan', { dropEngine = false, engineName }: { dropEngine?: boolean; engineName?: string } = {}) {
  env.store.create(slug, 'Loan', { engine: LEGACY_ENGINE, engineVersion: '8.9' });
  fs.mkdirSync(env.store.projectPath(slug), { recursive: true });
  engine('init', '--project', env.store.projectPath(slug), '--engine', LEGACY_ENGINE, '--name', 'Loan', '--engine-version', '8.9', '--agentic', 'no');
  const state = read(slug);
  delete state.schemaVersion;
  if (dropEngine) delete state.engine;
  if (engineName) state.engine = engineName;
  fs.writeFileSync(STATE(slug), JSON.stringify(state, null, 2) + '\n');
}

describe('migrating a legacy generation state (engine.js migrate-state, explicit)', () => {
  it('converts a legacy state through the engine, with a backup, and the engine reads it afterwards', () => {
    env = makeEnv();
    legacyProject('loan', { dropEngine: true });
    const before = bytes('loan');
    expect(() => engine('status', '--project', env.store.projectPath('loan'))).toThrow(/legacy/);
    const [out] = migrateStateProjects(deps());
    expect(out).toMatchObject({ slug: 'loan', status: 'migrated' });
    const after = read('loan');
    expect(after.schemaVersion).toBe(1);
    // The missing engine was written down on record, not assumed silently.
    expect(after.engine).toBe(LEGACY_ENGINE);
    expect(after.migrations[0]).toMatchObject({ from: 'legacy', to: 1 });
    expect(out.backup).toBeTruthy();
    expect(fs.readFileSync(out.backup as string, 'utf-8')).toBe(before);
    expect(() => engine('status', '--project', env.store.projectPath('loan'))).not.toThrow();
    expect(describeStateMigration([out])[0]).toContain('State schema migration: loan: migrated');
  });

  it('is idempotent: a second run skips it and writes nothing', () => {
    env = makeEnv();
    legacyProject();
    migrateStateProjects(deps());
    const state = bytes('loan');
    const backups = fs.readdirSync(path.join(env.store.projectPath('loan'), '.agents', 'backups'));
    const [out] = migrateStateProjects(deps());
    expect(out).toMatchObject({ status: 'skipped' });
    expect(out.reason).toContain('already at schemaVersion 1');
    expect(bytes('loan')).toBe(state);
    expect(fs.readdirSync(path.join(env.store.projectPath('loan'), '.agents', 'backups'))).toEqual(backups);
  });

  it('writes nothing on a dry run, and says what it would do', () => {
    env = makeEnv();
    legacyProject();
    const before = bytes('loan');
    const [out] = migrateStateProjects(deps({ dryRun: true }));
    expect(out).toMatchObject({ status: 'migrated' });
    expect(out.reason).toContain('would convert');
    expect(bytes('loan')).toBe(before);
    expect(fs.existsSync(path.join(env.store.projectPath('loan'), '.agents', 'backups'))).toBe(false);
    expect(inspectStateFormat(env.store.projectPath('loan')).kind).toBe('legacy');
  });

  it('refuses while a run is active, and leaves the file as it is', () => {
    env = makeEnv();
    legacyProject();
    const before = bytes('loan');
    const [out] = migrateStateProjects(deps({ busy: () => true }));
    expect(out).toMatchObject({ status: 'skipped' });
    expect(out.reason).toContain('a run is active');
    expect(bytes('loan')).toBe(before);
    expect(ensureStateCurrent({ cfg: { repoRoot: REPO_ROOT }, store: env.store, busy: () => true }, 'loan')).toMatchObject({ status: 'skipped' });
    expect(bytes('loan')).toBe(before);
  });

  it('reports a project the engine refuses as failed, leaves it untouched and keeps the reason visible in the snapshot', () => {
    env = makeEnv();
    legacyProject('loan', { engineName: 'no-such-engine' });
    const before = bytes('loan');
    const [out] = migrateStateProjects(deps());
    expect(out.status).toBe('failed');
    expect(out.reason).toMatch(/Unknown engine 'no-such-engine'/);
    expect(out.reason).toContain('left as it is');
    expect(bytes('loan')).toBe(before);
    const snap = projectSnapshot(env.store, 'loan');
    expect(snap.stateIssue).toMatchObject({ kind: 'needs-migration' });
    expect(snap.stateIssue?.reason).toContain('Unknown engine');
    expect(snap.stages).toHaveLength(1);
    expect(snap.stages[0]).toMatchObject({ status: 'failed', label: 'Needs migration' });
    expect(snap.approval).toBeNull();
    expect(bytes('loan')).toBe(before);
  });

  it('reports a damaged state file as failed instead of guessing', () => {
    env = makeEnv();
    env.store.create('loan', 'Loan', {});
    fs.mkdirSync(path.dirname(STATE('loan')), { recursive: true });
    fs.writeFileSync(STATE('loan'), '{ half written');
    const [out] = migrateStateProjects(deps());
    expect(out).toMatchObject({ status: 'failed' });
    expect(out.reason).toContain('not valid JSON');
    expect(bytes('loan')).toBe('{ half written');
  });

  it('leaves a state from a newer version alone and says why', () => {
    env = makeEnv();
    env.store.create('loan', 'Loan', {});
    writeState(env, 'loan', { schemaVersion: 99, engine: LEGACY_ENGINE, projectName: 'Loan', stages: {} });
    const before = bytes('loan');
    const [out] = migrateStateProjects(deps());
    expect(out.status).toBe('failed');
    expect(out.reason).toContain('schemaVersion');
    expect(bytes('loan')).toBe(before);
    expect(stateIssueOf(env.store.projectPath('loan'))).toMatchObject({ kind: 'unsupported' });
  });

  it('skips projects with no state yet and projects already current', () => {
    env = makeEnv();
    env.store.create('fresh', 'Fresh', {});
    env.store.create('done', 'Done', {});
    writeState(env, 'done', { engine: LEGACY_ENGINE, projectName: 'Done', stages: {} });
    const out = migrateStateProjects(deps());
    expect(out.find((o) => o.slug === 'fresh')).toMatchObject({ status: 'skipped', reason: 'no generation state yet' });
    expect(out.find((o) => o.slug === 'done')).toMatchObject({ status: 'skipped' });
  });
});

describe('the on-open check does not hammer a project that cannot be converted', () => {
  it('tries a failing file once, and again only after the file changes', () => {
    env = makeEnv();
    legacyProject('loan', { engineName: 'no-such-engine' });
    let calls = 0;
    const run: StateRunner = () => { calls++; return { status: 1, output: 'refused' }; };
    const open = () => ensureStateCurrent({ cfg: { repoRoot: REPO_ROOT }, store: env.store, busy: () => false, run }, 'loan');
    expect(open()).toMatchObject({ status: 'failed' });
    expect(open()).toBeNull();
    expect(calls).toBe(1);
    fs.writeFileSync(STATE('loan'), JSON.stringify({ ...read('loan'), note: 'edited by a person' }));
    expect(open()).toMatchObject({ status: 'failed' });
    expect(calls).toBe(2);
  });

  it('converts a legacy project when it is opened', () => {
    env = makeEnv();
    legacyProject();
    expect(ensureStateCurrent({ cfg: { repoRoot: REPO_ROOT }, store: env.store, busy: () => false }, 'loan')).toMatchObject({ status: 'migrated' });
    expect(read('loan').schemaVersion).toBe(1);
    expect(ensureStateCurrent({ cfg: { repoRoot: REPO_ROOT }, store: env.store, busy: () => false }, 'loan')).toBeNull();
  });

  it('treats a failed engine call as failure, never as success', () => {
    env = makeEnv();
    legacyProject();
    const before = bytes('loan');
    expect(migrateProjectState({ repoRoot: REPO_ROOT, projectDir: env.store.projectPath('loan'), run: () => ({ status: 0, output: 'Migrated nothing' }) }).status).toBe('failed');
    expect(migrateProjectState({ repoRoot: REPO_ROOT, projectDir: env.store.projectPath('loan'), run: () => ({ status: null, output: '', error: 'spawn ENOENT' }) }).reason).toContain('could not run');
    expect(bytes('loan')).toBe(before);
  });
});

describe('the snapshot reads legacy and migrated files without writing them', () => {
  it('shows a legacy state as needing migration, never silently as the first engine', () => {
    env = makeEnv();
    env.store.create('loan', 'Loan', {});
    writeLegacyState(env, 'loan', { projectName: 'Loan', stages: { 'implementation-plan': { kind: 'document', status: 'approved', currentVersion: 1, versions: [], revisions: [] } } });
    const before = bytes('loan');
    const snap = projectSnapshot(env.store, 'loan');
    expect(snap.stateIssue?.kind).toBe('needs-migration');
    expect(snap.engine).toBeNull();
    expect(snap.stages.map((s) => s.label)).toEqual(['Needs migration']);
    expect(bytes('loan')).toBe(before);
  });

  it('shows the real stages once the state is current', () => {
    env = makeEnv();
    legacyProject();
    migrateStateProjects(deps());
    const after = bytes('loan');
    const snap = projectSnapshot(env.store, 'loan');
    expect(snap.stateIssue).toBeUndefined();
    expect(snap.engine).toBe(LEGACY_ENGINE);
    expect(snap.stages.length).toBeGreaterThan(3);
    expect(bytes('loan')).toBe(after);
  });
});

describe('a run on a legacy project', () => {
  const setupRunner = (repoRoot: string | undefined) => {
    env = makeEnv(repoRoot ? { repoRoot } : {});
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
    const spawned = fakeSpawn([{ lines: [ev.init('s'), ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
    return { runner, spawned };
  };

  it('does not start when the state cannot be converted, and says why', async () => {
    const { runner, spawned } = setupRunner(undefined);
    writeLegacyState(env, 'loan', { engine: 'no-such-engine', projectName: 'Loan', stages: {} });
    const before = bytes('loan');
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    const last = env.hub.read('loan').map((i) => i.event).flatMap((e) => (e.type === 'message' ? [e.text] : [])).at(-1);
    expect(last).toContain('could not be converted');
    expect(bytes('loan')).toBe(before);
  });
});

describe('order: the state schema is converted before the Pega engine', () => {
  function legacyPega(slug = 'cable') {
    env.store.create(slug, 'Cable', { engine: LEGACY_ENGINE, engineVersion: '8.9' });
    env.store.update(slug, { pega: true, pegaHandedOver: true });
    fs.mkdirSync(env.store.projectPath(slug), { recursive: true });
    engine('init', '--project', env.store.projectPath(slug), '--engine', LEGACY_ENGINE, '--name', 'Cable', '--engine-version', '8.9', '--agentic', 'no');
    const state = read(slug);
    delete state.schemaVersion;
    fs.writeFileSync(STATE(slug), JSON.stringify(state, null, 2) + '\n');
  }
  const pegaDeps = () => ({ cfg: { ...env.cfg, repoRoot: REPO_ROOT }, store: env.store, busy: () => false });

  it('the Pega migration alone refuses a legacy state and puts the files back', () => {
    env = makeEnv();
    legacyPega();
    const before = bytes('cable');
    const [out] = migratePegaProjects(pegaDeps());
    expect(out.status).toBe('failed');
    expect(out.reason).toMatch(/legacy/);
    expect(bytes('cable')).toBe(before);
    expect(env.store.get('cable').engine).toBe(LEGACY_ENGINE);
  });

  it('after the state migration the Pega migration succeeds', () => {
    env = makeEnv();
    legacyPega();
    expect(migrateStateProjects(deps())[0].status).toBe('migrated');
    const [out] = migratePegaProjects(pegaDeps());
    expect(out.status).toBe('migrated');
    expect(read('cable')).toMatchObject({ engine: pegaEngineOnLegacy, schemaVersion: 1 });
    expect(() => engine('status', '--project', env.store.projectPath('cable'))).not.toThrow();
  });
});

describe('the approver reaches the agent run only as the signed-in person who asked', () => {
  const run = async (by: string | undefined, inherited?: string, settingsName?: string) => {
    env = makeEnv();
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    const spawned = fakeSpawn([{ lines: [ev.init('s'), ev.result()] }]);
    const saved = process.env.ORKEST_APPROVER;
    if (inherited === undefined) delete process.env.ORKEST_APPROVER; else process.env.ORKEST_APPROVER = inherited;
    try {
      // A name an older Settings file may still hold is not read.
      const old = { approverName: settingsName } as Partial<StudioSettings>;
      const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => claudeSettings(old));
      runner.send('loan', { text: 'go', engine: 'camunda', ...(by ? { by } : {}) });
      await settle();
    } finally {
      if (saved === undefined) delete process.env.ORKEST_APPROVER; else process.env.ORKEST_APPROVER = saved;
    }
    const call = spawned.calls[0]?.env;
    return { approver: call?.ORKEST_APPROVER, require: call?.ORKEST_REQUIRE_APPROVER };
  };

  it('sets ORKEST_APPROVER from the verified person who asked', async () => {
    expect(await run('Jane Smith')).toEqual({ approver: 'Jane Smith', require: undefined });
  });
  it('with nobody, sets no name and tells the engine to refuse an approval that names no one (never a computer user name)', async () => {
    expect(await run(undefined)).toEqual({ approver: undefined, require: '1' });
  });
  it('never passes on a name from the operator\'s environment, and never reads one from Settings', async () => {
    expect(await run('Jane Smith', 'Ops Account', 'Typed Name')).toEqual({ approver: 'Jane Smith', require: undefined });
    expect(await run(undefined, 'Ops Account', 'Typed Name')).toEqual({ approver: undefined, require: '1' });
  });
  it('takes the person from the request being handled, and keeps them for Studio\'s own follow-up runs of that project', async () => {
    env = makeEnv();
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    const spawned = fakeSpawn([{ lines: [ev.init('s'), ev.result()] }, { lines: [ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => claudeSettings());
    asActor('Carol', () => runner.send('loan', { text: 'go', engine: 'camunda' }));
    await settle();
    expect(spawned.calls[0].env?.ORKEST_APPROVER).toBe('Carol');
    // Studio's own follow-up (an automatic continuation, a queued message) carries the person inside its message: it is on Carol's behalf and nobody else's.
    runner.send('loan', { text: 'continue', engine: 'camunda', by: 'Carol', byAdmin: false });
    await settle();
    expect(spawned.calls[1].env?.ORKEST_APPROVER).toBe('Carol');
    // A bare send outside any request names nobody: a run never takes a person from what ran before it.
    runner.send('loan', { text: 'continue again', engine: 'camunda' });
    await settle();
    expect(spawned.calls[2].env?.ORKEST_APPROVER).toBeUndefined();
    expect(spawned.calls[2].env?.ORKEST_REQUIRE_APPROVER).toBe('1');
  });
});

