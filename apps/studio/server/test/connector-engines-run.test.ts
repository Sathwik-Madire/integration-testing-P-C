import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectorChoices } from '../src/connector-choices.js';
import { Runner } from '../src/runner.js';
import type { TemplateLibrary } from '../src/template-library.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, settle, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

/** A library that holds one Camunda 8 template, so any copy of it into a project is visible. */
const library = {
  currentTemplates: () => [{ id: 'x.t', json: '{}' }],
  candidates: () => ({ note: '', snapshotAt: null, builtinAt: null, orkest: [{ templateId: 'x.t', name: 'T', version: 1, origin: 'local' }], hub: [], builtin: [], community: [] }),
  docs: () => [], marketplaceTextsPending: () => 0,
} as unknown as TemplateLibrary;

const GRAPH = { nodes: [{ id: 'C1', type: 'connector', protocol: 'REST', direction: 'outbound', targetSystem: 'Bureau', ootbTemplateHint: 'io.camunda:http-json:1' }], edges: [] };

async function run(engine: string, version: string | null, withGraph: boolean, graph: unknown = GRAPH) {
  env = makeEnv();
  env.store.create('loan', 'Loan', { engine: engine as never, engineVersion: version });
  fs.mkdirSync(path.join(env.cfg.projectsDir, 'loan', 'requirements'), { recursive: true });
  if (withGraph || graph !== GRAPH) fs.writeFileSync(path.join(env.cfg.projectsDir, 'loan', 'requirements', 'loan-req-graph.json'), JSON.stringify(graph));
  const choices = new ConnectorChoices(path.join(env.root, 'studio'));
  const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result()] }]);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings, undefined, undefined, null, library, choices, async () => null);
  runner.send('loan', { text: 'Build it', engine: engine as never });
  await settle();
  const args = spawned.calls[0].args;
  const style = args[args.indexOf('--append-system-prompt') + 1] ?? '';
  const prompt = args[args.indexOf('-p') + 1] ?? '';
  return { style: `${style}\n${prompt}`, choices, project: path.join(env.cfg.projectsDir, 'loan'), runner };
}

const C8_PARAGRAPH = /c8ctl|Camunda Hub|api\/agent\/hub|prefer a built-in|organization\/connectors|Marketplace|zeebe:taskDefinition|io\.camunda:/;

describe('the run text and the project folder per engine', () => {
  it('Camunda 8: the Camunda 8 paragraph, the template copy and the signed file (unchanged)', async () => {
    const r = await run('camunda', '8.9', true);
    expect(r.style).toMatch(C8_PARAGRAPH);
    expect(fs.existsSync(path.join(env.cfg.brdDir, 'loan', 'organization', 'connectors', 'x.t.json'))).toBe(true);
    expect(r.choices.read(r.project, 'loan')).toMatchObject({ required: true });
  });

  it('Camunda 7: its own paragraph, no Camunda 8 text, no template copy, a signed file only because a step exists', async () => {
    const r = await run('camunda7', '7.24.0', true);
    expect(r.style).toMatch(/Connector choice for this Camunda 7 project. Use this project's options only/);
    expect(r.style).toMatch(/c7-http-connect/);
    expect(r.style).toMatch(/<project slug>-connector-choices\.json/);
    expect(r.style).not.toMatch(C8_PARAGRAPH);
    expect(fs.existsSync(path.join(env.cfg.brdDir, 'loan', 'organization', 'connectors'))).toBe(false);
    expect(r.choices.read(r.project, 'loan')).toMatchObject({ required: true, choices: {} });
  });

  it('Camunda 7 without connector steps: no signed file at all', async () => {
    const r = await run('camunda7', '7.24.0', false);
    expect(r.choices.exists(r.project, 'loan')).toBe(false);
    expect(r.style).not.toMatch(C8_PARAGRAPH);
  });

  it('Pega to Camunda 7 is treated as Camunda 7', async () => {
    const r = await run('pega-camunda7', '7.24.0', true);
    expect(r.style).toMatch(/Connector choice for this Camunda 7 project. Use this project's options only/);
    expect(r.style).not.toMatch(C8_PARAGRAPH);
  });

  it('Kogito and Temporal: no Camunda 8 text and no copy; the signed file once they have steps, and only their own ids in the text, even before a graph exists', async () => {
    const graphs: Record<string, unknown> = {
      kogito: { nodes: [{ id: 'I1', type: 'integration', protocol: 'REST', direction: 'outbound', targetSystem: 'Payments', pathHint: 'rest-client' }], edges: [] },
      temporal: { nodes: [{ id: 'ACT1', type: 'activity', label: 'Charge', targetSystem: 'Gateway' }], edges: [] },
    };
    for (const engine of ['kogito', 'temporal']) {
      const none = await run(engine, null, false);
      const own = engine === 'kogito' ? /kogito-bean/ : /temporal-activity/;
      const foreign = engine === 'kogito' ? /temporal-/ : /kogito-/;
      expect(none.style, engine).toMatch(own);
      expect(none.style, engine).not.toMatch(foreign);
      expect(none.style, engine).not.toMatch(C8_PARAGRAPH);
      expect(none.choices.exists(none.project, 'loan'), `${engine} without steps`).toBe(false);
      env.cleanup();
      const withSteps = await run(engine, null, false, graphs[engine]);
      expect(withSteps.choices.read(withSteps.project, 'loan'), engine).toMatchObject({ required: true });
      expect(fs.existsSync(path.join(env.cfg.brdDir, 'loan', 'organization', 'connectors')), engine).toBe(false);
      env.cleanup();
    }
  });
});
