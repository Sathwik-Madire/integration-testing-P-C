import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectorChoicesView, ConnectorFamily } from '../../shared/types.js';
import { ConnectorChoices } from '../src/connector-choices.js';
import { HttpError } from '../src/errors.js';
import { registerChoiceRoutes } from '../src/routes-choices.js';
import { Runner } from '../src/runner.js';
import type { TemplateLibrary } from '../src/template-library.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, settle, type TestEnv } from './helpers.js';

let server: ReturnType<express.Express['listen']> | undefined;
let dir: string | undefined;
let env: TestEnv | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  env?.cleanup();
  env = undefined;
});

const C8_MAPPING = {
  schema: 'pega-c8-connector-mapping/1',
  camunda_version: '8.9',
  items: [
    {
      pega: { class: 'RULE-CONNECT-REST', name: 'TRUV-INT-FETCHEMP FETCHEMPLOYEEDETAILS', key: 'K1', ruleset: 'TruvInt' },
      match: 'one_to_one',
      camunda: { connector: 'rest', name: 'REST', template_id: 'io.camunda.connectors.HttpJson.v2', template_version: 13 },
      invoked_by: ['data page D_FETCHEMPLOYEEDETAILS'],
      unresolved: ['auth profile missing'],
      notes: ['Provide pyLabel before task'],
      element_id: 'Task_FETCHEMPLOYEEDETAILS_POST',
    },
    {
      pega: { class: 'RULE-CONNECT-GENERATIVEAI', name: 'TRUV-WORK EMAILEXTRACTION', key: 'K2', ruleset: 'App' },
      match: 'one_to_one',
      camunda: { connector: 'ai_agent', name: 'AI Agent (task)', template_id: 'io.camunda.connectors.agenticai.aiagent.v1', template_version: 8 },
      invoked_by: [],
      unresolved: [],
      notes: [],
      element_id: 'Task_EMAILEXTRACTION',
    },
    {
      pega: { class: 'RULE-NOTIFICATION', name: 'TRUV-WORK SENDNOTIFICATION_0', key: 'K3', ruleset: 'App' },
      match: 'partial',
      camunda: { connector: 'email', name: 'Email (SMTP/IMAP/POP3)', template_id: 'io.camunda.connectors.email.v1', template_version: 4 },
      invoked_by: [],
      unresolved: ['recipients variable needed'],
      notes: ['Only email channel maps'],
      element_id: 'Task_Notify_0',
    },
    {
      pega: { class: 'RULE-CONNECT-JMS', name: 'TRUV-WORK LEGACYJMS', key: 'K4', ruleset: 'App' },
      match: 'no_ootb',
      camunda: null,
      job_worker_type: 'pega.jms.legacyjms',
      invoked_by: [],
      unresolved: ['implement job worker'],
      notes: ['No JMS connector'],
      element_id: 'Task_JMS',
    },
  ],
};

const C7_MAPPING = {
  schema: 'pega-c7-connector-mapping/1',
  camunda_version: '7.24',
  items: [
    {
      pega: { class: 'RULE-CONNECT-REST', name: 'TRUV-INT-FETCHEMP FETCHEMPLOYEEDETAILS', key: 'K1', ruleset: 'TruvInt' },
      match: 'one_to_one',
      camunda7: { connector: 'http', name: 'Camunda Connect HTTP connector', connector_id: 'http-connector' },
      invoked_by: ['data page D_FETCHEMPLOYEEDETAILS'],
      unresolved: ['auth profile missing'],
      notes: [],
    },
    {
      pega: { class: 'DATA-EMAILACCOUNT + RULE-OBJ-ACTIVITY', name: 'TRUV-WORK APPROVEMAIL', key: 'K2', ruleset: 'App' },
      match: 'one_to_one',
      camunda7: { connector: 'mail_send', name: 'camunda-platform-7-mail send connector', connector_id: 'mail-send' },
      mail_config: { account: 'PAYMENT!NOTIFY' },
      unresolved: [],
      notes: [],
    },
    {
      pega: { class: 'RULE-CONNECT-GENERATIVEAI', name: 'TRUV-WORK EMAILEXTRACTION', key: 'K3', ruleset: 'App' },
      match: 'partial',
      camunda7: { connector: 'http', name: 'Camunda Connect HTTP connector', connector_id: 'http-connector' },
      unresolved: ['Azure OpenAI deployment name'],
      notes: ['Direct call to chat-completions API'],
    },
  ],
};

const REQ_NODES = [
  { id: 'C1', type: 'connector', protocol: 'rest', direction: 'outbound', targetSystem: 'Employee details service (FetchEmployeeDetails)', ootbTemplateHint: 'REST outbound' },
  { id: 'C2', type: 'connector', protocol: 'other', direction: 'inbound', targetSystem: 'Mailbox (IMAP)', ootbTemplateHint: 'Email inbound' },
  { id: 'C3', type: 'connector', protocol: 'rest', direction: 'outbound', targetSystem: 'Azure OpenAI (GenAI connection Emailextraction)', ootbTemplateHint: 'AI Agent', sources: [{ fragment: 'implementation "pxConnectToGenerativeAI"' }] },
  { id: 'C4', type: 'connector', protocol: 'smtp', direction: 'outbound', targetSystem: 'Notification SendNotification_0', ootbTemplateHint: 'Email' },
  { id: 'C5', type: 'connector', protocol: 'jms', direction: 'outbound', targetSystem: 'LegacyJms queue', ootbTemplateHint: '' },
];

const BUILTIN_CANDIDATES = {
  note: '',
  camunda: '8.9',
  snapshotAt: null,
  builtinAt: null,
  orkest: [],
  hub: [],
  builtin: [
    { templateId: 'io.camunda.connectors.HttpJson.v2', name: 'REST Outbound Connector', version: 13, versions: [13, 12] },
    { templateId: 'io.camunda.connectors.agenticai.aiagent.v1', name: 'AI Agent', version: 8, versions: [8, 7] },
    { templateId: 'io.camunda.connectors.email.v1', name: 'Email Outbound Connector', version: 4, versions: [4] },
  ],
  community: [],
};

function startServer(family: ConnectorFamily, version: string, mappingSubdir: string, mappingJson: unknown, nodes: unknown[] = REQ_NODES) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-map-'));
  const project = path.join(dir, 'projects', 'demo');
  fs.mkdirSync(path.join(project, 'requirements'), { recursive: true });
  fs.writeFileSync(path.join(project, 'requirements', 'demo-req-graph.json'), JSON.stringify({ nodes, edges: [] }));
  const mappedDir = path.join(project, 'pega-to-camunda', 'output', 'conversions', 'integrations', 'mapped', mappingSubdir);
  fs.mkdirSync(mappedDir, { recursive: true });
  const filename = mappingSubdir === 'c7' ? 'c7-connector-mapping.json' : 'connector-mapping.json';
  fs.writeFileSync(path.join(mappedDir, filename), JSON.stringify(mappingJson));

  const choices = new ConnectorChoices(path.join(dir, 'studio'));
  const app = express();
  app.use(express.json());
  const api = express.Router();
  registerChoiceRoutes(api, {
    choices,
    projectsDir: path.join(dir, 'projects'),
    exists: (s) => s === 'demo',
    family: () => family,
    version: () => version,
    options: () => BUILTIN_CANDIDATES as never,
    docs: () => [],
  });
  app.use('/api', api);
  app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => {
    s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message });
  });
  server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/connector-choices`;
  return {
    choices,
    project,
    get: async () => (await (await fetch(base)).json()) as ConnectorChoicesView,
    put: (id: string, body: unknown) => fetch(`${base}/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    del: (id: string) => fetch(`${base}/${id}`, { method: 'DELETE' }),
  };
}

describe('Pega 1:1 connector mapping in Projects Connectors (Camunda 8)', () => {
  it('auto-applies one_to_one mappings directly, skips inbound/partial/no_ootb auto-apply, and surfaces mapping details', async () => {
    const srv = startServer('camunda8', '8.9', 'c8-8.9', C8_MAPPING);
    const v = await srv.get();

    // C1 (REST) and C3 (GenAI) are 1:1 outbound -> recorded directly in signed choices
    expect(v.choices.C1).toMatchObject({ decision: 'user', source: 'builtin', templateId: 'io.camunda.connectors.HttpJson.v2', templateVersion: 13 });
    expect(v.choices.C3).toMatchObject({ decision: 'user', source: 'builtin', templateId: 'io.camunda.connectors.agenticai.aiagent.v1', templateVersion: 8 });
    // C2 (inbound), C4 (partial), C5 (no_ootb) are NOT auto-applied
    expect(v.choices.C2).toBeUndefined();
    expect(v.choices.C4).toBeUndefined();
    expect(v.choices.C5).toBeUndefined();

    // Signed file on disk has C1 and C3
    const stored = srv.choices.read(srv.project, 'demo');
    expect(stored?.choices.C1?.templateId).toBe('io.camunda.connectors.HttpJson.v2');
    expect(stored?.choices.C3?.templateId).toBe('io.camunda.connectors.agenticai.aiagent.v1');

    // Step metadata surfaces Pega mapping & ensures mapped option is offered
    const s1 = v.steps.find((s) => s.connectorNodeId === 'C1');
    expect(s1?.pegaMapping).toMatchObject({ match: 'one_to_one', autoApplied: true, targetId: 'io.camunda.connectors.HttpJson.v2', unresolved: ['auth profile missing'] });
    expect(s1?.options.builtin[0]?.templateId).toBe('io.camunda.connectors.HttpJson.v2');

    const s2 = v.steps.find((s) => s.connectorNodeId === 'C2');
    expect(s2?.pegaMapping).toBeUndefined();

    const s4 = v.steps.find((s) => s.connectorNodeId === 'C4');
    expect(s4?.pegaMapping).toMatchObject({ match: 'partial', targetId: 'io.camunda.connectors.email.v1' });
    expect(s4?.pegaMapping?.autoApplied).toBeUndefined();
    expect(s4?.options.builtin[0]?.templateId).toBe('io.camunda.connectors.email.v1');

    const s5 = v.steps.find((s) => s.connectorNodeId === 'C5');
    expect(s5?.pegaMapping).toMatchObject({ match: 'no_ootb', targetId: 'pega.jms.legacyjms' });
  });

  it('respects Clear so a cleared 1:1 choice is not re-applied on subsequent reads', async () => {
    const srv = startServer('camunda8', '8.9', 'c8-8.9', C8_MAPPING);
    await srv.get();
    const cleared = (await (await srv.del('C1')).json()) as ConnectorChoicesView;
    expect(cleared.choices.C1).toBeUndefined();
    expect(cleared.steps.find((s) => s.connectorNodeId === 'C1')?.pegaMapping?.autoApplied).toBeUndefined();

    // Subsequent GET does not re-apply C1
    const again = await srv.get();
    expect(again.choices.C1).toBeUndefined();
    // User can still choose something else (e.g. agent)
    const picked = (await (await srv.put('C1', { decision: 'agent' })).json()) as ConnectorChoicesView;
    expect(picked.choices.C1?.decision).toBe('agent');
  });

  it('never overwrites a tampered choices file', async () => {
    const srv = startServer('camunda8', '8.9', 'c8-8.9', C8_MAPPING);
    fs.writeFileSync(srv.choices.file(srv.project, 'demo'), JSON.stringify({ schemaVersion: 1, required: true, choices: {}, signature: '00' }));
    const v = await srv.get();
    expect(v.tampered).toBe(true);
    expect(v.choices).toEqual({});
  });
});

describe('Pega 1:1 connector mapping in Projects Connectors (Camunda 7)', () => {
  const C7_NODES = [
    { id: 'C1', type: 'connector', protocol: 'rest', direction: 'outbound', targetSystem: 'Employee details service (FetchEmployeeDetails)' },
    { id: 'C2', type: 'connector', protocol: 'smtp', direction: 'outbound', targetSystem: 'E-mail account payment' },
    { id: 'C3', type: 'connector', protocol: 'rest', direction: 'outbound', targetSystem: 'Azure OpenAI (Emailextraction)' },
  ];

  it('auto-applies 1:1 Camunda 7 options and promotes partial mapping recommendations', async () => {
    const srv = startServer('camunda7', '7.24.0', 'c7', C7_MAPPING, C7_NODES);
    const v = await srv.get();
    expect(v.choices.C1).toMatchObject({ decision: 'user', source: 'engine', templateId: 'c7-http-connect' });
    expect(v.choices.C2).toMatchObject({ decision: 'user', source: 'engine', templateId: 'c7-mail' });
    expect(v.choices.C3).toBeUndefined();

    const s3 = v.steps.find((s) => s.connectorNodeId === 'C3');
    expect(s3?.pegaMapping).toMatchObject({ match: 'partial', targetId: 'http-connector' });
    expect(s3?.engineOptions?.[0]).toMatchObject({ id: 'c7-http-connect', recommended: true });
  });

  it('does not auto-apply c7-mail when Camunda 7 version is too old (< 7.20)', async () => {
    const srv = startServer('camunda7', '7.19.0', 'c7', C7_MAPPING, C7_NODES);
    const v = await srv.get();
    expect(v.choices.C1).toMatchObject({ decision: 'user', source: 'engine', templateId: 'c7-http-connect' });
    expect(v.choices.C2).toBeUndefined();
  });
});

describe('Runner seeds Pega 1:1 connector choices when req-graph appears', () => {
  it('writes signed 1:1 choices as soon as Stage 1 writes req-graph.json', async () => {
    env = makeEnv();
    env.store.create('claim', 'Claim', { engine: 'pega-camunda8', engineVersion: '8.9' });
    env.store.update('claim', { pega: true, pegaHandedOver: true });
    const project = path.join(env.cfg.projectsDir, 'claim');
    fs.mkdirSync(path.join(project, 'requirements'), { recursive: true });
    const mappedDir = path.join(project, 'pega-to-camunda', 'output', 'conversions', 'integrations', 'mapped', 'c8-8.9');
    fs.mkdirSync(mappedDir, { recursive: true });
    fs.writeFileSync(path.join(mappedDir, 'connector-mapping.json'), JSON.stringify(C8_MAPPING));

    const library = {
      currentTemplates: () => [],
      candidates: () => BUILTIN_CANDIDATES,
      docs: () => [],
      marketplaceTextsPending: () => 0,
    } as unknown as TemplateLibrary;
    const choices = new ConnectorChoices(path.join(env.root, 'studio'));
    const spawned = fakeSpawn([{ lines: [ev.init('s1')], hold: true }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings, undefined, undefined, null, library, choices, async () => null);
    runner.send('claim', { text: 'Build', engine: 'pega-camunda8', by: 'Test Person' });
    await settle();

    // Stage 1 writes the req-graph during the run
    fs.writeFileSync(path.join(project, 'requirements', 'claim-req-graph.json'), JSON.stringify({ nodes: REQ_NODES, edges: [] }));
    (spawned.children[0].stdout as PassThrough).write(`${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })}\n`);
    await settle();

    const saved = choices.read(project, 'claim');
    expect(saved?.choices.C1).toMatchObject({ decision: 'user', source: 'builtin', templateId: 'io.camunda.connectors.HttpJson.v2', templateVersion: 13 });
    expect(saved?.choices.C3).toMatchObject({ decision: 'user', source: 'builtin', templateId: 'io.camunda.connectors.agenticai.aiagent.v1', templateVersion: 8 });
    expect(saved?.choices.C4).toBeUndefined();

    spawned.children[0].finish();
    await settle();
  });
});
