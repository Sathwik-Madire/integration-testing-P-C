import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestsReport } from '../src/tests-report.js';

let dir: string;
const slug = 'loan';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-runs-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, body: string) => {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const suiteXml = (name: string, tests: number) => `<?xml version="1.0"?><testsuite name="${name}" tests="${tests}" errors="0" skipped="0" failures="0"><testcase name="a"/></testsuite>`;
const report = () => buildTestsReport(dir, slug, false);

describe('the run record', () => {
  it('reads the layers, library name and version, counts and the reason a layer did not run', () => {
    put(`${slug}-tests-run.json`, JSON.stringify({ runs: [
      { layer: 'Process tests', framework: { name: 'LibA', version: '1.2' }, command: 'run a', passed: 5, failed: 1, skipped: 0 },
      { layer: 'Frontend tests', framework: 'LibB', passed: 3 },
      { layer: 'Database check', notRun: 'No database in this project' },
    ] }));
    const { runs, sources } = report();
    expect(runs).toEqual([
      { layer: 'Process tests', framework: 'LibA', version: '1.2', command: 'run a', passed: 5, failed: 1, skipped: 0 },
      { layer: 'Frontend tests', framework: 'LibB', passed: 3, failed: 0, skipped: 0 },
      { layer: 'Database check', passed: 0, failed: 0, skipped: 0, notRun: 'No database in this project' },
    ]);
    expect(sources).toContain(`${slug}-tests-run.json`);
  });

  it('accepts a bare list and skips entries without a layer', () => {
    put(`${slug}-tests-run.json`, JSON.stringify([{ layer: 'Backend', passed: 2 }, { framework: 'x' }, 7]));
    expect(report().runs).toHaveLength(1);
  });

  it.each(['{ torn', '[]', '{}', '"x"', 'null'])('treats %j as no record without throwing', (text) => {
    put(`${slug}-tests-run.json`, text);
    expect(report().runs).toBeUndefined();
  });

  it('counts a malformed record as a problem', () => {
    put(`${slug}-tests-run.json`, '{ torn');
    expect(report().problems).toBe(1);
  });

  it('is bounded: an oversized file is left out and a long list is cut', () => {
    put(`${slug}-tests-run.json`, ' '.repeat(2 * 1024 * 1024 + 1));
    expect(report().runs).toBeUndefined();
    put(`${slug}-tests-run.json`, JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ layer: `L${i}` }))));
    expect(report().runs).toHaveLength(50);
  });
});

describe('layers named from what was found', () => {
  it('names a surefire folder and a vitest json from configuration/test-layers.json', () => {
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('com.x.TicketTest', 4));
    put('frontend/vitest-report.json', JSON.stringify({ testResults: [{ name: 'a.test.ts', assertionResults: [{ status: 'passed' }] }] }));
    const runs = report().runs ?? [];
    expect(runs.map((r) => [r.layer, r.framework, r.passed, r.derived])).toEqual([['Backend tests', 'JUnit', 4, true], ['Frontend tests', 'Vitest', 1, true]]);
  });

  it('separates a process suite and never names a source the configuration does not know', () => {
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('com.x.TicketProcessTest', 2));
    put('backend/target/failsafe-reports/TEST-b.xml', suiteXml('com.x.OtherTest', 1));
    const runs = report().runs ?? [];
    expect(runs.find((r) => r.layer === 'Process tests')?.passed).toBe(2);
    put('a/test-results/x.xml', suiteXml('Foo', 3));
    expect((report().runs ?? []).every((r) => r.derived === true)).toBe(true);
  });

  it('prefers the record over derived names', () => {
    put('backend/target/surefire-reports/TEST-a.xml', suiteXml('com.x.TicketTest', 4));
    put(`${slug}-tests-run.json`, JSON.stringify([{ layer: 'Mine', passed: 9 }]));
    expect(report().runs).toEqual([{ layer: 'Mine', passed: 9, failed: 0, skipped: 0 }]);
  });
});
