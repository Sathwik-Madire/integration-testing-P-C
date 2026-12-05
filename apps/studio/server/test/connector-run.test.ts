import fs from 'node:fs';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectorChoices } from '../src/connector-choices.js';
import { Runner, studioStyle } from '../src/runner.js';
import type { TemplateLibrary } from '../src/template-library.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, settle, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const LAUNCHER = 'C:\\tools\\c8run\\c8run.exe';
const URL = 'http://127.0.0.1:4100';

describe('how the agent is told to run Camunda 8', () => {
  it('only through Studio, naming its project, so the connector secrets reach it', () => {
    const text = studioStyle(LAUNCHER, null, null, null, URL, null, null, null, 'shop');
    expect(text).toContain('Camunda 8 Run is installed at C:/tools/c8run/c8run.exe');
    expect(text).toContain(`${URL}/api/agent/camunda/<restart|stop|start>`);
    expect(text).toContain('-H "x-orkest-agent: $ORKEST_AGENT_SECRET"');
    expect(text).toContain('"project":"shop"');
    expect(text).toMatch(/never run that file/);
    expect(text).not.toMatch(/then run that file/);
    expect(text).toMatch(/connector secrets/);
  });
});

/** A library with nothing in it: no template of Studio's, no Hub catalog and no built-in list read yet. */
const emptyLibrary = {
  currentTemplates: () => [], candidates: () => ({ note: '', snapshotAt: null, builtinAt: null, orkest: [], hub: [], builtin: [], community: [] }), docs: () => [], marketplaceTextsPending: () => 0,
} as unknown as TemplateLibrary;

type Setup = { engine: string; version: string; pega?: 'chat' | 'handed-over'; library?: TemplateLibrary | null; hold?: boolean };

function setup({ engine, version, pega, library = emptyLibrary, hold = false }: Setup) {
  env = makeEnv();
  env.store.create('loan', 'Loan', { engine: engine as never, engineVersion: version });
  if (pega) env.store.update('loan', { pega: true, ...(pega === 'handed-over' ? { pegaHandedOver: true } : {}) });
  const project = path.join(env.cfg.projectsDir, 'loan');
  fs.mkdirSync(path.join(project, 'requirements'), { recursive: true });
  const choices = new ConnectorChoices(path.join(env.root, 'studio'));
  const spawned = fakeSpawn([{ lines: [ev.init('s1'), ...(hold ? [] : [ev.result()])], hold }]);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings, undefined, undefined, null, library, choices, async () => null);
  runner.send('loan', { text: 'Build it', engine: engine as never, by: 'Test Person' });
  return { choices, project, spawned, runner };
}

const graph = (type: string) => JSON.stringify({ nodes: [{ id: 'C1', type, protocol: 'REST', direction: 'outbound', targetSystem: 'Bureau' }], edges: [] });

describe('the signed choices file is armed so the build can wait for the person', () => {
  it.each([
    ['a Camunda 8 build with nothing yet to choose from', { engine: 'camunda', version: '8.9' }],
    ['a Camunda 8 build with no template library', { engine: 'camunda', version: '8.9', library: null }],
    ['a project just handed over from Pega', { engine: 'pega-camunda8', version: '8.9', pega: 'handed-over' as const }],
  ])('%s', async (_what, options) => {
    const r = setup(options);
    await settle();
    expect(r.spawned.calls).toHaveLength(1);
    expect(r.choices.read(r.project, 'loan')).toMatchObject({ required: true, choices: {} });
  });

  it('not while a Pega project is still in its chat', async () => {
    const r = setup({ engine: 'pega-camunda8', version: '8.9', pega: 'chat' });
    await settle();
    expect(r.spawned.calls).toHaveLength(1);
    expect(r.choices.exists(r.project, 'loan')).toBe(false);
  });

  it.each([
    ['camunda7', 'connector'],
    ['pega-camunda7', 'connector'],
  ])('%s: as soon as the steps appear during the run', async (engine, nodeType) => {
    const r = setup({ engine, version: '7.24.0', pega: engine.startsWith('pega') ? 'handed-over' : undefined, hold: true });
    await settle();
    expect(r.choices.exists(r.project, 'loan')).toBe(false);
    // The agent writes the requirements graph, and the tool call that wrote it ends.
    fs.writeFileSync(path.join(r.project, 'requirements', 'loan-req-graph.json'), graph(nodeType));
    (r.spawned.children[0].stdout as PassThrough).write(`${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })}\n`);
    await settle();
    expect(r.choices.read(r.project, 'loan')).toMatchObject({ required: true, choices: {} });
    r.spawned.children[0].finish();
    await settle();
  });
});
