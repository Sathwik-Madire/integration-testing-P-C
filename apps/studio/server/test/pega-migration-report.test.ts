import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { validateReport, type ReportRunner } from '../src/pega-migration-report.js';
import { findPython } from '../src/python.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, REPO_ROOT, TEST_HOST, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const GOOD = {
  schemaVersion: 1, state: 'ready', title: 'Migration to Camunda 7', verdict: '1 of 1 Pega steps are migrated.', summary: {}, workflows: [],
  operational: { items: [] }, performance: { scenarios: {}, unitTests: {} }, needs: [], technical: {},
};

function build(runner: ReportRunner) {
  env = makeEnv();
  const spawned = fakeSpawn([]);
  const run = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner: run, readSettings: claudeSettings, checkDocuments: checkNothing, pegaReportRunner: runner });
  return { get: (url: string) => request(app).get(url).set('Host', TEST_HOST) };
}

const reportFile = (slug: string) => path.join(env.store.projectPath(slug), `${slug}-pega-migration-report.json`);
function pegaProject(slug = 'cable') {
  env.store.create(slug, 'Cable', {});
  env.store.update(slug, { pega: true, pegaHandedOver: true });
  fs.mkdirSync(env.store.projectPath(slug), { recursive: true });
}
const writes = (body: unknown): ReportRunner => async () => { fs.writeFileSync(reportFile('cable'), JSON.stringify(body)); return { code: 0, stderr: '' }; };

describe('GET /api/projects/:slug/pega-migration-report', () => {
  it('answers 404 in plain words for a project that did not start from Pega, and for an unknown one', async () => {
    const { get } = build(async () => ({ code: 0, stderr: '' }));
    env.store.create('plain', 'Plain', {});
    const res = await get('/api/projects/plain/pega-migration-report');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/did not start from a Pega export/);
    expect((await get('/api/projects/nope/pega-migration-report')).status).toBe(404);
  });

  it('asks the tool to refresh only when stale, then returns the validated report', async () => {
    const calls: string[][] = [];
    const { get } = build(async (args) => { calls.push(args); fs.writeFileSync(reportFile('cable'), JSON.stringify(GOOD)); return { code: 0, stderr: '' }; });
    pegaProject();
    const res = await get('/api/projects/cable/pega-migration-report');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'Migration to Camunda 7', state: 'ready' });
    expect(calls[0]).toContain('--if-stale');
    expect(calls[0][calls[0].indexOf('--pega-graph') + 1]).toBe(path.join(env.cfg.brdDir, 'cable', 'pega-graph.json'));
  });

  it('says plainly when the Camunda build has not started (tool exit 2)', async () => {
    const { get } = build(async () => ({ code: 2, stderr: 'not a pega project' }));
    pegaProject();
    const res = await get('/api/projects/cable/pega-migration-report');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/has not started yet/);
    expect(JSON.stringify(res.body)).not.toMatch(/pega project'|python|Traceback/i);
  });

  it('gives a plain error when the tool fails or writes something unusable, without its output', async () => {
    let { get } = build(async () => ({ code: 1, stderr: 'Traceback (most recent call last): secret path C:\\x' }));
    pegaProject();
    let res = await get('/api/projects/cable/pega-migration-report');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/Traceback|secret/);
    env.cleanup();
    ({ get } = build(writes({ schemaVersion: 1, nonsense: true })));
    pegaProject();
    res = await get('/api/projects/cable/pega-migration-report');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/could not be read/);
  });

  it('refuses an oversized report file', async () => {
    const { get } = build(async () => { fs.writeFileSync(reportFile('cable'), 'x'.repeat(5 * 1024 * 1024)); return { code: 0, stderr: '' }; });
    pegaProject();
    expect((await get('/api/projects/cable/pega-migration-report')).status).toBe(500);
  });

  it('with the real tool: regenerates when an input changed and leaves it alone otherwise', async () => {
    const python = findPython(REPO_ROOT).found;
    if (!python) return; // no Python on this computer: the tool tests cover the generator
    const real: ReportRunner = (args, extra) => new Promise((resolve) => {
      execFile(python.file, [...python.args, '-I', path.join(REPO_ROOT, '.claude', 'skills', 'pega-camunda8-e2e-pipeline', 'scripts', 'pega_migration_report.py'), ...args], { env: { ...process.env, ...extra, STUDIO_REPO_ROOT: REPO_ROOT }, encoding: 'utf-8' }, (error, _o, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stderr }));
    });
    const { get } = build(real);
    pegaProject();
    const slug = 'cable';
    fs.mkdirSync(path.join(env.store.projectPath(slug), '.agents'), { recursive: true });
    fs.writeFileSync(path.join(env.store.projectPath(slug), '.agents', 'generation-state.json'), JSON.stringify({ schemaVersion: 1, engine: 'pega-camunda7', engineVersion: '7.24.0' }));
    const graph = { graph_type: 'pega_application_graph', workflows: [{ id: 'w:0', flow_name: 'F', display_name: 'Flow', nodes: [{ id: 'A', display_name: 'Do it', type: 'assignment' }], edges: [] }] };
    fs.writeFileSync(path.join(env.cfg.brdDir, slug, 'pega-graph.json'), JSON.stringify(graph));
    const first = await get('/api/projects/cable/pega-migration-report');
    expect(first.status).toBe(200);
    expect(first.body.title).toBe('Migration to Camunda 7');
    expect(first.body.verdict).toMatch(/mapping has not been written/);
    const before = fs.statSync(reportFile(slug)).mtimeMs;
    await get('/api/projects/cable/pega-migration-report');
    expect(fs.statSync(reportFile(slug)).mtimeMs).toBe(before);
    fs.writeFileSync(path.join(env.cfg.brdDir, slug, 'pega-graph.json'), JSON.stringify({ ...graph, project: { application_name: 'changed' } }));
    const again = await get('/api/projects/cable/pega-migration-report');
    expect(again.body.inputsDigest).not.toBe(first.body.inputsDigest);
  }, 30_000);
});

describe('validateReport', () => {
  it('accepts the expected shape and rejects others', () => {
    expect(validateReport(GOOD)).toBe(GOOD);
    expect(() => validateReport({ ...GOOD, schemaVersion: 2 })).toThrow();
    expect(() => validateReport(null)).toThrow();
    expect(() => validateReport({ ...GOOD, needs: 'x' })).toThrow();
  });
});
