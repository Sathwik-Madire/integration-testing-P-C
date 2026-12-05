import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocumentReport } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import { OrganizationStore } from '../src/org-library.js';
import { Runner } from '../src/runner.js';
import { ZipWriter } from '../src/zip.js';
import { claudeSettings, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const judge = async (files: { name: string }[]): Promise<DocumentReport[]> =>
  files.map((f) => f.name.startsWith('poem')
    ? { name: f.name, looksLikeBrd: null, verdict: 'warn', findings: [{ id: 'pii-email', severity: 'warn', message: 'Contains an email address.' }] }
    : { name: f.name, looksLikeBrd: null, verdict: 'ok', findings: [] });

async function zipOf(entries: [string, string][]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const writer = new ZipWriter((c) => void chunks.push(c));
  for (const [name, body] of entries) await writer.add(name, Buffer.from(body), new Date());
  await writer.finish();
  return Buffer.concat(chunks);
}

function build() {
  env = makeEnv();
  const library = new OrganizationStore(path.join(env.root, 'studio-home', 'organization'), { maxFiles: env.cfg.maxLibraryFiles, maxFileBytes: env.cfg.maxFileBytes });
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings, undefined, undefined, library);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: judge, library });
  const post = (url: string) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
  return { post, library, get: (url: string) => request(app).get(url).set('Host', TEST_HOST) };
}

describe('zip uploads in Organization Artifacts', () => {
  it('lists .zip as a type of every group', async () => {
    const { get } = build();
    const limits = (await get('/api/limits')).body;
    for (const g of ['rules', 'backend-skills', 'frontend']) expect(limits.organizationExtensions[g]).toContain('.zip');
  });

  it('unpacks a zipped React template into one folder item and leaves out node_modules and hidden files', async () => {
    const { post, library } = build();
    const zip = await zipOf([
      ['shop-ui/package.json', '{"name":"x"}'],
      ['shop-ui/src/App.tsx', 'export const App = () => null;'],
      ['shop-ui/src/theme.css', ':root{}'],
      ['shop-ui/node_modules/react/index.js', 'x'],
      ['shop-ui/.gitignore', 'dist'],
    ]);
    const res = await post('/api/organization/frontend').attach('files', zip, 'shop-ui.zip');
    expect(res.status).toBe(201);
    expect(res.body.leftOut.folders).toContain('node_modules');
    const item = res.body.groups.find((g: { id: string }) => g.id === 'frontend').files[0];
    expect(item).toMatchObject({ name: 'shop-ui', kind: 'folder', fileCount: 3 });
    expect(library.has('frontend/shop-ui')).toBe(true);
  });

  it('puts a zip with files at its top into a folder named after the zip', async () => {
    const { post, library } = build();
    const zip = await zipOf([['a.md', '# a'], ['b.md', '# b']]);
    expect((await post('/api/organization/rules').attach('files', zip, 'naming-rules.zip')).status).toBe(201);
    expect(library.has('rules/naming-rules')).toBe(true);
  });

  it('keeps the SKILL.md rule for a zipped backend skill', async () => {
    const { post } = build();
    const bad = await zipOf([['svc/readme.md', 'x']]);
    const res = await post('/api/organization/backend-skills').attach('files', bad, 'svc.zip');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/SKILL\.md/);
    const good = await zipOf([['svc/SKILL.md', '# s'], ['svc/Repo.java', 'class Repo {}']]);
    expect((await post('/api/organization/backend-skills').attach('files', good, 'svc.zip')).status).toBe(201);
  });

  it('refuses scripts, unsafe paths and a non-zip renamed to .zip', async () => {
    const { post } = build();
    const script = await zipOf([['t/run.sh', 'rm -rf /'], ['t/a.md', 'x']]);
    expect((await post('/api/organization/frontend').attach('files', script, 't.zip')).body.error).toMatch(/script/i);
    const slip = await zipOf([['../evil.md', 'x']]);
    expect((await post('/api/organization/rules').attach('files', slip, 's.zip')).body.error).toMatch(/unsafe path/);
    const fake = await post('/api/organization/rules').attach('files', Buffer.from('not a zip at all, just text'), 'f.zip');
    expect(fake.status).toBe(400);
  });

  it('the check route answers one report for the zip', async () => {
    const { post } = build();
    const zip = await zipOf([['t/a.md', 'x'], ['t/b.md', 'y']]);
    const ok = await post('/api/projects/check').field('organizationGroup', 'rules').attach('organizationFiles', zip, 't.zip');
    expect(ok.body.organization).toHaveLength(1);
    expect(ok.body.organization[0]).toMatchObject({ name: 't.zip', verdict: 'ok' });
    const bad = await zipOf([['t/run.ps1', 'x']]);
    const blocked = await post('/api/projects/check').field('organizationGroup', 'rules').attach('organizationFiles', bad, 'b.zip');
    expect(blocked.body.organization[0].verdict).toBe('block');
  });

  it('"Use anyway" for a zip with a warning covers the files inside it', async () => {
    const { post, library } = build();
    const zip = await zipOf([['t/poem.md', 'me@x.com'], ['t/b.md', 'y']]);
    const first = await post('/api/organization/rules').attach('files', zip, 't.zip');
    expect(first.status).toBe(409);
    const again = await post('/api/organization/rules').attach('files', zip, 't.zip').field('acknowledged', 't.zip');
    expect(again.status).toBe(201);
    expect(library.has('rules/t')).toBe(true);
  });
});
