/** What every graph view draws, whatever it was built from: cards, the lines between them and optional swimlanes. Pure data and pure helpers. */

export type FlowKind = 'actor' | 'step' | 'decision' | 'connector' | 'question' | 'start' | 'end' | 'subprocess' | 'workflow' | 'other';

export interface FlowNode {
  id: string;
  kind: FlowKind;
  /** What the card says, in plain words. */
  title: string;
  position: { x: number; y: number };
  /** A subtle 0 to 1 certainty, or null when the source does not give one. */
  confidence: number | null;
  /** Short facts shown on the card: deadlines, goals, status. Only what the source states. */
  badges: string[];
  /** Set on the card that stands for a whole workflow: it opens to show the workflow's steps in place, or closes to one card. */
  group?: { expanded: boolean; steps: number; connections: number };
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  /** The condition of the branch, in words, or nothing. */
  label?: string;
  /** A line that is not a step-to-step flow (for example "needs a decision"). */
  dashed?: boolean;
}

export interface FlowLane {
  label: string;
  /** Where the band starts; a little left of the first card when not given. */
  x?: number;
  y: number;
  height: number;
}

export interface FlowData {
  nodes: FlowNode[];
  edges: FlowEdge[];
  lanes: FlowLane[];
}

export const CARD = { width: 196, height: 68 };

/** How each kind is named to the person, and the colour of its card edge (the colour never carries the meaning alone: every card also says its kind). */
export const KIND: Record<FlowKind, { word: string; plural: string; color: string }> = {
  actor: { word: 'Person or system', plural: 'People and systems', color: '#6b5ca5' },
  step: { word: 'Step', plural: 'Steps', color: '#3d6fa3' },
  decision: { word: 'Decision', plural: 'Decisions', color: '#b7791f' },
  connector: { word: 'Link to another system', plural: 'Links to other systems', color: '#2f7d4f' },
  question: { word: 'Open question', plural: 'Open questions', color: '#a33a3a' },
  start: { word: 'Start', plural: 'Starts', color: '#2f7d4f' },
  end: { word: 'End', plural: 'Ends', color: '#a33a3a' },
  subprocess: { word: 'Sub-process', plural: 'Sub-processes', color: '#4a5fa8' },
  workflow: { word: 'Workflow', plural: 'Workflows', color: '#5b4a8f' },
  other: { word: 'Step', plural: 'Steps', color: '#7a746a' },
};

/** "92%", or nothing when there is no number. */
export const percent = (c: number | null | undefined): string | null => (typeof c === 'number' && Number.isFinite(c) ? `${Math.round(Math.max(0, Math.min(1, c)) * 100)}%` : null);

/** Everything on the way to a card and everything that follows it, following the lines in the right direction. The card itself is in both. */
export function pathOf(id: string, edges: FlowEdge[]): { upstream: Set<string>; downstream: Set<string> } {
  const walk = (start: string, next: (e: FlowEdge) => [string, string]): Set<string> => {
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const at = queue.shift() as string;
      for (const e of edges) {
        const [from, to] = next(e);
        if (from === at && !seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    return seen;
  };
  return { upstream: walk(id, (e) => [e.to, e.from]), downstream: walk(id, (e) => [e.from, e.to]) };
}

/** The card nearest to `from` in a direction, or null: how the arrow keys move around the graph. */
export function neighbour(from: string, nodes: FlowNode[], direction: 'left' | 'right' | 'up' | 'down'): string | null {
  const here = nodes.find((n) => n.id === from);
  if (!here) return nodes[0]?.id ?? null;
  const dx = direction === 'right' ? 1 : direction === 'left' ? -1 : 0;
  const dy = direction === 'down' ? 1 : direction === 'up' ? -1 : 0;
  let best: { id: string; score: number } | null = null;
  for (const n of nodes) {
    if (n.id === from) continue;
    const ax = (n.position.x - here.position.x) * dx;
    const ay = (n.position.y - here.position.y) * dy;
    const along = dx !== 0 ? ax : ay;
    if (along <= 0) continue;
    const across = Math.abs(dx !== 0 ? n.position.y - here.position.y : n.position.x - here.position.x);
    const score = along + across * 2;
    if (!best || score < best.score) best = { id: n.id, score };
  }
  return best?.id ?? null;
}

/** One line per card in reading order, with where it leads, in plain sentences: the list view, for a screen reader and for anyone who prefers text. */
export interface ListRow {
  id: string;
  kind: FlowKind;
  title: string;
  facts: string[];
  next: string[];
}

export function listRows(data: FlowData, visible?: Set<string>): ListRow[] {
  const title = new Map(data.nodes.map((n) => [n.id, n.title]));
  const ordered = [...data.nodes].sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);
  return ordered
    .filter((n) => !visible || visible.has(n.id))
    .map((n) => ({
      id: n.id,
      kind: n.kind,
      title: n.title,
      facts: [...(percent(n.confidence) ? [`${percent(n.confidence)} sure`] : []), ...n.badges],
      next: data.edges
        .filter((e) => e.from === n.id && title.has(e.to))
        .map((e) => `${e.dashed ? 'Needs: ' : e.label ? `If ${e.label}: ` : 'Then: '}${title.get(e.to)}`),
    }));
}
