import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectorChoicesView, ConnectorFamily } from '../../shared/types.js';
import { ConnectorChoices } from '../src/connector-choices.js';
import { agentConnectorStyle, applyTemplateIndex, engineOptionsFor, implementationBadgeVocabulary, profileNames } from '../src/connector-profile.js';
import { connectorFamilyOf, engineIds, isCamunda8Profile } from '../src/engines.js';
import { HttpError } from '../src/errors.js';
import { registerChoiceRoutes } from '../src/routes-choices.js';

let server: ReturnType<express.Express['listen']> | undefined;
let dir: string | undefined;
afterEach(() => { server?.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; });

const NODES = {
  connector: [
    { id: 'C1', type: 'connector', protocol: 'REST', direction: 'outbound', targetSystem: 'Credit bureau', ootbTemplateHint: 'io.camunda:http-json:1' },
    { id: 'C2', type: 'connector', protocol: 'SMTP', direction: 'outbound', targetSystem: 'Customer notice', ootbTemplateHint: 'io.camunda:email:1' },
    { id: 'C3', type: 'connector', protocol: 'JDBC', direction: 'outbound', targetSystem: 'Ledger', ootbTemplateHint: '' },
    { id: 'C4', type: 'connector', protocol: 'AI', direction: 'outbound', targetSystem: 'Summary model', ootbTemplateHint: '' },
  ],
  integration: [{ id: 'I1', type: 'integration', protocol: 'REST', direction: 'outbound', targetSystem: 'Payments', pathHint: 'rest-client' }],
  activity: [{ id: 'ACT1', type: 'activity', label: 'Charge card', targetSystem: 'Card gateway' }],
};

function start(family: ConnectorFamily, nodes: unknown[], version: string | null = null, refresh?: () => Promise<void>) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'choices-'));
  const project = path.join(dir, 'projects', 'demo');
  fs.mkdirSync(path.join(project, 'requirements'), { recursive: true });
  fs.writeFileSync(path.join(project, 'requirements', 'demo-req-graph.json'), JSON.stringify({ nodes, edges: [] }));
  const choices = new ConnectorChoices(path.join(dir, 'studio'));
  const app = express();
  app.use(express.json());
  const api = express.Router();
  registerChoiceRoutes(api, {
    choices, projectsDir: path.join(dir, 'projects'), exists: (s) => s === 'demo', family: () => family, version: () => version,
    options: () => ({ note: '', snapshotAt: null, builtinAt: null, orkest: [{ templateId: 'x.t', name: 'T', version: 1, origin: 'local' }], hub: [], builtin: [], community: [] } as never),
    docs: () => [], refresh,
  });
  app.use('/api', api);
  app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
  server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/connector-choices`;
  const put = (id: string, body: unknown) => fetch(`${base}/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = async () => (await (await fetch(base)).json()) as ConnectorChoicesView;
  return { base, put, get, choices, project };
}

describe('the engine registry declares the profile', () => {
  it('reads connectorProfile for every engine, and the legacy default for an unknown one', () => {
    expect(connectorFamilyOf('camunda')).toBe('camunda8');
    expect(connectorFamilyOf('pega-camunda8')).toBe('camunda8');
    expect(connectorFamilyOf('migration')).toBe('camunda8');
    expect(connectorFamilyOf('camunda7')).toBe('camunda7');
    expect(connectorFamilyOf('pega-camunda7')).toBe('camunda7');
    expect(connectorFamilyOf('kogito')).toBe('kogito');
    expect(connectorFamilyOf('temporal')).toBe('temporal');
    expect(connectorFamilyOf(null)).toBe(connectorFamilyOf('camunda'));
    expect(connectorFamilyOf('no-such-engine')).toBe(connectorFamilyOf('camunda'));
  });

  it('has a set of options for every profile that is not Camunda 8', () => {
    for (const id of engineIds) {
      const profile = connectorFamilyOf(id);
      expect(isCamunda8Profile(profile) || profileNames().includes(profile), `${id} -> ${profile}`).toBe(true);
    }
  });
});

describe('Camunda 7 choices', () => {
  it('offers only Camunda 7 options, by the step\'s protocol, with no Camunda 8 list or hint', async () => {
    const { get } = start('camunda7', NODES.connector, '7.24.0');
    const v = await get();
    expect(v.profile).toMatchObject({ family: 'camunda7', sources: { orkest: false, hub: false, marketplace: false }, customConnector: false });
    const ids = (n: string) => v.steps.find((s) => s.connectorNodeId === n)?.engineOptions?.map((o) => o.id);
    // Every option is shown for every step; the ones that look right for the step come first.
    expect(ids('C1')).toEqual(['c7-http-connect', 'delegate', 'external-task', 'c7-custom-connect', 'c7-soap-connect', 'c7-mail']);
    expect(ids('C2')?.[0]).toBe('c7-mail');
    expect(ids('C2')).toContain('c7-http-connect');
    expect(ids('C3')).toEqual(['delegate', 'external-task', 'c7-custom-connect', 'c7-http-connect', 'c7-soap-connect', 'c7-mail']);
    expect(v.steps.find((s) => s.connectorNodeId === 'C1')?.engineOptions?.find((o) => o.recommended)?.id).toBe('c7-http-connect');
    for (const s of v.steps) {
      expect(s.ootbTemplateHint).toBe('');
      expect(s.options).toEqual({ orkest: [], hub: [], builtin: [], community: [] });
      expect(s.noMatch).toBe(false);
    }
    expect(JSON.stringify(v)).not.toMatch(/zeebe|io\.camunda|Marketplace|Hub/);
  });

  it('records an option as decision user, source engine, templateId the option id', async () => {
    const { put, get, choices, project } = start('camunda7', NODES.connector);
    const r = await put('C1', { decision: 'user', source: 'engine', templateId: 'c7-http-connect' });
    expect(r.status).toBe(200);
    expect((await get()).choices.C1).toMatchObject({ decision: 'user', source: 'engine', templateId: 'c7-http-connect' });
    expect(choices.read(project, 'demo')?.choices.C1).toMatchObject({ decision: 'user', source: 'engine', templateId: 'c7-http-connect' });
  });

  it('refuses a Camunda 8 pick, a foreign option, an option that does not fit the step, and a job worker, each with a plain 409', async () => {
    const { put } = start('camunda7', NODES.connector);
    for (const [node, body] of [
      ['C1', { decision: 'user', source: 'orkest', templateId: 'x.t' }],
      ['C1', { decision: 'user', source: 'builtin', templateId: 'io.camunda:http-json:1' }],
      ['C1', { decision: 'user', source: 'engine', templateId: 'kogito-bean' }],
      ['C1', { decision: 'worker' }],
      ['C1', { decision: 'custom' }],
    ] as const) {
      const r = await put(node, body);
      expect(r.status, JSON.stringify(body)).toBe(409);
      expect(((await r.json()) as { error: string }).error).toMatch(/does not belong|another kind/);
    }
  });

  it('refuses the mail connector when the chosen Camunda version is older than it needs', async () => {
    const { put } = start('camunda7', NODES.connector, '7.19.0');
    expect((await put('C2', { decision: 'user', source: 'engine', templateId: 'c7-mail' })).status).toBe(409);
  });

  it('records "Let the agent decide" as limited to the Camunda 7 set, and says so', async () => {
    const { put, get, choices, project } = start('camunda7', NODES.connector);
    await put('C1', { decision: 'agent' });
    expect(choices.read(project, 'demo')?.choices.C1).toMatchObject({ decision: 'agent', source: 'engine' });
    expect((await get()).profile?.agentDecideNote).toMatch(/best of the Camunda 7 options above/);
    expect(agentConnectorStyle('camunda7')).toMatch(/Camunda 7 project. Use this project's options only/);
    expect(agentConnectorStyle('camunda7')).not.toMatch(/c8ctl|Hub catalog|prefer a built-in/);
    expect(agentConnectorStyle('camunda8')).toBeNull();
  });

  it('leaves the rest to the agent with the same limit', async () => {
    const { base, get, choices, project } = start('camunda7', NODES.connector);
    await fetch(`${base}/leave-rest-to-agent`, { method: 'POST' });
    expect(Object.keys((await get()).choices)).toHaveLength(4);
    expect(choices.read(project, 'demo')?.choices.C3).toMatchObject({ decision: 'agent', source: 'engine' });
  });

  it('does not show an old Camunda 8 choice as chosen, and keeps the old file readable', async () => {
    const { get, choices, project } = start('camunda7', NODES.connector);
    choices.set(project, 'demo', 'C1', { decision: 'user', source: 'orkest', templateId: 'x.t', templateVersion: 1 });
    choices.set(project, 'demo', 'C2', { decision: 'agent' });
    const v = await get();
    expect(v.choices).toEqual({});
    expect(v.tampered).toBe(false);
    expect(choices.read(project, 'demo')?.choices.C1.templateId).toBe('x.t');
  });
});

describe('Camunda 8 choices stay as they were', () => {
  it('still offers the Orkest list, accepts an Orkest pick, and refuses an engine option', async () => {
    const { get, put } = start('camunda8', NODES.connector);
    const v = await get();
    expect(v.profile?.family).toBe('camunda8');
    expect(v.profile?.sources).toEqual({ orkest: true, hub: true, marketplace: true });
    expect((await put('C1', { decision: 'user', source: 'orkest', templateId: 'x.t' })).status).toBe(200);
    expect((await put('C1', { decision: 'user', source: 'engine', templateId: 'delegate' })).status).toBe(409);
    expect((await put('C1', { decision: 'agent' })).status).toBe(200);
  });
});

describe('Kogito and Temporal steps', () => {
  it('lists integration steps with their own options and no Camunda 8 list', async () => {
    const { get, put } = start('kogito', NODES.integration);
    const v = await get();
    expect(v.profile).toMatchObject({ family: 'kogito', customConnector: false });
    expect(v.steps[0].engineOptions?.map((o) => o.id)).toEqual(['kogito-bean', 'kogito-rest-client', 'kogito-rest-work-item', 'kogito-work-item-handler', 'kogito-messaging']);
    expect(v.steps[0].engineOptions?.find((o) => o.recommended)?.id).toBe('kogito-rest-client');
    expect((await put('I1', { decision: 'user', source: 'engine', templateId: 'temporal-activity' })).status).toBe(409);
    expect((await put('I1', { decision: 'user', source: 'engine', templateId: 'kogito-bean' })).status).toBe(200);
  });

  it('lists activities with the activity options', async () => {
    const { get } = start('temporal', NODES.activity);
    const v = await get();
    expect(v.steps[0].title).toBe('Card gateway');
    expect(v.steps[0].engineOptions?.map((o) => o.id)).toEqual(['temporal-activity', 'temporal-local-activity', 'temporal-signal']);
  });
});

describe('a step the guess gets wrong', () => {
  it('can still use any option of the set: the guess only orders and suggests', async () => {
    const { put, get } = start('camunda7', [{ id: 'C9', type: 'connector', protocol: 'REST', direction: 'outbound', targetSystem: 'Pricing model API' }]);
    const options = (await get()).steps[0].engineOptions ?? [];
    expect(options.map((o) => o.id)).toContain('c7-http-connect');
    expect(options.map((o) => o.id)).toContain('c7-soap-connect');
    expect((await put('C9', { decision: 'user', source: 'engine', templateId: 'c7-http-connect' })).status).toBe(200);
    expect((await put('C9', { decision: 'user', source: 'engine', templateId: 'c7-mail' })).status).toBe(200);
  });
});

describe('the suggestion follows the protocol first', () => {
  const suggested = (protocol: string, targetSystem: string, family = 'camunda7') => engineOptionsFor(family, { protocol, targetSystem }, '7.24.0').find((o) => o.recommended)?.id;
  it('a REST step named "Pricing model API" suggests the HTTP connector', () => { expect(suggested('REST', 'Pricing model API')).toBe('c7-http-connect'); });
  it('only when the protocol is other does the name decide: an AI name suggests the delegate', () => { expect(suggested('other', 'OpenAI assistant')).toBe('delegate'); });
  it('a JDBC step with REST in its name suggests the delegate', () => { expect(suggested('JDBC', 'REST gateway ledger')).toBe('delegate'); });
  it('SOAP suggests the SOAP connector and a message broker the messaging option where there is one', () => {
    expect(suggested('SOAP', 'Billing')).toBe('c7-soap-connect');
    expect(suggested('Kafka', 'Shipment events', 'kogito')).toBe('kogito-messaging');
  });
});

describe('the agent text says what the engine calls a step', () => {
  it('uses activity for Temporal and integration for Kogito, with no connector talk', () => {
    const temporal = agentConnectorStyle('temporal') ?? '';
    const kogito = agentConnectorStyle('kogito') ?? '';
    expect(temporal).toMatch(/Activity choice for this Temporal project/);
    expect(temporal).toMatch(/For each activity step/);
    expect(temporal.replace('-connector-choices.json', '')).not.toMatch(/connector/i);
    expect(kogito).toMatch(/Integration choice for this Kogito project/);
    expect(kogito).toMatch(/For each integration step/);
    expect(kogito).not.toMatch(/Camunda connectors/i);
  });
});

describe('small guards', () => {
  it('reads a version with a suffix as its numbers (7.24.0-SNAPSHOT is not too old for 7.20)', () => {
    const mail = engineOptionsFor('camunda7', { protocol: 'SMTP', targetSystem: 'Notice' }, '7.24.0-SNAPSHOT').find((o) => o.id === 'c7-mail');
    expect(mail?.unavailable).toBeUndefined();
    expect(engineOptionsFor('camunda7', { protocol: 'SMTP', targetSystem: 'Notice' }, '7.19.9').find((o) => o.id === 'c7-mail')?.unavailable).toBeDefined();
  });

  it('answers a body that is not an object with a plain 400', async () => {
    const { base } = start('camunda7', NODES.connector);
    for (const body of ['[1]', '[]']) {
      const r = await fetch(`${base}/C1`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body });
      expect(r.status, body).toBe(400);
    }
  });

  it('reads the Hub and Marketplace lists only for a Camunda 8 project', async () => {
    let calls = 0;
    const refresh = async () => { calls++; };
    const other = start('temporal', NODES.activity, null, refresh);
    await other.get();
    expect(calls).toBe(0);
    server?.close();
    const c8 = start('camunda8', NODES.connector, null, refresh);
    await c8.get();
    expect(calls).toBe(1);
  });

  it('gives each step an option group of its own name, so a screen reader says which step it is for', async () => {
    const { get } = start('camunda7', NODES.connector);
    const v = await get();
    expect(new Set(v.steps.map((s) => s.title)).size).toBe(v.steps.length);
  });
});

describe('the Camunda 7 template index of the repository', () => {
  it('replaces the wording of the option it names (by optionId) and leaves the rest', () => {
    const set = { options: [{ id: 'c7-mail', label: 'A', explanation: 'B', requirements: ['old'], badge: 'Code', appliesTo: ['mail'] }, { id: 'delegate', label: 'D', explanation: 'E', requirements: [], badge: 'Code', appliesTo: ['any'] }] } as never;
    applyTemplateIndex(set, { templates: [{ optionId: 'c7-mail', label: 'Send email', plainDescription: 'Sends mail.', requirement: 'Java 17', community: true }, { optionId: 'c7-mail', label: 'Read emails', plainDescription: 'Reads mail.', requirement: 'Java 17', community: true }, { optionId: 'nope', label: 'x' }] });
    const [mail, delegate] = (set as { options: { label: string; explanation: string; requirements: string[]; badge: string }[] }).options;
    expect(mail).toMatchObject({ label: 'A', explanation: 'It can: send email (Sends mail); read emails (Reads mail).', requirements: ['Java 17'], badge: 'Community extension · Code' });
    expect(delegate.label).toBe('D');
  });

  it('is read from the real index.json: the mail option lists send, read and delete, and the Connect ones carry their own description', async () => {
    const real = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', '..', '.claude', 'skills', 'camunda7-bpmn', 'assets', 'element-templates', 'index.json'), 'utf-8')) as { templates: { optionId: string; plainDescription: string }[] };
    const mail = engineOptionsFor('camunda7', { protocol: 'SMTP', targetSystem: 'Notice' }, '7.24.0').find((o) => o.id === 'c7-mail');
    expect(mail?.explanation).toMatch(/send email.*read emails.*delete emails/);
    expect(mail?.badge).toMatch(/Community extension/);
    expect(mail?.requirements.join(' ')).toMatch(/Java 17/);
    const http = engineOptionsFor('camunda7', { protocol: 'REST', targetSystem: 'Bureau' }, '7.24.0').find((o) => o.id === 'c7-http-connect');
    expect(http?.explanation).toBe(real.templates.find((t) => t.optionId === 'c7-http-connect')?.plainDescription);
  });
});

describe('the one shared options file', () => {
  const repo = path.resolve(import.meta.dirname, '..', '..', '..', '..');
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (['node_modules', 'dist'].includes(e.name) ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

  it('is the only copy in Studio', () => {
    expect(walk(path.join(repo, 'apps', 'studio')).filter((f) => path.basename(f) === 'connector-options.json')).toEqual([]);
    expect(fs.existsSync(path.join(repo, 'configuration', 'connector-options.json'))).toBe(true);
  });

  it('holds every option id that Studio code or tests name', () => {
    const shared = JSON.parse(fs.readFileSync(path.join(repo, 'configuration', 'connector-options.json'), 'utf-8')) as { profiles: Record<string, { options: { id: string }[] }> };
    const ids = new Set(Object.values(shared.profiles).flatMap((p) => p.options.map((o) => o.id)));
    const used = new Set<string>();
    for (const root of ['server/src', 'web/src', 'shared']) {
      for (const f of walk(path.join(repo, 'apps', 'studio', root)).filter((x) => /\.tsx?$/.test(x) && !/\.test\.tsx?$/.test(x))) {
        for (const m of fs.readFileSync(f, 'utf-8').matchAll(/['"`]((?:c7|kogito|temporal)-[a-z-]+|delegate|external-task)['"`]/g)) used.add(m[1]);
      }
    }
    for (const id of used) if (id !== 'c7-connectors') expect(ids.has(id), id).toBe(true); // c7-connectors is a capability name, not an option
  });
});

describe('a connector-choices file that Studio did not sign', () => {
  it('is never trusted: its choices are ignored and the view says it was changed', async () => {
    const { get, choices, project } = start('camunda7', NODES.connector);
    fs.writeFileSync(choices.file(project, 'demo'), JSON.stringify({ schemaVersion: 1, required: true, choices: { C1: { decision: 'user', source: 'engine', templateId: 'c7-http-connect', chosenAt: 'x' } }, signature: '00' }));
    const v = await get();
    expect(v.tampered).toBe(true);
    expect(v.choices).toEqual({});
  });

  it('is not reported when the file was never made', async () => {
    const { get } = start('camunda7', NODES.connector);
    expect((await get()).tampered).toBe(false);
  });
});

describe('a migration\'s Camunda 7 connector tasks', () => {
  it('are listed with the tool\'s question, refuse the adapter, and a worker pick is recorded in the signed file', async () => {
    const { put, get, choices, project } = start('camunda8', []);
    fs.mkdirSync(path.join(project, 'migration'), { recursive: true });
    fs.writeFileSync(path.join(project, 'migration', 'demo-delegate-analysis.json'), JSON.stringify({
      delegates: [],
      connectorTasks: [{ nodeId: 'el:P/Soap', elementId: 'Soap', name: 'Look up address', connectorId: 'soap-http-connector', kind: 'soap', needsDecision: true, why: 'no ready-made connector',
        question: { summary: "Task 'Look up address' calls a SOAP web service through Camunda 7's built-in connector.", recommended: 'worker', options: [{ id: 'worker', label: 'Write a job worker (recommended)', explanation: 'x' }] } }],
    }));
    const view = await get();
    expect(view.steps.map((s) => s.connectorNodeId)).toEqual(['el:P/Soap']);
    expect(view.steps[0].delegate?.connectorTask?.summary).toContain('Look up address');
    expect((await put(encodeURIComponent('el:P/Soap'), { decision: 'adapter' })).status).toBe(400);
    expect((await put(encodeURIComponent('el:P/Soap'), { decision: 'worker' })).status).toBe(200);
    expect(choices.read(project, 'demo')?.choices['el:P/Soap']?.decision).toBe('worker');
  });
});

describe('the implementation badges under Camunda 7 steps in the diagram', () => {
  it('use the short labels of the options file and the placement of the layout configuration, nothing written twice', () => {
    const root = path.resolve(import.meta.dirname, '..', '..', '..', '..');
    const options = JSON.parse(fs.readFileSync(path.join(root, 'configuration', 'connector-options.json'), 'utf-8')) as { layoutConfigFile: string; badgeChoiceProfiles: string[]; profiles: Record<string, { options: { id: string; shortLabel: string }[] }>; badgeProfiles: Record<string, { options: { id: string; shortLabel: string }[] }> };
    const layout = JSON.parse(fs.readFileSync(path.join(root, options.layoutConfigFile), 'utf-8')) as { badge: unknown };
    const vocabulary = implementationBadgeVocabulary();
    expect(vocabulary.options.map((o) => [o.id, o.label])).toEqual([...options.badgeChoiceProfiles.map((n) => options.profiles[n]), ...Object.values(options.badgeProfiles)].flatMap((p) => p.options.map((o) => [o.id, o.shortLabel])));
    expect(vocabulary.placement).toEqual(layout.badge);
  });
});
