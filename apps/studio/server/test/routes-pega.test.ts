import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { PEGA_MAX_DOCS, PEGA_MAX_SCREENS, registerPegaRoutes, type PegaRouteDeps } from '../src/routes-pega.js';

let server: ReturnType<express.Express['listen']> | undefined;
afterEach(() => server?.close());

function start(fetchImpl: typeof fetch, exists = true): string {
  const app = express();
  const api = express.Router();
  registerPegaRoutes(api, { targetRecord: () => ({ engine: 'camunda', engineVersion: '8.9' }), exists: () => exists, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => '/nowhere', requestPlan: () => undefined, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc', fetchImpl });
  app.use('/api', api);
  app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => {
    s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message });
  });
  server = app.listen(0);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
}

describe('pega routes', () => {
  it('forwards status without any key', async () => {
    let seen: { url: string; key: string | undefined } | undefined;
    const base = start((async (u: string, init: RequestInit) => {
      seen = { url: u, key: ((init.headers ?? {}) as Record<string, string>)['x-api-key'] };
      return new Response(JSON.stringify({ state: 'idle' }), { status: 200 });
    }) as unknown as typeof fetch);
    const r = await fetch(`${base}/projects/demo/pega-to-camunda/status`);
    expect(await r.json()).toEqual({ state: 'idle' });
    expect(seen).toEqual({ url: 'http://svc/v1/projects/demo/status', key: undefined });
  });
  it('relays the checks on the export, computed by the service, and says plainly when there is no graph', async () => {
    const seen: string[] = [];
    const base = start((async (u: string) => {
      seen.push(u);
      return new Response(JSON.stringify({ needsDecision: ['version'] }), { status: 200 });
    }) as unknown as typeof fetch);
    expect(await (await fetch(`${base}/projects/demo/pega-to-camunda/checks`)).json()).toEqual({ needsDecision: ['version'] });
    expect(seen).toEqual(['http://svc/v1/projects/demo/checks']);
    const none = start((async () => new Response('{}', { status: 404 })) as unknown as typeof fetch);
    const r = await fetch(`${none}/projects/demo/pega-to-camunda/checks`);
    expect(r.status).toBe(404);
    expect((await r.json() as { error: string }).error).toContain('Build the graph first');
  });
  it.each(['checks', 'report', 'graph'])('never passes the refusal of its own key on to the browser (%s): it is a service problem, not a sign-in one', async (tail) => {
    const base = start((async () => new Response(JSON.stringify({ detail: 'invalid api key' }), { status: 401 })) as unknown as typeof fetch);
    expect((await fetch(`${base}/projects/demo/pega-to-camunda/${tail}`)).status).toBe(502);
  });
  it('has the checks and the report the agent reads rebuilt before it asks for the plan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-report-'));
    fs.mkdirSync(path.join(dir, 'pega-to-camunda', 'output', 'graph'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'output', 'graph', 'graph_results.json'), '{}');
    const order: string[] = [];
    const app = express();
    const api = express.Router();
    registerPegaRoutes(api, { targetRecord: () => ({ engine: 'camunda', engineVersion: '8.9' }), exists: () => true, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, requestPlan: () => { order.push('plan'); }, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc',
      fetchImpl: (async (u: string) => { order.push(u); return new Response('{}'); }) as unknown as typeof fetch });
    app.use('/api', api);
    server = app.listen(0);
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/pega-to-camunda/plan/generate`, { method: 'POST' });
    expect(r.status).toBe(202);
    expect(order).toEqual(['http://svc/v1/projects/demo/checks', 'http://svc/v1/projects/demo/report', 'plan']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('404s an unknown project without calling the service', async () => {
    const base = start((async () => { throw new Error('called'); }) as unknown as typeof fetch, false);
    expect((await fetch(`${base}/projects/nope/pega-to-camunda/status`)).status).toBe(404);
  });
  it('names the address it tried when the service does not answer, and says a full address in .env wins over the port', async () => {
    const base = start((async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch);
    const r = await fetch(`${base}/projects/demo/pega-to-camunda/status`);
    const text = (await r.json() as { error: string }).error;
    expect(text).toContain('not running');
    expect(text).toContain('(http://svc)');
    expect(text).toContain('PEGA_SERVICE_URL');
    expect(text).toContain('used instead of the port');
  });
  it('asks the agent for the plan once when the button is pressed twice at once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-once-'));
    fs.mkdirSync(path.join(dir, 'pega-to-camunda', 'output', 'graph'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'output', 'graph', 'graph_results.json'), '{}');
    const asked: string[] = [];
    const app = express();
    const api = express.Router();
    registerPegaRoutes(api, { targetRecord: () => ({ engine: 'camunda', engineVersion: '8.9' }), exists: () => true, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, requestPlan: (s) => { asked.push(s); }, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc',
      fetchImpl: (async () => { await new Promise((r) => setTimeout(r, 50)); return new Response('{}'); }) as unknown as typeof fetch });
    app.use('/api', api);
    server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/pega-to-camunda/plan/generate`;
    const both = await Promise.all([fetch(base, { method: 'POST' }), fetch(base, { method: 'POST' })]);
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    expect(asked).toEqual(['demo']);
    // once the first has finished, a later press (for example to try again) asks again
    expect((await fetch(base, { method: 'POST' })).status).toBe(202);
    expect(asked).toEqual(['demo', 'demo']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('says plainly when the service is down', async () => {
    const base = start((async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch);
    const r = await fetch(`${base}/projects/demo/pega-to-camunda/status`);
    expect(r.status).toBe(503);
    expect((await r.json() as { error: string }).error).toContain('not running');
  });
});

describe('creating a Pega project with screens and documentation', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

  function build(over: Partial<PegaRouteDeps> = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-up-'));
    dirs.push(root);
    const uploaded: string[] = [];
    const fetchImpl = (async (u: string) => { uploaded.push(u); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const app = express();
    const api = express.Router();
    registerPegaRoutes(api, {
      exists: () => true, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => root, requestPlan: () => undefined, baseUrl: 'http://svc', fetchImpl,
      uploadOne: multer({ storage: multer.memoryStorage() }).fields([{ name: 'file', maxCount: 1 }, { name: 'screens', maxCount: PEGA_MAX_SCREENS }, { name: 'docs', maxCount: PEGA_MAX_DOCS }]),
      ...over,
    });
    app.use('/api', api);
    app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
    server = app.listen(0);
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, root, uploaded };
  }
  const post = (base: string, parts: [string, string, string][], target: string | null = 'pega-camunda8', confirmSecrets = false) => {
    const body = new FormData();
    body.append('name', 'Demo');
    if (confirmSecrets) body.append('confirmSecrets', 'true');
    if (target !== null) body.append('target', target);
    for (const [field, name, text] of parts) body.append(field, new Blob([text]), name);
    return fetch(`${base}/pega-to-camunda/projects`, { method: 'POST', body });
  };

  it('keeps the screens and the documentation next to the export for the agent to read', async () => {
    const { base, root, uploaded } = build();
    const r = await post(base, [['file', 'export.zip', 'zip'], ['screens', 'login.png', 'png'], ['screens', 'case.jpg', 'jpg'], ['docs', 'spec.pdf', 'pdf'], ['docs', 'rules.md', '# rules']]);
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ slug: 'demo', screens: 2, docs: 2, secretsReplaced: [] });
    expect(uploaded).toEqual(['http://svc/v1/projects/demo/upload']);
    const ctx = path.join(root, 'pega-to-camunda', 'context');
    expect(fs.readdirSync(path.join(ctx, 'screens')).sort()).toEqual(['case.jpg', 'login.png']);
    expect(fs.readdirSync(path.join(ctx, 'docs')).sort()).toEqual(['rules.md', 'spec.pdf']);
  });

  it('still works with the export alone, and makes no context folder', async () => {
    const { base, root } = build();
    expect((await post(base, [['file', 'export.zip', 'zip']])).status).toBe(201);
    expect(fs.existsSync(path.join(root, 'pega-to-camunda', 'context'))).toBe(false);
  });

  it('refuses a file type the agent cannot read, before anything is created', async () => {
    const { base, uploaded } = build();
    const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'budget.xlsx', 'x']]);
    expect(r.status).toBe(400);
    expect((await r.json() as { error: string }).error).toContain('budget.xlsx');
    expect(uploaded).toEqual([]);
  });

  it('turns a Word file into Markdown for the agent and keeps the original apart', async () => {
    const { base, root } = build({ convertDocx: async (_b, name) => `# From ${name}
` });
    const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'Spec.docx', 'word'], ['docs', 'rules.md', '# r']]);
    expect(r.status).toBe(201);
    const docs = path.join(root, 'pega-to-camunda', 'context', 'docs');
    expect(fs.readdirSync(docs).sort()).toEqual(['Spec.md', 'original', 'rules.md']);
    expect(fs.readFileSync(path.join(docs, 'Spec.md'), 'utf-8')).toContain('# From Spec.docx');
    expect(fs.readFileSync(path.join(docs, 'original', 'Spec.docx'), 'utf-8')).toBe('word');
  });

  it('refuses a Word file that cannot be read, before anything is created', async () => {
    const { base, uploaded } = build({ convertDocx: async () => { throw new HttpError('"Spec.docx": This Word file could not be read.', 422); } });
    const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'Spec.docx', 'broken']]);
    expect(r.status).toBe(422);
    expect(uploaded).toEqual([]);
  });

  describe('secrets in the documentation', () => {
    const CHANGE = { kind: 'cloud access key', line: 1, masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' };
    const found = (names: string[]) => async (files: { name: string }[]) => files.map((f) => ({ name: f.name, verdict: names.includes(f.name) ? 'warn' : 'ok', findings: names.includes(f.name) ? [{ id: 'secret-aws-key', severity: 'warn', message: 'x', redactable: !f.name.endsWith('.docx') }] : [] }));
    const clean = async (file: { name: string; buffer: Buffer }) => { const text = file.buffer.toString('utf-8'); return { buffer: Buffer.from(text.replace('REALKEY', 'EXAMPLEKEY')), changes: text.includes('REALKEY') ? [CHANGE] : [] }; };

    it('are replaced by examples in a text file before it is kept, and the answer says what was replaced', async () => {
      const { base, root } = build({ checkFiles: found(['rules.md']), redact: clean });
      const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'rules.md', 'key REALKEY'], ['docs', 'plain.md', 'key REALKEY']], 'pega-camunda8', true);
      expect(r.status).toBe(201);
      expect((await r.json() as { secretsReplaced: unknown }).secretsReplaced).toEqual([{ file: 'rules.md', changes: [CHANGE] }]);
      const docs = path.join(root, 'pega-to-camunda', 'context', 'docs');
      expect(fs.readFileSync(path.join(docs, 'rules.md'), 'utf-8')).toBe('key EXAMPLEKEY');
      expect(fs.readFileSync(path.join(docs, 'plain.md'), 'utf-8')).toBe('key REALKEY');
    });

    it('are replaced in the Markdown made from a Word file, which is what the agent reads', async () => {
      const { base, root } = build({ checkFiles: found(['Spec.docx']), redact: clean, convertDocx: async () => '# Spec\nkey REALKEY' });
      const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'Spec.docx', 'word']], 'pega-camunda8', true);
      expect(r.status).toBe(201);
      expect((await r.json() as { secretsReplaced: { file: string }[] }).secretsReplaced.map((x) => x.file)).toEqual(['Spec.md']);
      expect(fs.readFileSync(path.join(root, 'pega-to-camunda', 'context', 'docs', 'Spec.md'), 'utf-8')).toContain('key EXAMPLEKEY');
      expect(fs.readFileSync(path.join(root, 'pega-to-camunda', 'context', 'docs', 'Spec.md'), 'utf-8')).not.toContain('REALKEY');
    });

    it('are shown first: the request stops with the list, nothing is created, and nothing is sent on, until the person confirms', async () => {
      const { base, uploaded, root } = build({ checkFiles: found(['rules.md']), redact: clean });
      const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'rules.md', 'key REALKEY']]);
      expect(r.status).toBe(409);
      expect((await r.json() as { secrets: unknown }).secrets).toEqual([{ file: 'rules.md', changes: [CHANGE] }]);
      expect(uploaded).toEqual([]);
      expect(fs.existsSync(path.join(root, 'pega-to-camunda'))).toBe(false);
    });

    it('are also looked for in the export itself, and the zip that is sent on is the cleaned copy', async () => {
      let sent = '';
      const { base } = build({ redact: clean, fetchImpl: (async (_u: string, init: RequestInit) => { sent = await ((init.body as FormData).get('file') as Blob).text(); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch });
      const refused = await post(base, [['file', 'export.zip', 'auth REALKEY']]);
      expect(refused.status).toBe(409);
      expect((await refused.json() as { secrets: { file: string }[] }).secrets.map((x) => x.file)).toEqual(['export.zip']);
      expect(sent).toBe('');
      const r = await post(base, [['file', 'export.zip', 'auth REALKEY']], 'pega-camunda8', true);
      expect(r.status).toBe(201);
      expect(sent).toBe('auth EXAMPLEKEY');
    });

    it('stop the request when the export cannot be checked for secrets', async () => {
      const { base, uploaded } = build({ redact: async () => null });
      const r = await post(base, [['file', 'export.zip', 'zip']]);
      expect(r.status).toBe(422);
      expect((await r.json() as { error: string }).error).toMatch(/could not check the export for secrets/);
      expect(uploaded).toEqual([]);
    });

    it('stop the request, before anything is created, when they cannot be replaced', async () => {
      const { base, uploaded } = build({ checkFiles: found(['rules.md']), redact: async (f) => (f.name === 'rules.md' ? null : { buffer: f.buffer, changes: [] }) });
      const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'rules.md', 'key REALKEY']]);
      expect(r.status).toBe(422);
      expect((await r.json() as { error: string }).error).toMatch(/could not replace the secrets or personal data in "rules.md"/);
      expect(uploaded).toEqual([]);
    });
  });

  it('refuses the whole request when the document check blocks a file', async () => {
    const { base, uploaded } = build({ checkFiles: async (files) => files.map((f) => ({ name: f.name, verdict: f.name === 'bad.pdf' ? 'block' : 'ok', findings: [{ severity: 'block', message: 'it holds a script' }] })) });
    const r = await post(base, [['file', 'export.zip', 'zip'], ['docs', 'bad.pdf', 'x']]);
    expect(r.status).toBe(422);
    expect((await r.json() as { error: string }).error).toContain('bad.pdf');
    expect(uploaded).toEqual([]);
  });

  it('hands the validated target to create and refuses a missing or unknown one before anything is made', async () => {
    const created: [string, string][] = [];
    const known = (v: unknown): string => {
      if (v !== 'pega-camunda8' && v !== 'pega-camunda7') throw new HttpError('Choose what to build on: Camunda 8 or Camunda 7.', 400);
      return v;
    };
    const { base, uploaded } = build({ target: known, create: (n, t) => { created.push([n, t]); return { slug: 'demo', undo: () => undefined }; } });
    expect((await post(base, [['file', 'export.zip', 'zip']], null)).status).toBe(400);
    expect((await post(base, [['file', 'export.zip', 'zip']], 'camunda')).status).toBe(400);
    expect(created).toEqual([]);
    expect(uploaded).toEqual([]);
    expect((await post(base, [['file', 'export.zip', 'zip']], 'pega-camunda7')).status).toBe(201);
    expect(created).toEqual([['Demo', 'pega-camunda7']]);
  });
});
