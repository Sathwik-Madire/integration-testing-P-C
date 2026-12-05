import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestsReport, pegaCoverageFails, pegaCoverageName, testsOutcome } from '../src/tests-report.js';

let dir: string;
const slug = 'cable';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-pega-cov-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The shape .claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py writes (read from its source, not guessed). */
const written = (over: Record<string, unknown> = {}, counts: Record<string, number> = {}) => ({
  slug, target: 'camunda7', phase: 'tests', checkedAt: '2026-11-15T10:00:00+00:00', pegaGraphSha256: 'x',
  counts: { workflows: 1, steps: 4, edges: 3, rows: 8, mapped: 6, deviation: 1, unsupported: 1, failing: 0, withoutTest: 0, ...counts },
  unsupported: [{ pegaId: 'w1/n3', reason: 'No Camunda 7 equivalent for this Pega assignment type' }], failing: [], withoutTest: [], errors: [], warnings: ['w1/n3: unsupported (no equivalent)'], ...over,
});
const put = (body: unknown) => fs.writeFileSync(path.join(dir, pegaCoverageName(slug)), typeof body === 'string' ? body : JSON.stringify(body));
const passingResults = () => fs.writeFileSync(path.join(dir, `${slug}-test-results.json`), JSON.stringify({ results: { s1: 'passed' } }));

describe('the Pega coverage report in the Tests report', () => {
  it('is absent when the checker has not written one, so a project that is not a Pega migration shows nothing', () => {
    expect(buildTestsReport(dir, slug, false).pegaCoverage).toBeUndefined();
  });

  it('carries the counts and the unsupported rows with their reasons', () => {
    put(written());
    const r = buildTestsReport(dir, slug, false);
    expect(r.pegaCoverage).toMatchObject({ target: 'camunda7', phase: 'tests', counts: { mapped: 6, deviation: 1, unsupported: 1, failing: 0 }, unsupported: [{ pegaId: 'w1/n3', reason: 'No Camunda 7 equivalent for this Pega assignment type' }] });
    expect(r.sources).toContain(pegaCoverageName(slug));
    expect(r.updatedAt).not.toBeNull();
  });

  it('warns for unsupported rows alone: the Tests row does not fail', () => {
    put(written());
    passingResults();
    expect(testsOutcome(dir, slug)).toBe(true);
  });

  it('fails the Tests row when a row is failing, whatever else passed', () => {
    put(written({ failing: ['w1/n2'] }, { failing: 1 }));
    passingResults();
    expect(testsOutcome(dir, slug)).toBe(false);
  });

  it('fails the Tests row on an error the checker found (a row missing from the matrix)', () => {
    put(written({ errors: ['w1/n4: the Pega step has no row in the matrix'] }));
    passingResults();
    expect(testsOutcome(dir, slug)).toBe(false);
  });

  it('is not passed by coverage alone: with no test results the row stays not run', () => {
    put(written());
    expect(testsOutcome(dir, slug)).toBeUndefined();
  });

  it('counts an unreadable or incomplete report as a problem and never as a clean one', () => {
    put('{ not json');
    expect(buildTestsReport(dir, slug, false)).toMatchObject({ problems: 1 });
    expect(buildTestsReport(dir, slug, false).pegaCoverage).toBeUndefined();
    put({ counts: { mapped: 1 } });
    expect(buildTestsReport(dir, slug, false).problems).toBe(1);
  });

  it('reads the pega-coverage scenario kind from the design bindings', () => {
    fs.mkdirSync(path.join(dir, 'requirements'));
    fs.writeFileSync(path.join(dir, 'requirements', `${slug}-design-bindings.json`), JSON.stringify({ testScenarios: [{ scenarioId: 's1', kind: 'pega-coverage', coveredBpmnElementIds: [] }] }));
    expect(buildTestsReport(dir, slug, false).scenarios[0]).toMatchObject({ id: 's1', kind: 'pega-coverage' });
  });

  it('pegaCoverageFails: failing counts, failing ids and errors fail; unsupported and warnings do not', () => {
    put(written());
    const ok = buildTestsReport(dir, slug, false).pegaCoverage!;
    expect(pegaCoverageFails(ok)).toBe(false);
    expect(pegaCoverageFails({ ...ok, counts: { ...ok.counts, failing: 1 } })).toBe(true);
    expect(pegaCoverageFails({ ...ok, failing: ['a'] })).toBe(true);
    expect(pegaCoverageFails({ ...ok, errors: ['e'] })).toBe(true);
  });
});
