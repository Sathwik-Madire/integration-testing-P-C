import dagre from '@dagrejs/dagre';
import { CARD, type FlowData, type FlowEdge, type FlowKind, type FlowNode } from './flowGraph';
import { workflowLabel, type PegaEdge, type PegaNode, type PegaWorkflow } from './pegaGraph';

const KIND_OF: Record<string, FlowKind> = { start: 'start', end: 'end', decision: 'decision', subprocess: 'subprocess' };
export const pegaKind = (n: PegaNode): FlowKind => KIND_OF[n.type] ?? 'step';

/** A value the graph states, as a short phrase; nothing when it is empty. */
const phrase = (v: unknown): string | null => {
  if (typeof v === 'string' && v.trim() !== '') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

/** The deadline facts a step carries, in words. Only what the source states: a step with no `sla` says nothing and nothing is invented. */
export function slaBadges(n: PegaNode): string[] {
  const sla = n.sla;
  if (!sla || typeof sla !== 'object') return [];
  const goal = phrase(sla.goal);
  const deadline = phrase(sla.deadline);
  const late = phrase(sla.passedDeadline);
  const urgency = phrase(sla.urgency);
  return [
    ...(goal ? [`Goal: ${goal}`] : []),
    ...(deadline ? [`Deadline: ${deadline}`] : []),
    ...(late ? [`After the deadline: ${late}`] : []),
    ...(urgency ? [`Urgency: ${urgency}`] : []),
  ];
}

/** A fact a person added to a step, in words for its card. It says plainly that nobody has checked it yet. */
export const addedBadge = (f: { summary: string; refused?: boolean }): string => `${f.summary} (needs review)`;

/** The facts a person added, as card badges by the step they belong to (its flow and its title). Entries that were refused or are not tied to a step are left out. */
export function addedBadges(facts: { summary: string; workflow: string; step: string; refused: boolean }[] | undefined, workflow: PegaWorkflow): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const names = new Set([workflow.display_name, workflow.flow_name, workflow.id].filter((x): x is string => typeof x === 'string' && x !== ''));
  for (const f of facts ?? []) {
    if (f.refused || f.step === '' || f.summary === '' || !names.has(f.workflow)) continue;
    out.set(f.step, [...(out.get(f.step) ?? []), addedBadge(f)]);
  }
  return out;
}

/** What the condition of a connection says, in words (the graph keeps it as text or as an object with a label). */
export function conditionText(c: unknown): string | undefined {
  if (typeof c === 'string') return phrase(c) ?? undefined;
  if (typeof c === 'object' && c !== null) {
    const o = c as Record<string, unknown>;
    return phrase(o.label) ?? phrase(o.text) ?? phrase(o.expression) ?? phrase(o.name) ?? undefined;
  }
  return undefined;
}

export const pegaTitle = (n: PegaNode): string => n.display_name || n.name || n.id;
export const edgeKey = (e: PegaEdge): string => e.id ?? `${e.from}>${e.to}`;

/** The laid-out cards and lines of each workflow, kept so opening and closing groups never lays a workflow out twice. */
const laidOut = new WeakMap<PegaWorkflow, FlowData>();

/** One workflow as cards and lines, laid out left to right with room for the condition labels on the lines. */
export function buildPegaFlow(w: PegaWorkflow, added?: Map<string, string[]>): FlowData {
  let base = laidOut.get(w);
  if (!base) {
    base = layOut(w);
    laidOut.set(w, base);
  }
  if (!added || added.size === 0) return base;
  return { ...base, nodes: base.nodes.map((n) => (added.has(n.title) ? { ...n, badges: [...n.badges, ...(added.get(n.title) as string[])] } : n)) };
}

function layOut(w: PegaWorkflow): FlowData {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: 44, ranksep: 110, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  const ids = new Set(w.nodes.map((n) => n.id));
  w.nodes.forEach((n) => g.setNode(n.id, { ...CARD }));
  const edges: FlowEdge[] = [];
  const used = new Set<string>();
  w.edges.forEach((e) => {
    if (!ids.has(e.from) || !ids.has(e.to)) return;
    g.setEdge(e.from, e.to);
    let id = edgeKey(e);
    // Two lines between the same cards still need their own identity.
    for (let i = 2; used.has(id); i++) id = `${edgeKey(e)}#${i}`;
    used.add(id);
    edges.push({ id, from: e.from, to: e.to, label: conditionText(e.condition) });
  });
  dagre.layout(g);
  const nodes: FlowNode[] = w.nodes.map((n) => {
    const p = g.node(n.id);
    return { id: n.id, kind: pegaKind(n), title: pegaTitle(n), position: { x: p.x - CARD.width / 2, y: p.y - CARD.height / 2 }, confidence: typeof n.confidence === 'number' ? n.confidence : null, badges: slaBadges(n) };
  });
  return { nodes, edges, lanes: [] };
}

/** How a card of one workflow is named when every workflow is on one canvas: the workflow first, so two workflows never share an id. */
export const groupedId = (workflowId: string, id: string): string => `${workflowId}::${id}`;
/** The card that stands for a whole workflow. */
export const groupCardId = (workflowId: string): string => `group::${workflowId}`;
/** The workflow and the step or line an id of the all-workflows canvas names; the group card has no step. */
export function ungroupedId(id: string): { workflow: string; id: string | null } | null {
  if (id.startsWith('group::')) return { workflow: id.slice('group::'.length), id: null };
  const at = id.indexOf('::');
  return at > 0 ? { workflow: id.slice(0, at), id: id.slice(at + 2) } : null;
}

const GROUP_GAP = 28;

/**
 * Every workflow on one canvas, stacked top to bottom. A workflow is one card (its name and step count) that opens in place, in a band of its own, to show its steps and
 * lines, or closes again. `matches` (a step's id of the all-workflows canvas) marks the steps a search found, so a closed workflow can say how many it holds.
 */
export function buildPegaGroups(workflows: PegaWorkflow[], expanded: ReadonlySet<string>, added: (w: PegaWorkflow) => Map<string, string[]> | undefined, matching?: ReadonlySet<string>): FlowData {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const lanes: FlowData['lanes'] = [];
  let y = 0;
  for (const w of workflows) {
    const open = expanded.has(w.id) && w.nodes.length > 0;
    const found = matching ? w.nodes.filter((n) => matching.has(groupedId(w.id, n.id))).length : 0;
    const head: FlowNode = {
      id: groupCardId(w.id), kind: 'workflow', title: workflowLabel(w), position: { x: 0, y }, confidence: null,
      badges: matching ? [found === 1 ? '1 step matches' : `${found} steps match`] : [],
      group: { expanded: open, steps: w.nodes.length, connections: w.edges.length },
    };
    nodes.push(head);
    if (!open) {
      y += CARD.height + GROUP_GAP;
      continue;
    }
    const inner = buildPegaFlow(w, added(w));
    const top = y + CARD.height + 24;
    const height = Math.max(0, ...inner.nodes.map((n) => n.position.y + CARD.height)) + 20;
    for (const n of inner.nodes) nodes.push({ ...n, id: groupedId(w.id, n.id), position: { x: n.position.x, y: n.position.y + top } });
    for (const e of inner.edges) edges.push({ ...e, id: groupedId(w.id, e.id), from: groupedId(w.id, e.from), to: groupedId(w.id, e.to) });
    lanes.push({ label: `${workflowLabel(w)}: ${w.nodes.length} steps`, y: top - 8, height: height + 16 });
    y = top + height + GROUP_GAP;
  }
  return { nodes, edges, lanes };
}
