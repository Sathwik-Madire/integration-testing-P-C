import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { agentHeadersFor, TEST_AGENT_TOKENS } from './agent-test-secret.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { ConnectorChoices } from '../src/connector-choices.js';
import { engineHolds } from '../src/marketplace.js';
import { Runner } from '../src/runner.js';
import { TemplateLibrary } from '../src/template-library.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const ref = (name: string) => `https://raw.githubusercontent.com/camunda/connectors/${'a'.repeat(40)}/${name}.json`;
const template = (id: string, range?: string, version = 1) => ({ id, name: `Name ${id}`, version, appliesTo: ['bpmn:ServiceTask'], properties: [], ...(range ? { engines: { camunda: range } } : {}) });
const asset = (id: string) => ({
  assetKey: `key-${id}`, name: `Name ${id}`, resourceId: id, shortDescription: null, category: null, tags: [], latestVersion: 1, unpublished: false, created: '', updated: '',
  usage: { status: 'UNUSED' as const, workspaceCount: 0, projectCount: 0, projectsOnLatestVersionCount: 0 },
});
const listing = (productId: number, t: ReturnType<typeof template> | null) => ({ productId, name: `Listing ${productId}`, vendor: null, url: 'https://marketplace.camunda.com/x', blurb: '', description: '', templateUrl: null, template: t, looked: true, direction: 'outbound' as const });

/** One of everything: for 8.10 only, for 8.9 and newer, and saying nothing, in each source. */
function seed(library: TemplateLibrary) {
  library.save({ template: template('held.next', '^8.10'), source: 'local' }, 'create');
  library.save({ template: template('held.fits', '^8.9'), source: 'local' }, 'create');
  library.save({ template: template('held.silent'), source: 'local' }, 'create');
  library.saveSnapshot({ fetchedAt: new Date().toISOString(), total: 3, assets: [asset('held.next'), asset('held.fits'), asset('hub.unheld')] });
  library.saveCommunity({ fetchedAt: new Date().toISOString(), items: [listing(1, template('shop.next', '^8.10')), listing(2, template('shop.fits', '^8.9')), listing(3, null), listing(4, template('shop.silent'))] });
  library.saveMarketplace({ fetchedAt: new Date().toISOString(), connectors: [
    { templateId: 'built.both', name: 'Both', versions: [{ version: 2, ref: ref('b2'), engine: '^8.10' }, { version: 1, ref: ref('b1'), engine: '^8.9' }] },
    { templateId: 'built.next', name: 'Next', versions: [{ version: 1, ref: ref('n1'), engine: '^8.10' }] },
    { templateId: 'built.silent', name: 'Silent', versions: [{ version: 1, ref: ref('s1'), engine: null }] },
  ] });
}
const NOT_FOR_89 = ['held.next', 'held.silent', 'shop.next', 'shop.silent', 'built.next', 'built.silent'];

function setup(version = '8.9') {
  env = makeEnv();
  env.store.create('shop', 'Shop', { engine: 'camunda', engineVersion: version });
  const project = path.join(env.cfg.projectsDir, 'shop');
  fs.mkdirSync(path.join(project, 'requirements'), { recursive: true });
  fs.writeFileSync(path.join(project, 'requirements', 'shop-req-graph.json'), JSON.stringify({ nodes: [{ id: 'C1', type: 'connector', protocol: 'REST', direction: 'outbound', targetSystem: 'Name' }], edges: [] }));
  const templates = new TemplateLibrary(path.join(env.root, 'library'));
  seed(templates);
  const choices = new ConnectorChoices(path.join(env.root, 'studio'));
  const settings = claudeSettings({ camundaVersion: '8.10' });
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => settings, undefined, undefined, null, templates, choices);
  const offline = () => Promise.reject(new Error('offline'));
  const pulled: Record<string, unknown> = { 'key-hub.unheld': template('hub.unheld', '^8.10'), 'key-held.fits': template('held.fits', '^8.10', 2), 'key-new.fits': template('new.fits', '^8.9') };
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, choices, templates, agentTokens: TEST_AGENT_TOKENS, env: {}, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [], persistentKey: async () => false,
    loadCatalog: async () => templates.snapshot()!, communityActions: { listing: offline, detail: offline, file: offline }, marketplaceActions: { index: offline, file: async () => template('built.both', '^8.10', 2) },
    hubActions: { pull: async (key: string) => ({ template: pulled[key], asset: asset((pulled[key] as { id: string }).id) }), publish: offline },
  });
  const origin = `http://${TEST_HOST}`;
  return {
    templates, choices, runner, project,
    get: (url: string) => request(app).get(url).set('Host', TEST_HOST).set(agentHeadersFor(url)),
    post: (url: string, body: object) => request(app).post(url).set('Host', TEST_HOST).set('Origin', origin).set(agentHeadersFor(url)).send(body),
    put: (url: string, body: object) => request(app).put(url).set('Host', TEST_HOST).set('Origin', origin).send(body),
  };
}

describe('a declared Camunda range is read as c8ctl reads it', () => {
  it.each([
    ['^8.9', '8.9', true], ['^8.9', '8.10', true], ['^8.10', '8.9', false], ['^8.6', '8.10', true], ['>=8.6 <8.10', '8.9', true], ['>=8.6 <8.10', '8.10', false],
    ['~8.8', '8.9', false], ['8.9', '8.9', true], ['8.x', '8.7', true], ['^8.8 || ^9.0', '8.8', true], ['>= 8.9', '8.9', true], ['^8.9.3', '8.9', false],
    ['latest', '8.9', false], ['', '8.9', false], [null, '8.9', false],
  ])('%s for %s: %s', (range, version, holds) => {
    expect(engineHolds(range, version)).toBe(holds);
  });
});

describe('what a project on 8.9 is offered', () => {
  it('never holds a connector for 8.10 only, or one that declares nothing', () => {
    const { templates } = setup();
    const offered = templates.candidates('8.9');
    expect(offered.orkest.map((o) => o.templateId)).toEqual(['held.fits']);
    expect(offered.hub.map((h) => h.templateId)).toEqual(['held.fits']);
    expect(offered.community.map((c) => c.templateId)).toEqual(['shop.fits']);
    expect(offered.builtin).toMatchObject([{ templateId: 'built.both', version: 1, versions: [1] }]);
    expect(templates.docs('8.9').map((d) => d.templateId).filter((id) => NOT_FOR_89.includes(id) || id === 'hub.unheld')).toEqual([]);
    expect(templates.currentTemplates('8.9').map((t) => t.id)).toEqual(['held.fits']);
    expect(offered.leftOut).toEqual({ libraryUnknown: ['Name held.silent'], libraryOther: 1, hubUnchecked: 1, marketUnknown: 2, marketOther: 1 });
  });

  it('follows the version asked for, and offers nothing while none is chosen', () => {
    const { templates } = setup();
    expect(templates.candidates('8.10').orkest.map((o) => o.templateId)).toEqual(['held.fits', 'held.next']);
    expect(templates.candidates('8.10').builtin.map((b) => b.templateId)).toEqual(['built.both', 'built.next']);
    expect(templates.candidates('8.8').orkest).toEqual([]);
    const none = templates.candidates(null);
    expect([none.orkest, none.hub, none.community, none.builtin].flat()).toEqual([]);
    expect(templates.currentTemplates(null)).toEqual([]);
  });

  it('copies into the project, for the agent, only what works with its version', () => {
    const { runner } = setup();
    runner.syncConnectors('shop');
    const folder = path.join(env.store.organizationPath('shop'), 'connectors');
    expect(fs.readdirSync(folder).sort()).toEqual(['_candidates.json', 'held.fits.json']);
    const listed = fs.readFileSync(path.join(folder, '_candidates.json'), 'utf-8');
    for (const id of NOT_FOR_89) expect(listed).not.toContain(id);
    expect(JSON.parse(listed)).toMatchObject({ camunda: '8.9' });
    expect(JSON.parse(listed)).not.toHaveProperty('leftOut');
  });
});

describe('the choices of a project on 8.9', () => {
  const url = '/api/projects/shop/connector-choices';

  it('are shown for its version, with what is left out said in plain words', async () => {
    const { get } = setup();
    const view = (await get(url)).body;
    expect(view.camunda).toBe('8.9');
    for (const id of NOT_FOR_89) expect(JSON.stringify(view.steps)).not.toContain(id);
    expect(view.notes.join(' ')).toContain('Not offered, because they do not say which Camunda version they work with: Name held.silent');
  });

  it.each([
    ['orkest', 'held.next', /does not work with Camunda 8\.9/],
    ['orkest', 'held.silent', /does not say which Camunda version/],
    ['hub', 'held.next', /does not work with Camunda 8\.9/],
    ['hub', 'hub.unheld', /Add this template to Orkest first/],
    ['community', 'shop.next', /does not work with Camunda 8\.9/],
    ['community', 'shop.silent', /does not say which Camunda version/],
    ['builtin', 'built.next', /work with this project's Camunda version/],
  ])('refuse a %s connector asked for directly (%s)', async (source, templateId, reason) => {
    const { put, choices, templates, project } = setup();
    const res = await put(`${url}/C1`, { decision: 'user', source, templateId });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(reason);
    expect(choices.read(project, 'shop')).toBeNull();
    expect(templates.versionOf('shop.next')).toBeNull();
  });

  it('refuse an 8.10 version of a built-in connector that also has an 8.9 one', async () => {
    const { put, choices, project } = setup();
    expect((await put(`${url}/C1`, { decision: 'user', source: 'builtin', templateId: 'built.both', templateVersion: 2 })).status).toBe(409);
    expect((await put(`${url}/C1`, { decision: 'user', source: 'builtin', templateId: 'built.both' })).status).toBe(200);
    expect(choices.read(project, 'shop')?.choices.C1.templateVersion).toBe(1);
  });

  it.each([
    [{ source: 'orkest' as const, templateId: 'held.next', templateVersion: 1 }, /Name held\.next does not work with Camunda 8\.9\. Choose again\./],
    [{ source: 'builtin' as const, templateId: 'built.both', templateVersion: 2 }, /version 2 does not work with Camunda 8\.9\. Choose again\./],
    [{ source: 'orkest' as const, templateId: 'gone.away', templateVersion: 1 }, /no longer holds/],
    [{ source: 'orkest' as const, templateId: 'held.fits', templateVersion: 7 }, /now holds version 1/],
  ])('report a saved choice that no longer fits and leave the record alone: %o', async (pick, said) => {
    const { get, choices, project } = setup();
    choices.set(project, 'shop', 'C1', { decision: 'user', ...pick });
    const before = fs.readFileSync(choices.file(project, 'shop'), 'utf-8');
    const view = (await get(url)).body;
    expect(view.problems.C1).toMatch(said);
    expect(view.choices.C1).toMatchObject(pick);
    expect(fs.readFileSync(choices.file(project, 'shop'), 'utf-8')).toBe(before);
  });
});

describe("the agent's two Camunda Hub calls are held to the project's version", () => {
  it('need the project', async () => {
    const { get, post } = setup();
    expect((await get('/api/agent/hub/catalog')).status).toBe(400);
    expect((await post('/api/agent/hub/add', { assetKey: 'key-new.fits' })).status).toBe(400);
  });

  it('list nothing known to be for another version', async () => {
    const { get } = setup();
    const body = (await get('/api/agent/hub/catalog?project=shop')).body;
    expect(body.templates.map((t: { templateId: string; camundaChecked: boolean }) => [t.templateId, t.camundaChecked])).toEqual([['held.fits', true], ['hub.unheld', false]]);
  });

  it('add only a template that works with it, and replace nothing otherwise', async () => {
    const { post, templates } = setup();
    for (const assetKey of ['key-hub.unheld', 'key-held.fits']) {
      const res = await post('/api/agent/hub/add', { assetKey, project: 'shop' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/does not work with Camunda 8\.9/);
    }
    expect(templates.versionOf('hub.unheld')).toBeNull();
    expect(templates.versionOf('held.fits')).toBe(1);
    expect((await post('/api/agent/hub/add', { assetKey: 'key-new.fits', project: 'shop' })).body).toMatchObject({ templateId: 'new.fits', copiedToProject: true });
  });
});

describe('the connector library in Settings, for the version it shows', () => {
  it('says how each template relates to that version', async () => {
    const { get } = setup();
    const rows = (await get('/api/connectors/templates?camunda=8.9')).body as { id: string; fit: string }[];
    expect(rows.map((r) => [r.id, r.fit])).toEqual([['held.fits', 'fits'], ['held.next', 'other'], ['held.silent', 'unknown']]);
    expect((await get('/api/connectors/templates?camunda=7.1')).status).toBe(400);
  });

  it('lists from the Marketplace only what works with it, whatever Settings holds for new projects', async () => {
    const { get } = setup();
    expect((await get('/api/connectors/marketplace?camunda=8.9')).body).toMatchObject({ camunda: '8.9', hidden: 2, items: [{ templateId: 'built.both', version: 1 }] });
    expect((await get('/api/connectors/marketplace?camunda=8.8')).body).toMatchObject({ items: [], hidden: 3 });
  });

  it('refuses to add, pull or export for a version the template is not for', async () => {
    const { get, post, templates } = setup();
    // The file the Marketplace points to says another version than its index did: not kept.
    expect((await post('/api/connectors/marketplace/add', { templateId: 'built.both', camunda: '8.9' })).status).toBe(409);
    expect(templates.versionOf('built.both')).toBeNull();
    expect((await post('/api/connectors/marketplace/add', { templateId: 'built.next', camunda: '8.9' })).status).toBe(409);
    expect((await post('/api/connectors/templates/pull', { assetKey: 'key-hub.unheld', camunda: '8.9' })).status).toBe(409);
    expect(templates.versionOf('hub.unheld')).toBeNull();
    expect((await get('/api/connectors/templates/held.next/export.zip?camunda=8.9')).status).toBe(409);
    expect((await post('/api/connectors/templates/export.zip?camunda=8.9', { template: template('x.y', '^8.10') })).status).toBe(409);
    expect((await get('/api/connectors/templates/held.next/export.zip?camunda=8.10')).status).toBe(200);
  });
});
