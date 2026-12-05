import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectorChoicesView, ConnectorFamily } from '../../shared/types.js';
import { ConnectorChoices } from '../src/connector-choices.js';
import { agentConnectorStyle } from '../src/connector-profile.js';
import { HttpError } from '../src/errors.js';
import { judge } from '../src/guard.js';
import { registerChoiceRoutes } from '../src/routes-choices.js';

let server: ReturnType<express.Express['listen']> | undefined;
let dir: string | undefined;
afterEach(() => { server?.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; });

const step = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, type, protocol: 'REST', direction: 'outbound', targetSystem: `System ${id}`, label: `System ${id}`, ...extra });

function start(family: ConnectorFamily, nodes: unknown[]) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-'));
  const project = path.join(dir, 'projects', 'demo');
  fs.mkdirSync(path.join(project, 'requirements'), { recursive: true });
  fs.writeFileSync(path.join(project, 'requirements', 'demo-req-graph.json'), JSON.stringify({ nodes, edges: [] }));
  const choices = new ConnectorChoices(path.join(dir, 'studio'));
  const app = express();
  app.use(express.json());
  const api = express.Router();
  registerChoiceRoutes(api, {
    choices, projectsDir: path.join(dir, 'projects'), exists: (s) => s === 'demo', family: () => family, version: () => null,
    options: () => ({ note: '', snapshotAt: null, builtinAt: null, orkest: [], hub: [], builtin: [], community: [] }), docs: () => [],
  });
  app.use('/api', api);
  app.use((e: unknown, _q: express.Request, s: express.Response, _n: express.NextFunction) => { s.status(e instanceof HttpError ? e.status : 500).json({ error: (e as Error).message }); });
  server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/demo/connector-choices`;
  const put = (id: string, body: unknown) => fetch(`${base}/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = async () => (await (await fetch(base)).json()) as ConnectorChoicesView;
  const leaveRest = () => fetch(`${base}/leave-rest-to-agent`, { method: 'POST' });
  const recorded = () => choices.read(project, 'demo')?.choices ?? {};
  return { put, get, leaveRest, recorded };
}

describe('"Do not build this step"', () => {
  it.each(['camunda8', 'camunda7'] as const)('%s: counts as answered, is kept by "leave the rest", and records no alternative', async (family) => {
    const s = start(family, [step('C1', 'connector'), step('C2', 'connector')]);
    expect((await s.get()).profile?.canSkip).toBe(true);
    expect((await s.put('C1', { decision: 'skip' })).status).toBe(200);
    expect((await s.get()).choices.C1).toMatchObject({ decision: 'skip' });
    expect((await s.leaveRest()).status).toBe(200);
    expect(s.recorded().C1).toEqual({ decision: 'skip', chosenAt: expect.any(String) });
    expect(s.recorded().C2).toMatchObject({ decision: 'agent' });
  });

  it('skips every alternative of one decision step', async () => {
    const s = start('camunda8', [step('C1', 'connector', { relatedNodes: ['C2'] }), step('C2', 'connector')]);
    expect((await s.put('C2', { decision: 'skip' })).status).toBe(200);
    expect(Object.values(s.recorded()).map((c) => [c.decision, c.alternativeTo])).toEqual([['skip', undefined], ['skip', undefined]]);
    expect((await s.get()).choices.C1).toMatchObject({ decision: 'skip' });
  });

  it('records nothing else a request adds, such as another step as the alternative', async () => {
    const s = start('camunda8', [step('C1', 'connector')]);
    await s.put('C1', { decision: 'skip', alternativeTo: 'C9' });
    expect(s.recorded().C1).toEqual({ decision: 'skip', chosenAt: expect.any(String) });
  });

  it.each([['kogito', 'integration'], ['temporal', 'activity']] as const)('%s: is not offered, because its build check needs every step', async (family, type) => {
    const s = start(family, [step('N1', type)]);
    expect((await s.get()).profile?.canSkip).toBe(false);
    expect((await s.put('N1', { decision: 'skip' })).status).toBe(409);
    expect(s.recorded()).toEqual({});
  });

  it('is refused for code a migration already has', async () => {
    const s = start('camunda8', []);
    const project = path.join(dir as string, 'projects', 'demo');
    fs.mkdirSync(path.join(project, 'migration'), { recursive: true });
    fs.writeFileSync(path.join(project, 'migration', 'demo-delegate-analysis.json'), JSON.stringify({ delegates: [{ nodeId: 'D1', c7Class: 'a.B', simpleName: 'B', choiceRequired: true }] }));
    expect((await s.put('D1', { decision: 'skip' })).status).toBe(409);
    expect(s.recorded()).toEqual({});
  });

  it('tells the agent what a skipped step becomes', () => {
    expect(agentConnectorStyle('camunda7')).toMatch(/decision skip:.*passes straight through/);
  });
});

describe('only the person chooses: a run may not call the choice address', () => {
  it.each([
    `curl -s -X PUT http://127.0.0.1:4100/api/projects/shop/connector-choices/C1 -H "Origin: http://127.0.0.1:4100" -H "Content-Type: application/json" -d '{"decision":"skip"}'`,
    'curl -s -X POST --url http://localhost:4100/api/projects/shop/connector%2Dchoices/leave-rest-to-agent',
    'curl -s -X DELETE "http://127.0.0.1:4100/api/projects/shop/Connector-Choices/C1"',
    // curl expands braces and ranges, the shell expands variables and substitutions: none of these is written out
    'curl -s -X PUT "http://127.0.0.1:4100/api/projects/shop/connector-{choices}/C1"',
    'curl -s -X PUT http://127.0.0.1:4100/api/projects/shop/connector-[c-c]hoices/C1',
    `curl -s -X PUT http://127.0.0.1:4100/api/projects/shop/connector-$'choices'/C1`,
    'S=choices; curl -s -X PUT "http://127.0.0.1:4100/api/projects/shop/connector-$S/C1"',
    'curl -s -X PUT "http://127.0.0.1:4100/api/projects/shop/connector-${S}/C1"',
    'curl -s -X PUT "http://127.0.0.1:4100/api/projects/shop/connector-$(echo choices)/C1"',
    'curl -s -X PUT http://127.0.0.1:4100/api/projects/shop/connector-`echo choices`/C1',
    'curl -s -X PUT "http://localhost:4100/api/{projects}/shop/connector-{choices}/C1"',
    'curl -s -X PUT "http://[::1]:4100/api/projects/shop/connector-{choices}/C1"',
    'curl -s -X PUT --url=localhost:4100//./api/pro{j}ects/shop/connector-{choices}/C1',
    'curl -s -X PUT "http://127.0.0.1:4100/v2/{..}/api/projects/shop/connector-{choices}/C1"',
    'curl -s -X PUT "http://127.0.0.1:4100/$P"',
    'curl -s -X PUT http://127.0.0.1:4100/api/projects/shop/connector\\-choices/C1',
    // the person's own start and restart load a project's connector secrets
    'curl -s -X POST http://127.0.0.1:4100/api/projects/other/runtime/restart -H "Origin: http://127.0.0.1:4100"',
    'curl -s -X POST http://127.0.0.1:4100/api/projects/other/./Runtime/start',
    'curl -s -X POST "http://127.0.0.1:4100/api/projects/other/run{time}/start"',
  ])('refuses %s', (line) => {
    const verdict = judge(line);
    expect(verdict.allow, line).toBe(false);
    expect(!verdict.allow && verdict.reason).toMatch(/person/);
  });

  it.each([
    `curl -s -X POST http://127.0.0.1:4100/api/agent/hub/add -H "Origin: http://127.0.0.1:4100" -H "Content-Type: application/json" -d '{"assetKey":"k","project":"shop"}'`,
    `curl -s -m 400 -X POST http://127.0.0.1:4100/api/agent/camunda/restart -d '{"project":"shop","env":{"ZEEBE_CLOCK_CONTROLLED":"true"}}'`,
    'curl -s -g "http://[::1]:4100/api/agent/hub/catalog?project=shop"',
    'curl -s "http://127.0.0.1:4100/api/agent/hub/catalog?project=shop"',
    'curl -s http://[::1]:8080/v2/topology',
    'curl -s http://127.0.0.1:4100/api/projects/shop/runtime',
    'curl -s "http://localhost:8080/v2/process-instances/$KEY"',
    'curl -s "http://localhost:8090/api/loans/${ID}?fields[loan]=id"',
    'curl -s "http://localhost:8080/engine-rest/task?processInstanceId=$ID"',
  ])('still allows %s', (line) => {
    expect(judge(line), line).toEqual({ allow: true });
  });
});
