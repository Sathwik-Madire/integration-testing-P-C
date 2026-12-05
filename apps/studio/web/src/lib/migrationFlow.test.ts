import { describe, expect, it } from 'vitest';
import type { MigrationGraph } from '../../../shared/types';
import { buildMigrationFlow } from './migrationFlow';

const node = (id: string, kind: MigrationGraph['nodes'][number]['kind'], label: string, process: string | null = 'P') => ({ id, kind, label, process });
const graph: MigrationGraph = {
  nodes: [node('proc', 'process', 'Pay'), node('end', 'end', 'Done'), node('task', 'task', 'Charge'), node('start', 'start', 'Begin'), node('code', 'code', 'ChargeDelegate', null), node('form', 'form', 'Form pay', null)],
  edges: [
    { from: 'start', to: 'task', rel: 'next' }, { from: 'task', to: 'end', rel: 'next' },
    { from: 'task', to: 'code', rel: 'implemented-by' }, { from: 'start', to: 'form', rel: 'uses-form' },
  ],
};

describe('buildMigrationFlow', () => {
  const flow = buildMigrationFlow(graph);
  const at = (id: string) => flow.nodes.find((n) => n.id === id)!;

  it('puts each process in its own lane with its steps in the order of the flow, whatever order they were listed in', () => {
    expect(flow.lanes[0].label).toBe('Pay');
    const xs = ['start', 'task', 'end'].map((id) => at(id).position.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(new Set(xs).size).toBe(3);
    expect(at('start').position.y).toBe(at('end').position.y);
  });

  it('puts code and forms in lanes of their own, under the first step that uses them', () => {
    expect(flow.lanes.map((l) => l.label)).toEqual(['Pay', 'Code and topics', 'Forms']);
    expect(at('code').position.x).toBe(at('task').position.x);
    expect(at('form').position.x).toBe(at('start').position.x);
    expect(at('code').position.y).toBeGreaterThan(at('task').position.y);
  });

  it('draws the flow with solid lines and the links to code and forms dashed and named', () => {
    const edge = (from: string, to: string) => flow.edges.find((e) => e.from === from && e.to === to)!;
    expect(edge('start', 'task').dashed).toBe(false);
    expect(edge('task', 'code')).toMatchObject({ dashed: true, label: 'runs' });
    expect(edge('start', 'form')).toMatchObject({ dashed: true, label: 'shows' });
  });

  it('draws nothing for an empty project', () => {
    expect(buildMigrationFlow({ nodes: [], edges: [] })).toEqual({ nodes: [], edges: [], lanes: [] });
  });
});
