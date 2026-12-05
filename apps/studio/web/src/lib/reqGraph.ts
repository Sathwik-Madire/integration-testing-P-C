import { CARD, type FlowData, type FlowEdge, type FlowKind, type FlowLane, type FlowNode } from './flowGraph';

/** The requirements graph as Studio's server sends it (see server/src/graph-data.ts): only the fields the page reads. */
export interface ReqSource { ref: string; page?: number | null; line?: number | null; fragment?: string; confidence?: number }
export interface ReqNode {
  id: string;
  type: string;
  label?: string;
  text?: string;
  summary?: string;
  seq?: number;
  actors?: string[];
  rules?: string[];
  openItems?: { text: string; severity: string }[];
  sources?: ReqSource[];
  resolutionStatus?: string;
  severity?: string;
  protocol?: string;
  direction?: string;
  targetSystem?: string;
  classificationReason?: string;
  inputs?: string[];
  outputs?: string[];
  relatedNodes?: string[];
}
export interface ReqEdge { from: string; to: string; rel?: string }
export interface ReqGraph { meta: { projectName: string; sources: { id: string; name: string }[] }; nodes: ReqNode[]; edges: ReqEdge[] }

const KIND_OF: Record<string, FlowKind> = { actor: 'actor', step: 'step', decision: 'decision', connector: 'connector', 'open-question': 'question' };
export const kindOf = (n: ReqNode): FlowKind => KIND_OF[n.type] ?? 'other';

const DIRECTION: Record<string, string> = { outbound: 'sends data out', inbound: 'receives data' };

/** What a card says: the thing itself in words, never its id. */
export function titleOf(n: ReqNode): string {
  if (n.type === 'step') return n.summary || n.id;
  if (n.type === 'open-question') return n.text || n.id;
  if (n.type === 'connector') return [n.targetSystem || 'Another system', n.direction ? DIRECTION[n.direction] ?? '' : ''].filter(Boolean).join(', ');
  return n.label || n.id;
}

/** How sure the sources are: the lowest certainty among the pieces of evidence, or null when there is none. */
export function confidenceOf(n: ReqNode): number | null {
  const values = (n.sources ?? []).map((s) => s.confidence).filter((c): c is number => typeof c === 'number');
  return values.length === 0 ? null : Math.min(...values);
}

export type StatusKind = 'settled' | 'open' | 'unchecked';
export const statusOf = (n: ReqNode): StatusKind => {
  const s = n.resolutionStatus ?? 'clean';
  return s === 'unresolved' ? 'open' : s === 'unverified' ? 'unchecked' : 'settled';
};
export const STATUS_WORD: Record<StatusKind, string> = { settled: 'Settled', open: 'Not settled yet', unchecked: 'Not checked yet' };

export type ConfidenceBand = 'low' | 'medium' | 'high' | 'unknown';
export const bandOf = (c: number | null): ConfidenceBand => (c === null ? 'unknown' : c < 0.7 ? 'low' : c < 0.9 ? 'medium' : 'high');
export const BAND_WORD: Record<ConfidenceBand, string> = { low: 'Low (under 70%)', medium: 'Medium (70% to 89%)', high: 'High (90% or more)', unknown: 'Not stated' };

const LANE_H = 104;
const COL_W = CARD.width + 56;
const LANE_PAD = (LANE_H - CARD.height) / 2;

/**
 * Lays the graph out so the flow reads left to right: one column per step in the order of the process, one swimlane per person or system
 * that performs steps, and below them one lane each for decisions, links to other systems and open questions. Only "then" lines between
 * consecutive steps and "needs a decision" lines are drawn; who performs a step is told by its lane.
 */
export function buildReqFlow(graph: ReqGraph): FlowData {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const steps = graph.nodes.filter((n) => n.type === 'step').sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const column = new Map(steps.map((s, i) => [s.id, i]));
  const laneNames: string[] = [];
  const laneOf = new Map<string, number>();
  for (const s of steps) {
    const actor = (s.actors ?? []).map((a) => byId.get(a)).find(Boolean);
    const name = actor ? titleOf(actor) : 'No person named';
    if (!laneNames.includes(name)) laneNames.push(name);
    laneOf.set(s.id, laneNames.indexOf(name));
  }
  const idle = graph.nodes.filter((n) => n.type === 'actor' && !laneNames.includes(titleOf(n)));
  const extra: { label: string; type: string }[] = [
    ...(idle.length > 0 ? [{ label: 'Not doing any step', type: 'actor' }] : []),
    { label: 'Decisions', type: 'decision' },
    { label: 'Links to other systems', type: 'connector' },
    { label: 'Open questions', type: 'open-question' },
  ];
  const laneX = -COL_W - 20;
  const lanes: FlowLane[] = laneNames.map((label, i) => ({ label, x: laneX, y: i * LANE_H, height: LANE_H }));
  const nodes: FlowNode[] = [];
  const make = (n: ReqNode, x: number, y: number): FlowNode => ({
    id: n.id, kind: kindOf(n), title: titleOf(n), position: { x, y: y + LANE_PAD }, confidence: confidenceOf(n),
    badges: statusOf(n) === 'settled' ? [] : [STATUS_WORD[statusOf(n)]],
  });
  for (const s of steps) nodes.push(make(s, (column.get(s.id) ?? 0) * COL_W, (laneOf.get(s.id) ?? 0) * LANE_H));
  // Each person or system heads its own lane, one column before the first step; one that performs no step gets a lane at the end.
  for (const n of graph.nodes.filter((x) => x.type === 'actor' && laneNames.includes(titleOf(x)))) nodes.push(make(n, -COL_W, laneNames.indexOf(titleOf(n)) * LANE_H));
  for (const group of extra) {
    const items = group.type === 'actor' ? idle : graph.nodes.filter((n) => n.type === group.type);
    if (items.length === 0) continue;
    const y = lanes.length * LANE_H;
    lanes.push({ label: group.label, x: laneX, y, height: LANE_H });
    // A decision sits under the first step that needs it; anything that would land on the same spot moves one column right.
    const taken = new Set<number>();
    items.forEach((n, i) => {
      const needing = graph.edges.filter((e) => e.to === n.id && column.has(e.from)).map((e) => column.get(e.from) as number).sort((a, b) => a - b);
      let col = group.type === 'decision' && needing.length > 0 ? needing[0] : i;
      while (taken.has(col)) col++;
      taken.add(col);
      nodes.push(make(n, col * COL_W, y));
    });
  }
  const edges: FlowEdge[] = [];
  steps.forEach((s, i) => {
    if (i > 0) edges.push({ id: `flow-${steps[i - 1].id}-${s.id}`, from: steps[i - 1].id, to: s.id });
  });
  for (const e of graph.edges) {
    if (e.rel === 'requires-decision' && byId.has(e.from) && byId.has(e.to)) edges.push({ id: `decision-${e.from}-${e.to}`, from: e.from, to: e.to, label: 'needs a decision', dashed: true });
  }
  return { nodes, edges, lanes };
}

export interface Filters {
  kinds: Set<FlowKind>;
  band: ConfidenceBand | 'all';
  status: StatusKind | 'all';
  search: string;
}
export const noFilters = (): Filters => ({ kinds: new Set(), band: 'all', status: 'all', search: '' });
export const isFiltering = (f: Filters): boolean => f.kinds.size > 0 || f.band !== 'all' || f.status !== 'all' || f.search.trim() !== '';

/** The cards that match every filter. With no filter set, every card matches. */
export function matching(graph: ReqGraph, f: Filters): Set<string> {
  const q = f.search.trim().toLowerCase();
  const hit = (n: ReqNode): boolean => {
    if (f.kinds.size > 0 && !f.kinds.has(kindOf(n))) return false;
    if (f.band !== 'all' && bandOf(confidenceOf(n)) !== f.band) return false;
    if (f.status !== 'all' && statusOf(n) !== f.status) return false;
    if (q === '') return true;
    return [titleOf(n), ...(n.rules ?? []), ...(n.sources ?? []).map((s) => s.fragment ?? '')].some((t) => t.toLowerCase().includes(q));
  };
  return new Set(graph.nodes.filter(hit).map((n) => n.id));
}

/** What the graph holds, counted by kind: steps first. */
export function counts(graph: ReqGraph): { kind: FlowKind; count: number }[] {
  const order: FlowKind[] = ['step', 'actor', 'decision', 'connector', 'question'];
  return order.map((kind) => ({ kind, count: graph.nodes.filter((n) => kindOf(n) === kind).length })).filter((c) => c.count > 0);
}
