import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocumentReport } from '../../shared/types.js';
import type { GuardKind } from '../src/guardrails.js';
import { createApp } from '../src/app.js';
import { CHECK_FAILED_MESSAGE } from '../src/guardrails.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

const report = (name: string, verdict: DocumentReport['verdict'], id?: string, message = 'A reason.'): DocumentReport => ({
  name, verdict, looksLikeBrd: null,
  findings: id ? [{ id, severity: verdict === 'block' ? 'block' : 'warn', message, excerpt: 'ab…yz' }] : [],
});

/** A checker that judges by file name: `macro` blocks, `poem` and `token` warn, `crash` fails to be checked, the rest are fine. */
function build() {
  env = makeEnv();
  const calls: { names: string[]; kind: GuardKind }[] = [];
  const checkDocuments = async (files: { name: string; buffer: Buffer }[], kind: GuardKind): Promise<DocumentReport[]> => {
    calls.push({ names: files.map((f) => f.name), kind });
    return files.map((f) => {
      if (f.name.startsWith('macro')) return report(f.name, 'block', 'office-macro-or-embedded', 'This Word file contains a macro.');
      if (f.name.startsWith('poem')) return report(f.name, 'warn', 'not-a-brd', 'This does not look like a requirements document.');
      if (f.name.startsWith('token')) return report(f.name, 'warn', 'secret-token', 'This looks like an access token.');
      if (f.name.startsWith('crash')) return report(f.name, 'block', 'check-failed', CHECK_FAILED_MESSAGE);
      return report(f.name, 'ok');
    });
  };
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments });
  return { app, calls, post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN) };
}
type Post = ReturnType<typeof build>['post'];

const create = (post: Post, requirements: string[], acknowledged: string[] = []) => {
  const req = post('/api/projects').field('name', 'Loan Approval');
  for (const n of requirements) req.attach('files', Buffer.from('# text'), n);
  for (const n of acknowledged) req.field('acknowledged', n);
  return req;
};

const nothingSaved = () => expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);

describe('POST /api/projects/check', () => {
  it('returns a report for every file in each group and writes nothing', async () => {
    const { post, calls } = build();
    const res = await post('/api/projects/check').attach('files', Buffer.from('x'), 'brd.md').attach('files', Buffer.from('x'), 'poem.md').attach('organizationFiles', Buffer.from('x'), 'logo.png');
    expect(res.status).toBe(200);
    expect(res.body.requirements.map((r: DocumentReport) => [r.name, r.verdict])).toEqual([['brd.md', 'ok'], ['poem.md', 'warn']]);
    expect(res.body.organization.map((r: DocumentReport) => [r.name, r.verdict])).toEqual([['logo.png', 'ok']]);
    expect(calls.map((c) => c.kind).sort()).toEqual(['organization', 'requirements']);
    nothingSaved();
    expect(fs.existsSync(env.cfg.backupsDir)).toBe(false);
  });

  it('answers with empty lists when only one group is sent', async () => {
    const { post } = build();
    const res = await post('/api/projects/check').attach('organizationFiles', Buffer.from('x'), 'logo.png');
    expect(res.body.requirements).toEqual([]);
    expect(res.body.organization).toHaveLength(1);
  });

  it('blocks a type Studio does not accept without asking the checker', async () => {
    const { post, calls } = build();
    const res = await post('/api/projects/check').attach('files', Buffer.from('MZ'), 'run.exe');
    expect(res.body.requirements[0]).toMatchObject({ name: 'run.exe', verdict: 'block' });
    expect(res.body.requirements[0].findings[0].message).toMatch(/not a supported type/);
    expect(calls).toEqual([]);
  });

  it('fails closed when the real checker is missing', async () => {
    env = makeEnv();
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings });
    const res = await request(app).post('/api/projects/check').set('Host', HOST).set('Origin', ORIGIN).attach('files', Buffer.from('# a'), 'brd.md');
    expect(res.body.requirements[0].verdict).toBe('block');
    expect(res.body.requirements[0].findings[0].message).toBe(CHECK_FAILED_MESSAGE);
    nothingSaved();
  }, 20_000);

  it('refuses a request that did not come from Studio', async () => {
    const { app } = build();
    const res = await request(app).post('/api/projects/check').set('Host', HOST).attach('files', Buffer.from('x'), 'brd.md');
    expect(res.status).toBe(403);
  });
});

describe('creating a project', () => {
  it('saves files that are fine', async () => {
    const { post, calls } = build();
    const res = await create(post, ['brd.md']);
    expect(res.status).toBe(201);
    expect(calls.map((c) => [c.kind, c.names])).toEqual([['requirements', ['brd.md']]]);
  });

  it('refuses a blocked requirements file with 422, a plain sentence naming it, and saves nothing', async () => {
    const { post } = build();
    const res = await create(post, ['brd.md', 'macro.docx']);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Cannot upload "macro.docx". This Word file contains a macro.');
    expect(res.body.reports.requirements.map((r: DocumentReport) => r.verdict)).toEqual(['ok', 'block']);
    nothingSaved();
  });

  it('never saves a blocked file even when it is acknowledged', async () => {
    const { post } = build();
    const res = await create(post, ['macro.docx'], ['macro.docx']);
    expect(res.status).toBe(422);
    nothingSaved();
  });

  it('refuses a file that could not be checked, and says so', async () => {
    const { post } = build();
    const res = await create(post, ['crash.md']);
    expect(res.status).toBe(422);
    expect(res.body.error).toContain(CHECK_FAILED_MESSAGE);
    nothingSaved();
  });

  it('asks for an OK on a warned file with 409 and saves nothing, then saves it once acknowledged', async () => {
    const { post } = build();
    const first = await create(post, ['poem.md']);
    expect(first.status).toBe(409);
    expect(first.body.error).toBe('Some files need your OK first.');
    expect((first.body.reports.requirements as DocumentReport[]).filter((r) => r.verdict === 'warn')).toHaveLength(1);
    nothingSaved();
    expect((await create(post, ['poem.md'], ['poem.md'])).status).toBe(201);
  });

  it('matches the acknowledged name exactly, including case', async () => {
    const { post } = build();
    const res = await create(post, ['poem.md'], ['Poem.md']);
    expect(res.status).toBe(409);
    nothingSaved();
  });

  it('needs every warned file acknowledged, not just one', async () => {
    const { post } = build();
    const res = await create(post, ['poem.md', 'poem2.md'], ['poem.md']);
    expect(res.status).toBe(409);
    expect(await create(post, ['poem.md', 'poem2.md'], ['poem.md', 'poem2.md']).then((r) => r.status)).toBe(201);
  });

  it('still refuses an unsupported type first, without running the checker', async () => {
    const { post, calls } = build();
    const res = await create(post, ['brd.md', 'run.exe']);
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('stores ids and verdicts only, never messages or excerpts', async () => {
    const { post } = build();
    const res = await create(post, ['brd.md', 'poem.md'], ['poem.md']);
    expect(res.status).toBe(201);
    const stored = JSON.parse(fs.readFileSync(path.join(env.cfg.brdDir, 'loan-approval', '.studio.json'), 'utf-8'));
    expect(stored.documentChecks).toEqual({
      'brd.md': { verdict: 'ok', findingIds: [] },
      'poem.md': { verdict: 'warn', findingIds: ['not-a-brd'] },
    });
    const raw = fs.readFileSync(path.join(env.cfg.brdDir, 'loan-approval', '.studio.json'), 'utf-8');
    expect(raw).not.toContain('ab…yz');
    expect(raw).not.toContain('looks like an access token');
  });

  it('reads a record from before checks existed as having none', () => {
    build();
    env.store.create('old', 'Old');
    const file = path.join(env.cfg.brdDir, 'old', '.studio.json');
    const meta = JSON.parse(fs.readFileSync(file, 'utf-8'));
    delete meta.documentChecks;
    fs.writeFileSync(file, JSON.stringify(meta));
    expect(env.store.get('old').documentChecks).toEqual({});
  });
});

describe('adding files to a project', () => {
  async function started() {
    const ctx = build();
    await create(ctx.post, ['brd.md']);
    return ctx;
  }
  const add = (post: Post, name: string, acknowledged: string[] = []) => {
    const req = post('/api/projects/loan-approval/files').attach('files', Buffer.from('x'), name);
    for (const a of acknowledged) req.field('acknowledged', a);
    return req;
  };

  it('refuses a blocked file with 422 and saves nothing', async () => {
    const { post } = await started();
    const before = fs.readdirSync(path.join(env.cfg.brdDir, 'loan-approval')).sort();
    const res = await add(post, 'macro.docx', ['macro.docx']);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Cannot upload "macro.docx". This Word file contains a macro.');
    expect(fs.readdirSync(path.join(env.cfg.brdDir, 'loan-approval')).sort()).toEqual(before);
  });

  it('needs an OK on a warned file, then saves it and records the ids', async () => {
    const { post } = await started();
    const first = await add(post, 'poem.md');
    expect(first.status).toBe(409);
    expect(first.body.error).toBe('Some files need your OK first.');
    expect(first.body.reports.requirements[0].name).toBe('poem.md');
    const second = await add(post, 'poem.md', ['poem.md']);
    expect(second.status).toBe(201);
    const stored = JSON.parse(fs.readFileSync(path.join(env.cfg.brdDir, 'loan-approval', '.studio.json'), 'utf-8'));
    expect(stored.documentChecks['poem.md']).toEqual({ verdict: 'warn', findingIds: ['not-a-brd'] });
    expect(stored.documentChecks['brd.md']).toEqual({ verdict: 'ok', findingIds: [] });
  });

  it('keeps earlier records when more files are added', async () => {
    const { post } = await started();
    await add(post, 'more.md');
    const stored = JSON.parse(fs.readFileSync(path.join(env.cfg.brdDir, 'loan-approval', '.studio.json'), 'utf-8'));
    expect(Object.keys(stored.documentChecks).sort()).toEqual(['brd.md', 'more.md']);
  });
});
