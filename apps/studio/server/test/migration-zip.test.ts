import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocumentChecks } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import { brdRef } from '../src/config.js';
import { MIGRATION_EXTENSIONS } from '../src/migration.js';
import { Runner } from '../src/runner.js';
import { ZipWriter } from '../src/zip.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, REPO_ROOT, settle, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

/** A zip with exactly these names (a hostile one too), written with the project's own zip writer. */
async function zipOf(entries: [string, Buffer | string][]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const zip = new ZipWriter((c) => void chunks.push(c));
  for (const [name, data] of entries) await zip.add(name, Buffer.from(data), new Date(2024, 0, 1));
  await zip.finish();
  return Buffer.concat(chunks);
}

const BPMN = '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process id="p" isExecutable="true"/></bpmn:definitions>';
const POM = '<project><modelVersion>4.0.0</modelVersion><artifactId>invoice-approval</artifactId></project>';
/** A typical Camunda 7 project: nested Java (deeper than a BRD folder may be), build output, a jar and scripts. */
const project = () => zipOf([
  ['invoice-approval/pom.xml', POM],
  ['invoice-approval/src/main/resources/invoice.bpmn', BPMN],
  ['invoice-approval/src/main/java/com/acme/invoice/service/impl/Notify.java', 'package a; public class Notify {}'],
  ['invoice-approval/target/classes/invoice.bpmn', BPMN],
  ['invoice-approval/node_modules/pkg/index.json', '{}'],
  ['invoice-approval/lib/dep.jar', Buffer.from('PK\x03\x04jar')],
  ['invoice-approval/mvnw', '#!/bin/sh\necho hi\n'],
  ['invoice-approval/run.sh', 'echo hi'],
]);

// The real checker (Python), the real limits and a real zip: nothing is faked below.
function real() {
  env = makeEnv({ repoRoot: REPO_ROOT, maxFiles: 5, maxFileBytes: 5 * 1024 * 1024 });
  const spawned = fakeSpawn([{ lines: [] }]);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing });
  return {
    spawned,
    get: (url: string) => request(app).get(url).set('Host', HOST),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
  };
}

const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();

describe('a zip of a Camunda 7 project', () => {
  it('is offered to the page: the limits list .zip with the other Camunda 7 types', async () => {
    const { get } = real();
    const limits = (await get('/api/limits')).body as { migrationExtensions: string[]; bundle: { maxMb: number } };
    expect(limits.migrationExtensions).toEqual([...MIGRATION_EXTENSIONS, '.zip']);
    expect(limits.bundle.maxMb).toBeGreaterThan(0);
  });

  it('is checked entry by entry: models and code are kept, build output, jars and scripts are left out and listed', { timeout: 60_000 }, async () => {
    const { post } = real();
    const res = await post('/api/migration/check-files').attach('files', await project(), 'project.zip');
    expect(res.status).toBe(200);
    const [report] = (res.body as DocumentChecks).requirements;
    expect(report.verdict).toBe('ok');
    expect(report.bundle?.entries.map((e) => e.path).sort()).toEqual([
      'invoice-approval/pom.xml',
      'invoice-approval/src/main/java/com/acme/invoice/service/impl/Notify.java',
      'invoice-approval/src/main/resources/invoice.bpmn',
    ]);
    const left = Object.fromEntries((report.bundle?.ignored ?? []).map((i) => [i.path, i.reason]));
    expect(Object.keys(left).sort()).toEqual([
      'invoice-approval/lib/dep.jar', 'invoice-approval/mvnw', 'invoice-approval/node_modules/pkg/index.json', 'invoice-approval/run.sh', 'invoice-approval/target/classes/invoice.bpmn',
    ]);
    expect(left['invoice-approval/run.sh']).toMatch(/script.*not saved/);
    expect(report.bundle?.suggestedName).toBe('invoice-approval');
    // Nothing is written by a check.
    expect(env.store.list()).toHaveLength(0);
  });

  it('starts a migration from it, keeping the project in its folders, and never saves what was left out', { timeout: 60_000 }, async () => {
    const { post, spawned } = real();
    const res = await post('/api/migration/start').field('name', 'Invoice').field('target', '8.9').attach('files', await project(), 'project.zip');
    expect(res.status).toBe(201);
    expect(filesUnder(env.store.brdPath('invoice'))).toEqual([
      'invoice-approval/pom.xml',
      'invoice-approval/src/main/java/com/acme/invoice/service/impl/Notify.java',
      'invoice-approval/src/main/resources/invoice.bpmn',
    ]);
    expect(env.store.get('invoice').migration).toEqual({ source: { kind: 'upload' }, target: '8.9', auto: false, optimize: false });
    await settle();
    expect(spawned.calls[0].args.join('\n')).toContain(`/migrate-c7-to-c8 "${brdRef(env.cfg)}/invoice"`);
  });

  it('is refused whole, with the reason, when an entry climbs out of the folder', { timeout: 60_000 }, async () => {
    const { post } = real();
    const evil = await zipOf([['../../evil.bpmn', BPMN]]);
    const res = await post('/api/migration/start').field('name', 'Invoice').field('target', '8.9').attach('files', evil, 'project.zip');
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/unsafe name/);
    expect(env.store.list()).toHaveLength(0);
    expect(fs.existsSync(env.store.brdPath('invoice'))).toBe(false);
  });

  it('is refused when nothing in it is a Camunda 7 file, and says what it needs', { timeout: 60_000 }, async () => {
    const { post } = real();
    const none = await zipOf([['app/target/classes/a.bpmn', BPMN], ['app/readme.docx', 'x']]);
    const res = await post('/api/migration/check-files').attach('files', none, 'project.zip');
    const [report] = (res.body as DocumentChecks).requirements;
    expect(report.verdict).toBe('block');
    expect(report.findings.map((f) => f.id)).toContain('bundle-empty');
    expect(report.findings[0].message).toMatch(/Camunda 7 files/);
  });

  it('takes one zip at a time, and loose scripts are still refused', { timeout: 60_000 }, async () => {
    const { post } = real();
    const two = await post('/api/migration/start').field('name', 'Invoice').field('target', '8.9')
      .attach('files', await project(), 'a.zip').attach('files', await project(), 'b.zip');
    expect(two.status).toBe(400);
    expect(two.body.error).toMatch(/one zip at a time/i);
    for (const name of ['run.sh', 'build.bat']) {
      const res = await post('/api/migration/start').field('name', 'Invoice').field('target', '8.9').attach('files', Buffer.from('x'), name);
      expect(res.status, name).toBe(400);
      expect(res.body.error).toMatch(/is not a supported type/);
    }
    expect(env.store.list()).toHaveLength(0);
  });

  it('does not change the requirements rule: a project zip given to a BRD check is still refused for its scripts', { timeout: 60_000 }, async () => {
    const { post } = real();
    const res = await post('/api/projects/check').attach('files', await project(), 'project.zip');
    const [report] = (res.body as DocumentChecks).requirements;
    expect(report.verdict).toBe('block');
    expect(report.findings.map((f) => f.id)).toContain('zip-dangerous-entry');
  });
});
