import { Maximize2, Minus, Plus } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import { api, ApiError } from '../api/client';
import {
  ancestors, branchPath, CATEGORY_COLOR, childrenOf, easeInOut, initialCollapsed, layoutTree, linkPath, mindMapFromGraph, moveFocus, reveal, searchNodes, visibleAncestor,
  type MindMapData, type MindNode, type Placed,
} from '../lib/mindmap';
import type { PegaGraph } from '../lib/pegaGraph';
import { field, secondary } from '../lib/ui';

interface View { x: number; y: number; k: number }
const MIN_K = 0.08;
const MAX_K = 2.5;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const reduced = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const shorten = (s: string, n = 30) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Loads the mind map of a project and shows it; falls back to a map of the flows alone when the route is not available. */
export function PegaMindMap({ slug, graph, height = '640px', onOpenItem }: { slug: string; graph?: PegaGraph | null; height?: string; onOpenItem?: (id: string) => void }) {
  const [data, setData] = useState<MindMapData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setData(null); setError('');
    api.pegaMindmap(slug).then((d) => current && setData(d), (e: unknown) => {
      if (!current) return;
      if (graph) setData(mindMapFromGraph(graph, slug.replace(/-/g, ' ')));
      else setError(e instanceof ApiError ? e.message : 'The mind map could not be read.');
    });
    return () => { current = false; };
  }, [slug]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <p role="alert" className="text-label text-red-700">{error}</p>;
  if (!data) return <p role="status" aria-busy="true" className="text-haze">Reading the mind map…</p>;
  return <MindMapCanvas data={data} height={height} onOpenItem={onOpenItem} />;
}

export function MindMapCanvas({ data, height = '640px', onOpenItem }: { data: MindMapData; height?: string; onOpenItem?: (id: string) => void }) {
  const kids = useMemo(() => childrenOf(data), [data]);
  const byId = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data]);
  const parentOf = useMemo(() => new Map(data.nodes.map((n) => [n.id, n.parent])), [data]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => initialCollapsed(data, kids));
  const layout = useMemo(() => layoutTree(data, collapsed, kids), [data, collapsed, kids]);
  const [offsets, setOffsets] = useState<Map<string, { dx: number; dy: number }>>(new Map());
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 900, h: 600 });
  const [selected, setSelected] = useState<{ type: 'node' | 'edge' | 'link'; id: string } | null>(null);
  const [focusId, setFocusId] = useState(data.root);
  const [query, setQuery] = useState('');
  const [links, setLinks] = useState(true);
  const [t, setT] = useState(1);
  const wrap = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const viewRef = useRef(view); viewRef.current = view;
  const sizeRef = useRef(size); sizeRef.current = size;
  const prevShown = useRef(new Map<string, { x: number; y: number }>());
  const shown = useRef(new Map<string, { x: number; y: number }>());
  const viewAnim = useRef(0);
  const layoutAnim = useRef(0);

  // ---- size
  useLayoutEffect(() => {
    const el = wrap.current; if (!el) return;
    const apply = () => setSize({ w: Math.max(320, el.clientWidth), h: Math.max(320, el.clientHeight) });
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(apply); ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---- view animation (ease in out) or an instant jump with reduced motion
  const goTo = useCallback((to: View, ms = 400) => {
    cancelAnimationFrame(viewAnim.current);
    if (reduced() || ms === 0) { setView(to); return; }
    const from = viewRef.current; const t0 = performance.now();
    const step = (now: number) => {
      const p = clamp((now - t0) / ms, 0, 1); const e = easeInOut(p);
      setView({ x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k * Math.pow(to.k / from.k, e) });
      if (p < 1) viewAnim.current = requestAnimationFrame(step);
    };
    viewAnim.current = requestAnimationFrame(step);
  }, []);
  useEffect(() => () => { cancelAnimationFrame(viewAnim.current); cancelAnimationFrame(layoutAnim.current); }, []);

  const fit = useCallback((ms = 400) => {
    const b = layout.bounds; const { w, h } = sizeRef.current;
    const k = clamp(Math.min((w - 80) / (b.x1 - b.x0 || 1), (h - 80) / (b.y1 - b.y0 || 1)), MIN_K, 1.2);
    goTo({ k, x: w / 2 - ((b.x0 + b.x1) / 2) * k, y: h / 2 - ((b.y0 + b.y1) / 2) * k }, ms);
  }, [layout, goTo]);
  const firstFit = useRef(true);
  useEffect(() => { if (firstFit.current && size.w > 0) { firstFit.current = false; fit(0); } }, [fit, size.w]);

  // ---- layout transition: nodes glide from where they were shown to where the new layout puts them
  const lastLayout = useRef(layout);
  useLayoutEffect(() => {
    if (lastLayout.current === layout) return;
    lastLayout.current = layout;
    prevShown.current = new Map(shown.current);
    cancelAnimationFrame(layoutAnim.current);
    if (reduced()) { setT(1); return; }
    setT(0);
    const t0 = performance.now();
    const step = (now: number) => { const p = clamp((now - t0) / 300, 0, 1); setT(easeInOut(p)); if (p < 1) layoutAnim.current = requestAnimationFrame(step); };
    layoutAnim.current = requestAnimationFrame(step);
  }, [layout]);

  // ---- where every visible node is drawn now (layout + drag offsets, mid-glide)
  const rects = useMemo(() => {
    const out = new Map<string, Placed & { cx: number; cy: number }>();
    const off = new Map<string, { dx: number; dy: number }>();
    const walk = (id: string) => {
      const p = layout.pos.get(id); if (!p) return;
      const par = parentOf.get(id); const po = (par && off.get(par)) || { dx: 0, dy: 0 }; const own = offsets.get(id);
      const o = { dx: po.dx + (own?.dx ?? 0), dy: po.dy + (own?.dy ?? 0) }; off.set(id, o);
      const tx = p.x + o.dx; const ty = p.y + o.dy;
      const from = prevShown.current.get(id) ?? (par ? prevShown.current.get(par) : undefined);
      const x = from && t < 1 ? from.x + (tx - from.x) * t : tx; const y = from && t < 1 ? from.y + (ty - from.y) * t : ty;
      out.set(id, { ...p, x, y, cx: x + p.w / 2, cy: y + p.h / 2 });
      for (const c of collapsed.has(id) ? [] : kids.get(id) ?? []) walk(c);
    };
    walk(data.root);
    return out;
  }, [layout, offsets, t, collapsed, kids, parentOf, data.root]);
  shown.current = new Map([...rects].map(([id, r]) => [id, { x: r.x, y: r.y }]));

  // ---- search
  const matches = useMemo(() => new Set(searchNodes(data, query)), [data, query]);
  useEffect(() => { if (matches.size > 0) setCollapsed((c) => reveal(matches, c, parentOf)); }, [matches, parentOf]);
  const matchList = useMemo(() => [...matches], [matches]);
  const matchAt = useRef(0);

  // ---- selection and the path it lights up
  const path = useMemo(() => {
    const s = new Set<string>();
    if (!selected) return s;
    const add = (id: string) => { s.add(id); for (const a of ancestors(id, parentOf)) s.add(a); };
    if (selected.type === 'node') add(selected.id);
    else if (selected.type === 'edge') add(selected.id);
    else { const l = data.links.find((x) => x.id === selected.id); if (l) { add(l.from); add(l.to); } }
    return s;
  }, [selected, parentOf, data.links]);

  const focusOn = useCallback((ids: string[], minK = 1) => {
    const ps = ids.map((id) => layout.pos.get(visibleAncestor(id, parentOf, layout.pos) ?? '')).filter(Boolean) as Placed[];
    if (ps.length === 0) return;
    const cx = ps.reduce((s, p) => s + p.x + p.w / 2, 0) / ps.length; const cy = ps.reduce((s, p) => s + p.y + p.h / 2, 0) / ps.length;
    const { w, h } = sizeRef.current; const k = clamp(Math.max(viewRef.current.k, minK), MIN_K, MAX_K);
    goTo({ k, x: w / 2 - cx * k, y: h / 2 - cy * k });
  }, [layout, parentOf, goTo]);

  const selectNode = useCallback((id: string, open = true) => {
    setSelected({ type: 'node', id }); setFocusId(id);
    focusOn([id]);
    const n = byId.get(id);
    if (open && n?.itemId && onOpenItem) onOpenItem(n.itemId);
  }, [byId, focusOn, onOpenItem]);
  const selectEdge = useCallback((type: 'edge' | 'link', id: string, ends: string[]) => { setSelected({ type, id }); focusOn(ends, 0.8); }, [focusOn]);

  const toggle = useCallback((id: string) => setCollapsed((c) => { const n = new Set(c); if (!n.delete(id)) n.add(id); return n; }), []);
  const expandAll = () => setCollapsed(new Set());
  const overview = () => setCollapsed(new Set(data.nodes.filter((n) => (kids.get(n.id)?.length ?? 0) > 0 && n.id !== data.root && n.parent === data.root).map((n) => n.id)));

  // ---- zoom by wheel (non-passive so the page does not scroll)
  const zoomAt = useCallback((factor: number, px: number, py: number) => {
    const v = viewRef.current; const k = clamp(v.k * factor, MIN_K, MAX_K); const r = k / v.k;
    cancelAnimationFrame(viewAnim.current);
    setView({ k, x: px - (px - v.x) * r, y: py - (py - v.y) * r });
  }, []);
  useEffect(() => {
    const el = svg.current; if (!el) return;
    const onWheel = (e: WheelEvent) => { e.preventDefault(); const b = el.getBoundingClientRect(); zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - b.left, e.clientY - b.top); };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);
  const zoomBy = (f: number) => zoomAt(f, size.w / 2, size.h / 2);

  // ---- pointers: pan on the background, drag a node, pinch with two fingers
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ kind: 'pan' | 'node' | 'pinch'; id?: string; sx: number; sy: number; vx: number; vy: number; ox: number; oy: number; dist?: number; k?: number; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const onDown = (e: RPointerEvent<SVGSVGElement>) => {
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const node = (e.target as Element).closest('[data-node]')?.getAttribute('data-node') ?? undefined;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { kind: 'pinch', sx: 0, sy: 0, vx: 0, vy: 0, ox: 0, oy: 0, dist: Math.hypot(a.x - b.x, a.y - b.y), k: viewRef.current.k, moved: true };
      return;
    }
    cancelAnimationFrame(viewAnim.current);
    const o = node ? offsets.get(node) : undefined;
    const isRoot = node === data.root;
    gesture.current = { kind: node && !isRoot ? 'node' : 'pan', id: node, sx: e.clientX, sy: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y, ox: o?.dx ?? 0, oy: o?.dy ?? 0, moved: false };
    dragged.current = false;
  };
  const onMove = (e: RPointerEvent<SVGSVGElement>) => {
    const g = gesture.current; if (!g) return;
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (g.kind === 'pinch') {
      if (pointers.current.size < 2 || !g.dist) return;
      const [a, b] = [...pointers.current.values()]; const b0 = svg.current!.getBoundingClientRect();
      const f = (Math.hypot(a.x - b.x, a.y - b.y) / g.dist) * (g.k ?? 1) / viewRef.current.k;
      zoomAt(f, (a.x + b.x) / 2 - b0.left, (a.y + b.y) / 2 - b0.top);
      return;
    }
    const dx = e.clientX - g.sx; const dy = e.clientY - g.sy;
    if (!g.moved && Math.hypot(dx, dy) < 4) return;
    if (!g.moved) { g.moved = true; dragged.current = true; try { svg.current?.setPointerCapture(e.pointerId); } catch { /* the pointer is gone */ } }
    if (g.kind === 'pan') setView((v) => ({ ...v, x: g.vx + dx, y: g.vy + dy }));
    else if (g.id) { const k = viewRef.current.k; setOffsets((m) => new Map(m).set(g.id!, { dx: g.ox + dx / k, dy: g.oy + dy / k })); }
  };
  const onUp = (e: RPointerEvent<SVGSVGElement>) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 0) gesture.current = null;
    else if (gesture.current?.kind === 'pinch') gesture.current = null;
    try { svg.current?.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
  };
  const clickBackground = () => { if (!dragged.current) setSelected(null); dragged.current = false; };

  // ---- keyboard
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    const k = e.key;
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown') {
      e.preventDefault();
      let next = moveFocus(k, focusId, layout, parentOf, collapsed);
      if (next === focusId && (k === 'ArrowLeft' || k === 'ArrowRight')) {
        const p = layout.pos.get(focusId);
        if (p && p.depth > 0 && (k === 'ArrowRight' ? 1 : -1) === p.side && collapsed.has(focusId) && (kids.get(focusId)?.length ?? 0) > 0) { toggle(focusId); return; }
      }
      if (next !== focusId || layout.pos.has(next)) { setFocusId(next); const r = rects.get(next); if (r) ensureVisible(r); }
      next = focusId;
    } else if (k === 'Enter' || k === ' ') { e.preventDefault(); selectNode(focusId); }
    else if (k === '+' || k === '=') { e.preventDefault(); if (collapsed.has(focusId)) toggle(focusId); }
    else if (k === '-' || k === '_') { e.preventDefault(); if (!collapsed.has(focusId) && (kids.get(focusId)?.length ?? 0) > 0 && focusId !== data.root) toggle(focusId); }
    else if (k === 'Escape') setSelected(null);
    else if (k === '0') fit();
  };
  const ensureVisible = (r: { x: number; y: number; w: number; h: number }) => {
    const v = viewRef.current; const { w, h } = sizeRef.current;
    const sx = r.x * v.k + v.x; const sy = r.y * v.k + v.y;
    if (sx < 20 || sy < 20 || sx + r.w * v.k > w - 20 || sy + r.h * v.k > h - 20) goTo({ ...v, x: w / 2 - (r.x + r.w / 2) * v.k, y: h / 2 - (r.y + r.h / 2) * v.k }, 250);
  };

  // ---- what is on screen (culling keeps a large export smooth)
  const vx0 = -view.x / view.k - 80; const vy0 = -view.y / view.k - 40; const vx1 = (size.w - view.x) / view.k + 80; const vy1 = (size.h - view.y) / view.k + 40;
  const inView = (r: { x: number; y: number; w: number; h: number }) => r.x + r.w >= vx0 && r.x <= vx1 && r.y + r.h >= vy0 && r.y <= vy1;
  const small = view.k < 0.45;
  const dim = selected !== null;

  const edges: { id: string; d: string; color: string; w: number; on: boolean; label?: string; mid: { x: number; y: number }; child: string }[] = [];
  for (const [id, r] of rects) {
    const par = parentOf.get(id); if (!par) continue;
    const pr = rects.get(par); if (!pr) continue;
    if (!inView(r) && !inView(pr)) continue;
    const n = byId.get(id)!;
    const cat = n.category === 'root' ? 'root' : n.category;
    edges.push({ id, d: branchPath(pr, r), color: CATEGORY_COLOR[cat], w: r.depth === 1 ? 3.5 : r.depth === 2 ? 2.2 : 1.5, on: path.has(id) && path.has(par), label: n.via?.label, mid: { x: (pr.x + pr.w + r.x) / 2 + (r.side === -1 ? -(pr.w) : 0), y: (pr.cy + r.cy) / 2 }, child: id });
  }
  const linkDraw = links ? data.links.flatMap((l) => {
    const a = visibleAncestor(l.from, parentOf, layout.pos); const b = visibleAncestor(l.to, parentOf, layout.pos);
    if (!a || !b || a === b) return [];
    const ra = rects.get(a); const rb = rects.get(b); if (!ra || !rb || (!inView(ra) && !inView(rb))) return [];
    return [{ l, d: linkPath(ra, rb), on: selected?.type === 'link' && selected.id === l.id }];
  }) : [];

  const sel = selected?.type === 'node' ? byId.get(selected.id) : undefined;
  const selEdge = selected?.type === 'edge' ? byId.get(selected.id) : undefined;
  const selLink = selected?.type === 'link' ? data.links.find((l) => l.id === selected.id) : undefined;
  const nameOf = (id: string) => byId.get(id)?.label ?? id;
  const visibleCount = rects.size;

  return (
    <div className="relative overflow-hidden rounded-[10px] border border-rule bg-surface" style={{ height }}>
      <div className="absolute left-3 top-3 z-10 flex flex-wrap items-center gap-2">
        <input type="search" aria-label="Find in the mind map" placeholder="Find a flow, step or rule" value={query} className={`${field} !w-56 !min-h-0 !py-1.5`}
          onChange={(e) => { setQuery(e.target.value); matchAt.current = 0; }}
          onKeyDown={(e) => { if (e.key === 'Enter' && matchList.length > 0) { e.preventDefault(); const id = matchList[matchAt.current++ % matchList.length]; setTimeout(() => { setFocusId(id); setSelected({ type: 'node', id }); }, 0); setTimeout(() => focusOn([id]), 330); } }} />
        {query.trim().length >= 2 && <span role="status" className="rounded-full bg-surface px-2 text-small text-haze shadow-[inset_0_0_0_1px_var(--rule)]">{matches.size} found</span>}
      </div>
      <div className="absolute right-3 top-3 z-10 flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="Mind map controls">
        <button type="button" className={`${secondary} !h-8 !px-3`} aria-label="Zoom in" onClick={() => zoomBy(1.3)}><Plus size={14} aria-hidden="true" /></button>
        <button type="button" className={`${secondary} !h-8 !px-3`} aria-label="Zoom out" onClick={() => zoomBy(1 / 1.3)}><Minus size={14} aria-hidden="true" /></button>
        <button type="button" className={`${secondary} !h-8 !px-3 inline-flex items-center gap-1.5`} onClick={() => fit()}><Maximize2 size={14} aria-hidden="true" />Fit</button>
        <button type="button" className={`${secondary} !h-8 !px-3`} onClick={expandAll}>Expand all</button>
        <button type="button" className={`${secondary} !h-8 !px-3`} onClick={() => { overview(); setTimeout(() => fit(), 320); }}>Overview</button>
        <button type="button" className={`${secondary} !h-8 !px-3`} aria-pressed={links} onClick={() => setLinks((v) => !v)}>Cross-links</button>
        {offsets.size > 0 && <button type="button" className={`${secondary} !h-8 !px-3`} onClick={() => setOffsets(new Map())}>Reset positions</button>}
      </div>
      <div ref={wrap} tabIndex={0} role="tree" aria-label="Mind map of the Pega export" aria-activedescendant={`mm-${cssId(focusId)}`} onKeyDown={onKey}
        className="h-full w-full cursor-grab touch-none outline-none active:cursor-grabbing focus-visible:ring-[3px] focus-visible:ring-course/30" data-testid="mindmap">
        <svg ref={svg} width={size.w} height={size.h} role="presentation" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onClick={clickBackground} className="block select-none">
          <g transform={`translate(${view.x.toFixed(2)} ${view.y.toFixed(2)}) scale(${view.k.toFixed(4)})`}>
            <g fill="none" strokeLinecap="round">
              {edges.map((e) => (
                <g key={e.id} data-edge={e.id}>
                  <path d={e.d} stroke={e.color} strokeWidth={e.w} opacity={dim && !e.on ? 0.18 : e.on ? 1 : 0.7} style={{ pointerEvents: 'none' }} />
                  {e.on && <path d={e.d} stroke={e.color} strokeWidth={e.w + 3} opacity={0.18} style={{ pointerEvents: 'none' }} />}
                  <path d={e.d} stroke="transparent" strokeWidth={Math.max(12, e.w + 8)} style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                    onClick={(ev) => { ev.stopPropagation(); if (!dragged.current) selectEdge('edge', e.child, [e.child, byId.get(e.child)?.parent ?? e.child]); }}><title>{`${nameOf(byId.get(e.child)?.parent ?? '')} to ${nameOf(e.child)}${e.label ? `, ${e.label}` : ''}`}</title></path>
                </g>
              ))}
              {linkDraw.map(({ l, d, on }) => (
                <g key={l.id} data-link={l.id}>
                  <path d={d} stroke={on ? 'var(--course)' : 'var(--haze)'} strokeWidth={on ? 2 : 1.2} strokeDasharray="5 5" opacity={dim && !on ? 0.2 : 0.75} style={{ pointerEvents: 'none' }} />
                  <path d={d} stroke="transparent" strokeWidth={12} style={{ pointerEvents: 'stroke', cursor: 'pointer' }} onClick={(ev) => { ev.stopPropagation(); selectEdge('link', l.id, [l.from, l.to]); }}><title>{`${nameOf(l.from)} ${l.label ?? l.kind} ${nameOf(l.to)}`}</title></path>
                </g>
              ))}
            </g>
            {!small && edges.filter((e) => e.label && e.on).map((e) => <text key={`l${e.id}`} x={e.mid.x} y={e.mid.y - 4} textAnchor="middle" fontSize={10.5} fill="var(--haze)" style={{ pointerEvents: 'none', paintOrder: 'stroke', stroke: 'var(--surface)', strokeWidth: 3 }}>{shorten(e.label ?? '', 28)}</text>)}
            {[...rects].filter(([, r]) => inView(r)).map(([id, r]) => {
              const n = byId.get(id)!;
              const color = CATEGORY_COLOR[n.category]; const isRoot = id === data.root;
              const hasKids = (kids.get(id)?.length ?? 0) > 0; const closed = collapsed.has(id);
              const onPath = path.has(id); const hit = matches.has(id); const isSel = selected?.type === 'node' && selected.id === id; const focused = focusId === id;
              const hiddenCount = closed ? descendantCount(id, kids) : 0;
              const level = r.depth + 1;
              return (
                <g key={id} id={`mm-${cssId(id)}`} data-node={id} role="treeitem" aria-level={level} aria-selected={isSel} aria-expanded={hasKids && !isRoot ? !closed : undefined}
                  aria-label={`${n.label}`} opacity={dim && !onPath ? 0.3 : 1} style={{ cursor: 'pointer' }}
                  onClick={(ev) => { ev.stopPropagation(); if (!dragged.current) selectNode(id); dragged.current = false; }}
                  onDoubleClick={(ev) => { ev.stopPropagation(); if (hasKids && !isRoot) toggle(id); }}>
                  <title>{n.label}{n.meta ? ` (${n.meta})` : ''}</title>
                  <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={r.h / 2} fill={isRoot ? 'var(--ink)' : hit ? '#fdeccb' : r.depth === 1 ? color : 'var(--surface)'}
                    stroke={hit ? 'var(--course)' : color} strokeWidth={isSel ? 3 : hit ? 2.5 : 1.5} />
                  {focused && <rect x={r.x - 4} y={r.y - 4} width={r.w + 8} height={r.h + 8} rx={(r.h + 8) / 2} fill="none" stroke="var(--course)" strokeWidth={2} strokeDasharray="3 3" />}
                  {!small && <text x={r.x + r.w / 2} y={r.cy + 4} textAnchor="middle" fontSize={isRoot ? 14 : r.depth === 1 ? 12.5 : 12} fontWeight={r.depth <= 1 ? 600 : 400} fill={isRoot || r.depth === 1 ? '#fff' : 'var(--ink)'} style={{ pointerEvents: 'none' }}>{shorten(n.label, isRoot ? 34 : 30)}</text>}
                  {hasKids && !isRoot && (
                    <g data-toggle={id} role="button" aria-label={`${closed ? 'Expand' : 'Collapse'} ${n.label}`} style={{ cursor: 'pointer' }}
                      onClick={(ev) => { ev.stopPropagation(); toggle(id); }}>
                      <circle cx={r.side === 1 ? r.x + r.w + 11 : r.x - 11} cy={r.cy} r={9} fill="var(--surface)" stroke={color} strokeWidth={1.5} />
                      {!small && <text x={r.side === 1 ? r.x + r.w + 11 : r.x - 11} y={r.cy + 3.5} textAnchor="middle" fontSize={closed && hiddenCount > 99 ? 7 : closed && hiddenCount > 9 ? 8 : 12} fontWeight={600} fill={color} style={{ pointerEvents: 'none' }}>{closed ? hiddenCount : '−'}</text>}
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <Legend data={data} visible={visibleCount} />
      {(sel || selEdge || selLink) && (
        <div role="region" aria-label="Selection" className="absolute bottom-3 left-3 z-10 max-w-[22rem] rounded-[10px] border border-rule bg-surface p-3 text-label shadow-[0_6px_20px_-12px_rgb(37_31_25/0.4)]">
          {sel && <>
            <p className="m-0 text-small font-semibold text-haze">{kindWord(sel)}</p>
            <p className="m-0 mt-0.5 break-words text-body font-semibold">{sel.label}</p>
            {sel.meta && <p className="m-0 mt-1 break-words text-haze">{sel.meta}</p>}
            {sel.itemId && onOpenItem && <button type="button" className={`${secondary} mt-2 !h-8`} onClick={() => onOpenItem(sel.itemId!)}>Open details</button>}
          </>}
          {selEdge && <>
            <p className="m-0 text-small font-semibold text-haze">Connection</p>
            <p className="m-0 mt-0.5 break-words text-body font-semibold">{nameOf(selEdge.parent ?? '')} to {selEdge.label}</p>
            <p className="m-0 mt-1 text-haze">Kind: {selEdge.via?.relation ?? 'contains'}{selEdge.via?.label ? `. Followed when: ${selEdge.via.label}` : selEdge.via ? '. Always followed.' : ''}</p>
            {selEdge.itemId && onOpenItem && <button type="button" className={`${secondary} mt-2 !h-8`} onClick={() => onOpenItem(selEdge.itemId!)}>Open details of {shorten(selEdge.label, 24)}</button>}
          </>}
          {selLink && <>
            <p className="m-0 text-small font-semibold text-haze">Cross-link (dashed)</p>
            <p className="m-0 mt-0.5 break-words text-body font-semibold">{nameOf(selLink.from)} to {nameOf(selLink.to)}</p>
            <p className="m-0 mt-1 text-haze">Kind: {(selLink.label ?? selLink.kind).replace(/_/g, ' ')}{selLink.kind === 'flow' && selLink.label ? '' : ''}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {byId.get(selLink.from)?.itemId && onOpenItem && <button type="button" className={`${secondary} !h-8`} onClick={() => onOpenItem(byId.get(selLink.from)!.itemId!)}>Open {shorten(nameOf(selLink.from), 18)}</button>}
              {byId.get(selLink.to)?.itemId && onOpenItem && <button type="button" className={`${secondary} !h-8`} onClick={() => onOpenItem(byId.get(selLink.to)!.itemId!)}>Open {shorten(nameOf(selLink.to), 18)}</button>}
            </div>
          </>}
        </div>
      )}
    </div>
  );
}

const cssId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, '_');
const descendantCount = (id: string, kids: Map<string, string[]>): number => (kids.get(id) ?? []).reduce((s, c) => s + 1 + descendantCount(c, kids), 0);
const kindWord = (n: MindNode): string => (n.kind === 'application' ? 'Application' : n.kind === 'category' ? 'Group of items' : n.kind === 'group' ? 'Kind of item' : n.kind === 'flow' ? 'Flow' : n.kind === 'more' ? 'More items' : n.kind.replace(/[_-]/g, ' ').replace(/^./, (c) => c.toUpperCase()));

function Legend({ data, visible }: { data: MindMapData; visible: number }) {
  return (
    <details className="absolute bottom-3 right-3 z-10 max-w-[15rem] rounded-[10px] border border-rule bg-surface px-3 py-2 text-small text-ink shadow-[0_6px_20px_-12px_rgb(37_31_25/0.4)]">
      <summary className="cursor-pointer text-haze">Legend · {visible} of {data.nodes.length} shown</summary>
      <ul className="m-0 mt-2 grid list-none gap-1 p-0">
        {data.categories.map((c) => <li key={c.id} className="flex items-center gap-2"><span aria-hidden="true" className="inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: CATEGORY_COLOR[c.id] }} /><span className="min-w-0 flex-1 truncate">{c.label}</span><span className="text-haze">{c.count}</span></li>)}
      </ul>
      <ul className="m-0 mt-2 grid list-none gap-1 border-t border-rule p-0 pt-2">
        <li className="flex items-center gap-2"><svg width="22" height="6" aria-hidden="true"><path d="M0 3H22" stroke="var(--haze)" strokeWidth="1.5" strokeDasharray="4 3" /></svg>Cross-link</li>
      </ul>
      <p className="m-0 mt-2 text-haze">Drag to pan, wheel to zoom, drag a node to move its branch, +/− or the circle to open and close. Arrow keys move, Enter opens.</p>
    </details>
  );
}
