import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listModelVersionsFor, resolveReadable } from '../src/artifacts.js';
import { listCodeTree } from '../src/code.js';
import type { GenerationState } from '../src/stages.js';
import { listModelVersions } from '../src/versions.js';

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'versions-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(rel: string, text: string) {
  const abs = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf-8');
}

/** Builds one saved version the way the pipeline stores it: every file copied below versions/<stage>/v<N>/ plus MANIFEST.json. */
function saveVersion(stage: string, n: number, files: Record<string, string>, extra: Record<string, unknown> = {}, modelsRoot = 'resources') {
  const list = Object.entries(files).map(([rel, text]) => {
    // The engine copies a file to versions/<stage>/v<N>/<path relative to the models folder> and records both paths.
    const snapshot = rel.slice(modelsRoot.length + 1);
    write(`versions/${stage}/v${n}/${snapshot}`, text);
    return { path: rel, snapshot, sha256: sha(text), bytes: Buffer.byteLength(text) };
  });
  write(`versions/${stage}/v${n}/MANIFEST.json`, JSON.stringify({ schemaVersion: 1, stage, version: n, name: `loan-${stage}-v${n}`, createdAt: `2026-11-1${n}T10:00:00.000Z`, files: list, bundleSha256: 'x', ...extra }));
}

const entry = (n: number, status = 'superseded', extra: Record<string, unknown> = {}) => ({
  version: n, path: `versions/bpmn/v${n}`, createdAt: `2026-11-1${n}T10:00:00.000Z`, status, ...extra,
});
const stateOf = (versions: unknown[]) =>
  ({ engine: 'camunda', projectName: 'Loan', stages: { bpmn: { status: 'approved', currentVersion: versions.length, versions } } }) as unknown as GenerationState;

const live = ['resources/loan.bpmn', 'resources/rules.dmn'];

describe('model versions read from versions/<stage>/v<N>/', () => {
  beforeEach(() => {
    for (const n of [1, 2, 3]) saveVersion('bpmn', n, { 'resources/loan.bpmn': `<bpmn v${n}/>`, 'resources/rules.dmn': `<dmn v${n}/>`, 'resources/form.form': `{"v":${n}}` }, n === 3 ? { approvedAt: '2026-11-14T09:00:00.000Z', approvedBy: 'Ana' } : {});
    write('resources/loan.bpmn', '<bpmn v3/>');
    write('resources/rules.dmn', '<dmn v3/>');
    write('resources/form.form', '{"v":3}');
  });
  const groups = () => listModelVersions(dir, 'camunda', stateOf([entry(1), entry(2), entry(3, 'approved')]), () => [...live, 'resources/form.form']);

  it('lists every saved version newest first with its own name and files, the working copy last', () => {
    const [group] = groups();
    expect(group.stageId).toBe('bpmn');
    expect(group.versions.map((v) => v.version)).toEqual([3, 2, 1, null]);
    const v3 = group.versions[0];
    expect(v3).toMatchObject({ name: 'loan-bpmn-v3', latest: true, partial: false, damaged: false, approvedAt: '2026-11-14T09:00:00.000Z', approvedBy: 'Ana' });
    expect(v3.files.map((f) => [f.name, f.kind, f.sourcePath, f.path])).toEqual([
      ['loan.bpmn', 'diagram', 'resources/loan.bpmn', 'versions/bpmn/v3/loan.bpmn'],
      ['rules.dmn', 'decision', 'resources/rules.dmn', 'versions/bpmn/v3/rules.dmn'],
      ['form.form', 'form', 'resources/form.form', 'versions/bpmn/v3/form.form'],
    ]);
    expect(group.versions[1].latest).toBe(false);
  });

  it('serves each version its own bytes: v1, v2 and v3 are three different files', () => {
    const store = { projectPath: () => dir } as never;
    const bytes = groups()[0].versions.filter((v) => v.version !== null).map((v) => [v.version, fs.readFileSync(resolveReadable(store, 'loan', v.files[0].path).absolute, 'utf-8')]);
    expect(bytes).toEqual([[3, '<bpmn v3/>'], [2, '<bpmn v2/>'], [1, '<bpmn v1/>']]);
  });

  it('also reads a manifest that stores each copy under its project path (no snapshot field)', () => {
    write('versions/bpmn/v1/resources/loan.bpmn', '<bpmn plain/>');
    write('versions/bpmn/v1/MANIFEST.json', JSON.stringify({ files: [{ path: 'resources/loan.bpmn', sha256: sha('<bpmn plain/>') }] }));
    const v1 = groups()[0].versions.find((v) => v.version === 1)!;
    expect(v1.files.map((f) => f.path)).toEqual(['versions/bpmn/v1/resources/loan.bpmn']);
    expect(v1.damaged).toBe(false);
  });

  it('keeps nested model paths of a Spring Boot project', () => {
    saveVersion('bpmn', 1, { 'backend/src/main/resources/processes/p.bpmn': '<bpmn/>' }, {}, 'backend/src/main/resources');
    const [group] = listModelVersions(dir, 'camunda7', { ...stateOf([entry(1, 'approved')]), engine: 'camunda7' } as GenerationState, () => []);
    expect(group.versions[0].files[0]).toMatchObject({ sourcePath: 'backend/src/main/resources/processes/p.bpmn', path: 'versions/bpmn/v1/processes/p.bpmn' });
  });

  it('marks the working copy as different from the latest version only when a file differs', () => {
    expect(groups()[0].versions.at(-1)).toMatchObject({ working: true, version: null, differsFromLatest: false });
    write('resources/loan.bpmn', '<bpmn edited/>');
    expect(groups()[0].versions.at(-1)?.differsFromLatest).toBe(true);
  });

  it('reports a different set of live files as drift', () => {
    write('resources/extra.bpmn', '<bpmn/>');
    const [group] = listModelVersions(dir, 'camunda', stateOf([entry(3, 'approved')]), () => [...live, 'resources/form.form', 'resources/extra.bpmn']);
    expect(group.versions.at(-1)?.differsFromLatest).toBe(true);
  });

  it('flags a version whose manifest lists a file that is gone, and never lists the file', () => {
    fs.rmSync(path.join(dir, 'versions/bpmn/v3/rules.dmn'));
    const v3 = groups()[0].versions[0];
    expect(v3.damaged).toBe(true);
    expect(v3.files.map((f) => f.name)).toEqual(['loan.bpmn', 'form.form']);
  });

  it('ignores manifest paths that leave the project', () => {
    write('versions/bpmn/v1/MANIFEST.json', JSON.stringify({ files: [{ path: '../../../../secret.bpmn' }, { path: '/abs/x.bpmn' }, { path: 'resources/loan.bpmn', snapshot: 'loan.bpmn', sha256: sha('<bpmn v1/>') }, { path: 'resources/other.bpmn', snapshot: '../../../../secret.bpmn' }] }));
    const v1 = groups()[0].versions.find((v) => v.version === 1)!;
    expect(v1.files.map((f) => f.path)).toEqual(['versions/bpmn/v1/loan.bpmn']);
    expect(v1.damaged).toBe(true);
  });

  it('does not follow a link that points outside the project', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'x.bpmn'), '<secret/>');
      fs.rmSync(path.join(dir, 'versions/bpmn/v2/loan.bpmn'));
      try { fs.symlinkSync(path.join(outside, 'x.bpmn'), path.join(dir, 'versions/bpmn/v2/loan.bpmn')); } catch { return; /* links not permitted here */ }
      const v2 = groups()[0].versions.find((v) => v.version === 2)!;
      expect(v2.files.map((f) => f.name)).not.toContain('loan.bpmn');
      expect(v2.damaged).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses to read anything under versions/ that is not a model, a manifest or inside it', () => {
    const store = { projectPath: () => dir } as never;
    expect(() => resolveReadable(store, 'loan', 'versions/bpmn/v1/../../../.agents/generation-state.json')).toThrow();
    expect(() => resolveReadable(store, 'loan', 'versions/../.env')).toThrow();
    expect(() => resolveReadable(store, 'loan', 'versions/bpmn/v1/loan.exe')).toThrow();
    expect(resolveReadable(store, 'loan', 'versions/bpmn/v1/MANIFEST.json').contentType).toContain('json');
  });

  it('keeps the saved copies out of the Code tab so they do not show as duplicate source', () => {
    write('backend/App.java', 'class App {}');
    const names = JSON.stringify(listCodeTree(dir, 'loan'));
    expect(names).toContain('App.java');
    expect(names).not.toContain('versions');
    expect(names).not.toContain('v3');
  });
});

describe('an older project (one file per version, no versions folder)', () => {
  it('shows a partial version with only the main process and invents nothing', () => {
    write('.agents/artifacts/bpmn/loan-bpmn-v1.bpmn', '<bpmn legacy/>');
    write('resources/loan.bpmn', '<bpmn legacy/>');
    write('resources/rules.dmn', '<dmn/>');
    const state = stateOf([{ version: 1, path: '.agents/artifacts/bpmn/loan-bpmn-v1.bpmn', createdAt: '2026-01-01T00:00:00.000Z', status: 'approved', approvedAt: '2026-01-02T00:00:00.000Z' }]);
    const [group] = listModelVersions(dir, 'camunda', state, () => live);
    const v1 = group.versions[0];
    expect(v1).toMatchObject({ version: 1, partial: true, name: 'loan-bpmn-v1', approvedAt: '2026-01-02T00:00:00.000Z' });
    expect(v1.files).toHaveLength(1);
    expect(v1.files[0]).toMatchObject({ kind: 'diagram', path: '.agents/artifacts/bpmn/loan-bpmn-v1.bpmn' });
    expect(group.versions.at(-1)).toMatchObject({ working: true, differsFromLatest: false });
    write('resources/loan.bpmn', '<bpmn changed/>');
    expect(listModelVersions(dir, 'camunda', state, () => live)[0].versions.at(-1)?.differsFromLatest).toBe(true);
  });

  it('has no model versions for a plan stage (its snapshots are Markdown)', () => {
    write('.agents/artifacts/implementation-plan/loan-implementation-plan-v1.md', '# plan');
    const state = { engine: 'camunda', projectName: 'L', stages: { 'implementation-plan': { status: 'approved', currentVersion: 1, versions: [{ version: 1, path: '.agents/artifacts/implementation-plan/loan-implementation-plan-v1.md', createdAt: 'x', status: 'approved' }] } } } as unknown as GenerationState;
    expect(listModelVersions(dir, 'camunda', state, () => live)).toEqual([]);
  });

  it('is empty without state or an engine', () => {
    expect(listModelVersions(dir, 'camunda', null, () => live)).toEqual([]);
    expect(listModelVersions(dir, null, stateOf([entry(1)]), () => live)).toEqual([]);
  });
});

describe('listModelVersionsFor', () => {
  it('reads the state file and the engine\'s model folder of the project', () => {
    write('.agents/generation-state.json', JSON.stringify(stateOf([entry(1, 'approved')])));
    saveVersion('bpmn', 1, { 'resources/loan.bpmn': '<bpmn/>' });
    write('resources/loan.bpmn', '<bpmn/>');
    const [group] = listModelVersionsFor({ projectPath: () => dir } as never, 'loan', 'camunda');
    expect(group.versions.map((v) => v.version)).toEqual([1, null]);
  });
});

describe('a version converted from an older single-file version', () => {
  const converted = (extra: Record<string, unknown> = {}) => {
    write('versions/bpmn/v1/loan-bpmn-v1.bpmn', '<bpmn converted/>');
    write('versions/bpmn/v1/MANIFEST.json', JSON.stringify({
      schemaVersion: 1, stage: 'bpmn', version: 1, name: 'loan-bpmn-v1', files: [{ path: 'resources/loan-bpmn-v1.bpmn', snapshot: 'loan-bpmn-v1.bpmn', sha256: sha('<bpmn converted/>'), bytes: 17 }],
      partial: true, note: 'Converted from a version saved before per-version snapshots existed: only the main process was saved.',
      convertedFrom: '.agents/artifacts/bpmn/loan-bpmn-v1.bpmn', approvedAt: '2026-01-02T00:00:00.000Z', approvedBy: null, ...extra,
    }));
  };
  const read = (live: string[]) => listModelVersions(dir, 'camunda', stateOf([entry(1, 'approved')]), () => live)[0];

  it('is partial, carries the manifest note and keeps its own file', () => {
    converted();
    write('resources/loan.bpmn', '<bpmn converted/>');
    const v1 = read(['resources/loan.bpmn']).versions[0];
    expect(v1).toMatchObject({ partial: true, damaged: false, hashUnrecorded: false, name: 'loan-bpmn-v1' });
    expect(v1.note).toMatch(/only the main process was saved/);
    expect(v1.files.map((f) => f.path)).toEqual(['versions/bpmn/v1/loan-bpmn-v1.bpmn']);
  });

  it('does not call the working copy different when its main process is the saved one, but says it has more files', () => {
    converted();
    write('resources/loan.bpmn', '<bpmn converted/>');
    write('resources/rules.dmn', '<dmn/>');
    const working = read(['resources/loan.bpmn', 'resources/rules.dmn']).versions.at(-1)!;
    expect(working).toMatchObject({ differsFromLatest: false, moreFilesThanLatest: true });
  });

  it('flags the working copy when its main process no longer matches the kept one', () => {
    converted();
    write('resources/loan.bpmn', '<bpmn edited/>');
    expect(read(['resources/loan.bpmn']).versions.at(-1)).toMatchObject({ differsFromLatest: true, moreFilesThanLatest: false });
  });

  it('says so when the hash was not recorded, and compares by the copy own bytes', () => {
    converted({ sha256Recorded: false });
    write('versions/bpmn/v1/MANIFEST.json', JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'versions/bpmn/v1/MANIFEST.json'), 'utf-8')), sha256Recorded: false, partial: false, files: [{ path: 'resources/loan.bpmn', snapshot: 'loan-bpmn-v1.bpmn', sha256: null }] }));
    write('resources/loan.bpmn', '<bpmn converted/>');
    const group = read(['resources/loan.bpmn']);
    expect(group.versions[0]).toMatchObject({ hashUnrecorded: true, partial: false });
    expect(group.versions.at(-1)?.differsFromLatest).toBe(false);
    write('resources/loan.bpmn', '<bpmn edited/>');
    expect(read(['resources/loan.bpmn']).versions.at(-1)?.differsFromLatest).toBe(true);
  });
});
