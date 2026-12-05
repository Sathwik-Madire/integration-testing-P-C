import type { PegaGraph } from './pegaGraph';

/** The mind map of a Pega project, as the server's /pega-to-camunda/mindmap route sends it (see server/src/pega-mindmap.ts). */
export type MindCategoryId = 'cases' | 'flows' | 'decisions' | 'logic' | 'sla' | 'screens' | 'reports' | 'letters' | 'integration' | 'schedulers' | 'people' | 'data' | 'other';
export interface MindNode {
  id: string; parent: string | null; label: string; kind: string; category: MindCategoryId | 'root';
  itemId?: string; meta?: string;
  via?: { key: string; label: string; relation: string; workflow: string };
  more?: number;
}
export interface MindLink { id: string; from: string; to: string; kind: string; label?: string; workflow?: string; key?: string }
export interface MindMapData { version: 1; root: string; nodes: MindNode[]; links: MindLink[]; categories: { id: MindCategoryId; label: string; count: number }[]; totals: Record<string, number> }

/** One calm hue per category (all readable as a 2px line and as a text-bearing border on white). Shape and label carry the meaning too. */
export const CATEGORY_COLOR: Record<MindCategoryId | 'root', string> = {
  root: '#251f19', cases: '#9e5208', flows: '#2b6a9a', decisions: '#7b4ea3', logic: '#2e7a4b', sla: '#b0453a', screens: '#0f7c86', reports: '#8f6400',
  letters: '#a14a7a', integration: '#4a5fb0', schedulers: '#6b7a2a', people: '#5d6670', data: '#7a5a3a', other: '#8a8279',
};

export interface Placed { x: number; y: number; w: number; h: number; side: 1 | -1; depth: number }
export interface Layout { pos: Map<string, Placed>; children: Map<string, string[]>; bounds: { x0: number; y0: number; x1: number; y1: number } }

const SLOT = 34;
const GAP_X = 64;
export const nodeSize = (n: MindNode, depth: number): { w: number; h: number } => {
  const chars = Math.min(n.label.length, n.kind === 'application' ? 34 : 30);
  const base = depth === 0 ? 8.4 : depth === 1 ? 7.6 : 6.8;
  const w = Math.round(chars * base + (depth === 0 ? 40 : 34));
  return { w: Math.max(depth === 0 ? 120 : 64, w), h: depth === 0 ? 46 : depth === 1 ? 34 : 28 };
};

export const childrenOf = (data: MindMapData): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const n of data.nodes) if (n.parent !== null) { const l = out.get(n.parent); if (l) l.push(n.id); else out.set(n.parent, [n.id]); }
  const rank = new Map(data.categories.map((c, i) => [`cat:${c.id}`, i]));
  const top = out.get(data.root);
  if (top) top.sort((a, b) => (rank.get(a) ?? 99) - (rank.get(b) ?? 99));
  return out;
};

/** Depth of every node (root 0). */
export const depths = (data: MindMapData, kids = childrenOf(data)): Map<string, number> => {
  const d = new Map<string, number>([[data.root, 0]]);
  const stack = [data.root];
  while (stack.length) { const id = stack.pop()!; for (const c of kids.get(id) ?? []) { d.set(c, d.get(id)! + 1); stack.push(c); } }
  return d;
};

/** What starts closed: a small map opens fully (except long lists); a large one closes everything deeper than the second ring. */
export function initialCollapsed(data: MindMapData, kids = childrenOf(data)): Set<string> {
  const d = depths(data, kids);
  const closed = new Set<string>();
  const small = data.nodes.length <= 160;
  for (const n of data.nodes) {
    const k = kids.get(n.id)?.length ?? 0;
    if (k === 0) continue;
    if (small ? k > 14 && (d.get(n.id) ?? 0) >= 2 : (d.get(n.id) ?? 0) >= 2) closed.add(n.id);
  }
  return closed;
}

/** Left and right halves of the first ring, in order, balanced by how many rows each branch takes. */
function split(top: string[], weight: (id: string) => number): { right: string[]; left: string[] } {
  const total = top.reduce((s, id) => s + weight(id), 0);
  const right: string[] = []; const left: string[] = [];
  let acc = 0;
  for (const id of top) { if (acc + weight(id) / 2 <= total / 2 || right.length === 0) { right.push(id); acc += weight(id); } else left.push(id); }
  return { right, left };
}

/** A two-sided tidy tree: the root in the middle, branches to the right and the left, one row per visible leaf. */
export function layoutTree(data: MindMapData, collapsed: ReadonlySet<string>, kids = childrenOf(data)): Layout {
  const byId = new Map(data.nodes.map((n) => [n.id, n]));
  const visibleKids = (id: string): string[] => (collapsed.has(id) ? [] : kids.get(id) ?? []);
  const rows = new Map<string, number>();
  const count = (id: string): number => { const k = visibleKids(id); const r = k.length === 0 ? 1 : k.reduce((s, c) => s + count(c), 0); rows.set(id, r); return r; };
  const rootNode = byId.get(data.root)!;
  count(data.root);
  const pos = new Map<string, Placed>();
  const rs = nodeSize(rootNode, 0);
  pos.set(data.root, { x: -rs.w / 2, y: -rs.h / 2, w: rs.w, h: rs.h, side: 1, depth: 0 });
  const { right, left } = split(visibleKids(data.root), (id) => rows.get(id) ?? 1);
  for (const [ids, side] of [[right, 1], [left, -1]] as [string[], 1 | -1][]) {
    const total = ids.reduce((s, id) => s + (rows.get(id) ?? 1), 0);
    // Column widths per depth on this side.
    const colW: number[] = [];
    const walk = (id: string, depth: number): void => { const s = nodeSize(byId.get(id)!, depth); colW[depth] = Math.max(colW[depth] ?? 0, s.w); for (const c of visibleKids(id)) walk(c, depth + 1); };
    for (const id of ids) walk(id, 1);
    const colX: number[] = [];
    let edge = rs.w / 2 + GAP_X;
    for (let d = 1; d < colW.length; d++) { colX[d] = edge; edge += colW[d] + GAP_X; }
    let row = -total / 2;
    const place = (id: string, depth: number): number => {
      const k = visibleKids(id);
      const s = nodeSize(byId.get(id)!, depth);
      let cy: number;
      if (k.length === 0) { cy = (row + 0.5) * SLOT; row += 1; } else { const ys = k.map((c) => place(c, depth + 1)); cy = (ys[0] + ys[ys.length - 1]) / 2; }
      const x = side === 1 ? colX[depth] : -colX[depth] - colW[depth];
      // Labels hug the branch: the node sits at the near edge of its column.
      pos.set(id, { x: side === 1 ? x : x + colW[depth] - s.w, y: cy - s.h / 2, w: s.w, h: s.h, side, depth });
      return cy;
    };
    for (const id of ids) place(id, 1);
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pos.values()) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + p.w); y1 = Math.max(y1, p.y + p.h); }
  return { pos, children: kids, bounds: { x0, y0, x1, y1 } };
}

/** The cubic branch from a parent to a child: leaves the parent's near edge and enters the child's near edge horizontally. */
export function branchPath(a: Placed, b: Placed): string {
  const side = b.side;
  const ax = a.depth === 0 ? (side === 1 ? a.x + a.w : a.x) : side === 1 ? a.x + a.w : a.x;
  const ay = a.y + a.h / 2;
  const bx = side === 1 ? b.x : b.x + b.w;
  const by = b.y + b.h / 2;
  const mx = (ax + bx) / 2;
  return `M${ax.toFixed(1)} ${ay.toFixed(1)}C${mx.toFixed(1)} ${ay.toFixed(1)} ${mx.toFixed(1)} ${by.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
}

/** A dashed link between two nodes that are not parent and child. */
export function linkPath(a: Placed, b: Placed): string {
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 }; const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const ax = bc.x >= ac.x ? a.x + a.w : a.x; const bx = bc.x >= ac.x ? b.x : b.x + b.w;
  const bow = Math.max(40, Math.abs(bx - ax) / 2);
  const dir = bc.x >= ac.x ? 1 : -1;
  return `M${ax.toFixed(1)} ${ac.y.toFixed(1)}C${(ax + dir * bow).toFixed(1)} ${ac.y.toFixed(1)} ${(bx - dir * bow).toFixed(1)} ${bc.y.toFixed(1)} ${bx.toFixed(1)} ${bc.y.toFixed(1)}`;
}

/** The nearest ancestor of `id` that is drawn (a link to a hidden node ends on the branch that holds it). */
export function visibleAncestor(id: string, parentOf: Map<string, string | null>, pos: Map<string, Placed>): string | null {
  let cur: string | null | undefined = id;
  while (cur && !pos.has(cur)) cur = parentOf.get(cur);
  return cur ?? null;
}

export const ancestors = (id: string, parentOf: Map<string, string | null>): string[] => {
  const out: string[] = [];
  let cur = parentOf.get(id);
  while (cur) { out.push(cur); cur = parentOf.get(cur); }
  return out;
};

/** Collapsed set with the ancestors of every id opened. */
export function reveal(ids: Iterable<string>, collapsed: ReadonlySet<string>, parentOf: Map<string, string | null>): Set<string> {
  const next = new Set(collapsed);
  for (const id of ids) for (const a of ancestors(id, parentOf)) next.delete(a);
  return next;
}

/** Keyboard moves along the visible tree: outward to the first child, inward to the parent, up and down between siblings. */
export function moveFocus(key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown', id: string, layout: Layout, parentOf: Map<string, string | null>, collapsed: ReadonlySet<string>): string {
  const p = layout.pos.get(id);
  if (!p) return id;
  const kids = (collapsed.has(id) ? [] : layout.children.get(id) ?? []).filter((k) => layout.pos.has(k));
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const dir = key === 'ArrowRight' ? 1 : -1;
    if (p.depth === 0) return kids.find((k) => layout.pos.get(k)!.side === dir) ?? id;
    return dir === p.side ? kids[0] ?? id : parentOf.get(id) ?? id;
  }
  const parent = parentOf.get(id) ?? null;
  if (!parent) return id;
  const sibs = (layout.children.get(parent) ?? []).filter((k) => layout.pos.has(k) && layout.pos.get(k)!.side === p.side);
  return sibs[sibs.indexOf(id) + (key === 'ArrowDown' ? 1 : -1)] ?? id;
}

/** The nodes whose label (or meta) holds the words typed. */
export const searchNodes = (data: MindMapData, needle: string): string[] => {
  const q = needle.trim().toLowerCase();
  if (q.length < 2) return [];
  return data.nodes.filter((n) => n.label.toLowerCase().includes(q) || (n.meta ?? '').toLowerCase().includes(q)).map((n) => n.id);
};

export const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** A basic map built from the flows alone, for a project whose mind-map route is not available (for example after the hand-over). */
export function mindMapFromGraph(graph: PegaGraph, name: string): MindMapData {
  const nodes: MindNode[] = [{ id: 'app:root', parent: null, label: name, kind: 'application', category: 'root' }, { id: 'cat:flows', parent: 'app:root', label: 'Flows', kind: 'category', category: 'flows' }];
  const links: MindLink[] = [];
  for (const w of graph.workflows ?? []) {
    const wid = `wf:${w.id}`;
    nodes.push({ id: wid, parent: 'cat:flows', label: w.display_name || w.flow_name || w.id, kind: 'flow', category: 'flows', itemId: wid, meta: `${w.nodes.length} steps` });
    const out = new Map<string, typeof w.edges>();
    for (const e of w.edges) out.set(e.from, [...(out.get(e.from) ?? []), e]);
    const seen = new Set<string>();
    const sid = (id: string) => `step:${w.id}|${id}`;
    const cond = (c: unknown) => (typeof c === 'string' ? c : c && typeof c === 'object' ? String((c as Record<string, unknown>).label ?? (c as Record<string, unknown>).when ?? '') : '');
    const visit = (id: string, parent: string, via?: (typeof w.edges)[number]) => {
      const n = w.nodes.find((x) => x.id === id);
      if (!n || seen.has(id)) return;
      seen.add(id);
      nodes.push({ id: sid(id), parent, label: n.display_name || n.name || n.id, kind: n.type, category: 'flows', itemId: sid(id), via: via ? { key: via.id ?? `${via.from}>${via.to}`, label: cond(via.condition), relation: via.relationship ?? 'transition', workflow: w.id } : undefined });
      for (const e of out.get(id) ?? []) visit(e.to, sid(id), e);
    };
    const start = w.nodes.find((n) => n.type === 'start') ?? w.nodes[0];
    if (start) visit(start.id, wid);
    for (const n of w.nodes) visit(n.id, wid);
    for (const e of w.edges) if (!nodes.some((n) => n.via?.key === (e.id ?? `${e.from}>${e.to}`) && n.via.workflow === w.id)) links.push({ id: `link:${w.id}|${e.id ?? `${e.from}>${e.to}`}`, from: sid(e.from), to: sid(e.to), kind: 'flow', label: cond(e.condition), workflow: w.id, key: e.id ?? `${e.from}>${e.to}` });
  }
  return { version: 1, root: 'app:root', nodes, links, categories: [{ id: 'flows', label: 'Flows', count: nodes.length - 2 }], totals: { nodes: nodes.length } };
}
