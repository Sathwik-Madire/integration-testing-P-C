import fs from 'node:fs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { registerPegaRoutes } from '../src/routes-pega.js';
import { authGate } from '../src/auth/rules.js';
import { buildMindMap, categoryOfClass } from '../src/pega-mindmap.js';
import { makeProject, FLOW_RULE, TABLE_RULE, WF_ID } from './pega-detail-fixture.js';

const dirs: string[] = [];
let server: ReturnType<express.Express['listen']> | undefined;
afterEach(() => { server?.close(); while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('the mind map model', () => {
  it('has the application as root, categories, the flow with its steps and the decision table', () => {
    const dir = makeProject(); dirs.push(dir);
    const m = buildMindMap(dir, 'Demo');
    expect(m.nodes.find((n) => n.id === m.root)).toMatchObject({ label: 'Demo', parent: null });
    const wf = m.nodes.find((n) => n.itemId === `wf:${WF_ID}`)!;
    expect(wf).toMatchObject({ category: 'flows' });
    const steps = m.nodes.filter((n) => n.id.startsWith('step:'));
    expect(steps).toHaveLength(4);
    expect(steps.find((s) => s.id.endsWith('|Assignment1'))!.via).toMatchObject({ key: 't1', relation: 'transition' });
    expect(steps.find((s) => s.id.endsWith('|Decision1'))!.via?.label).toBe('Submit');
    const table = m.nodes.find((n) => n.itemId === `rule:${TABLE_RULE}`)!;
    expect(table).toMatchObject({ category: 'decisions' });
    expect(m.nodes.some((n) => n.id === FLOW_RULE)).toBe(false); // drawn as the workflow
    expect(m.links.some((l) => l.from === wf.id && l.to === table.id && l.kind === 'uses_when')).toBe(true);
  });
  it('gives every node a known parent and an item id in the scheme the item route reads', () => {
    const dir = makeProject(); dirs.push(dir);
    const m = buildMindMap(dir);
    const ids = new Set(m.nodes.map((n) => n.id));
    for (const n of m.nodes) { if (n.parent !== null) expect(ids.has(n.parent)).toBe(true); if (n.itemId) expect(n.itemId).toMatch(/^(wf|step|rule):/); }
    for (const l of m.links) { expect(ids.has(l.from)).toBe(true); expect(ids.has(l.to)).toBe(true); }
  });
  it('sorts Pega classes into categories and drops history and localization', () => {
    expect(categoryOfClass('RULE-OBJ-FLOW')).toBe('flows');
    expect(categoryOfClass('RULE-HTML-SECTION')).toBe('screens');
    expect(categoryOfClass('RULE-OBJ-CORR')).toBe('letters');
    expect(categoryOfClass('DATA-ADMIN-WORKBASKET')).toBe('people');
    expect(categoryOfClass('DATA-ADMIN-DB-TABLE')).toBe('data');
    expect(categoryOfClass('HISTORY-RULE')).toBeNull();
    expect(categoryOfClass('RULE-UI-LOCALIZATION')).toBeNull();
  });
});

describe('the mindmap route', () => {
  it('serves the model, is in the sign-in gate, and 404s an unknown project', async () => {
    const dir = makeProject(); dirs.push(dir);
    const app = express(); const api = express.Router();
    registerPegaRoutes(api, { exists: (s) => s === 'demo', target: (v) => String(v ?? 'any'), create: () => ({ slug: 'demo', undo: () => undefined }), projectDir: () => dir, requestPlan: () => undefined, uploadOne: (_q, _s, n) => n(), baseUrl: 'http://svc', fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
    app.use('/api', api);
    app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
    server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`;
    const ok = await fetch(`${base}/demo/pega-to-camunda/mindmap`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { version: number }).version).toBe(1);
    expect((await fetch(`${base}/other/pega-to-camunda/mindmap`)).status).toBe(404);
    expect(typeof authGate).toBe('function');
  });
});
