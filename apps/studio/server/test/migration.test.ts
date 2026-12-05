import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { allowedToolsFor } from '../src/commands.js';
import { buildEngineIds, commandFor, engineOptions, ownsPipeline, stagesFor } from '../src/engines.js';
import { inspectSource, migrationInvocation, migrationStatements } from '../src/migration.js';
import { buildStages } from '../src/stages.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, settle, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
const scratch: string[] = [];
afterEach(() => {
  env?.cleanup();
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** A throwaway folder outside the repository, holding the given files (paths with forward slashes). */
function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c7-source-'));
  scratch.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

const POM = '<project><groupId>x</groupId><artifactId>invoice-app</artifactId><name>Invoice Approval</name></project>';
const limits = () => ({ repoRoot: env.cfg.repoRoot, projectsDir: env.cfg.projectsDir });

describe('checking where the Camunda 7 project is', () => {
  it('counts what a folder holds in plain words and offers the title from its pom', () => {
    env = makeEnv();
    const dir = tree({ 'pom.xml': POM, 'src/main/resources/a.bpmn': '<x/>', 'src/main/resources/b.bpmn': '<x/>', 'src/main/resources/r.dmn': '<x/>', 'src/main/resources/f.form': '{}', 'src/main/java/A.java': 'class A{}' });
    const result = inspectSource(dir, limits());
    expect(result).toMatchObject({ ok: true, kind: 'folder', processes: 2, decisions: 1, forms: 1, projectFiles: 1, truncated: false, title: 'Invoice Approval' });
    expect(result.message).toBe('Found 2 process models, 1 decision table, 1 form and 1 project file.');
    // Only counts and a title, never contents.
    expect(JSON.stringify(result)).not.toContain('groupId');
  });

  it('falls back to the artifact id when the pom has no name, and to nothing when there is no pom', () => {
    env = makeEnv();
    expect(inspectSource(tree({ 'pom.xml': '<project><artifactId>invoice-app</artifactId></project>', 'a.bpmn': '<x/>' }), limits()).title).toBe('invoice-app');
    expect(inspectSource(tree({ 'a.bpmn': '<x/>' }), limits()).title).toBeNull();
  });

  it('accepts a single model file and says which kind it is', () => {
    env = makeEnv();
    const dir = tree({ 'flow.bpmn': '<x/>', 'notes.txt': 'hi' });
    expect(inspectSource(path.join(dir, 'flow.bpmn'), limits())).toMatchObject({ ok: true, kind: 'file', processes: 1 });
    const text = inspectSource(path.join(dir, 'notes.txt'), limits());
    expect(text).toMatchObject({ ok: false, kind: 'file' });
    expect(text.message).toBe('Choose a process or decision file (.bpmn or .dmn), or the project folder.');
  });

  it('says plainly when the path is missing, empty, relative or not on this computer', () => {
    env = makeEnv();
    expect(inspectSource('', limits()).message).toBe('Enter the folder or file of your Camunda 7 project.');
    expect(inspectSource(path.join(os.tmpdir(), 'no-such-c7-folder-xyz'), limits()).message).toBe('That folder or file does not exist on this computer.');
    expect(inspectSource('my/project', limits()).message).toBe('Use the full path, starting from the drive or the root folder.');
    expect(inspectSource('\\\\server\\share\\project', limits()).message).toBe('Use a folder or file on this computer, not a network address.');
    expect(inspectSource('C:\\a\0b', limits()).ok).toBe(false);
  });

  it('refuses traversal text instead of resolving it', () => {
    env = makeEnv();
    const dir = tree({ 'a.bpmn': '<x/>' });
    const sneaky = `${dir}${path.sep}..${path.sep}${path.basename(dir)}`;
    expect(inspectSource(sneaky, limits())).toMatchObject({ ok: false, message: 'Use the full path without ".." in it.' });
  });

  it('reports a folder with no models as an error, listing what it did not find', () => {
    env = makeEnv();
    const result = inspectSource(tree({ 'pom.xml': POM, 'readme.md': '# hi' }), limits());
    expect(result).toMatchObject({ ok: false, kind: 'folder', processes: 0, decisions: 0 });
    expect(result.message).toBe('No Camunda 7 process or decision files (.bpmn or .dmn) were found in that folder.');
  });

  it('stops counting at the cap and says so', () => {
    env = makeEnv();
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`p${i}.bpmn`] = '<x/>';
    const result = inspectSource(tree(files), { ...limits(), maxEntries: 10 });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.processes).toBeLessThanOrEqual(10);
    expect(result.message).toContain('The folder is large, so only part of it was counted.');
  });

  it('skips dependency and build folders', () => {
    env = makeEnv();
    const result = inspectSource(tree({ 'a.bpmn': '<x/>', 'node_modules/x/b.bpmn': '<x/>', 'target/c.bpmn': '<x/>', '.git/d.bpmn': '<x/>' }), limits());
    expect(result.processes).toBe(1);
  });

  it('does not follow links out of the folder', () => {
    env = makeEnv();
    const outside = tree({ 'secret.bpmn': '<x/>' });
    const dir = tree({ 'a.bpmn': '<x/>' });
    try {
      fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
    } catch {
      return; // links not permitted here; nothing to prove
    }
    expect(inspectSource(dir, limits()).processes).toBe(1);
  });

  it("refuses a place inside the generated projects, the pipeline instructions, or a folder that contains them", () => {
    env = makeEnv();
    fs.mkdirSync(path.join(env.cfg.projectsDir, 'other'), { recursive: true });
    fs.writeFileSync(path.join(env.cfg.projectsDir, 'other', 'a.bpmn'), '<x/>');
    expect(inspectSource(path.join(env.cfg.projectsDir, 'other'), limits()).message).toBe("That folder is one of Studio's own results. Choose your original Camunda 7 project.");
    expect(inspectSource(path.join(env.cfg.repoRoot, '.claude', 'commands'), limits()).message).toBe("That folder belongs to Studio's instructions. Choose your Camunda 7 project.");
    expect(inspectSource(path.dirname(env.cfg.repoRoot), limits()).message).toBe('That folder contains Studio itself. Choose the folder of your Camunda 7 project.');
  });
});

describe('what the migration command is told', () => {
  const answers = { source: { kind: 'folder' as const, path: 'C:\\work\\invoice' }, target: '8.9', auto: false, optimize: false };

  it('builds the command line from the answers, with flags only when chosen', () => {
    expect(migrationInvocation('invoice-approval', 'Invoice Approval', answers, 'BRD')).toBe('/migrate-c7-to-c8 "C:/work/invoice" --target 8.9 --name "Invoice Approval"');
    expect(migrationInvocation('invoice-approval', 'Invoice Approval', { ...answers, auto: true, optimize: true }, 'BRD')).toBe('/migrate-c7-to-c8 "C:/work/invoice" --target 8.9 --name "Invoice Approval" --auto --optimize');
    expect(migrationInvocation('invoice-approval', 'Invoice Approval', { ...answers, source: { kind: 'upload' } }, 'BRD')).toBe('/migrate-c7-to-c8 "BRD/invoice-approval" --target 8.9 --name "Invoice Approval"');
  });

  it('states every answer so the agent never asks it again', () => {
    const lines = migrationStatements('invoice-approval', answers, 'BRD').join('\n');
    expect(lines).toContain('Camunda 7 input: "C:/work/invoice" (read-only: never change, complete or add files there)');
    expect(lines).toContain('Camunda version: 8.9 (chosen by the user; do not ask)');
    expect(lines).toContain('Approval: the user approves each stage');
    expect(lines).toContain('Optimizations: not requested');
    expect(migrationStatements('s', { ...answers, auto: true, optimize: true }, 'BRD').join('\n')).toMatch(/Approval: automatic where there are no blockers.*always stop/s);
    expect(migrationStatements('s', { ...answers, optimize: true }, 'BRD').join('\n')).toContain('Optimizations: requested');
    expect(migrationStatements('s', { ...answers, source: { kind: 'upload' } }, 'BRD').join('\n')).toContain('"BRD/s"');
  });
});

describe('the migration engine in the registry', () => {
  it('stays registered with its own command, but is not a build engine and is marked as having its own page', () => {
    expect(commandFor('migration')).toBe('migrate-c7-to-c8');
    expect(buildEngineIds).not.toContain('migration');
    expect(ownsPipeline('migration')).toBe(true);
    expect(ownsPipeline('camunda')).toBe(false);
    const options = engineOptions();
    expect(options.find((e) => e.id === 'migration')).toMatchObject({ label: 'Migration', ownPage: true });
    expect(options.find((e) => e.id === 'camunda')?.ownPage).toBe(false);
  });

  it('offers only the target versions that have a migration stack, with the table default', () => {
    const migration = engineOptions().find((e) => e.id === 'migration')!;
    expect(migration.versions.map((v) => v.id)).toEqual(['8.8', '8.9', '8.10']);
    expect(migration.defaultVersion).toBe('8.9');
  });

  it("shows the registry's stages and no build, test or live rows", () => {
    const shown = buildStages({ state: null, engine: 'migration', validation: undefined, lastRunSucceeded: false }).map((s) => s.id);
    expect(shown).toEqual(stagesFor('migration')!.map((s) => s.id));
    expect(shown).toEqual(['inventory-graph', 'assessment', 'models', 'forms', 'code-plan', 'code-migration', 'test-migration', 'readiness']);
  });

  it("gives a migration run the migration command's tools, and never the build commands'", () => {
    env = makeEnv();
    fs.writeFileSync(path.join(env.cfg.repoRoot, '.claude', 'commands', 'migrate-c7-to-c8.md'), '---\nallowed-tools: Read, Bash(python tools/migrate/*)\n---\n');
    expect(allowedToolsFor(env.cfg.repoRoot, 'migration')).toContain('Bash(python tools/migrate/*)');
    expect(allowedToolsFor(env.cfg.repoRoot, 'auto')).not.toContain('Bash(python tools/migrate/*)');
  });
});

// ---------------------------------------------------------------- routes
const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

function build(runs: { lines: string[] }[] = [{ lines: [] }]) {
  env = makeEnv();
  fs.writeFileSync(path.join(env.cfg.repoRoot, '.claude', 'commands', 'migrate-c7-to-c8.md'), '---\nallowed-tools: Read\n---\n');
  const spawned = fakeSpawn(runs);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing });
  return {
    spawned,
    get: (url: string) => request(app).get(url).set('Host', HOST),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
  };
}

describe('the source check route', () => {
  it('answers with a plain result, on GET only', async () => {
    const { get, post } = build();
    const dir = tree({ 'a.bpmn': '<x/>' });
    const viaGet = await get(`/api/migration/check-source?path=${encodeURIComponent(dir)}`);
    expect(viaGet.status).toBe(200);
    expect(viaGet.body).toMatchObject({ ok: true, kind: 'folder', processes: 1 });
    // No rule exists for POST on this address, so the sign-in gate refuses it (403) before routing could answer 404: still not served.
    expect((await post('/api/migration/check-source').send({ path: dir })).status).toBe(403);
  });

  it('turns a missing or non-text path into a plain result, not an error', async () => {
    const { get } = build();
    expect((await get('/api/migration/check-source')).body).toMatchObject({ ok: false, message: 'Enter the folder or file of your Camunda 7 project.' });
    expect((await get('/api/migration/check-source?path=a&path=b')).body.ok).toBe(false);
  });
});

describe('the solution name check', () => {
  it('turns a name into the folder name and says when it is taken', async () => {
    const { get } = build();
    expect((await get('/api/migration/check-name?name=Invoice%20Approval')).body).toEqual({ slug: 'invoice-approval', available: true, message: '' });
    env.store.create('invoice-approval', 'Invoice Approval');
    const taken = (await get('/api/migration/check-name?name=Invoice%20Approval')).body;
    expect(taken).toMatchObject({ slug: 'invoice-approval', available: false });
    expect(taken.message).toBe('A project with this name already exists. Choose another name.');
    expect((await get('/api/migration/check-name?name=%21%21')).body.available).toBe(false);
  });
});

describe('starting a migration from a folder path', () => {
  const start = (post: ReturnType<typeof build>['post'], fields: Record<string, string>) => {
    let req = post('/api/migration/start');
    for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
    return req;
  };

  it('creates the project as a migration, records the answers and starts the run with the command', async () => {
    const { post, spawned } = build();
    const dir = tree({ 'pom.xml': POM, 'a.bpmn': '<x/>' });
    const res = await start(post, { name: 'Invoice Approval', target: '8.9', sourcePath: dir, auto: 'true', optimize: 'false' });
    expect(res.status).toBe(201);
    expect(res.body.slug).toBe('invoice-approval');
    const meta = env.store.get('invoice-approval');
    expect(meta).toMatchObject({ engine: 'migration', engineVersion: '8.9', name: 'Invoice Approval' });
    expect(meta.migration).toEqual({ source: { kind: 'folder', path: dir }, target: '8.9', auto: true, optimize: false });
    await settle();
    const prompt = spawned.calls[0].args.join('\n');
    expect(prompt).toContain(`/migrate-c7-to-c8 "${dir.replace(/\\/g, '/')}" --target 8.9 --name "Invoice Approval" --auto`);
    expect(prompt).toContain('Camunda version: 8.9 (chosen by the user; do not ask)');
    // It is the first run, so it is not told that it continues earlier work.
    expect(prompt).not.toContain('continues earlier work');
    // The Camunda 7 folder is made readable to the run, and nothing was written there.
    expect(spawned.calls[0].args).toEqual(expect.arrayContaining(['--add-dir', dir]));
    expect(fs.readdirSync(dir).sort()).toEqual(['a.bpmn', 'pom.xml']);
  });

  it.each([
    [{ target: '7.0' }, 'Choose one of the Camunda versions in the list: 8.8, 8.9, 8.10.'],
    [{ name: '' }, 'Enter a project name.'],
    [{ sourcePath: path.join(os.tmpdir(), 'no-such-c7-xyz') }, 'That folder or file does not exist on this computer.'],
    [{ sourcePath: '' }, 'Choose your Camunda 7 project: give its folder or file path, or upload its files.'],
  ])('refuses %j with a plain reason', async (patch, message) => {
    const { post } = build();
    const dir = tree({ 'a.bpmn': '<x/>' });
    const res = await start(post, { name: 'Invoice', target: '8.9', sourcePath: dir, ...(patch as Record<string, string>) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(message);
    expect(env.store.list()).toHaveLength(0);
  });

  it('refuses a name that is already a project, and a source given both ways', async () => {
    const { post } = build();
    const dir = tree({ 'a.bpmn': '<x/>' });
    env.store.create('invoice', 'Invoice');
    const taken = await start(post, { name: 'Invoice', target: '8.9', sourcePath: dir });
    expect(taken.status).toBe(409);
    const both = await start(post, { name: 'Other', target: '8.9', sourcePath: dir }).attach('files', Buffer.from('<x/>'), 'a.bpmn');
    expect(both.status).toBe(400);
    expect(both.body.error).toBe('Use either a folder path or uploaded files, not both.');
  });
});

describe('starting a migration from uploaded files', () => {
  it("saves them in the project's upload folder and names that folder as the input", async () => {
    const { post, spawned } = build();
    const res = await post('/api/migration/start').field('name', 'Invoice').field('target', '8.10')
      .attach('files', Buffer.from('<definitions/>'), 'invoice.bpmn').attach('files', Buffer.from(POM), 'pom.xml');
    expect(res.status).toBe(201);
    expect(fs.readdirSync(env.store.brdPath('invoice')).filter((n) => !n.startsWith('.')).sort()).toEqual(['invoice.bpmn', 'pom.xml']);
    expect(env.store.get('invoice').migration).toEqual({ source: { kind: 'upload' }, target: '8.10', auto: false, optimize: false });
    await settle();
    const prompt = spawned.calls[0].args.join('\n');
    expect(prompt).toContain('/migrate-c7-to-c8 "BRD/invoice" --target 8.10 --name "Invoice"');
    expect(prompt).not.toContain('--auto');
  });

  it('refuses scripts as it does for requirements (a zip of the whole project is covered in migration-zip.test.ts)', async () => {
    const { post } = build();
    for (const name of ['run.sh', 'build.bat']) {
      const res = await post('/api/migration/start').field('name', 'Invoice').field('target', '8.9').attach('files', Buffer.from('x'), name);
      expect(res.status, name).toBe(400);
      expect(res.body.error).toMatch(/is not a supported type/);
    }
    expect(env.store.list()).toHaveLength(0);
  });

  it('checks the files like every upload and answers with the reports', async () => {
    env = makeEnv();
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const kinds: string[] = [];
    const block = async (files: { name: string }[], kind: string) => {
      kinds.push(kind);
      return files.map((f) => ({ name: f.name, verdict: 'block' as const, looksLikeBrd: null, findings: [{ id: 'dangerous-file', severity: 'block' as const, message: 'Nope.' }] }));
    };
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: block });
    const res = await request(app).post('/api/migration/start').set('Host', HOST).set('Origin', ORIGIN).field('name', 'Invoice').field('target', '8.9').attach('files', Buffer.from('<x/>'), 'a.bpmn');
    expect(res.status).toBe(422);
    expect(kinds).toEqual(['migration']);
    expect(env.store.list()).toHaveLength(0);
    const checked = await request(app).post('/api/migration/check-files').set('Host', HOST).set('Origin', ORIGIN).attach('files', Buffer.from('<x/>'), 'a.bpmn');
    expect(checked.body.requirements[0]).toMatchObject({ name: 'a.bpmn', verdict: 'block' });
  });
});

describe('starting a migration from one model file', () => {
  it('copies only that file into the project and reads nothing beside it', async () => {
    const { post, get } = build();
    const dir = tree({ 'flow.bpmn': '<definitions/>', 'secret.txt': 'do not read' });
    const res = await post('/api/migration/start').field('name', 'Flow').field('target', '8.9').field('sourcePath', path.join(dir, 'flow.bpmn'));
    expect(res.status).toBe(201);
    expect(fs.readdirSync(env.store.brdPath('flow')).filter((n) => !n.startsWith('.'))).toEqual(['flow.bpmn']);
    expect(env.store.get('flow').migration?.source).toEqual({ kind: 'upload' });
    expect((await get('/api/limits')).body.migrationExtensions).toEqual(expect.arrayContaining(['.bpmn', '.dmn', '.form']));
  });
});

describe('the build chat and the migration', () => {
  it('does not let a build project turn into a migration through the message route', async () => {
    const { post } = build();
    env.store.create('loan', 'Loan');
    const res = await post('/api/projects/loan/messages').send({ text: 'go', engine: 'migration' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Start a migration from the Migration page.');
  });

  it('lets a migration project take answers in the same chat', async () => {
    const { post, spawned } = build([{ lines: [] }, { lines: [] }]);
    const dir = tree({ 'a.bpmn': '<x/>' });
    await post('/api/migration/start').field('name', 'Invoice').field('target', '8.9').field('sourcePath', dir);
    await settle();
    const res = await post('/api/projects/invoice/messages').send({ text: 'Use the order id as the correlation key.', engine: 'migration' });
    expect(res.status).toBe(202);
    await settle();
    expect(spawned.calls).toHaveLength(2);
  });
});
