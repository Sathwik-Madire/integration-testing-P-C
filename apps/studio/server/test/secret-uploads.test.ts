import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocumentReport, SecretChange } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import type { Redacted } from '../src/guardrails.js';
import { OrganizationStore } from '../src/org-library.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const REAL = 'the real key AKIA' + 'ABCDEFGHIJKLMNOP';
const CLEAN = 'the real key AKIAIOSFODNN7EXAMPLE';
const CHANGE: SecretChange = { kind: 'cloud access key', line: 1, masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' };

/** A checker that judges by name: `secret*` holds a secret in plain text, `word*` holds one in a Word file, `fine*` holds none. */
const judge = async (files: { name: string }[]): Promise<DocumentReport[]> =>
  files.map((f) => {
    const found = f.name.startsWith('secret') || f.name.startsWith('word');
    return {
      name: f.name, looksLikeBrd: null, verdict: found ? 'warn' : 'ok',
      findings: found ? [{ id: 'secret-aws-key', severity: 'warn', message: 'The text contains what looks like a cloud access key.', excerpt: 'AK********OP', redactable: f.name.startsWith('secret'), changes: [{ ...CHANGE, line: f.name.startsWith('secret') ? 1 : null }] }] : [],
    };
  });

function build(redact: (file: { name: string; buffer: Buffer }) => Promise<Redacted | null> = async () => ({ buffer: Buffer.from(CLEAN), changes: [CHANGE] })) {
  env = makeEnv();
  const calls: string[] = [];
  const library = new OrganizationStore(path.join(env.root, 'studio-home', 'organization'), { maxFiles: env.cfg.maxLibraryFiles, maxFileBytes: env.cfg.maxFileBytes });
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings, undefined, undefined, library);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: judge, library,
    redactDocument: async (file) => { calls.push(file.name); return redact(file); },
  });
  return { calls, library, post: (url: string) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN) };
}
type Post = ReturnType<typeof build>['post'];

const create = (post: Post, name: string, acknowledged: string[] = []) => {
  const req = post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from(REAL), name);
  for (const a of acknowledged) req.field('acknowledged', a);
  return req;
};
const stored = (): string[] => fs.readdirSync(env.cfg.brdDir).flatMap((slug) => fs.readdirSync(path.join(env.cfg.brdDir, slug)).filter((f) => !f.startsWith('.')).map((f) => fs.readFileSync(path.join(env.cfg.brdDir, slug, f), 'utf-8')));

describe('a secret in an uploaded requirements file', () => {
  it('is shown before anything is saved: where it is, a masked sample and what it becomes, never the secret', async () => {
    const { post } = build();
    const res = await create(post, 'secret-brd.md');
    expect(res.status).toBe(409);
    const finding = res.body.reports.requirements[0].findings[0];
    expect(finding).toMatchObject({ id: 'secret-aws-key', redactable: true, changes: [{ kind: 'cloud access key', line: 1, masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' }] });
    expect(JSON.stringify(res.body)).not.toContain('AKIA' + 'ABCDEFGHIJKLMNOP');
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
  });

  it('is replaced by the example when the person confirms: the file that is saved holds the cleaned text, never the original', async () => {
    const { post } = build();
    const res = await create(post, 'secret-brd.md', ['secret-brd.md']);
    expect(res.status).toBe(201);
    expect(stored()).toEqual([CLEAN]);
  });

  it('is never saved as it was when the secrets could not be replaced, even if the person confirmed', async () => {
    const { post } = build(async () => null);
    const res = await create(post, 'secret-brd.md', ['secret-brd.md']);
    expect(res.status).toBe(422);
    expect(res.body.reports.requirements[0].findings.map((f: { id: string }) => f.id)).toContain('secret-not-cleaned');
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
  });

  it('is left alone in a Word file, which cannot be cleaned here: the person confirms to keep it, and nothing is rewritten', async () => {
    const { post, calls } = build();
    expect((await create(post, 'word-brd.docx')).status).toBe(409);
    const res = await create(post, 'word-brd.docx', ['word-brd.docx']);
    expect(res.status).toBe(201);
    expect(stored()).toEqual([REAL]);
    expect(calls).toEqual([]);
  });

  it('a file with no secret is saved as it is, and the cleaner is not asked', async () => {
    const { post, calls } = build();
    expect((await create(post, 'fine-brd.md')).status).toBe(201);
    expect(stored()).toEqual([REAL]);
    expect(calls).toEqual([]);
  });

  it('is also replaced when a file is added to an existing project', async () => {
    const { post } = build();
    const made = await create(post, 'fine-brd.md');
    const slug = made.body.summary.slug as string;
    const res = await post(`/api/projects/${slug}/files`).attach('files', Buffer.from(REAL), 'secret-more.md').field('acknowledged', 'secret-more.md');
    expect(res.status).toBe(201);
    expect(fs.readFileSync(path.join(env.cfg.brdDir, slug, 'secret-more.md'), 'utf-8')).toBe(CLEAN);
  });
});

describe('a secret in an uploaded organization file', () => {
  const add = (post: Post, name: string, acknowledged: string[] = []) => {
    const req = post('/api/organization/rules').attach('files', Buffer.from(REAL), name);
    for (const a of acknowledged) req.field('acknowledged', a);
    return req;
  };

  it('asks first, then keeps the cleaned text in the library', async () => {
    const { post, library } = build();
    expect((await add(post, 'secret-policy.md')).status).toBe(409);
    expect((await add(post, 'secret-policy.md', ['secret-policy.md'])).status).toBe(201);
    const file = library.list().groups.find((g) => g.id === 'rules')!.files[0].name;
    expect(file).toBe('secret-policy.md');
    expect(fs.readFileSync(path.join(env.root, 'studio-home', 'organization', 'rules', file), 'utf-8')).toBe(CLEAN);
  });

  it('keeps nothing when the secrets cannot be replaced', async () => {
    const { post, library } = build(async () => null);
    const res = await add(post, 'secret-policy.md', ['secret-policy.md']);
    expect(res.status).toBe(422);
    expect(library.list().groups.find((g) => g.id === 'rules')!.files).toEqual([]);
  });
});
