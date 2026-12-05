import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readVerification } from '../src/verification-report.js';

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});

function project(files: Record<string, unknown>): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ver-')), 'loan');
  scratch.push(path.dirname(dir));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const result = {
  generatedAt: '2026-11-11T09:00:00+00:00',
  static: { checks: [{ id: 'S1', name: 'x', status: 'pass', detail: 'ok', how: 'h', failMeans: 'f' }], summary: { pass: 1, warn: 0, fail: 0, 'not-run': 0 } },
  dynamic: { processes: [], scenarios: [], summary: { passed: 0, failed: 0, notRun: 0, gaps: 0, proposed: 0, total: 0 } },
  testsCreated: [{ file: 'app/src/test/java/A.java', tests: 3, kind: 'unit test' }],
};

describe('readVerification', () => {
  it('is not available before the verification has run', () => {
    expect(readVerification(project({}), 'loan')).toEqual({ available: false, reports: [] });
  });

  it('returns both kinds of testing and the tests that exist', () => {
    const r = readVerification(project({ 'migration/loan-verification.json': result }), 'loan');
    expect(r.available).toBe(true);
    expect(r.static?.summary.pass).toBe(1);
    expect(r.testsCreated).toHaveLength(1);
    expect(r.generatedAt).toBe('2026-11-11T09:00:00+00:00');
  });

  it('lists the numbered reports, newest first, and only this project\'s', () => {
    const dir = project({
      'docs/loan-verification-report-v1.md': '# a', 'docs/loan-verification-report-v10.md': '# b', 'docs/loan-verification-report-v2.md': '# c', 'docs/other-verification-report-v3.md': '# no',
    });
    expect(readVerification(dir, 'loan').reports.map((r) => r.path)).toEqual(['docs/loan-verification-report-v10.md', 'docs/loan-verification-report-v2.md', 'docs/loan-verification-report-v1.md']);
  });

  it('treats a damaged file as not run, and keeps the reports', () => {
    const r = readVerification(project({ 'migration/loan-verification.json': '{ nope', 'docs/loan-verification-report-v1.md': '# a' }), 'loan');
    expect(r.available).toBe(false);
    expect(r.reports).toHaveLength(1);
  });
});
