import '@xyflow/react/dist/style.css';
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { ChevronDown, ChevronRight, List, Workflow } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { CARD, KIND, listRows, neighbour, pathOf, percent, type FlowData, type FlowKind, type FlowNode } from '../lib/flowGraph';
import { secondary } from '../lib/ui';

interface CardData extends Record<string, unknown> {
  node: FlowNode;
  state: 'normal' | 'selected' | 'on-path' | 'faded';
  /** Opens or closes the workflow this card stands for. */
  onToggle?: () => void;
}
interface LaneData extends Record<string, unknown> { label: string; height: number; width: number }

/** One card: its kind in words and colour, what it says, a quiet certainty and the facts the source states (deadlines, status). */
const Card = memo(function Card({ data }: NodeProps<Node<CardData>>) {
  const { node, state } = data;
  const style = KIND[node.kind];
  const sure = percent(node.confidence);
  const decision = node.kind === 'decision';
  const pill = node.kind === 'start' || node.kind === 'end';
  if (node.group) {
    const { expanded, steps, connections } = node.group;
    const Chevron = expanded ? ChevronDown : ChevronRight;
    const empty = steps === 0;
    return (
      <div style={{ width: CARD.width, height: CARD.height, borderColor: style.color, opacity: state === 'faded' ? 0.35 : 1 }} className="relative overflow-hidden rounded-[10px] border-2 bg-raised text-ink">
        <Handle type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-haze" />
        {/* The whole card is one button, so a click and the keyboard (Tab, then Enter or Space) do the same. */}
        <button
          type="button" disabled={empty} aria-expanded={empty ? undefined : expanded} data-group-toggle=""
          aria-label={`${node.title}, ${steps} ${steps === 1 ? 'step' : 'steps'}${empty ? '' : expanded ? ', open. Close it' : ', closed. Open it'}`}
          onClick={(e) => { e.stopPropagation(); data.onToggle?.(); }}
          className="absolute inset-0 flex flex-col justify-between px-2.5 py-1.5 text-left disabled:cursor-default"
        >
          <span className="flex items-start gap-1">
            {!empty && <Chevron size={14} aria-hidden="true" className="mt-0.5 shrink-0" />}
            <span className="line-clamp-1 text-[12px] font-semibold leading-snug" title={node.title}>{node.title}</span>
          </span>
          <span className="truncate text-[10.5px] text-haze">
            <span style={{ color: style.color }} className="font-semibold">{style.word}</span> · {steps} {steps === 1 ? 'step' : 'steps'}, {connections} {connections === 1 ? 'line' : 'lines'}
          </span>
          {node.badges.length > 0 && <span className="truncate text-[10.5px] text-haze">{node.badges[0]}</span>}
        </button>
        <Handle type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-haze" />
      </div>
    );
  }
  return (
    <div
      style={{ width: CARD.width, height: CARD.height, borderColor: style.color, opacity: state === 'faded' ? 0.35 : 1 }}
      className={`flex flex-col justify-between overflow-hidden border-2 bg-surface px-2.5 py-1.5 text-ink ${pill ? 'rounded-full' : 'rounded-[10px]'} ${decision ? 'border-dashed' : ''} ${state === 'selected' ? 'ring-[3px] ring-course/50' : ''}`}
    >
      <Handle type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-haze" />
      <p className={`m-0 text-[12px] font-medium leading-snug ${node.badges.length > 0 ? 'truncate' : 'line-clamp-2'}`} title={node.title}>{node.title}</p>
      <p className="m-0 flex items-center gap-1.5 truncate text-[10.5px] text-haze">
        <span style={{ color: style.color }} className="font-semibold">{decision ? '◇ ' : ''}{style.word}</span>
        {sure && <span title="How sure the sources are">{sure}</span>}
      </p>
      {node.badges.length > 0 && (
        // The facts get a line of their own so they can be read; the rest are one tap away in the details.
        <p className="m-0 flex items-center gap-1 truncate text-[10.5px] leading-tight text-haze" title={node.badges.join(' · ')}>
          <span className="truncate rounded-full bg-raised px-1.5">{node.badges[0]}</span>
          {node.badges.length > 1 && <span className="shrink-0 rounded-full bg-raised px-1.5">+{node.badges.length - 1}</span>}
        </p>
      )}
      <Handle type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-haze" />
    </div>
  );
});

/** A swimlane: a quiet band behind the cards with the person or system named at its left edge. */
const Lane = memo(function Lane({ data }: NodeProps<Node<LaneData>>) {
  return (
    <div style={{ width: data.width, height: data.height }} className="rounded-[8px] border border-rule bg-raised/50">
      <span className="m-0 ml-2 mt-1 inline-block max-w-[16rem] truncate text-[11px] font-semibold text-haze">{data.label}</span>
    </div>
  );
});

const nodeTypes = { card: Card, lane: Lane };
/** How many lines of the list view are drawn at first, and added each time the person asks for more. */
const LIST_PAGE = 200;
const EDGE_FLOW = 'var(--haze)';

interface Props {
  data: FlowData;
  /** The card that is open in the details panel. */
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** A card that stands for a whole workflow was opened or closed (by click or the keyboard). */
  onToggleGroup?: (id: string) => void;
  /** A line was chosen (Pega connections open their own explanation). */
  onSelectEdge?: (id: string) => void;
  /** Cards that match the filters; the others fade. Everything shows when absent. */
  visible?: Set<string>;
  height: string;
  /** Names the graph for a screen reader. */
  label: string;
}

/**
 * The graph, drawn left to right with lanes, arrows and condition labels; a mini-map and zoom controls; the way to and from the chosen card
 * highlighted; arrow keys to move between cards; and a plain list of the same content as an alternative. Only the cards in view are drawn.
 */
export function FlowGraph({ data, selectedId, onSelect, onSelectEdge, onToggleGroup, visible, height, label }: Props) {
  const [asList, setAsList] = useState(false);
  // A long list is shown in pages, so a graph of hundreds of cards never fills the page with thousands of lines at once.
  const [shown, setShown] = useState(LIST_PAGE);
  const path = useMemo(() => (selectedId ? pathOf(selectedId, data.edges) : null), [selectedId, data.edges]);
  const width = useMemo(() => Math.max(0, ...data.nodes.map((n) => n.position.x + CARD.width)) + 40, [data.nodes]);

  const nodes = useMemo<Node[]>(() => {
    const lanes = data.lanes.map<Node>((l, i) => ({
      id: `lane-${i}`, type: 'lane', position: { x: l.x ?? -20, y: l.y }, data: { label: l.label, height: l.height - 8, width: width + 20 - (l.x ?? -20) } satisfies LaneData,
      selectable: false, draggable: false, focusable: false, zIndex: -1,
    }));
    const cards = data.nodes.map<Node>((n) => {
      const onPath = path ? path.upstream.has(n.id) || path.downstream.has(n.id) : false;
      const faded = (visible ? !visible.has(n.id) : false) || (path !== null && !onPath);
      const state: CardData['state'] = n.id === selectedId ? 'selected' : faded ? 'faded' : onPath ? 'on-path' : 'normal';
      return { id: n.id, type: 'card', position: n.position, data: { node: n, state, ...(n.group ? { onToggle: () => onToggleGroup?.(n.id) } : {}) } satisfies CardData, draggable: false, ariaLabel: `${KIND[n.kind].word}: ${n.title}` };
    });
    return [...lanes, ...cards];
  }, [data, path, selectedId, visible, width, onToggleGroup]);

  const edges = useMemo<Edge[]>(
    () => data.edges.map((e) => {
      const lit = path ? (path.upstream.has(e.from) && path.upstream.has(e.to)) || (path.downstream.has(e.from) && path.downstream.has(e.to)) : false;
      const faded = path !== null && !lit;
      return {
        id: e.id, source: e.from, target: e.to, type: 'smoothstep', label: e.label,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: lit ? 'var(--course)' : EDGE_FLOW },
        style: { stroke: lit ? 'var(--course)' : EDGE_FLOW, strokeWidth: lit ? 2.5 : 1.5, strokeDasharray: e.dashed ? '5 4' : undefined, opacity: faded ? 0.25 : 1 },
        labelStyle: { fontSize: 11, fill: 'var(--ink)' }, labelBgStyle: { fill: 'var(--surface)' }, labelBgPadding: [4, 2] as [number, number],
      };
    }),
    [data.edges, path],
  );

  // A long flow is opened at its beginning at a readable size; the fit button in the controls shows all of it.
  const opening = useMemo(() => ({ padding: 0.15, maxZoom: 1, nodes: [...data.nodes].sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y).slice(0, 10).map((n) => ({ id: n.id })) }), [data.nodes]);
  const kinds = useMemo(() => [...new Set(data.nodes.map((n) => n.kind))] as FlowKind[], [data.nodes]);
  const rows = useMemo(() => listRows(data, visible), [data, visible]);

  function onKeyDown(e: React.KeyboardEvent) {
    const dir = ({ ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' } as const)[e.key as 'ArrowLeft'];
    if (dir) {
      const next = neighbour(selectedId ?? '', data.nodes, dir);
      if (next) {
        e.preventDefault();
        onSelect(next);
      }
    } else if (e.key === 'Escape') onSelect(null);
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <ul aria-label="What the colours mean" className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 text-label text-haze">
          {kinds.map((k) => (
            <li key={k} className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" style={{ borderColor: KIND[k].color }} className={`inline-block h-3 w-4 border-2 ${k === 'start' || k === 'end' ? 'rounded-full' : 'rounded-[3px]'} ${k === 'decision' ? 'border-dashed' : ''}`} />
              {KIND[k].word}
            </li>
          ))}
        </ul>
        <button type="button" aria-pressed={asList} onClick={() => setAsList((v) => !v)} className={`${secondary} ml-auto inline-flex items-center gap-2`}>
          {asList ? <Workflow size={15} aria-hidden="true" /> : <List size={15} aria-hidden="true" />}
          {asList ? 'Show the diagram' : 'Show as a list'}
        </button>
      </div>
      {asList ? (
        <ol aria-label={`${label}, as a list`} style={{ maxHeight: height }} className="m-0 list-none space-y-1 overflow-y-auto rounded-[10px] border border-rule bg-surface p-2">
          {rows.length === 0 && <li className="p-2 text-haze">Nothing matches your filters.</li>}
          {rows.slice(0, shown).map((r) => (
            <li key={r.id}>
              <button type="button" aria-current={r.id === selectedId ? 'true' : undefined} onClick={() => onSelect(r.id)} className={`w-full rounded-[8px] px-3 py-2 text-left text-label hover:bg-raised ${r.id === selectedId ? 'bg-raised' : ''}`}>
                <span className="block text-ink"><span style={{ color: KIND[r.kind].color }} className="font-semibold">{KIND[r.kind].word}.</span> {r.title}</span>
                {r.facts.length > 0 && <span className="block text-haze">{r.facts.join(' · ')}</span>}
                {r.next.map((n) => <span key={n} className="block text-haze">{n}</span>)}
              </button>
            </li>
          ))}
          {rows.length > shown && (
            <li className="p-2">
              <button type="button" className={secondary} onClick={() => setShown((n) => n + LIST_PAGE)}>Show {Math.min(LIST_PAGE, rows.length - shown)} more ({rows.length - shown} not shown yet)</button>
            </li>
          )}
        </ol>
      ) : (
        // The arrow keys move between cards once one is chosen; Tab reaches the cards one by one.
        <div role="group" aria-label={`${label}. Choose a card, then use the arrow keys to move between cards.`} onKeyDown={onKeyDown} style={{ height }} className="rounded-[10px] border border-rule bg-surface">
          <ReactFlow
            nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={opening} minZoom={0.1} maxZoom={1.6}
            nodesDraggable={false} nodesConnectable={false} elementsSelectable onlyRenderVisibleElements proOptions={{ hideAttribution: true }}
            onNodeClick={(_, n) => n.type === 'card' && !(n.data as CardData).node.group && onSelect(n.id)} onEdgeClick={(_, e) => onSelectEdge?.(e.id)} onPaneClick={() => onSelect(null)}
          >
            <Background gap={24} />
            <Controls showInteractive={false} position="bottom-left" fitViewOptions={{ padding: 0.1 }} />
            <MiniMap pannable zoomable ariaLabel="Overview of the whole graph" position="bottom-right" nodeColor={(n) => (n.type === 'card' ? KIND[(n.data as CardData).node.kind].color : 'transparent')} maskColor="color-mix(in srgb, var(--ink) 6%, transparent)" nodeStrokeWidth={6} style={{ width: 160, height: 80, background: 'var(--surface)' }} />
          </ReactFlow>
        </div>
      )}
    </div>
  );
}
