import { describe, expect, it } from 'vitest';
import type { ProjectDetail, StageStatus, StageView } from '../../../shared/types';
import { showsPegaReport, tabsFor } from './phase';

const PEGA_ENGINES = ['pega-camunda7', 'pega-camunda8'];
/** A project whose stages are made up here: the count and the ids are generated, so nothing depends on a particular engine's list. */
const stagesOf = (count: number, status: StageStatus = 'pending'): StageView[] => Array.from({ length: count }, (_, i) => ({ id: `stage-${i}-${count}`, label: `Stage ${i}`, status, version: null, note: null }));
const detail = (engine: string, stages: StageView[], pega?: boolean): ProjectDetail => ({
  summary: { slug: 's', name: 'S', engine, createdAt: '', currentStage: null, done: 0, total: stages.length, run: 'idle', needsYou: false, ...(pega ? { pega: true } : {}) },
  files: [], stages, approval: null, outputs: [], app: null,
});

describe('the Migration report tab', () => {
  it.each(PEGA_ENGINES.flatMap((engine) => [3, 7, 11].map((n) => [engine, n] as const)))('is offered for %s with %i stages only on the last stage', (engine, n) => {
    const stages = stagesOf(n);
    for (const s of stages.slice(0, -1)) expect(tabsFor(detail(engine, stages), null, s.id)).not.toContain('pega-migration');
    expect(tabsFor(detail(engine, stages), null, stages[n - 1].id)).toContain('pega-migration');
  });

  it('is offered on the overview only when every stage is finished', () => {
    const open = stagesOf(5, 'pending');
    const finished = stagesOf(5).map((s, i) => ({ ...s, status: (i === 2 ? 'skipped' : 'done') as StageStatus }));
    expect(tabsFor(detail('pega-camunda8', open), null, null)).not.toContain('pega-migration');
    expect(tabsFor(detail('pega-camunda8', finished), null, null)).toContain('pega-migration');
    expect(tabsFor(detail('pega-camunda8', [...finished.slice(0, -1), { ...finished[4], status: 'active' }]), null, null)).not.toContain('pega-migration');
  });

  it('is absent, with no placeholder, when the project has no stages yet', () => {
    expect(showsPegaReport([], null)).toBe(false);
    expect(showsPegaReport([], 'x')).toBe(false);
  });

  it('is never offered for other engines or before the hand-over (a Pega project still in its own phase)', () => {
    const stages = stagesOf(4, 'done');
    const last = stages[3].id;
    expect(tabsFor(detail('camunda', stages), null, last)).not.toContain('pega-migration');
    expect(tabsFor(detail('migration', stages), null, last)).not.toContain('pega-migration');
    expect(tabsFor(detail('pega-camunda8', stages, true), null, last)).not.toContain('pega-migration');
  });
});
