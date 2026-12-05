import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentOptions } from '../src/agents/index.js';
import { ensureApprovalKey } from '../src/approval-key.js';
import { createApp } from '../src/app.js';
import { engineOptions } from '../src/engines.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, settle, stage, writeLegacyState, writeState, type FakeRun, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

function build(runs: FakeRun[] = []) {
  env = makeEnv();
  const spawned = fakeSpawn(runs);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing });
  const get = (url: string) => request(app).get(url).set('Host', HOST);
  const post = (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN);
  return { app, get, post, spawned, runner };
}

const createProject = (post: ReturnType<typeof build>['post'], name = 'Loan Approval', file = '# Loan BRD\n') =>
  post('/api/projects').field('name', name).attach('files', Buffer.from(file), 'brd.md');

describe('the engine list', () => {
  it('serves every registered engine with its label, so the web app keeps no list', async () => {
    const { get } = build();
    const res = await get('/api/config');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engines: engineOptions(), agents: agentOptions(), selectedAgent: 'claude' });
    expect(res.body.engines.map((e: { id: string }) => e.id)).toEqual(['camunda', 'migration', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
  });

  it('names every engine in the message for an unknown choice', async () => {
    const { post } = build();
    await createProject(post);
    const res = await post('/api/projects/loan-approval/messages').send({ text: 'Build it', engine: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(`Choose ${engineOptions().filter((e) => !e.startsFrom).map((e) => e.label).join(', ')} or let Claude Code decide.`);
  });

  it('names the chosen agent in what it says, and a generic phrase when none is chosen', async () => {
    const { get } = build();
    expect((await get('/api/config')).body.selectedAgent).toBe('claude');
    env.cleanup();
    env = makeEnv();
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => claudeSettings({ agentId: null }), checkDocuments: checkNothing });
    const post = (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN);
    await createProject(post);
    const res = await post('/api/projects/loan-approval/messages').send({ text: 'Build it', engine: 'nope' });
    expect(res.body.error).toMatch(/or let your coding agent decide\.$/);
  });
});

describe('guarding a server that can run commands', () => {
  it('rejects other host names (DNS rebinding)', async () => {
    const { app } = build();
    expect((await request(app).get('/api/health').set('Host', 'evil.example')).status).toBe(403);
    expect((await request(app).get('/api/health').set('Host', '127.0.0.1:9999')).status).toBe(403);
    expect((await request(app).get('/api/health').set('Host', HOST)).status).toBe(200);
  });

  it('rejects requests that come from another website', async () => {
    const { app } = build();
    const cross = await request(app).post('/api/projects/x/cancel').set('Host', HOST).set('Origin', 'http://evil.example');
    expect(cross.status).toBe(403);
    expect((await request(app).get('/api/projects').set('Host', HOST).set('Origin', 'http://evil.example')).status).toBe(403);
  });

  it('requires a same-origin Origin on anything that changes state', async () => {
    const { app } = build();
    expect((await request(app).post('/api/projects/x/cancel').set('Host', HOST)).status).toBe(403);
  });

  it('publishes the upload rules so the web app never keeps its own copy', async () => {
    const { get } = build();
    const { body } = await get('/api/limits');
    expect(body.extensions).toContain('.pdf');
    expect(body).toMatchObject({ maxFiles: 3, maxFileMb: 1 });
  });

  it('never advertises its framework', async () => {
    const { get } = build();
    expect((await get('/api/health')).headers['x-powered-by']).toBeUndefined();
  });
});

describe('projects and uploads', () => {
  it('creates a project from an upload, saving files under BRD/<slug>/', async () => {
    const { post } = build();
    const res = await createProject(post, 'Loan Approval Workflow');
    expect(res.status).toBe(201);
    expect(res.body.summary).toMatchObject({ slug: 'loan-approval-workflow', name: 'Loan Approval Workflow', engine: null });
    expect(res.body.files).toEqual([{ name: 'brd.md', size: 11 }]);
    expect(fs.readFileSync(path.join(env.cfg.brdDir, 'loan-approval-workflow', 'brd.md'), 'utf-8')).toBe('# Loan BRD\n');
  });

  it('refuses a duplicate name and offers to add files instead', async () => {
    const { post } = build();
    await createProject(post);
    const again = await createProject(post);
    expect(again.status).toBe(409);
    expect(again.body.error).toContain('already exists');
  });

  it('adds more files to an existing project', async () => {
    const { post } = build();
    await createProject(post);
    const res = await post('/api/projects/loan-approval/files').attach('files', Buffer.from('more'), 'extra.txt');
    expect(res.status).toBe(201);
    expect(res.body.files.map((f: { name: string }) => f.name)).toEqual(['brd.md', 'extra.txt']);
  });

  it.each([
    ['unsupported type', (r: request.Test) => r.field('name', 'X').attach('files', Buffer.from('x'), 'run.exe'), /not a supported type/],
    ['no files', (r: request.Test) => r.field('name', 'X'), /at least one/],
    ['no name', (r: request.Test) => r.attach('files', Buffer.from('x'), 'a.md'), /project name/],
    ['unusable name', (r: request.Test) => r.field('name', '!!!').attach('files', Buffer.from('x'), 'a.md'), /letters or numbers/],
  ])('explains a rejected upload: %s', async (_label, shape, message) => {
    const { post } = build();
    const res = await shape(post('/api/projects'));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
  });

  it('rejects a file over the size limit with a plain message', async () => {
    const { post } = build();
    const res = await post('/api/projects').field('name', 'Big').attach('files', Buffer.alloc(2 * 1024 * 1024), 'big.md');
    expect(res.status).toBe(413);
    expect(res.body.error).toContain('too large');
  });

  it('suggests a project name without saving anything', async () => {
    const { post } = build();
    const res = await post('/api/suggest-title').attach('file', Buffer.from('# Order Fulfilment\nbody'), 'brd.md');
    expect(res.body).toEqual({ title: 'Order Fulfilment' });
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
  });

  it('lists projects with where each one stands', async () => {
    const { post, get } = build();
    await createProject(post);
    const list = (await get('/api/projects')).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ slug: 'loan-approval', done: 0, total: 11, run: 'idle', needsYou: false });
  });

  it('answers unknown projects with 404 and never touches the disk for bad slugs', async () => {
    const { get } = build();
    expect((await get('/api/projects/nope')).status).toBe(404);
    expect((await get('/api/projects/..%2F..%2Fetc')).status).toBe(404);
  });
});

describe('messages and approvals', () => {
  it('answers a status question instantly from project state, without starting a run', async () => {
    const { post, spawned } = build();
    await createProject(post);
    writeState(env, 'loan-approval', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1) } });
    const res = await post('/api/projects/loan-approval/messages').send({ text: "What's the status?" });
    expect(res.body).toEqual({ handled: 'status' });
    expect(spawned.calls).toHaveLength(0);
    const texts = env.hub.read('loan-approval').flatMap((i) => (i.event.type === 'message' ? [i.event.role + ': ' + i.event.text] : []));
    expect(texts[0]).toBe("user: What's the status?");
    expect(texts[1]).toContain('status: Loan Approval: 1 of 11 stages are finished.');
  });

  it('does not read a state file written before schema versions as any engine: it needs migration, and the file is not written', async () => {
    const { post, get } = build();
    await createProject(post);
    writeLegacyState(env, 'loan-approval', { projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1) } });
    const file = path.join(env.cfg.projectsDir, 'loan-approval', '.agents', 'generation-state.json');
    const before = fs.readFileSync(file, 'utf-8');
    const { body } = await get('/api/projects/loan-approval');
    // The test workspace has no state engine to convert it, so the conversion fails and the project says so; it is never silently Camunda.
    expect(body.summary.engine).not.toBe('camunda');
    expect(body.summary.stateIssue).toMatchObject({ kind: 'needs-migration' });
    expect(body.summary.needsYou).toBe(true);
    expect(body.stages).toHaveLength(1);
    expect(body.stages[0]).toMatchObject({ status: 'failed', label: 'Needs migration' });
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('reads a current state file (schemaVersion 1) with its own engine', async () => {
    const { post, get } = build();
    await createProject(post);
    writeState(env, 'loan-approval', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1) } });
    const { body } = await get('/api/projects/loan-approval');
    expect(body.summary.engine).toBe('camunda');
    expect(body.summary.stateIssue).toBeUndefined();
    expect(body.stages.slice(0, 3).map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([
      ['implementation-plan', 'done'], ['bpmn', 'done'], ['backend-plan', 'pending'],
    ]);
  });

  it('sends real work to Claude', async () => {
    const { post, spawned } = build([{ lines: [ev.result()] }]);
    await createProject(post);
    const res = await post('/api/projects/loan-approval/messages').send({ text: 'Build a Camunda process from this BRD', engine: 'camunda', engineVersion: '8.9' });
    expect(res.status).toBe(202);
    await settle();
    expect(spawned.calls).toHaveLength(1);
  });

  it('validates messages', async () => {
    const { post } = build();
    await createProject(post);
    const send = (body: object) => post('/api/projects/loan-approval/messages').send(body);
    expect((await send({ text: '' })).status).toBe(400);
    expect((await send({ text: 'x'.repeat(8001) })).status).toBe(400);
    expect((await send({ text: 'hi', engine: 'airflow' })).status).toBe(400);
  });

  const waitingOnPlan = () =>
    writeState(env, 'loan-approval', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('pending_approval', 2) } });

  it('approves only the exact version that is waiting', async () => {
    const { post, spawned } = build([{ lines: [ev.result()] }]);
    await createProject(post);
    waitingOnPlan();
    const stale = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 1, decision: 'approve' });
    expect(stale.status).toBe(409);
    expect(spawned.calls).toHaveLength(0);
    const ok = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 2, decision: 'approve' });
    expect(ok.status).toBe(202);
    await settle();
    const prompt = spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];
    expect(prompt).toContain('I approve the plan (version 2)');
  });

  it('approves an earlier saved version when the person picks it, and tells Claude to record that version', async () => {
    const { post, get, spawned } = build([{ lines: [ev.result()] }]);
    await createProject(post);
    const withHistory = stage('pending_approval', 2, {
      versions: [
        { version: 1, path: '.agents/artifacts/x/x-v1.md', status: 'superseded', createdAt: '2026-10-28T07:00:00Z' },
        { version: 2, path: '.agents/artifacts/x/x-v2.md', status: 'pending_approval', createdAt: '2026-10-28T08:00:00Z' },
      ],
    });
    writeState(env, 'loan-approval', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': withHistory } });
    const shown = (await get('/api/projects/loan-approval')).body.approval as { versions: { version: number }[] };
    expect(shown.versions.map((v) => v.version)).toEqual([2, 1]);
    expect((await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 9, decision: 'approve' })).status).toBe(409);
    expect((await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 1, decision: 'changes', note: 'x' })).status).toBe(409);
    const ok = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 1, decision: 'approve' });
    expect(ok.status).toBe(202);
    await settle();
    const prompt = spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];
    expect(prompt).toContain('I approve the plan (version 1)');
    expect(prompt).toContain('engine.js approve --version 1');
  });

  it('with Studio\'s key, records the approval only when the click names the hash of the version it showed, and passes that hash on', async () => {
    const studio = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-route-'));
    vi.stubEnv('STUDIO_SETTINGS_FILE', path.join(studio, 'settings.json'));
    try {
      ensureApprovalKey(studio);
      const { post, get, spawned } = build([{ lines: [ev.result()] }]);
      await createProject(post);
      const sha = 'b'.repeat(64);
      const engine = path.join(env.cfg.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
      const log = path.join(studio, 'argv.json');
      fs.mkdirSync(path.dirname(engine), { recursive: true });
      fs.writeFileSync(engine, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`);
      const approveCalls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a.includes('approve')) : []);
      writeState(env, 'loan-approval', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('pending_approval', 2, { versions: [{ version: 2, path: '.agents/artifacts/x/x-v2.md', status: 'pending_approval', createdAt: '2026-10-28T08:00:00Z', sha256: sha }] }) } });
      expect((await get('/api/projects/loan-approval')).body.approval.versions[0].sha256).toBe(sha);
      const old = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 2, decision: 'approve' });
      expect(old.status).toBe(409);
      expect(old.body.error).toMatch(/Refresh the page: the approval must name the version you looked at/);
      expect(approveCalls()).toEqual([]);
      expect(spawned.calls).toHaveLength(0);
      const ok = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 2, decision: 'approve', sha256: sha });
      expect(ok.status).toBe(202);
      const [argv] = approveCalls();
      expect(argv.slice(argv.indexOf('--expect-sha256'), argv.indexOf('--expect-sha256') + 2)).toEqual(['--expect-sha256', sha]);
      await settle();
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(studio, { recursive: true, force: true });
    }
  });

  it('does nothing when nothing is waiting', async () => {
    const { post } = build();
    await createProject(post);
    const res = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 1, decision: 'approve' });
    expect(res.status).toBe(409);
  });

  it('needs a note to request changes, and passes it to Claude', async () => {
    const { post, spawned } = build([{ lines: [ev.result()] }]);
    await createProject(post);
    waitingOnPlan();
    const body = { stageId: 'implementation-plan', version: 2, decision: 'changes' };
    expect((await post('/api/projects/loan-approval/approvals').send(body)).status).toBe(400);
    expect((await post('/api/projects/loan-approval/approvals').send({ ...body, note: 'Add refunds' })).status).toBe(202);
    await settle();
    expect(spawned.calls[0].args.join(' ')).toContain('Add refunds');
  });

  it('rejects an unknown decision', async () => {
    const { post } = build();
    await createProject(post);
    waitingOnPlan();
    const res = await post('/api/projects/loan-approval/approvals').send({ stageId: 'implementation-plan', version: 2, decision: 'maybe' });
    expect(res.status).toBe(400);
  });

  it('cancels a run', async () => {
    const { post, runner } = build([{ lines: [ev.init('s')], hold: true }]);
    await createProject(post);
    await post('/api/projects/loan-approval/messages').send({ text: 'build it please', engine: 'auto' });
    await settle();
    const res = await post('/api/projects/loan-approval/cancel');
    expect(res.body).toEqual({ cancelled: true });
    expect(runner.status('loan-approval')).toBe('running');
  });

  it('starts the conversation over: forgets the session and the chat, keeps the project', async () => {
    const { post, get } = build();
    await createProject(post);
    env.store.update('loan-approval', { sessionId: 'old-session', engine: 'camunda' });
    const before = env.hub.append('loan-approval', { type: 'message', id: 'm', role: 'user', text: 'hello', at: new Date().toISOString() });

    const res = await post('/api/projects/loan-approval/session/clear');
    expect(res.body).toEqual({ cleared: true });

    expect(env.store.get('loan-approval')).toMatchObject({ sessionId: null, engine: 'camunda', name: 'Loan Approval' });
    const log = env.hub.read('loan-approval');
    expect(log).toHaveLength(1);
    expect(log[0].event.type).toBe('cleared');
    expect(log[0].seq).toBeGreaterThan(before.seq);
    expect((await get('/api/projects/loan-approval')).body.files).toHaveLength(1);
  });

  it('refuses to clear while Claude is working, and leaves everything as it was', async () => {
    const { post } = build([{ lines: [ev.init('s')], hold: true }]);
    await createProject(post);
    await post('/api/projects/loan-approval/messages').send({ text: 'build it please', engine: 'auto' });
    await settle();
    const before = env.hub.read('loan-approval').length;

    const res = await post('/api/projects/loan-approval/session/clear');
    expect(res.status).toBe(409);
    expect(res.body.error ?? res.text).toMatch(/still working/);
    expect(env.store.get('loan-approval').sessionId).toBe('s');
    expect(env.hub.read('loan-approval')).toHaveLength(before);
  });

  it('sends the next message as the first of a new session after clearing', async () => {
    const { post, spawned } = build([{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }, { lines: [ev.init('s2'), ev.result({ session: 's2' })] }]);
    await createProject(post);
    await post('/api/projects/loan-approval/messages').send({ text: 'build it please', engine: 'camunda', engineVersion: '8.9' });
    await settle();
    await post('/api/projects/loan-approval/session/clear');
    await post('/api/projects/loan-approval/messages').send({ text: 'carry on', engine: 'camunda' });
    await settle();
    expect(spawned.calls[1].args).not.toContain('--resume');
  });
});

describe('reading outputs safely', () => {
  function withDoc() {
    const ctx = build();
    const dir = path.join(env.cfg.projectsDir, 'loan-approval');
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.agents', 'artifacts', 'x'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'loan-approval-implementation-plan-v1.md'), '# The plan');
    fs.writeFileSync(path.join(dir, '.agents', 'generation-state.json'), '{}');
    fs.writeFileSync(path.join(dir, '.agents', 'artifacts', 'x', 'draft.md'), 'draft');
    fs.writeFileSync(path.join(env.cfg.projectsDir, 'secret.md'), 'top secret');
    return { ...ctx, dir };
  }
  const file = (get: ReturnType<typeof build>['get'], p: string) => get(`/api/projects/loan-approval/file?path=${encodeURIComponent(p)}`);

  it('serves review documents and lists them as outputs', async () => {
    const { post, get } = withDoc();
    await createProject(post);
    const res = await file(get, 'docs/loan-approval-implementation-plan-v1.md');
    expect(res.status).toBe(200);
    expect(res.text).toBe('# The plan');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    const detail = (await get('/api/projects/loan-approval')).body;
    expect(detail.outputs[0]).toMatchObject({ kind: 'document', title: 'Plan', version: 1, stageId: 'implementation-plan' });
    expect((await file(get, '.agents/artifacts/x/draft.md')).status).toBe(200);
  });

  it('lists the models of a Camunda 7 project from its backend classpath, and serves them', async () => {
    const { get } = build();
    env.store.create('leave', 'Leave', { engine: 'camunda7', engineVersion: '7.24.0' });
    const res = path.join(env.cfg.projectsDir, 'leave', 'backend', 'src', 'main', 'resources');
    fs.mkdirSync(path.join(res, 'processes'), { recursive: true });
    fs.mkdirSync(path.join(res, 'dmn'), { recursive: true });
    fs.mkdirSync(path.join(res, 'static'), { recursive: true });
    fs.writeFileSync(path.join(res, 'processes', 'leave-request.bpmn'), '<definitions/>');
    fs.writeFileSync(path.join(res, 'dmn', 'rules.dmn'), '<definitions/>');
    fs.writeFileSync(path.join(res, 'application.yaml'), 'secret: x');
    const detail = (await get('/api/projects/leave')).body;
    const models = detail.outputs.filter((o: { kind: string }) => o.kind === 'diagram' || o.kind === 'decision').map((o: { path: string }) => o.path).sort();
    expect(models).toEqual(['backend/src/main/resources/dmn/rules.dmn', 'backend/src/main/resources/processes/leave-request.bpmn']);
    const diagram = await get(`/api/projects/leave/file?path=${encodeURIComponent(models[1])}`);
    expect(diagram.status).toBe(200);
    // Only model and document types are readable, so the configuration beside them is not.
    expect((await get(`/api/projects/leave/file?path=${encodeURIComponent('backend/src/main/resources/application.yaml')}`)).status).toBe(404);
  });

  it('reports the screens that were built and the result of the quality gate for the matching phases', async () => {
    const { post, get } = withDoc();
    await createProject(post);
    const ui = path.join(env.cfg.projectsDir, 'loan-approval', 'web-app');
    fs.mkdirSync(path.join(ui, 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(ui, 'src', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(ui, 'index.html'), '<div id="root"></div>');
    fs.writeFileSync(path.join(ui, 'package.json'), '{}');
    for (const name of ['pages/ReviewQueue.tsx', 'components/StatusBadge.tsx', 'components/StatusBadge.test.tsx', 'components/notes_panel.vue']) {
      fs.writeFileSync(path.join(ui, 'src', name), '');
    }
    fs.mkdirSync(path.join(env.cfg.projectsDir, 'loan-approval', 'lib', 'src', 'components'), { recursive: true });
    fs.writeFileSync(path.join(env.cfg.projectsDir, 'loan-approval', 'lib', 'src', 'components', 'NotAScreen.tsx'), '');
    fs.writeFileSync(
      path.join(env.cfg.projectsDir, 'loan-approval', 'loan-approval-graph-check-report.jsonl'),
      [
        '{"check":1,"name":"STEP COVERAGE","status":"PASS","detail":"All steps covered"}',
        '{"check":3,"name":"AI GOVERNANCE","status":"PASS","detail":"Not active"}',
        'not json',
        '{"check":2,"name":"OPEN QUESTIONS","status":"ERROR","detail":"One is blocking"}',
      ].join('\n'),
    );

    const detail = (await get('/api/projects/loan-approval')).body;
    expect(detail.app.screens).toEqual(['Review queue', 'Notes panel', 'Status badge']);
    expect(detail.app.checks).toEqual([
      { name: 'Step coverage', status: 'pass', detail: 'All steps covered' },
      { name: 'AI governance', status: 'pass', detail: 'Not active' },
      { name: 'Open questions', status: 'fail', detail: 'One is blocking' },
    ]);
    expect(detail.outputs.filter((o: { kind: string }) => o.kind === 'screens' || o.kind === 'checks')).toEqual([
      expect.objectContaining({ kind: 'screens', stageId: 'frontend-ui' }),
      expect.objectContaining({ kind: 'checks', stageId: 'validation' }),
    ]);
  });

  it.each([
    ['camunda', 'backend-implementation', { workerBindings: [{ workerType: 'send-invoice' }], connectorBindings: [{ templateId: 'io.example.Http' }] },
      [{ heading: 'Workers', items: ['Send invoice'] }]],
  ])('lists what the %s build contains, from the design bindings, under the build phase', async (engine, buildStage, bindings, expected) => {
    const { post, get } = withDoc();
    await createProject(post);
    writeState(env, 'loan-approval', { engine, projectName: 'Loan', stages: {} });
    const requirements = path.join(env.cfg.projectsDir, 'loan-approval', 'requirements');
    fs.mkdirSync(requirements, { recursive: true });
    fs.writeFileSync(path.join(requirements, 'loan-approval-design-bindings.json'), JSON.stringify(bindings));

    const detail = (await get('/api/projects/loan-approval')).body;
    expect(detail.app.build).toEqual(expected);
    expect(detail.outputs).toContainEqual(expect.objectContaining({ kind: 'build', stageId: buildStage }));
  });

  it('shows no build when there are no design bindings yet', async () => {
    const { post, get } = withDoc();
    await createProject(post);
    writeState(env, 'loan-approval', { engine: 'camunda', projectName: 'Loan', stages: {} });
    const detail = (await get('/api/projects/loan-approval')).body;
    expect(detail.app.build).toEqual([]);
    expect(detail.outputs.some((o: { kind: string }) => o.kind === 'build')).toBe(false);
  });

  it.each([
    '../secret.md', '..\\secret.md', 'docs/../../secret.md', '/etc/passwd', 'C:\\Windows\\win.ini',
    '.agents/generation-state.json', 'node_modules/x.json', 'docs/x.exe', 'docs/', '', 'docs/missing.md', 'docs/a\0.md',
  ])('refuses %j', async (p) => {
    const { post, get } = withDoc();
    await createProject(post);
    expect((await file(get, p)).status).toBe(404);
  });

  it('serves the requirements graph page in a locked-down sandbox', async () => {
    const { post, get, dir } = withDoc();
    await createProject(post);
    env.store.update('loan-approval', { engine: 'camunda' });
    fs.mkdirSync(path.join(dir, 'requirements'));
    fs.writeFileSync(path.join(dir, 'requirements', 'loan-approval-req-graph.json'), '{}');
    await new Promise((r) => setTimeout(r, 15));
    fs.writeFileSync(path.join(dir, 'requirements', 'loan-approval-requirements-graph.html'), '<html>graph</html>');
    const res = await get('/api/projects/loan-approval/graph');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts; default-src 'none'/);
    expect(res.text).toBe('<html>graph</html>');
  });

  it('says plainly when the graph is not built yet', async () => {
    const { post, get } = withDoc();
    await createProject(post);
    const res = await get('/api/projects/loan-approval/graph');
    expect(res.status).toBe(404);
    expect(res.body.error).toContain('not ready');
  });
});

describe('the live event stream', () => {
  it('replays history then delivers new events, each with an id to resume from', async () => {
    const { app, post } = build();
    await createProject(post);
    env.hub.append('loan-approval', { type: 'message', id: '1', role: 'user', text: 'first', at: 'now' });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    const received = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/projects/loan-approval/events', headers: { Host: HOST } }, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
          if (body.includes('id: 2')) {
            req.destroy();
            resolve(body);
          }
        });
      });
      req.on('error', (e) => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(e)));
      req.end();
      setTimeout(() => env.hub.append('loan-approval', { type: 'message', id: '2', role: 'user', text: 'second', at: 'now' }), 50);
    });
    server.close();
    expect(received).toContain('id: 1\ndata: {"type":"message","id":"1"');
    expect(received).toContain('id: 2\ndata: {"type":"message","id":"2"');
    expect(received.indexOf('id: 1')).toBeLessThan(received.indexOf('id: 2'));
  });
});

describe('the automatic checks', () => {
  it('answers an unknown project with 404, whatever the path', async () => {
    const { get } = build();
    expect((await get('/api/projects/nope/checks')).status).toBe(404);
    expect((await get('/api/projects/..%2F..%2Fetc/checks')).status).toBe(404);
  });

  it('says they have not run for a project with no report, and reads the report once it exists', async () => {
    const { post, get } = build();
    await createProject(post);
    expect((await get('/api/projects/loan-approval/checks')).body).toMatchObject({ state: 'not-run', groups: [], checks: [] });
    const dir = env.store.projectPath('loan-approval');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'loan-approval-graph-check-report.jsonl'), JSON.stringify({ level: 'ERROR', check: '2', message: 'Step S1 is not in the diagram', detail: 'Add it.' }) + String.fromCharCode(10));
    const body = (await get('/api/projects/loan-approval/checks')).body;
    expect(body).toMatchObject({ state: 'problems', problemCount: 1, phases: ['code'], groups: [{ checkId: '2', problems: [{ title: 'Step S1 is not in the diagram', howToFix: 'Add it.' }] }] });
  });
});

describe('the security review', () => {
  it('answers an unknown project with 404, whatever the path', async () => {
    const { get } = build();
    expect((await get('/api/projects/nope/security')).status).toBe(404);
    expect((await get('/api/projects/..%2F..%2Fetc/security')).status).toBe(404);
  });

  it('says it has not been run for a project with no review yet', async () => {
    const { post, get } = build();
    await createProject(post);
    const res = await get('/api/projects/loan-approval/security');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'not-run', verdict: 'The security review has not been run yet.', findings: [] });
  });

  it('serves the summary the gate left in the project, and shows Security as a stage of every build engine', async () => {
    const { post, get } = build();
    await createProject(post);
    const dir = path.join(env.store.projectPath('loan-approval'), 'security');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ schemaVersion: 1, state: 'passed', verdict: 'Nothing was found that blocks the release, in the parts that were checked.', counts: {} }));
    expect((await get('/api/projects/loan-approval/security')).body).toMatchObject({ state: 'passed' });
    const stages = (await get('/api/projects/loan-approval')).body.stages as { id: string; label: string }[];
    expect(stages.map((s) => s.id).slice(6)).toEqual(['frontend-ui', 'validation', 'security', 'tests', 'live-check']);
    expect(stages.find((s) => s.id === 'security')?.label).toBe('Security');
  });
});

describe('the test results', () => {
  it('answers an unknown project with 404, whatever the path', async () => {
    const { get } = build();
    expect((await get('/api/projects/nope/tests')).status).toBe(404);
    expect((await get('/api/projects/..%2F..%2Fetc/tests')).status).toBe(404);
  });

  it('serves an empty report for a project with no results yet', async () => {
    const { post, get } = build();
    await createProject(post);
    const res = await get('/api/projects/loan-approval/tests');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updatedAt: null, running: false, summary: { passed: 0, failed: 0, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0 });
  });

  it('reads results and test files from the project folder, and says when a run is going', async () => {
    const { post, get } = build([{ lines: [ev.init('s')], hold: true }]);
    await createProject(post);
    const dir = env.store.projectPath('loan-approval');
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'test_flow.py'), 'def test_x(): pass');
    fs.writeFileSync(path.join(dir, 'loan-approval-test-results.json'), JSON.stringify({ results: { happy: 'passed' } }));
    const idle = (await get('/api/projects/loan-approval/tests')).body;
    expect(idle).toMatchObject({ running: false, summary: { passed: 1, failed: 0, skipped: 0 }, scenarios: [{ id: 'happy', status: 'passed' }], files: [{ path: 'tests/test_flow.py' }] });
    await post('/api/projects/loan-approval/messages').send({ text: 'Run the tests please', engine: 'auto' });
    await settle();
    expect((await get('/api/projects/loan-approval/tests')).body.running).toBe(true);
  });

  it('shows Tests as a stage of the project that follows its results', async () => {
    const { post, get } = build();
    await createProject(post);
    const stageOf = async () => (await get('/api/projects/loan-approval')).body.stages.find((s: { id: string }) => s.id === 'tests');
    expect(await stageOf()).toMatchObject({ label: 'Tests', status: 'pending' });
    fs.mkdirSync(env.store.projectPath('loan-approval'), { recursive: true });
    const file = path.join(env.store.projectPath('loan-approval'), 'loan-approval-test-results.json');
    fs.writeFileSync(file, JSON.stringify({ results: { happy: 'passed' } }));
    expect(await stageOf()).toMatchObject({ status: 'done' });
    fs.writeFileSync(file, JSON.stringify({ results: { happy: 'failed' } }));
    expect(await stageOf()).toMatchObject({ status: 'failed' });
  });
});

describe('renaming a project', () => {
  const rename = (app: ReturnType<typeof build>['app'], slug: string, name: unknown) =>
    request(app).patch(`/api/projects/${slug}`).set('Host', HOST).set('Origin', ORIGIN).send({ name });

  it('changes the name people see and in the state file, and keeps the slug and folders', async () => {
    const { app, post, get } = build();
    await createProject(post);
    const root = path.join(env.cfg.projectsDir, 'loan-approval', '.agents');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'generation-state.json'), JSON.stringify({ projectName: 'Loan Approval', projectSlug: 'loan-approval', stages: {} }));
    const res = await rename(app, 'loan-approval', '  Credit Desk  ');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ slug: 'loan-approval', name: 'Credit Desk' });
    expect((await get('/api/projects')).body[0]).toMatchObject({ slug: 'loan-approval', name: 'Credit Desk' });
    const state = JSON.parse(fs.readFileSync(path.join(root, 'generation-state.json'), 'utf-8'));
    expect([state.projectName, state.projectSlug]).toEqual(['Credit Desk', 'loan-approval']);
    expect(fs.existsSync(path.join(env.cfg.brdDir, 'loan-approval'))).toBe(true);
  });

  it.each([
    ['a NUL', 'Credit\u0000Desk'],
    ['a control character', 'Credit\u001bDesk'],
    ['a right-to-left override', 'Credit‮ksed'],
    ['a bidirectional isolate', 'Credit⁦Desk'],
    ['a left-to-right mark', 'Credit‎Desk'],
    ['a zero-width space', 'Credit​Desk'],
  ])('refuses a name with %s', async (_label, name) => {
    const { app, post } = build();
    await createProject(post);
    const res = await rename(app, 'loan-approval', name);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not allowed/i);
  });

  it('refuses a malformed upload with a plain 400 and no internal detail', async () => {
    const { app } = build();
    const raw = '--XB\r\nContent-Disposition: form-data; name="files"; filename="a.md"\r\n\r\nhel';
    const res = await request(app).post('/api/projects').set('Host', HOST).set('Origin', ORIGIN).set('Content-Type', 'multipart/form-data; boundary=XB').send(Buffer.from(raw, 'latin1'));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/Unexpected end|busboy|stack/i);
  });

  it('works before the pipeline has written any state', async () => {
    const { app, post } = build();
    await createProject(post);
    expect((await rename(app, 'loan-approval', 'Credit Desk')).status).toBe(200);
  });

  it('refuses an empty name, a name with no letters, a long name and an unknown project', async () => {
    const { app, post } = build();
    await createProject(post);
    expect((await rename(app, 'loan-approval', '   ')).status).toBe(400);
    expect((await rename(app, 'loan-approval', '!!!')).status).toBe(400);
    expect((await rename(app, 'loan-approval', 'x'.repeat(121))).status).toBe(400);
    expect((await rename(app, 'nope', 'Credit Desk')).status).toBe(404);
  });

  it('is refused with 409 while the agent is working on the project', async () => {
    const { app, post, runner } = build();
    await createProject(post);
    vi.spyOn(runner, 'busy').mockReturnValue(true);
    expect((await rename(app, 'loan-approval', 'Credit Desk')).status).toBe(409);
  });
});

describe('deleting a project', () => {
  const del = (app: ReturnType<typeof build>['app'], slug: string) =>
    request(app).delete(`/api/projects/${slug}`).set('Host', HOST).set('Origin', ORIGIN);

  function seedGenerated(slug: string) {
    const root = path.join(env.cfg.projectsDir, slug);
    const files: Record<string, string> = {
      '.agents/generation-state.json': '{"schemaVersion":1,"stages":{}}',
      'requirements/graph.json': '{"nodes":[]}',
      'docs/plan-v1.md': '# Plan',
      'src/Generated.java': 'class Generated {}',
    };
    for (const [file, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), body);
    }
    return root;
  }
  const backups = () => (fs.existsSync(env.cfg.backupsDir) ? fs.readdirSync(env.cfg.backupsDir) : []);

  it('removes the project and keeps its metadata, but not the generated code', async () => {
    const { app, post, get } = build();
    await createProject(post);
    env.hub.append('loan-approval', { type: 'message', id: 'm1', role: 'user', text: 'hello', at: 'now' });
    const generated = seedGenerated('loan-approval');

    const res = await del(app, 'loan-approval');
    expect(res.status).toBe(200);
    expect(fs.existsSync(generated)).toBe(false);
    expect(fs.existsSync(env.store.brdPath('loan-approval'))).toBe(false);
    expect((await get('/api/projects')).body).toEqual([]);

    const [name] = backups();
    expect(name).toMatch(/^loan-approval-\d{8}T\d{6}Z$/);
    const kept = path.join(env.cfg.backupsDir, name);
    expect(fs.readFileSync(path.join(kept, 'project', '.agents', 'generation-state.json'), 'utf-8')).toBe('{"schemaVersion":1,"stages":{}}');
    expect(fs.existsSync(path.join(kept, 'project', 'requirements', 'graph.json'))).toBe(true);
    expect(fs.existsSync(path.join(kept, 'project', 'docs', 'plan-v1.md'))).toBe(true);
    expect(fs.existsSync(path.join(kept, 'project', 'src'))).toBe(false);
    expect(fs.readFileSync(path.join(kept, 'studio', 'brd.md'), 'utf-8')).toBe('# Loan BRD\n');
    expect(fs.existsSync(path.join(kept, 'studio', '.studio.json'))).toBe(true);
    expect(fs.readFileSync(path.join(kept, 'studio', '.studio-chat.jsonl'), 'utf-8')).toContain('hello');
    expect(fs.readFileSync(path.join(kept, 'README.txt'), 'utf-8')).toContain('ask Claude Code to restore this backup');
  });

  it('with ?permanent=true removes everything and keeps no backup at all', async () => {
    const { app, post, get } = build();
    await createProject(post);
    const generated = seedGenerated('loan-approval');
    const res = await request(app).delete('/api/projects/loan-approval?permanent=true').set('Host', HOST).set('Origin', ORIGIN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, backup: null });
    expect(fs.existsSync(generated)).toBe(false);
    expect(fs.existsSync(env.store.brdPath('loan-approval'))).toBe(false);
    expect((await get('/api/projects')).body).toEqual([]);
    expect(backups()).toEqual([]);
  });

  it('without it, keeps a backup and says where', async () => {
    const { app, post } = build();
    await createProject(post);
    const res = await del(app, 'loan-approval');
    expect(res.body.deleted).toBe(true);
    expect(res.body.backup).toMatch(/loan-approval-\d{8}T\d{6}Z$/);
  });

  it('works for a project that has not generated anything yet', async () => {
    const { app, post } = build();
    await createProject(post);
    expect((await del(app, 'loan-approval')).status).toBe(200);
    expect(backups()).toHaveLength(1);
  });

  it('refuses while Claude is working and leaves everything in place', async () => {
    const { app, post } = build([{ lines: [], hold: true }]);
    await createProject(post);
    const generated = seedGenerated('loan-approval');
    await post('/api/projects/loan-approval/messages').send({ text: 'Build it', engine: 'camunda', engineVersion: '8.9' });

    const res = await del(app, 'loan-approval');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/still working/);
    expect(fs.existsSync(generated)).toBe(true);
    expect(env.store.exists('loan-approval')).toBe(true);
    expect(backups()).toEqual([]);
  });

  it('answers 404 for a project that does not exist, and for a name that tries to leave the folder', async () => {
    const { app } = build();
    expect((await del(app, 'nope')).status).toBe(404);
    expect((await del(app, '..%2F..%2Fsecret')).status).toBe(404);
    expect(backups()).toEqual([]);
  });

  it('does not follow a link out of the project into the backup', async () => {
    const { app, post } = build();
    await createProject(post);
    const root = seedGenerated('loan-approval');
    const outside = path.join(env.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'private');
    try {
      fs.symlinkSync(outside, path.join(root, 'docs', 'link'), 'junction');
    } catch {
      return; // links cannot be created here
    }
    expect((await del(app, 'loan-approval')).status).toBe(200);
    const [name] = backups();
    expect(fs.existsSync(path.join(env.cfg.backupsDir, name, 'project', 'docs', 'link'))).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf-8')).toBe('private');
  });

  it('refuses a request from another website', async () => {
    const { app, post } = build();
    await createProject(post);
    const res = await request(app).delete('/api/projects/loan-approval').set('Host', HOST).set('Origin', 'http://evil.example');
    expect(res.status).toBe(403);
    expect(env.store.exists('loan-approval')).toBe(true);
  });
});

describe('the policy of the pages Studio serves', () => {
  it('lets the embedded application load from this computer only, and keeps every other rule', async () => {
    env = makeEnv();
    env.cfg.webDist = path.join(env.root, 'web-dist');
    fs.mkdirSync(env.cfg.webDist, { recursive: true });
    fs.writeFileSync(path.join(env.cfg.webDist, 'index.html'), '<div id="root"></div>');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing });
    const res = await request(app).get('/').set('Host', HOST);
    const policy = Object.fromEntries(String(res.headers['content-security-policy']).split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));
    expect(policy['frame-src']).toEqual(["'self'", 'blob:', 'http://localhost:*', 'http://127.0.0.1:*']);
    expect(policy['img-src']).toEqual(["'self'", 'data:', 'blob:']);
    expect(policy['object-src']).toEqual(["'none'"]);
    expect(policy['default-src']).toEqual(["'self'"]);
    expect(policy['script-src']).toEqual(["'self'"]);
    expect(policy['style-src']).toEqual(["'self'"]);
    expect(policy['style-src-attr']).toEqual(["'unsafe-inline'"]);
    expect(policy['connect-src']).toEqual(["'self'"]);
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
    expect(policy['base-uri']).toEqual(["'none'"]);
    expect(policy['form-action']).toEqual(["'self'"]);
    expect(String(res.headers['content-security-policy'])).not.toMatch(/https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/);
  });
});

describe('the build map', () => {
  it('answers an unknown project with 404, whatever the path', async () => {
    const { get } = build();
    expect((await get('/api/projects/nope/build-map')).status).toBe(404);
    expect((await get('/api/projects/..%2F..%2Fetc/build-map')).status).toBe(404);
  });

  it('says there is no diagram for a project without one', async () => {
    const { post, get } = build();
    await createProject(post);
    const res = await get('/api/projects/loan-approval/build-map');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ diagramPath: null, elements: [], scenarios: [] });
    expect(res.body.notes).toHaveLength(1);
  });

  it('maps the diagram the Diagram tab shows onto what was built, reading only files', async () => {
    const { post, get } = build();
    await createProject(post);
    const dir = env.store.projectPath('loan-approval');
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'requirements'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'loan.bpmn'), '<bpmn:definitions xmlns:bpmn="x" xmlns:zeebe="z"><bpmn:serviceTask id="Task_Pay" name="Pay out"><bpmn:extensionElements><zeebe:taskDefinition type="pay" /></bpmn:extensionElements></bpmn:serviceTask></bpmn:definitions>');
    fs.writeFileSync(path.join(dir, 'requirements', 'loan-approval-design-bindings.json'), JSON.stringify({ workerBindings: [{ bpmnElementId: 'Task_Pay', owningClass: 'PayWorker', workerType: 'pay' }] }));
    const res = await get('/api/projects/loan-approval/build-map');
    expect(res.status).toBe(200);
    expect(res.body.diagramPath).toBe('resources/loan.bpmn');
    expect(res.body.elements).toMatchObject([{ id: 'Task_Pay', name: 'Pay out', kind: 'worker', implementation: { className: 'PayWorker' } }]);
  });
});

describe('response headers and request-body errors', () => {
  it('marks every API response as not to be stored and keeps the other headers', async () => {
    const { get, post } = build();
    await createProject(post);
    for (const url of ['/api/projects', '/api/projects/loan-approval', '/api/health']) {
      const res = await get(url);
      expect(res.headers['cache-control'], url).toBe('no-store');
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
    }
  });

  it('lets the built web app keep normal caching for its static files', async () => {
    env = makeEnv();
    env.cfg.webDist = path.join(env.root, 'web-dist');
    fs.mkdirSync(path.join(env.cfg.webDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(env.cfg.webDist, 'index.html'), '<div id="root"></div>');
    fs.writeFileSync(path.join(env.cfg.webDist, 'assets', 'app.js'), 'console.log(1)');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing });
    const res = await request(app).get('/assets/app.js').set('Host', HOST);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).not.toMatch(/no-store/);
  });

  it('always asks again for the page that names the scripts, so a browser never keeps an old copy', async () => {
    env = makeEnv();
    env.cfg.webDist = path.join(env.root, 'web-dist');
    fs.mkdirSync(env.cfg.webDist, { recursive: true });
    fs.writeFileSync(path.join(env.cfg.webDist, 'index.html'), '<div id="root"></div>');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing });
    for (const url of ['/', '/p/loan-approval']) {
      const res = await request(app).get(url).set('Host', HOST);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-cache');
    }
  });

  it('answers a malformed JSON body with 400 and a plain message', async () => {
    const { post } = build();
    await createProject(post);
    const res = await post('/api/projects/loan-approval/messages').set('Content-Type', 'application/json').send('{"text": ');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('The request body is not valid JSON.');
    expect(JSON.stringify(res.body)).not.toMatch(/SyntaxError|Unexpected|at \w+/);
  });

  it('answers an oversized JSON body with 413 and a plain message', async () => {
    const { post } = build();
    await createProject(post);
    const res = await post('/api/projects/loan-approval/messages').set('Content-Type', 'application/json').send(JSON.stringify({ text: 'x'.repeat(200_000) }));
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('The request body is too large.');
  });
});
