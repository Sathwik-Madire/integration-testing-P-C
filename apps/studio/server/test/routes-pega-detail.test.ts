import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { registerPegaRoutes } from '../src/routes-pega.js';
import { authGate } from '../src/auth/rules.js';
import { AgentTokens } from '../src/agent-secret.js';
import { fakeAuth, TEST_DEVELOPER, TEST_HOST } from './helpers.js';
import { makeProject, TABLE_RULE, WF_ID } from './pega-detail-fixture.js';

let server: ReturnType<express.Express['listen']> | undefined;
const dirs: string[] = [];
afterEach(() => { server?.close(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

function start(status = '{"state":"idle","hasGraph":false,"log":[]}') {
  const dir = makeProject();
  dirs.push(dir);
  const app = express();
  const api = express.Router();
  registerPegaRoutes(api, { exists: (s) => s === 'demo', target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, targetRecord: () => ({ engine: 'pega-camunda8', engineVersion: '8.9' }), requestPlan: () => undefined, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc', fetchImpl: (async () => new Response(status, { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch });
  app.use('/api', api);
  app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
  server = app.listen(0);
  return { dir, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/pega-to-camunda` };
}

describe('the item and conversion-report routes', () => {
  it('serves the detail of a workflow, a step and a rule from the project graph only', async () => {
    const { base } = start();
    const wf = await fetch(`${base}/item?id=${encodeURIComponent(`wf:${WF_ID}`)}`);
    expect(wf.status).toBe(200);
    expect(await wf.json()).toMatchObject({ kind: 'workflow', title: 'Review', xml: { source: 'export-xml' } });
    const step = await fetch(`${base}/item?id=${encodeURIComponent(`step:${WF_ID}|Assignment1`)}`);
    expect(((await step.json()) as { xml: { source: string } }).xml.source).toBe('export-xml-excerpt');
    expect((await fetch(`${base}/item?id=${encodeURIComponent(`rule:${TABLE_RULE}`)}`)).status).toBe(200);
  });
  it('refuses an item that is not in the graph, a path in place of an id, a missing id and an unknown project', async () => {
    const { base } = start();
    for (const id of ['wf:nope', 'rule:../../../../etc/passwd', 'rule:..\\..\\secret', '/etc/passwd']) expect((await fetch(`${base}/item?id=${encodeURIComponent(id)}`)).status).toBe(404);
    expect((await fetch(`${base}/item`)).status).toBe(400);
    expect((await fetch(`${base.replace('/demo/', '/other/')}/item?id=wf:x`)).status).toBe(404);
  });
  it('serves the conversion report and writes it under docs/', async () => {
    const { base, dir } = start();
    const r = await fetch(`${base}/conversion-report`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ schemaVersion: 1, counts: { rulesModelled: 2 }, markdownFile: 'docs/demo-pega-conversion-report.md' });
    expect(fs.existsSync(`${dir}/docs/demo-pega-conversion-report.md`)).toBe(true);
  });
  it('writes the report when the status says the build is done, and not before', async () => {
    const idle = start();
    await fetch(`${idle.base}/status`);
    expect(fs.existsSync(`${idle.dir}/docs/demo-pega-conversion-report.md`)).toBe(false);
    server?.close();
    const done = start('{"state":"done","hasGraph":true,"log":[]}');
    const s = await fetch(`${done.base}/status`);
    expect(await s.json()).toMatchObject({ state: 'done' });
    expect(fs.existsSync(`${done.dir}/docs/demo-pega-conversion-report.md`)).toBe(true);
  });
  it('lets a signed-in developer read both routes and refuses anyone not signed in (through the real sign-in gate)', async () => {
    const dir = makeProject();
    dirs.push(dir);
    const mount = (user: Parameters<typeof fakeAuth>[0]) => {
      const app = express();
      const api = express.Router();
      api.use(authGate(fakeAuth(user), new AgentTokens()));
      registerPegaRoutes(api, { targetRecord: () => ({ engine: 'camunda', engineVersion: '8.9' }), exists: () => true, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, requestPlan: () => undefined, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc', fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
      app.use('/api', api);
      app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
      return app;
    };
    const urls = [`/api/projects/demo/pega-to-camunda/item?id=${encodeURIComponent(`wf:${WF_ID}`)}`, '/api/projects/demo/pega-to-camunda/conversion-report'];
    const signedIn = await supertestGet(mount(TEST_DEVELOPER), urls);
    expect(signedIn).toEqual([200, 200]);
    expect(await supertestGet(mount(null), urls)).toEqual([401, 401]);
  });
});

async function supertestGet(app: express.Express, urls: string[]): Promise<number[]> {
  const { default: request } = await import('supertest');
  return Promise.all(urls.map(async (u) => (await request(app).get(u).set('Host', TEST_HOST)).status));
}
