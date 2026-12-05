import { describe, expect, it } from 'vitest';
import type { OutputItem, ProjectDetail, StageView } from '../../../shared/types';
import type { TestsReport } from '../../../shared/types';
import { DATA_BUILD_STAGE, DATA_DESIGN_STAGE, isCodeStage, nothingToShow, SECURITY_STAGE, TESTS_STAGE, tabsFor, withTestResults } from './phase';

const out = (kind: OutputItem['kind'], stageId: string | null): OutputItem => ({ id: `${kind}-${stageId}`, kind, title: 't', stageId, path: 'p', version: 1 });
const detail = (outputs: OutputItem[], files: string[] = []): ProjectDetail => ({
  summary: { slug: 's', name: 'S', engine: 'camunda', createdAt: '', currentStage: null, done: 0, total: 9, run: 'idle', needsYou: false },
  files: [], stages: [], approval: null, outputs, app: files.length ? { files, build: [], screens: [], checks: [], testsPassed: null, testsFailed: null } : null,
});
const stage = (over: Partial<StageView>): StageView => ({ id: 'x', label: 'Data design', status: 'pending', version: null, note: null, ...over });

describe('tabsFor', () => {
  it('gives the security stage one tab, the security review', () => {
    expect(SECURITY_STAGE).toBe('security');
    expect(tabsFor(detail([]), null, 'security')).toEqual(['security']);
    expect(tabsFor(detail([out('document', 'security')]), null, 'security')).toEqual(['security']);
  });

  it('opens the code files for the Code stage of a build and for the migrated code and tests of a migration, and for nothing else', () => {
    for (const id of ['validation', 'code-migration', 'test-migration']) {
      expect(isCodeStage(id)).toBe(true);
      expect(tabsFor(detail([]), null, id)).toEqual(['code']);
    }
    for (const id of ['models', 'code-plan', 'readiness', 'tests', null]) expect(isCodeStage(id)).toBe(false);
  });

  const outputs = [out('document', 'implementation-plan'), out('graph', 'implementation-plan'), out('document', 'workflow-spec')];

  it('shows nothing before anything exists', () => {
    expect(tabsFor(detail([]), null, null)).toEqual([]);
  });

  it('shows only what exists across the project when no phase is chosen, never the generated code', () => {
    expect(tabsFor(detail(outputs), null, null)).toEqual(['documents', 'graph']);
    expect(tabsFor(detail([...outputs, out('diagram', 'bpmn')], ['src/']), null, null)).toEqual(['documents', 'diagram', 'graph']);
    expect(tabsFor(detail([...outputs, out('diagram', 'bpmn'), out('decision', 'bpmn')], ['src/']), null, null)).toEqual(['documents', 'diagram', 'decisions', 'graph']);
  });

  it('shows only what the chosen phase produced', () => {
    expect(tabsFor(detail(outputs, ['src/']), null, 'implementation-plan')).toEqual(['documents', 'graph']);
    expect(tabsFor(detail(outputs, ['src/']), null, 'workflow-spec')).toEqual(['documents']);
    expect(tabsFor(detail(outputs), null, 'db-design')).toEqual(['data']);
  });

  it('gives the two data stages the data model tab, also when they were skipped, and Data design keeps its document', () => {
    const doc = [...outputs, out('document', 'db-design')];
    expect(DATA_DESIGN_STAGE).toBe('db-design');
    expect(DATA_BUILD_STAGE).toBe('db-implementation');
    expect(tabsFor(detail(doc), null, DATA_DESIGN_STAGE)).toEqual(['data', 'documents']);
    expect(tabsFor(detail([]), null, DATA_DESIGN_STAGE)).toEqual(['data']);
    expect(tabsFor(detail(doc, ['src/']), null, DATA_BUILD_STAGE)).toEqual(['data']);
    expect(tabsFor(detail([]), null, DATA_BUILD_STAGE)).toEqual(['data']);
    expect(tabsFor(detail(doc), null, 'implementation-plan') as string[]).not.toContain('data');
    expect(tabsFor(detail(doc), null, null) as string[]).not.toContain('data');
  });

  it('gives the build phase only What was built, with or without generated files', () => {
    const all = [...outputs, out('build', 'worker-implementation')];
    expect(tabsFor(detail(all, ['src/']), null, 'worker-implementation')).toEqual(['build']);
    expect(tabsFor(detail(all), null, 'worker-implementation')).toEqual(['build']);
    expect(tabsFor(detail(outputs, ['src/']), null, 'worker-implementation')).toEqual([]);
  });

  it('gives the code phase the code tab only, even before any file exists and when a checks report exists', () => {
    const all = [...outputs, out('checks', 'validation')];
    expect(tabsFor(detail(all, ['src/']), null, 'validation')).toEqual(['code']);
    expect(tabsFor(detail(all), null, 'validation')).toEqual(['code']);
    expect(tabsFor(detail(outputs), null, 'validation')).toEqual(['code']);
  });

  it('never offers a checks tab, for any stage or with no stage chosen', () => {
    const all = [...outputs, out('build', 'worker-implementation'), out('screens', 'frontend-ui'), out('checks', 'validation')];
    for (const id of [null, 'implementation-plan', 'worker-implementation', 'frontend-ui', 'validation', 'live-check']) {
      expect(tabsFor(detail(all, ['src/']), null, id) as string[]).not.toContain('checks');
    }
  });

  it('gives the tests phase the tests tab only, and no other phase gets it', () => {
    const all = [...outputs, out('build', 'worker-implementation'), out('screens', 'frontend-ui'), out('checks', 'validation')];
    expect(TESTS_STAGE).toBe('tests');
    expect(tabsFor(detail(all, ['src/']), null, TESTS_STAGE)).toEqual(['tests']);
    expect(tabsFor(detail([]), null, TESTS_STAGE)).toEqual(['tests']);
    for (const id of [null, 'implementation-plan', 'worker-implementation', 'frontend-ui', 'validation', 'live-check']) {
      expect(tabsFor(detail(all, ['src/']), null, id) as string[]).not.toContain('tests');
    }
  });

  it('gives the live run its own tab and nothing else, even when it has outputs of its own', () => {
    expect(tabsFor(detail(outputs, ['src/']), null, 'live-check')).toEqual(['live']);
    expect(tabsFor(detail([]), null, 'live-check')).toEqual(['live']);
    expect(tabsFor(detail([out('screens', 'live-check')]), null, 'live-check')).toEqual(['live']);
  });

  it('gives the screens phase its own tab, and nothing from other phases', () => {
    const all = [...outputs, out('screens', 'frontend-ui'), out('checks', 'validation')];
    expect(tabsFor(detail(all, ['src/']), null, 'frontend-ui')).toEqual(['screens']);
    expect(tabsFor(detail(all, ['src/']), null, 'workflow-spec')).toEqual(['documents']);
  });

  it('lists every output but no code and no application when no phase is chosen', () => {
    const all = [...outputs, out('build', 'worker-implementation'), out('screens', 'frontend-ui'), out('checks', 'validation')];
    const tabs = tabsFor(detail(all, ['src/']), null, null);
    expect(tabs).toEqual(['documents', 'graph', 'build', 'screens']);
    expect(tabs).not.toContain('code');
    expect(tabs as string[]).not.toContain('application');
  });

  it('counts the draft waiting for approval as that phase\'s document', () => {
    const approval = { stageId: 'bpmn', stageLabel: 'Process design', version: 1, documentTitle: 'Process', documentPath: '.agents/x-v1.bpmn', versions: [] };
    expect(tabsFor(detail([]), approval, 'bpmn')).toEqual(['diagram']);
    expect(tabsFor(detail([]), approval, 'workflow-spec')).toEqual([]);
  });
});

describe('nothingToShow', () => {
  it('explains skipped, not started and empty phases', () => {
    expect(nothingToShow(stage({ status: 'skipped', note: 'No database needed' }))).toBe('Data design was skipped: no database needed.');
    expect(nothingToShow(stage({ status: 'pending' }))).toBe('Data design has not started yet.');
    expect(nothingToShow(stage({ status: 'done' }))).toBe('Data design has nothing to open yet.');
  });
});

describe('withTestResults', () => {
  const rows: StageView[] = [stage({ id: 'validation', label: 'Code', status: 'done' }), stage({ id: TESTS_STAGE, label: 'Tests', status: 'pending' }), stage({ id: 'live-check', label: 'Live run' })];
  const report = (over: Partial<TestsReport>): TestsReport => ({ updatedAt: null, running: false, summary: { passed: 0, failed: 0, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0, ...over });
  const status = (r: TestsReport | null) => withTestResults(rows, r).find((s) => s.id === TESTS_STAGE)!;

  it('leaves the stages alone before the results are known or while there are none', () => {
    expect(withTestResults(rows, null)).toBe(rows);
    expect(withTestResults(rows, report({}))).toBe(rows);
  });

  it('shows Tests done when results exist and none failed, and failed with a plain note otherwise', () => {
    expect(status(report({ summary: { passed: 3, failed: 0, skipped: 0 } }))).toMatchObject({ status: 'done', note: null });
    expect(status(report({ summary: { passed: 3, failed: 1, skipped: 0 } }))).toMatchObject({ status: 'failed', note: 'Some tests are failing' });
    expect(status(report({ summary: { passed: 3, failed: 0, skipped: 0 }, scenarios: [{ id: 'a', name: 'A', status: 'failed' }] }))).toMatchObject({ status: 'failed' });
  });

  it('never lets live results override a Tests row that waits for the security review', () => {
    const waiting: StageView[] = [...rows.slice(0, 1), stage({ id: TESTS_STAGE, label: 'Tests', status: 'pending', blocked: true, note: 'Waiting for the security review' }), rows[2]];
    expect(withTestResults(waiting, report({ summary: { passed: 3, failed: 1, skipped: 0 } }))).toEqual(waiting);
  });

  it('changes no other stage', () => {
    const next = withTestResults(rows, report({ summary: { passed: 1, failed: 0, skipped: 0 } }));
    expect(next.filter((s) => s.id !== TESTS_STAGE)).toEqual(rows.filter((s) => s.id !== TESTS_STAGE));
  });
});
