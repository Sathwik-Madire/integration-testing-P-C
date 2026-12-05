import { describe, expect, it } from 'vitest';
import type { ProjectDetail, StageView } from '../../../shared/types';
import { tabsFor } from './phase';

const stage = (over: Partial<StageView>): StageView => ({ id: 'x', label: 'Stage', status: 'pending', version: null, note: null, ...over });
const migration = (stages: StageView[]): ProjectDetail => ({
  summary: { slug: 's', name: 'S', engine: 'migration', createdAt: '', currentStage: null, done: 0, total: 3, run: 'idle', needsYou: false },
  files: [], stages, approval: null, outputs: [], app: null,
});
const stages = [stage({ id: 'inventory-graph', status: 'done' }), stage({ id: 'assessment', status: 'done' }), stage({ id: 'models', status: 'active' }), stage({ id: 'readiness', status: 'pending' })];

describe('tabsFor a Camunda 7 to 8 migration', () => {
  it('shows the graph of the Camunda 7 project with the first stage only', () => {
    expect(tabsFor(migration(stages), null, 'inventory-graph')).toContain('graph');
    expect(tabsFor(migration(stages), null, 'assessment')).not.toContain('graph');
    expect(tabsFor(migration(stages), null, 'models')).not.toContain('graph');
    expect(tabsFor(migration(stages), null, 'readiness')).not.toContain('graph');
  });

  it('keeps the tests tab on every stage', () => {
    for (const id of ['inventory-graph', 'assessment', 'models', 'readiness']) expect(tabsFor(migration(stages), null, id)).toContain('verification');
  });

  it('shows the migration report on the last stage only, and on the overview once every stage is finished', () => {
    expect(tabsFor(migration(stages), null, 'readiness')).toContain('migration');
    expect(tabsFor(migration(stages), null, 'assessment')).not.toContain('migration');
    expect(tabsFor(migration(stages), null, 'models')).not.toContain('migration');
    expect(tabsFor(migration(stages), null, null)).not.toContain('migration');
    expect(tabsFor(migration(stages.map((s) => ({ ...s, status: 'done' as const }))), null, null)).toContain('migration');
  });
});
