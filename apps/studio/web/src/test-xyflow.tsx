import type { ComponentType, ReactNode } from 'react';

interface StubNode { id: string; type?: string; data: Record<string, unknown> }
interface StubEdge { id: string; label?: string }

/** A stand-in for @xyflow/react in jsdom, which has no layout engine: it renders every card and lane through the real node components, and every line as its label. */
export function ReactFlow({ nodes, edges, nodeTypes, onNodeClick, onEdgeClick, onPaneClick }: {
  nodes: StubNode[]; edges: StubEdge[]; nodeTypes: Record<string, ComponentType<{ data: Record<string, unknown> }>>;
  onNodeClick?: (e: unknown, n: StubNode) => void; onEdgeClick?: (e: unknown, edge: StubEdge) => void; onPaneClick?: () => void; children?: ReactNode;
}) {
  return (
    <div data-testid="flow" onClick={() => onPaneClick?.()}>
      {nodes.map((n) => {
        const Component = nodeTypes[n.type ?? 'card'];
        const state = (n.data as { state?: string }).state;
        return (
          <div key={n.id} role={n.type === 'lane' ? undefined : 'button'} tabIndex={n.type === 'lane' ? undefined : 0} data-node={n.id} data-state={state} onClick={(e) => { e.stopPropagation(); onNodeClick?.(e, n); }}>
            <Component data={n.data} />
          </div>
        );
      })}
      {edges.map((e) => <button key={e.id} type="button" data-edge={e.id} onClick={(ev) => { ev.stopPropagation(); onEdgeClick?.(ev, e); }}>{e.label ?? 'line'}</button>)}
    </div>
  );
}
export const Background = () => null;
export const Controls = () => null;
export const MiniMap = () => null;
export const Handle = () => null;
export const MarkerType = { ArrowClosed: 'arrowclosed' };
export const Position = { Left: 'left', Right: 'right' };
