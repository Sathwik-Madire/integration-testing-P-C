import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { listModelVersionsFor, resolveReadable } from '../src/artifacts.js';
import { stagesFor } from '../src/engines.js';
import { listCodeTree } from '../src/code.js';
import { REPO_ROOT } from './helpers.js';

/**
 * Integration with the REAL generation-state engine: three versions of the process design with live edits between
 * them, then the Studio reader. Skipped, with the reason shown, when the engine does not (yet) store per-version
 * folders; it is then the engine, not Studio, that has not landed.
 */
const ENGINE = path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-versions-'));
const dir = path.join(root, 'loan');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (...args: string[]) => execFileSync(process.execPath, [ENGINE, ...args, '--project', dir], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const bpmn = (n: number) => `<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d"><bpmn:process id="loan${n}" isExecutable="true"/></bpmn:definitions>`;

describe('the real engine and the Studio reader', () => {
  it('returns each version its own files, and flags a working copy edited after v3', (ctx) => {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync(process.execPath, [ENGINE, 'init', '--project', dir, '--engine', 'camunda', '--name', 'Loan', '--engine-version', '8.8'], { stdio: 'ignore' });
    // The planning interview needs a person; this test is about versions, so the plan stage is registered without it.
    const stateFile = path.join(dir, '.agents', 'generation-state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    delete state.planInterview;
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    put('plan.md', '# Plan');
    run('new-version', '--stage', 'implementation-plan', '--file', path.join(dir, 'plan.md'));
    run('approve', '--stage', 'implementation-plan', '--approved-by', 'Ana');

    for (const n of [1, 2, 3]) {
      put('resources/loan.bpmn', bpmn(n));
      put('resources/rules.dmn', `<dmn n="${n}"/>`);
      put('resources/apply.form', `{"n":${n}}`);
      run('new-version', '--stage', 'bpmn', '--file', path.join(dir, 'resources', 'loan.bpmn'));
    }
    if (!fs.existsSync(path.join(dir, 'versions', 'bpmn', 'v1', 'MANIFEST.json'))) {
      ctx.skip(); // engine.js has not landed per-version folders: nothing to read yet
      return;
    }
    run('approve', '--stage', 'bpmn', '--version', '3', '--approved-by', 'Ana');
    const store = { projectPath: () => dir } as never;
    const stage = stagesFor('camunda')!.find((s) => s.id === 'bpmn')!.id;
    const group = listModelVersionsFor(store, 'loan', 'camunda').find((g) => g.stageId === stage)!;
    expect(group.versions.map((v) => v.version)).toEqual([3, 2, 1, null]);
    for (const v of group.versions.filter((x) => x.version !== null)) {
      expect(v.name).toBe(`loan-bpmn-v${v.version}`);
      expect(v.partial).toBe(false);
      const diagram = v.files.find((f) => f.kind === 'diagram')!;
      expect(fs.readFileSync(resolveReadable(store, 'loan', diagram.path).absolute, 'utf-8')).toBe(bpmn(v.version!));
      expect(v.files.map((f) => f.kind).sort()).toEqual(['decision', 'diagram', 'form']);
    }
    expect(group.versions[0]).toMatchObject({ latest: true, approvedBy: 'Ana' });
    expect(group.versions[0].approvedAt).toMatch(/^\d{4}-/);
    expect(group.versions[1].approvedAt).toBeNull();
    expect(group.versions.at(-1)?.differsFromLatest).toBe(false);
    put('resources/loan.bpmn', bpmn(99));
    expect(listModelVersionsFor(store, 'loan', 'camunda').find((g) => g.stageId === stage)!.versions.at(-1)?.differsFromLatest).toBe(true);
    expect(JSON.stringify(listCodeTree(dir, 'loan'))).not.toContain('"versions"');
  });
});
