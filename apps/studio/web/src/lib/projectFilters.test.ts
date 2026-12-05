import { describe, expect, it } from 'vitest';
import type { ProjectSummary } from '../../../shared/types';
import { ALL, filtersFor, FROM_PEGA, kindOf, matches, MIGRATION } from './projectFilters';

const project = (over: Partial<ProjectSummary>): ProjectSummary => ({ slug: 'p', name: 'P', engine: 'camunda', createdAt: '', currentStage: null, done: 0, total: 1, run: 'idle', needsYou: false, ...over });
const own = ['migration'];

describe('project filters', () => {
  it('lists a Pega project under Pega to Camunda while it is in its Pega steps and after its plan was handed over', () => {
    expect(kindOf(project({ engine: 'pega-camunda7', pega: true }), own)).toBe(FROM_PEGA);
    expect(kindOf(project({ engine: 'pega-camunda7', pegaOrigin: true }), own)).toBe(FROM_PEGA);
    expect(kindOf(project({ engine: 'pega-camunda8', pegaOrigin: true }), own)).toBe(FROM_PEGA);
  });

  it('keeps the migration, each End to End engine and Pega projects apart', () => {
    const list = [
      project({ slug: 'a', engine: 'camunda' }), project({ slug: 'b', engine: 'camunda7' }), project({ slug: 'c', engine: 'migration' }),
      project({ slug: 'd', engine: 'pega-camunda7', pegaOrigin: true }), project({ slug: 'e', engine: 'pega-camunda8', pega: true }),
    ];
    const names = (f: string) => list.filter((p) => matches(p, f, own)).map((p) => p.slug);
    expect(names(ALL)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(names('camunda')).toEqual(['a']);
    expect(names('camunda7')).toEqual(['b']);
    expect(names(MIGRATION)).toEqual(['c']);
    expect(names(FROM_PEGA)).toEqual(['d', 'e']);
  });

  it('names each pill for what it holds and shows Pega and the migration only when offered or present', () => {
    const engines = [{ id: 'camunda', label: 'Camunda 8' }, { id: 'camunda7', label: 'Camunda 7' }];
    expect(filtersFor(engines, true, true).map((f) => f.label)).toEqual(['All', 'Camunda 8 End to End', 'Camunda 7 End to End', 'Pega to Camunda', 'Camunda 7 to 8 migration']);
    expect(filtersFor(engines, false, false).map((f) => f.label)).toEqual(['All', 'Camunda 8 End to End', 'Camunda 7 End to End']);
    expect(filtersFor(engines, false, false, [project({ pegaOrigin: true })]).map((f) => f.id)).toContain(FROM_PEGA);
  });
});
