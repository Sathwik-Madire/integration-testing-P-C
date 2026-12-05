import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { ConnectorChoices } from '../src/connector-choices.js';
import { Runner } from '../src/runner.js';
import { TemplateLibrary } from '../src/template-library.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const ref = (name: string) => `https://raw.githubusercontent.com/camunda/connectors/${'a'.repeat(40)}/${name}.json`;
const OLDER = ref('older');
const NEWER = ref('newer');

describe("the built-in connectors' own words are read for the project's Camunda version", () => {
  it('not for the version chosen in Settings', async () => {
    env = makeEnv();
    env.store.create('shop', 'Shop', { engine: 'camunda', engineVersion: '8.8' });
    fs.mkdirSync(path.join(env.cfg.projectsDir, 'shop'), { recursive: true });
    const templates = new TemplateLibrary(path.join(env.root, 'library'));
    fs.mkdirSync(path.join(env.root, 'library'), { recursive: true });
    templates.saveMarketplace({ fetchedAt: new Date().toISOString(), connectors: [{ templateId: 'demo.connector', name: 'Demo', versions: [{ version: 2, ref: NEWER, engine: '^8.10' }, { version: 1, ref: OLDER, engine: '8.8' }] }] });
    const read: string[] = [];
    const settings = claudeSettings({ camundaVersion: '8.10' });
    const choices = new ConnectorChoices(path.join(env.root, 'studio'));
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => settings, undefined, undefined, null, templates, choices);
    const offline = () => Promise.reject(new Error('offline'));
    // The lists are read only by a real Studio (its own environment); every call that would leave this computer is a fake.
    const app = createApp({
      cfg: env.cfg, store: env.store, hub: env.hub, runner, choices, templates, env: process.env, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [], persistentKey: async () => false,
      loadCatalog: offline, communityActions: { listing: offline, detail: offline, file: offline }, marketplaceActions: { index: offline, file: async (r: string) => (read.push(r), {}) },
    });
    expect((await request(app).get('/api/projects/shop/connector-choices').set('Host', TEST_HOST)).status).toBe(200);
    await vi.waitFor(() => expect(read.length).toBeGreaterThan(0));
    expect(read).toEqual([OLDER]);
  });
});
