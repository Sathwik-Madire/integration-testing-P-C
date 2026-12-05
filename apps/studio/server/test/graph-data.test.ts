import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { LAYOUT } from '../src/config.js';
import { GRAPH_MAX_BYTES } from '../src/graph-data.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, TEST_HOST, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

function build() {
  env = makeEnv();
  env.store.create('loan', 'Loan', {});
  const settings = claudeSettings();
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([{ lines: [ev.result()] }]).impl, () => undefined, () => settings, undefined, () => []);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] });
  return (url: string) => request(app).get(url).set('Host', TEST_HOST);
}
const reqGraphFile = () => path.join(env.store.projectPath('loan'), LAYOUT.requirements, 'loan-req-graph.json');
const write = (file: string, data: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };

describe('GET /api/projects/:slug/requirements-graph', () => {
  it('serves the parsed graph with only the names of the sources, never their folders', async () => {
    const get = build();
    write(reqGraphFile(), JSON.stringify({
      meta: { projectName: 'Loan', slug: 'loan', sources: [{ id: 'S1', file: ['C:', 'secret', 'folder', 'brd.md'].join(String.fromCharCode(92)), sha256: 'abc' }] },
      nodes: [{ id: 'R1', type: 'step', summary: 'Check' }, { id: 5, type: 'step' }, 'junk', { type: 'step' }],
      edges: [{ from: 'R1', to: 'A1', rel: 'performed-by' }, { from: 1 }],
    }));
    const res = await get('/api/projects/loan/requirements-graph');
    expect(res.status).toBe(200);
    expect(res.body.nodes).toEqual([{ id: 'R1', type: 'step', summary: 'Check' }]);
    expect(res.body.edges).toHaveLength(1);
    expect(res.body.meta).toEqual({ projectName: 'Loan', sources: [{ id: 'S1', name: 'brd.md' }] });
    expect(JSON.stringify(res.body)).not.toMatch(/secret|sha256/);
  });

  it('says plainly when there is no graph yet, or the project does not exist', async () => {
    const get = build();
    const none = await get('/api/projects/loan/requirements-graph');
    expect(none.status).toBe(404);
    expect(none.body.error).toBe('The requirements graph is not ready yet.');
    expect((await get('/api/projects/nobody/requirements-graph')).status).toBe(404);
  });

  it('refuses a file that is not a graph', async () => {
    const get = build();
    write(reqGraphFile(), '{"nodes": 3}');
    expect((await get('/api/projects/loan/requirements-graph')).status).toBe(422);
    write(reqGraphFile(), 'not json');
    expect((await get('/api/projects/loan/requirements-graph')).status).toBe(422);
  });

  it('refuses a file over the size cap', async () => {
    const get = build();
    write(reqGraphFile(), JSON.stringify({ nodes: [], edges: [], pad: 'x'.repeat(GRAPH_MAX_BYTES) }));
    const res = await get('/api/projects/loan/requirements-graph');
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('This graph is too large to show here.');
  });
});

describe('GET /api/projects/:slug/pega-graph', () => {
  it('serves the graph a Pega project was handed over with, and 404s for any other project', async () => {
    const get = build();
    expect((await get('/api/projects/loan/pega-graph')).status).toBe(404);
    write(path.join(env.store.brdPath('loan'), 'pega-graph.json'), JSON.stringify({ workflows: [{ id: 'w', flow_name: 'Flow', nodes: [], edges: [] }] }));
    const res = await get('/api/projects/loan/pega-graph');
    expect(res.status).toBe(200);
    expect(res.body.workflows).toHaveLength(1);
    write(path.join(env.store.brdPath('loan'), 'pega-graph.json'), '{"workflows": 1}');
    expect((await get('/api/projects/loan/pega-graph')).status).toBe(422);
  });

  it('serves a graph over the old size cap, without the per-record lists the page never shows', async () => {
    const get = build();
    const row = { instance_key: 'RULE-OBJ-FLOW X', instance_class: 'RULE-OBJ-FLOW', note: 'x'.repeat(200) };
    const rows = Array.from({ length: Math.ceil(GRAPH_MAX_BYTES / 150) }, () => row);
    write(path.join(env.store.brdPath('loan'), 'pega-graph.json'), JSON.stringify({ workflows: [{ id: 'w', nodes: [], edges: [] }], rule_count: 3, record_catalog: rows, instance_inventory: rows }));
    expect(fs.statSync(path.join(env.store.brdPath('loan'), 'pega-graph.json')).size).toBeGreaterThan(GRAPH_MAX_BYTES);
    const res = await get('/api/projects/loan/pega-graph');
    expect(res.status).toBe(200);
    expect(res.body.rule_count).toBe(3);
    expect(res.body.workflows).toHaveLength(1);
    expect(res.body).not.toHaveProperty('record_catalog');
    expect(res.body).not.toHaveProperty('instance_inventory');
  });
});
