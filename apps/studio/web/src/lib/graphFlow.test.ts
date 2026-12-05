import { describe, expect, it } from 'vitest';
import { listRows, neighbour, pathOf, type FlowData } from './flowGraph';
import { buildPegaFlow, conditionText, slaBadges } from './pegaFlow';
import { buildReqFlow, confidenceOf, counts, isFiltering, matching, noFilters, statusOf, titleOf, type ReqGraph } from './reqGraph';

const src = (confidence: number, fragment = 'Said so') => ({ ref: 'S1', page: 2, fragment, confidence });
const graph: ReqGraph = {
  meta: { projectName: 'Loan', sources: [{ id: 'S1', name: 'brd.md' }] },
  nodes: [
    { id: 'A1', type: 'actor', label: 'Clerk', sources: [src(0.9)] },
    { id: 'A2', type: 'actor', label: 'Manager', sources: [src(0.9)] },
    { id: 'R2', type: 'step', seq: 2, summary: 'Approve it', actors: ['A2'], sources: [src(0.6, 'Manager approves')], resolutionStatus: 'unresolved' },
    { id: 'R1', type: 'step', seq: 1, summary: 'Take the request', actors: ['A1'], sources: [src(0.95)] },
    { id: 'R3', type: 'step', seq: 3, summary: 'Tell the customer', actors: [], sources: [src(1)] },
    { id: 'D1', type: 'decision', label: 'Is it large?', sources: [src(0.8)] },
    { id: 'C1', type: 'connector', targetSystem: 'Credit bureau', direction: 'outbound', sources: [src(1)] },
    { id: 'Q1', type: 'open-question', text: 'Who signs?', sources: [src(1)], resolutionStatus: 'unresolved' },
  ],
  edges: [{ from: 'R1', to: 'A1', rel: 'performed-by' }, { from: 'R2', to: 'D1', rel: 'requires-decision' }, { from: 'R1', to: 'R2', rel: 'corroborates' }],
};

describe('buildReqFlow', () => {
  const flow = buildReqFlow(graph);
  const at = (id: string) => flow.nodes.find((n) => n.id === id)!.position;

  it('orders the steps left to right by their sequence, one column each', () => {
    expect(at('R1').x).toBeLessThan(at('R2').x);
    expect(at('R2').x).toBeLessThan(at('R3').x);
  });

  it('puts each step in the lane of the person who performs it, and the rest in lanes of their own', () => {
    expect(flow.lanes.map((l) => l.label)).toEqual(['Clerk', 'Manager', 'No person named', 'Decisions', 'Links to other systems', 'Open questions']);
    expect(at('R1').y).toBeLessThan(at('R2').y);
    expect(at('D1').y).toBeGreaterThan(at('R3').y);
  });

  it('heads each lane with its person or system, one column before the first step', () => {
    expect(at('A1').x).toBeLessThan(at('R1').x);
    expect(at('A1').y).toBe(at('R1').y);
    expect(at('A2').y).toBe(at('R2').y);
  });

  it('places a decision under the step that needs it', () => {
    expect(at('D1').x).toBe(at('R2').x);
  });

  it('draws a then-line between consecutive steps and a dashed line to a decision, and no line for who does a step', () => {
    expect(flow.edges.map((e) => [e.from, e.to, Boolean(e.dashed)])).toEqual([['R1', 'R2', false], ['R2', 'R3', false], ['R2', 'D1', true]]);
    expect(flow.edges.find((e) => e.dashed)?.label).toBe('needs a decision');
  });

  it('says things in words: titles, certainty and what is not settled', () => {
    expect(titleOf(graph.nodes[6])).toBe('Credit bureau, sends data out');
    expect(confidenceOf(graph.nodes[2])).toBe(0.6);
    expect(statusOf(graph.nodes[2])).toBe('open');
    expect(flow.nodes.find((n) => n.id === 'R2')?.badges).toEqual(['Not settled yet']);
    expect(counts(graph).map((c) => [c.kind, c.count])).toEqual([['step', 3], ['actor', 2], ['decision', 1], ['connector', 1], ['question', 1]]);
  });
});

describe('filters', () => {
  it('match everything when none is set', () => {
    expect(isFiltering(noFilters())).toBe(false);
    expect(matching(graph, noFilters()).size).toBe(graph.nodes.length);
  });
  it('narrow by kind, certainty, status and search, together', () => {
    expect([...matching(graph, { ...noFilters(), kinds: new Set(['decision']) })]).toEqual(['D1']);
    expect([...matching(graph, { ...noFilters(), band: 'low' })]).toEqual(['R2']);
    expect([...matching(graph, { ...noFilters(), status: 'open' })].sort()).toEqual(['Q1', 'R2']);
    expect([...matching(graph, { ...noFilters(), search: 'manager approves' })]).toEqual(['R2']);
    expect([...matching(graph, { ...noFilters(), status: 'open', search: 'sign' })]).toEqual(['Q1']);
  });
});

describe('path highlight and keyboard', () => {
  const flow: FlowData = buildReqFlow(graph);
  it('finds everything upstream and downstream of a step', () => {
    const p = pathOf('R2', flow.edges);
    expect([...p.upstream].sort()).toEqual(['R1', 'R2']);
    expect([...p.downstream].sort()).toEqual(['D1', 'R2', 'R3']);
  });
  it('moves to the nearest card in the direction of the arrow key', () => {
    expect(neighbour('R1', flow.nodes, 'right')).toBe('R2');
    expect(neighbour('R2', flow.nodes, 'left')).toBe('R1');
    expect(neighbour('R3', flow.nodes, 'right')).toBeNull();
  });
});

describe('list view', () => {
  it('reads the flow in order with where each step leads, and only what matches', () => {
    const rows = listRows(buildReqFlow(graph));
    expect(rows.find((r) => r.id === 'R1')).toMatchObject({ title: 'Take the request', next: ['Then: Approve it'] });
    expect(rows[0].kind).toBe('actor');
    expect(rows.find((r) => r.id === 'R2')?.next).toEqual(['Then: Tell the customer', 'Needs: Is it large?']);
    expect(rows.find((r) => r.id === 'R2')?.facts).toEqual(['60% sure', 'Not settled yet']);
    expect(listRows(buildReqFlow(graph), new Set(['D1'])).map((r) => r.id)).toEqual(['D1']);
  });
});

describe('Pega workflows', () => {
  const wf = {
    id: 'w', flow_name: 'Request', nodes: [
      { id: 'a', type: 'start', name: 'Begin' },
      { id: 'b', type: 'assignment', display_name: 'Review', confidence: 0.9, sla: { goal: '2 hours', deadline: '1 day', passedDeadline: 'Escalate to manager' } },
      { id: 'c', type: 'decision', name: 'Big?' },
      { id: 'd', type: 'end', name: 'Done' },
    ],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'd', condition: 'Amount over 100' }, { from: 'c', to: 'd', condition: { label: 'Otherwise' } }, { from: 'c', to: 'zzz' }],
  };
  const flow = buildPegaFlow(wf);
  it('lays the workflow out left to right with start and end markers, decisions and labelled branches', () => {
    const x = (id: string) => flow.nodes.find((n) => n.id === id)!.position.x;
    expect(x('a')).toBeLessThan(x('b'));
    expect(x('c')).toBeLessThan(x('d'));
    expect(flow.nodes.map((n) => n.kind)).toEqual(['start', 'step', 'decision', 'end']);
    expect(flow.edges.map((e) => e.label)).toEqual([undefined, undefined, 'Amount over 100', 'Otherwise']);
    expect(new Set(flow.edges.map((e) => e.id)).size).toBe(flow.edges.length);
  });
  it('shows deadline facts only when the step states them, and invents nothing', () => {
    expect(flow.nodes.find((n) => n.id === 'b')?.badges).toEqual(['Goal: 2 hours', 'Deadline: 1 day', 'After the deadline: Escalate to manager']);
    expect(flow.nodes.find((n) => n.id === 'a')?.badges).toEqual([]);
    expect(slaBadges({ id: 'x', type: 'assignment', sla: {} })).toEqual([]);
    expect(slaBadges({ id: 'x', type: 'assignment', sla: { goal: '', deadline: null } })).toEqual([]);
  });
  it('reads a condition kept as text or as an object', () => {
    expect([conditionText('x > 1'), conditionText({ text: 'Else' }), conditionText(7), conditionText(null)]).toEqual(['x > 1', 'Else', undefined, undefined]);
  });
  it('stays quick with 600 steps', () => {
    const many = { id: 'm', flow_name: 'Big', nodes: Array.from({ length: 600 }, (_, i) => ({ id: `n${i}`, type: 'assignment' })), edges: Array.from({ length: 599 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })) };
    const t = Date.now();
    expect(buildPegaFlow(many).nodes).toHaveLength(600);
    expect(Date.now() - t).toBeLessThan(4000);
  });
});
