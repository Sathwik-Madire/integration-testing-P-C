import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listModelVersionsFor, listOutputs, resolveReadable } from '../src/artifacts.js';
import { engineIds, modelFolderFor, modelFolders, modelRootFor, stagesFor } from '../src/engines.js';

// The shape of a real project made before versions were kept in folders (engine pega-camunda8, three approved
// versions of the process, backend plan and database design): the pipeline's saved copies exist for every version,
// docs/ holds only version 1. Names, dates and contents are invented.
let dir: string;
const store = () => ({ projectPath: () => dir }) as never;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-driven-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(rel: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

function legacyProject() {
  const stages: Record<string, unknown> = {};
  const ext: Record<string, string> = { bpmn: 'bpmn', 'backend-plan': 'md', 'db-design': 'md' };
  for (const stage of ['bpmn', 'backend-plan', 'db-design']) {
    const versions = [1, 2, 3].map((n) => {
      const rel = `.agents/artifacts/${stage}/demo-${stage}-v${n}.${ext[stage]}`;
      write(rel, `${stage} content of version ${n}`);
      return { version: n, path: rel, sha256: crypto.createHash('sha256').update(`${stage} content of version ${n}`).digest('hex'), createdAt: `2026-01-0${n}T10:00:00.000Z`, status: n === 3 ? 'approved' : 'superseded', approvedAt: `2026-01-0${n}T12:00:00.000Z`, approvedBy: null };
    });
    stages[stage] = { kind: 'document', status: 'approved', currentVersion: 3, versions };
  }
  write('.agents/artifacts/implementation-plan/demo-implementation-plan-v1.md', 'plan v1');
  stages['implementation-plan'] = { kind: 'document', status: 'approved', currentVersion: 1, versions: [{ version: 1, sha256: crypto.createHash('sha256').update('plan v1').digest('hex'), path: '.agents/artifacts/implementation-plan/demo-implementation-plan-v1.md', createdAt: '2026-01-01T10:00:00.000Z', status: 'approved', approvedAt: '2026-01-01T11:00:00.000Z' }] };
  write('.agents/generation-state.json', JSON.stringify({ schemaVersion: 1, engine: 'pega-camunda8', projectName: 'Demo', stages }));
  // docs/ holds version 1 only. An earlier edit in place left the plans there with the text of version 3 (the real project's
  // case); the implementation plan's copy is the genuine version 1. A report that is not a version sits beside them.
  write('docs/demo-backend-plan-v1.md', 'backend-plan content of version 3');
  write('docs/demo-db-design-v1.md', 'db-design content of version 3');
  write('docs/demo-implementation-plan-v1.md', 'plan v1');
  write('docs/demo-security-review.md', 'report');
  write('resources/loan.bpmn', 'live process');
}

describe('plan documents are listed from the state, not only from docs/', () => {
  it('lists versions 1 to 3 of each plan, with the approved one newest', () => {
    legacyProject();
    const docs = listOutputs(store(), 'demo', 'pega-camunda8').filter((o) => o.kind === 'document' && o.stageId === 'backend-plan');
    expect(docs.map((d) => d.version).sort()).toEqual([1, 2, 3]);
    const newest = [...docs].sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
    expect(newest).toMatchObject({ version: 3, status: 'approved', name: 'demo-backend-plan-v3', snapshotOnly: true, path: '.agents/artifacts/backend-plan/demo-backend-plan-v3.md' });
    expect(newest.approvedAt).toBe('2026-01-03T12:00:00.000Z');
  });

  it('serves each version its own bytes and never version 1 for version 3', () => {
    legacyProject();
    const docs = listOutputs(store(), 'demo', 'pega-camunda8').filter((o) => o.kind === 'document' && o.stageId === 'db-design');
    const read = (v: number) => fs.readFileSync(resolveReadable(store(), 'demo', docs.find((d) => d.version === v)!.path).absolute, 'utf-8');
    expect(read(3)).toBe('db-design content of version 3');
    expect(read(2)).toBe('db-design content of version 2');
    expect(read(1)).toBe('db-design content of version 1');
  });

  it('shows version 1 its own text although docs/ holds the text of version 3 under the version 1 name', () => {
    legacyProject();
    const plans = listOutputs(store(), 'demo', 'pega-camunda8').filter((o) => o.stageId === 'backend-plan');
    expect(plans).toHaveLength(3);
    const text = (v: number) => fs.readFileSync(resolveReadable(store(), 'demo', plans.find((d) => d.version === v)!.path).absolute, 'utf-8');
    expect([text(1), text(2), text(3)]).toEqual(['backend-plan content of version 1', 'backend-plan content of version 2', 'backend-plan content of version 3']);
    // the docs file is not listed as a second version, and says why the saved copy is shown
    expect(plans.find((d) => d.version === 1)).toMatchObject({ snapshotOnly: true, docsDiffers: true, path: '.agents/artifacts/backend-plan/demo-backend-plan-v1.md' });
    expect(plans.find((d) => d.version === 2)).toMatchObject({ snapshotOnly: true });
    expect(plans.find((d) => d.version === 2)?.docsDiffers).toBeUndefined();
  });

  it('uses the docs copy when its text is the recorded version', () => {
    legacyProject();
    const v1 = listOutputs(store(), 'demo', 'pega-camunda8').filter((o) => o.stageId === 'implementation-plan' && o.version === 1);
    expect(v1).toHaveLength(1);
    expect(v1[0]).toMatchObject({ path: 'docs/demo-implementation-plan-v1.md' });
    expect(v1[0].snapshotOnly).toBeUndefined();
    expect(v1[0].docsDiffers).toBeUndefined();
  });

  it('falls back to the snapshot hash when the entry records none', () => {
    legacyProject();
    const file = path.join(dir, '.agents/generation-state.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf-8'));
    for (const v of state.stages['implementation-plan'].versions) delete v.sha256;
    fs.writeFileSync(file, JSON.stringify(state));
    expect(listOutputs(store(), 'demo', 'pega-camunda8').find((o) => o.stageId === 'implementation-plan')?.path).toBe('docs/demo-implementation-plan-v1.md');
  });

  it('still lists a docs file the state does not know, as itself', () => {
    legacyProject();
    const report = listOutputs(store(), 'demo', 'pega-camunda8').find((o) => o.path === 'docs/demo-security-review.md');
    expect(report).toMatchObject({ kind: 'document', stageId: null, version: null });
  });

  it('skips a version whose saved copy is gone instead of inventing it', () => {
    legacyProject();
    fs.rmSync(path.join(dir, '.agents/artifacts/backend-plan/demo-backend-plan-v2.md'));
    fs.rmSync(path.join(dir, '.agents/artifacts/backend-plan/demo-backend-plan-v1.md'));
    const versions = listOutputs(store(), 'demo', 'pega-camunda8').filter((o) => o.stageId === 'backend-plan').map((o) => o.version).sort();
    expect(versions).toEqual([3]);
  });

  it('marks the recorded file and takes the engine-named docs copy, not a stray second copy', () => {
    legacyProject();
    write('docs/demo-pega-implementation-plan-v1.md', 'plan v1'); // same bytes, a name the engine never writes
    const v1 = listOutputs(store(), 'demo', 'pega-camunda8').filter((o) => o.stageId === 'implementation-plan' && o.version === 1);
    expect(v1.find((o) => o.recorded)).toMatchObject({ path: 'docs/demo-implementation-plan-v1.md' });
    expect(v1.filter((o) => o.recorded)).toHaveLength(1);
  });

  it('works without state: docs files are listed as before', () => {
    write('docs/demo-backend-plan-v1.md', 'x');
    expect(listOutputs(store(), 'demo', 'camunda').filter((o) => o.kind === 'document').map((o) => [o.stageId, o.version])).toEqual([['backend-plan', 1]]);
  });
});

describe('legacy single-file process versions', () => {
  it('shows process versions 1, 2 and 3 as partial, each from its own saved file', () => {
    legacyProject();
    const group = listModelVersionsFor(store(), 'demo', 'pega-camunda8').find((g) => g.stageId === 'bpmn')!;
    expect(group.versions.map((v) => v.version)).toEqual([3, 2, 1, null]);
    for (const v of group.versions.filter((x) => x.version !== null)) {
      expect(v).toMatchObject({ partial: true, name: `demo-bpmn-v${v.version}` });
      expect(v.files).toHaveLength(1);
      expect(fs.readFileSync(resolveReadable(store(), 'demo', v.files[0].path).absolute, 'utf-8')).toBe(`bpmn content of version ${v.version}`);
    }
    expect(group.versions[0]).toMatchObject({ latest: true, status: 'approved' });
    expect(group.versions.at(-1)).toMatchObject({ working: true, differsFromLatest: true });
  });
});

describe('where each engine keeps its models comes from the state engine', () => {
  it('gives Kogito the backend resources folder its standards name, and makes it readable', () => {
    expect(modelFolderFor('kogito')).toBe('backend/src/main/resources');
    expect(modelFolders).toContain('backend/src/main/resources');
    write('backend/src/main/resources/com/acme/p.bpmn', '<x/>');
    expect(resolveReadable(store(), 'demo', 'backend/src/main/resources/com/acme/p.bpmn').contentType).toContain('xml');
  });

  it('lists nested kogito models of any depth', () => {
    write('backend/src/main/resources/com/acme/p.bpmn', '<x/>');
    write('backend/src/main/resources/com/acme/rules.dmn', '<x/>');
    expect(listOutputs(store(), 'demo', 'kogito').map((o) => o.path).filter((p) => /\.(bpmn|dmn)$/.test(p)).sort()).toEqual([
      'backend/src/main/resources/com/acme/p.bpmn', 'backend/src/main/resources/com/acme/rules.dmn',
    ]);
  });

  it('agrees with the engine table for every engine that declares one, and builds Pega on its base', () => {
    for (const id of engineIds) {
      const stage = stagesFor(id)?.find((s) => modelRootFor(id, s.id) !== null);
      if (stage) expect(modelFolderFor(id)).toBe(modelRootFor(id, stage.id));
      else expect(modelFolderFor(id)).toBe('resources');
    }
    expect(modelFolderFor('pega-camunda8')).toBe('resources');
    expect(modelFolderFor('pega-camunda7')).toBe(modelFolderFor('camunda7'));
    expect(modelFolderFor(null)).toBe('resources');
  });
});
