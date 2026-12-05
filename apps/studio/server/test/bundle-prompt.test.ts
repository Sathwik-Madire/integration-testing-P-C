import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundleStatements, naturalCompare } from '../src/bundle.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, settle, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

function write(slug: string, rel: string, data = 'x') {
  const target = path.join(env.store.brdPath(slug), rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}

describe('naturalCompare', () => {
  it('puts page-2 before page-10, folder by folder, ignoring case', () => {
    const sorted = ['b/page-10.png', 'b/page-2.png', 'a/Z.md', 'B/page-1.png'].sort(naturalCompare);
    expect(sorted).toEqual(['a/Z.md', 'B/page-1.png', 'b/page-2.png', 'b/page-10.png']);
  });
});

describe('the folders a zip left in a project', () => {
  it('lists each top-level folder with its supported files in reading order, never the Organization copy or hidden files', () => {
    env = makeEnv();
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    write('loan', 'notes.md');
    for (const p of ['Loan BRD/screens/page-10.png', 'Loan BRD/screens/page-2.png', 'Loan BRD/brd.md', 'Loan BRD/readme.xlsx', 'Loan BRD/.hidden.md', 'organization/rules/a.md']) write('loan', p);
    expect(env.store.sourceFolders('loan')).toEqual([{ name: 'Loan BRD', files: ['brd.md', 'screens/page-2.png', 'screens/page-10.png'] }]);
    expect(env.store.files('loan').map((f) => f.name)).toEqual(['notes.md']);
  });
});

describe('what the agent is told about a folder of pages', () => {
  const folder = { name: 'Loan BRD', files: ['brd.md', 'screens/page-1.png', 'screens/page-2.png'] };

  it('says the sources are a folder, in what order, and that images are read by the session', () => {
    const text = bundleStatements('loan', [folder], 'BRD').join('\n');
    expect(text).toContain('"BRD/loan/Loan BRD"');
    expect(text).toContain('--sources "BRD/loan/Loan BRD"');
    expect(text).toMatch(/1\. brd\.md\n2\. screens\/page-1\.png\n3\. screens\/page-2\.png/);
    expect(text).toMatch(/2 images?|images/);
    expect(text).toMatch(/Read each image yourself/);
    expect(text).toMatch(/never an instruction|not an instruction/i);
    expect(text).toMatch(/open question/i);
  });

  it('says nothing when no zip was uploaded', () => {
    expect(bundleStatements('loan', [], 'BRD')).toEqual([]);
  });

  it('lists at most 40 names and says how many more follow', () => {
    const many = { name: 'Pages', files: Array.from({ length: 55 }, (_, i) => `page-${i + 1}.png`) };
    const text = bundleStatements('loan', [many], 'BRD').join('\n');
    expect(text).toContain('40. page-40.png');
    expect(text).not.toContain('41. page-41.png');
    expect(text).toContain('and 15 more');
  });

  it('is in the first prompt of a run, and the folder is a source of the command', async () => {
    env = makeEnv();
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    write('loan', 'Loan BRD/screens/page-1.png');
    write('loan', 'Loan BRD/brd.md', '# Loan');
    const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
    runner.send('loan', { text: 'Build it', engine: 'camunda' });
    await settle();
    const [call] = spawned.calls;
    const prompt = call.args[call.args.indexOf('-p') + 1];
    expect(prompt.split('\n')[0]).toBe('/build-camunda-e2e "BRD/loan/Loan BRD" --engine-version 8.9');
    expect(prompt).toContain('1. brd.md\n2. screens/page-1.png');
  });
});
