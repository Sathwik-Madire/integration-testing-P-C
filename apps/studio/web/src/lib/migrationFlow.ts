import { CARD, type FlowData, type FlowEdge, type FlowKind, type FlowLane, type FlowNode } from './flowGraph';
import type { MigrationGraph, MigrationGraphNode } from '../../../shared/types';

/** How each card of the Camunda 7 project's graph is drawn: the shared card kinds, so the colours and words match every other graph. */
const KIND_OF: Record<MigrationGraphNode['kind'], FlowKind> = {
  process: 'workflow', start: 'start', end: 'end', decision: 'decision', task: 'step', person: 'actor', code: 'connector', form: 'other', error: 'question',
};
export const migrationKind = (n: MigrationGraphNode): FlowKind => KIND_OF[n.kind];

const LANE_H = 104;
const COL_W = CARD.width + 56;
const LANE_PAD = (LANE_H - CARD.height) / 2;

/**
 * Lays the Camunda 7 project out so each process reads left to right: one lane per process (its steps in flow order, one column per step),
 * then one lane for the code and topics that run them, one for forms and one for errors. Only "then" lines inside a process and the lines
 * from a step to its code or form are drawn.
 */
export function buildMigrationFlow(graph: MigrationGraph): FlowData {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const nextOf = new Map<string, string[]>();
  for (const e of graph.edges) if (e.rel === 'next') nextOf.set(e.from, [...(nextOf.get(e.from) ?? []), e.to]);
  const processes = graph.nodes.filter((n) => n.kind === 'process');
  const lanes: FlowLane[] = [];
  const nodes: FlowNode[] = [];
  const column = new Map<string, number>();
  const make = (n: MigrationGraphNode, col: number, lane: number): FlowNode => ({ id: n.id, kind: migrationKind(n), title: n.label, position: { x: col * COL_W, y: lane * LANE_H + LANE_PAD }, confidence: null, badges: [] });

  processes.forEach((p, lane) => {
    lanes.push({ label: p.label, x: -COL_W - 20, y: lane * LANE_H, height: LANE_H });
    // The steps of this process, in the order the flow reaches them: a start first, then breadth-first along "next"; anything not reached follows.
    const members = graph.nodes.filter((n) => n.process === p.process && n.id !== p.id && ['start', 'end', 'decision', 'task', 'person'].includes(n.kind));
    const ordered: MigrationGraphNode[] = [];
    const seen = new Set<string>();
    const queue = members.filter((n) => n.kind === 'start').map((n) => n.id);
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      const n = byId.get(id);
      if (n && n.process === p.process) ordered.push(n);
      for (const next of nextOf.get(id) ?? []) queue.push(next);
    }
    for (const n of members) if (!seen.has(n.id)) ordered.push(n);
    nodes.push(make(p, -1, lane));
    ordered.forEach((n, i) => { column.set(n.id, i); nodes.push(make(n, i, lane)); });
  });

  // Code and topics sit under the first step that uses them; forms and errors likewise, each in a lane of its own.
  const groups: { label: string; kind: MigrationGraphNode['kind'] }[] = [
    { label: 'Code and topics', kind: 'code' }, { label: 'Forms', kind: 'form' }, { label: 'Errors', kind: 'error' },
  ];
  for (const g of groups) {
    const items = graph.nodes.filter((n) => n.kind === g.kind);
    if (items.length === 0) continue;
    const lane = lanes.length;
    lanes.push({ label: g.label, x: -COL_W - 20, y: lane * LANE_H, height: LANE_H });
    const taken = new Set<number>();
    items.forEach((n, i) => {
      const users = graph.edges.filter((e) => e.to === n.id && column.has(e.from)).map((e) => column.get(e.from) as number).sort((a, b) => a - b);
      let col = users.length > 0 ? users[0] : i;
      while (taken.has(col)) col++;
      taken.add(col);
      nodes.push(make(n, col, lane));
    });
  }

  const placed = new Set(nodes.map((n) => n.id));
  const edges: FlowEdge[] = graph.edges
    .filter((e) => placed.has(e.from) && placed.has(e.to))
    .map((e, i) => ({ id: `m${i}-${e.from}-${e.to}`, from: e.from, to: e.to, dashed: e.rel !== 'next', ...(e.rel === 'implemented-by' ? { label: 'runs' } : e.rel === 'uses-form' ? { label: 'shows' } : {}) }));
  return { nodes, edges, lanes };
}
