import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { registerPegaRoutes } from '../src/routes-pega.js';

let server: ReturnType<express.Express['listen']> | undefined;
const dirs: string[] = [];
afterEach(() => {
  server?.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('the connection detail route', () => {
  it('answers with the detail of the connection asked for, and says plainly when it is not there or not asked properly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-edge-route-'));
    dirs.push(dir);
    const out = path.join(dir, 'pega-to-camunda', 'output', 'graph');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'graph_results.json'), JSON.stringify({ workflows: [{ id: 'w1', display_name: 'Flow', nodes: [{ id: 'a', type: 'start', display_name: 'Start' }, { id: 'b', type: 'end', display_name: 'End' }], edges: [{ id: 'e1', from: 'a', to: 'b' }] }] }));
    const app = express();
    const api = express.Router();
    registerPegaRoutes(api, { exists: () => true, target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, requestPlan: () => undefined, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc', fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
    app.use('/api', api);
    app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
    server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/pega-to-camunda/edge`;
    const ok = await fetch(`${base}?workflow=w1&edge=e1`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ summary: 'When Start finishes, the process goes straight on to End.', from: { label: 'Start' }, to: { label: 'End' } });
    expect((await fetch(`${base}?workflow=w1&edge=missing`)).status).toBe(404);
    expect((await fetch(`${base}?workflow=w1`)).status).toBe(400);
  });
});
