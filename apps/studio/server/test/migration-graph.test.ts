import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, TEST_HOST, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

function build() {
  env = makeEnv();
  env.store.create('loan', 'Loan', {});
  const settings = claudeSettings();
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([{ lines: [ev.result()] }]).impl, () => undefined, () => settings, undefined, () => []);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] } as Parameters<typeof createApp>[0]);
  return (url: string) => request(app).get(url).set('Host', TEST_HOST);
}
const inventoryFile = () => path.join(env.store.projectPath('loan'), 'migration', 'loan-c7-inventory.json');
const write = (file: string, data: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };

const inventory = {
  nodes: [
    { id: 'proc:P', type: 'process', processId: 'P', name: 'Pay', file: 'c7-source/secret/P.bpmn' },
    { id: 'el:P/s', type: 'element', bpmnType: 'startEvent', processId: 'P', elementId: 's', name: 'Begin' },
    { id: 'el:P/t', type: 'element', bpmnType: 'serviceTask', processId: 'P', elementId: 't', name: 'Charge' },
    { id: 'el:P/e', type: 'element', bpmnType: 'endEvent', processId: 'P', elementId: 'e', name: null },
    { id: 'java:a.b.ChargeDelegate', type: 'javaClass', fqcn: 'a.b.ChargeDelegate', roles: ['delegate'], file: 'src/secret/ChargeDelegate.java' },
    { id: 'java:a.b.Plain', type: 'javaClass', fqcn: 'a.b.Plain', roles: [] },
    { id: 'expr:1', type: 'expression', text: '#{x}' },
    { id: 'cfg:1', type: 'config', file: 'application.yml' },
    'junk',
  ],
  edges: [
    { from: 'el:P/s', to: 'el:P/t', rel: 'next' },
    { from: 'el:P/t', to: 'el:P/e', rel: 'next' },
    { from: 'el:P/t', to: 'java:a.b.ChargeDelegate', rel: 'implemented-by' },
    { from: 'proc:P', to: 'el:P/s', rel: 'contains' },
    { from: 'el:P/t', to: 'expr:1', rel: 'uses-expression' },
    { from: 'el:P/t', to: 'missing', rel: 'next' },
  ],
};

describe('GET /api/projects/:slug/migration-graph', () => {
  it('serves the processes, steps and code in plain words, without file paths, expressions or configuration', async () => {
    const get = build();
    write(inventoryFile(), JSON.stringify(inventory));
    const res = await get('/api/projects/loan/migration-graph');
    expect(res.status).toBe(200);
    expect(res.body.nodes.map((n: { kind: string; label: string }) => `${n.kind}:${n.label}`)).toEqual(['process:Pay', 'start:Begin', 'task:Charge', 'end:e', 'code:ChargeDelegate']);
    expect(res.body.edges).toEqual([
      { from: 'el:P/s', to: 'el:P/t', rel: 'next' },
      { from: 'el:P/t', to: 'el:P/e', rel: 'next' },
      { from: 'el:P/t', to: 'java:a.b.ChargeDelegate', rel: 'implemented-by' },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/secret|application\.yml|c7-source/);
  });

  it('says plainly that the project has not been read when there is no inventory yet', async () => {
    const get = build();
    const res = await get('/api/projects/loan/migration-graph');
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).toMatch(/has not been read yet/);
  });

  it('refuses an inventory that is not a graph', async () => {
    const get = build();
    write(inventoryFile(), JSON.stringify({ nodes: 'no' }));
    expect((await get('/api/projects/loan/migration-graph')).status).toBe(422);
  });
});
