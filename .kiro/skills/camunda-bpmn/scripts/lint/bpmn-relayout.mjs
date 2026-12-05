#!/usr/bin/env node
/**
 * Deterministic layout of a BPMN diagram (Camunda 7 and Camunda 8). It rewrites ONLY the diagram part (bpmndi): the process
 * text, every id, flow and extension attribute stays byte for byte as it was. Run it again after any model change.
 *   usage: node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs <in.bpmn> [out.bpmn] [--collapse <subProcessId,...>]
 *   (no out file: the input is rewritten; the file needs no diagram yet and no diagram namespaces)
 *
 * Rules (numbers in .claude/skills/camunda-bpmn/scripts/layout-config.json, checked by .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs):
 *   - left to right, one column gap between neighbours, the main path on one row, branches on rows below;
 *   - orthogonal lines that start and end on the border of their shapes; each outgoing flow of a gateway has its own exit;
 *   - loops back run above the main row in their own lanes, a boundary-event flow runs below and enters from underneath;
 *   - sub-processes are drawn open, except those the file already draws collapsed (and those named by --collapse): they keep
 *     isExpanded="false" and their own drill-down diagram; event sub-processes sit in their own band below the main flow;
 *   - boundary events sit side by side on their host (a host too narrow for them is widened);
 *   - lines still in conflict after this placement are routed again around shapes and lines (bpmn-router.mjs);
 *   - every named flow, event and gateway gets explicit label bounds, put beside its line (never on it) in the first free place.
 * Not drawn, so refused with the ids (nothing is ever dropped silently): pools, lanes, text annotations, groups, data
 * objects and stores, and associations other than compensation. The result is parsed again before it is written.
 * Needs bpmn-moddle (installed in .claude/skills/camunda-bpmn/scripts/lint).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BpmnModdle } from 'bpmn-moddle';
import { CONTAINER_TYPES, contains, edgeConflicts, expanded, isEvent, isGateway, labelConflicts, loadConfig, NAMESPACES, NODE_TYPES, parentContainer, parseDiagram, segmentHitsRect, textSize, wellFormedProblems } from '../bpmn-layout-geometry.mjs';
import { repairEdges, routeAround } from './bpmn-router.mjs';

const NODE_KINDS = new Set(NODE_TYPES.filter((t) => !['lane', 'participant'].includes(t)));
const kindOf = (el) => el.$type.replace(/^bpmn:/, '').replace(/^./, (c) => c.toLowerCase());
const r1 = (n) => Math.round(n * 10) / 10;
const isCompensation = (association) => association.$type === 'bpmn:Association' && association.sourceRef?.$type === 'bpmn:BoundaryEvent'
  && (association.sourceRef.eventDefinitions || []).some((d) => d.$type === 'bpmn:CompensateEventDefinition') && !!association.targetRef?.isForCompensation;

function sizeFor(kind, cfg) {
  if (isGateway(kind)) return cfg.sizes.gateway;
  if (isEvent(kind)) return cfg.sizes.event;
  return cfg.sizes.task;
}

const translate = (result, dx, dy) => {
  for (const s of result.shapes) { s.rect = { ...s.rect, x: s.rect.x + dx, y: s.rect.y + dy }; }
  for (const e of result.edges) e.points = e.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  result.extent = { minX: result.extent.minX + dx, minY: result.extent.minY + dy, maxX: result.extent.maxX + dx, maxY: result.extent.maxY + dy };
  return result;
};

function extentOf(result) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of result.shapes) { minX = Math.min(minX, s.rect.x); minY = Math.min(minY, s.rect.y); maxX = Math.max(maxX, s.rect.x + s.rect.width); maxY = Math.max(maxY, s.rect.y + s.rect.height); }
  for (const e of result.edges) for (const p of e.points) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

/** Lays out one container (the process or one sub-process). Coordinates are relative; the caller translates them. */
function layoutScope(scope, cfg, collapsed) {
  const els = scope.flowElements || [];
  const isEventSub = (e) => kindOf(e) === 'subProcess' && e.triggeredByEvent;
  const nodeEls = els.filter((e) => NODE_KINDS.has(kindOf(e)) && kindOf(e) !== 'boundaryEvent' && !isEventSub(e));
  const boundaries = els.filter((e) => kindOf(e) === 'boundaryEvent');
  const flowEls = els.filter((e) => kindOf(e) === 'sequenceFlow');
  const eventSubs = els.filter(isEventSub);
  const g = cfg.grid;

  // 1. sizes (an open sub-process is laid out first and sized from its content)
  const nested = new Map();
  const size = new Map();
  for (const n of nodeEls) {
    const kind = kindOf(n);
    if (CONTAINER_TYPES.has(kind) && !collapsed.has(n.id)) {
      const inner = layoutScope(n, cfg, collapsed);
      const pad = g.subProcessPadding;
      const width = Math.max(cfg.sizes.expandedSubProcessMinimum.width, inner.extent.maxX - inner.extent.minX + pad.left + pad.right);
      const height = Math.max(cfg.sizes.expandedSubProcessMinimum.height, inner.extent.maxY - inner.extent.minY + pad.top + pad.bottom);
      nested.set(n.id, { inner, dx: pad.left - inner.extent.minX, dy: pad.top - inner.extent.minY });
      size.set(n.id, { width, height });
    } else size.set(n.id, sizeFor(kind, cfg));
  }
  const nodeById = new Map(nodeEls.map((n) => [n.id, n]));
  const hostOf = new Map(boundaries.map((b) => [b.id, b.attachedToRef?.id]));
  // a host is at least wide enough for its boundary events side by side; from three on, with room for their names between the lines
  const pitchOf = new Map();
  for (const [id, s] of size) {
    const attached = boundaries.filter((b) => hostOf.get(b.id) === id);
    if (!attached.length) continue;
    const names = attached.length < 3 ? [] : attached.map((b) => (b.name ? textSize(b.name, Math.min(...cfg.label.wrapWidths), cfg).width + 2 * cfg.label.edgeClearance + 4 : 0));
    const pitch = Math.max(cfg.sizes.event.width + g.boundaryGap, ...names);
    pitchOf.set(id, pitch);
    const needed = (attached.length - 1) * pitch + cfg.sizes.event.width;
    if (needed > s.width) size.set(id, { ...s, width: needed });
  }

  // 2. graph, loops back found by a depth-first walk from the start nodes
  const edges = [];
  // a compensation association is laid out like the flow of its boundary event, so the handler sits below the task
  const compensations = (scope.artifacts || []).filter(isCompensation);
  for (const f of [...flowEls, ...compensations]) {
    const srcId = f.sourceRef.id, tgtId = f.targetRef.id;
    const boundary = hostOf.has(srcId) ? srcId : null;
    const src = boundary ? hostOf.get(srcId) : srcId;
    if (!nodeById.has(src) || !nodeById.has(tgtId)) continue;
    // a named flow gets room for its name between the two shapes it joins
    const room = f.name ? textSize(f.name, Math.min(...cfg.label.wrapWidths), cfg).width + 2 * (cfg.label.shapeClearance + 1) : 0;
    edges.push({ id: f.id, src, tgt: tgtId, boundary, back: false, order: edges.length, gap: Math.max(g.columnGap, room) });
  }
  const out = new Map(nodeEls.map((n) => [n.id, []]));
  const incoming = new Map(nodeEls.map((n) => [n.id, 0]));
  for (const e of edges) { out.get(e.src).push(e); incoming.set(e.tgt, incoming.get(e.tgt) + 1); }
  const state = new Map();
  const finished = [];
  const walk = (n) => {
    state.set(n, 1);
    for (const e of out.get(n)) {
      if (state.get(e.tgt) === 1) e.back = true; else if (!state.get(e.tgt)) walk(e.tgt);
    }
    state.set(n, 2);
    finished.push(n);
  };
  const roots = nodeEls.filter((n) => incoming.get(n.id) === 0).map((n) => n.id);
  for (const id of [...roots, ...nodeEls.map((n) => n.id)]) if (!state.get(id)) walk(id);
  const topo = [...finished].reverse();
  const forward = (n) => out.get(n).filter((e) => !e.back);
  const preds = new Map(nodeEls.map((n) => [n.id, []]));
  for (const e of edges) if (!e.back) preds.get(e.tgt).push(e);

  // 3. columns: a node starts one column gap after the right edge of its furthest predecessor
  const x = new Map();
  for (const n of topo) {
    const p = preds.get(n);
    x.set(n, p.length ? Math.max(...p.map((e) => x.get(e.src) + size.get(e.src).width + e.gap)) : 0);
  }
  const depth = new Map();
  for (const n of [...topo].reverse()) depth.set(n, 1 + Math.max(0, ...forward(n).map((e) => depth.get(e.tgt))));

  // 4. rows: the longest continuation stays on the row of its gateway, other branches take the first free row below
  const row = new Map();
  const rowRight = new Map();
  const take = (n, r) => { row.set(n, r); rowRight.set(r, Math.max(rowRight.get(r) ?? -Infinity, x.get(n) + size.get(n).width)); };
  const busy = (r, n) => rowRight.has(r) && rowRight.get(r) + g.columnGap > x.get(n);
  const occupied = (r, n) => [...row].some(([id, v]) => v === r && x.get(id) < x.get(n) + size.get(n).width + g.columnGap / 2 && x.get(n) < x.get(id) + size.get(id).width + g.columnGap / 2);
  for (const n of topo) {
    if (!row.has(n)) {
      let r = 0;
      while (busy(r, n)) r++;
      take(n, r);
    }
    const kids = [...forward(n)].sort((a, b) => (a.boundary ? 1 : 0) - (b.boundary ? 1 : 0) || depth.get(b.tgt) - depth.get(a.tgt) || a.order - b.order);
    // A gateway with two or more branches besides the straight one sends the last of them UP, so the exits leave from
    // different vertices (right, bottom, top) instead of two parallel lines from the bottom.
    const fresh = kids.filter((e) => !row.has(e.tgt) && !e.boundary);
    const upward = isGateway(kindOf(nodeById.get(n))) && fresh.length >= 3 ? fresh[fresh.length - 1] : null;
    let sameTaken = false;
    for (const e of kids) {
      if (row.has(e.tgt)) continue;
      if (!sameTaken && !e.boundary && !occupied(row.get(n), e.tgt)) { take(e.tgt, row.get(n)); sameTaken = true; continue; }
      let r = row.get(n) + (e === upward ? -1 : 1);
      while (busy(r, e.tgt)) r += e === upward ? -1 : 1;
      take(e.tgt, r);
    }
  }
  const rowGap = g.rowPitch - cfg.sizes.task.height;
  const rowList = [...new Set(row.values())].sort((p, q) => p - q);
  const half = new Map(rowList.map((r) => [r, Math.max(...[...row].filter(([, v]) => v === r).map(([id]) => size.get(id).height / 2), 0)]));
  const anchor = rowList.includes(0) ? 0 : rowList[0];
  const yc = new Map([[anchor, 0]]);
  for (let r = anchor + 1; r <= rowList[rowList.length - 1]; r++) yc.set(r, yc.get(r - 1) + (half.get(r - 1) ?? 0) + rowGap + (half.get(r) ?? 0));
  for (let r = anchor - 1; r >= rowList[0]; r--) yc.set(r, yc.get(r + 1) - (half.get(r + 1) ?? 0) - rowGap - (half.get(r) ?? 0));

  const rect = new Map();
  for (const n of nodeEls) {
    const s = size.get(n.id);
    rect.set(n.id, { x: x.get(n.id), y: yc.get(row.get(n.id)) - s.height / 2, width: s.width, height: s.height });
  }
  const topEdge = Math.min(...[...rect.values()].map((r) => r.y), 0);

  // boundary events sit on the bottom edge of their host
  const perHost = new Map();
  for (const b of boundaries) perHost.set(b.attachedToRef.id, [...(perHost.get(b.attachedToRef.id) || []), b]);
  const bRect = new Map();
  for (const [host, list] of perHost) {
    const h = rect.get(host);
    if (!h) continue;
    // the one whose flow goes furthest down sits left, so the flows below the host do not cross each other
    const deepest = (b) => Math.max(-Infinity, ...edges.filter((e) => e.boundary === b.id).map((e) => row.get(e.tgt)));
    const s = cfg.sizes.event;
    const pitch = Math.max(pitchOf.get(host), Math.min(h.width / list.length, h.width / 2));
    [...list].sort((a, b) => deepest(b) - deepest(a)).forEach((b, i) => {
      const centre = h.x + h.width / 2 + (i - (list.length - 1) / 2) * pitch;
      bRect.set(b.id, { x: centre - s.width / 2, y: h.y + h.height - s.height / 2, width: s.width, height: s.height });
    });
  }

  // 5. exits and entries of every flow
  const typeOf = (id) => kindOf(nodeById.get(id));
  const slotPoint = (id, slot, index, count) => {
    const r = rect.get(id), cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const gate = isGateway(typeOf(id));
    const spread = (i, n) => (i - (n - 1) / 2) * g.portStep;
    if (slot === 'E') return gate || isEvent(typeOf(id)) ? { x: r.x + r.width, y: cy } : { x: r.x + r.width, y: cy + spread(index, count) };
    if (slot === 'W') return { x: r.x, y: cy };
    // Several exits on one side of a gateway sit on its border at least gatewayExitStep apart (a lone exit is the vertex).
    const onDiamond = (dx, below) => ({ x: cx + dx, y: cy + (below ? 1 : -1) * (r.height / 2) * (1 - Math.abs(dx) / (r.width / 2)) });
    const exitStep = Math.min(g.gatewayExitStep, (r.width - cfg.audit.minParallelGap) / Math.max(1, count - 1)); // all exits stay on the diamond
    if (slot === 'S') {
      if (gate) return onDiamond((index - (count - 1) / 2) * exitStep, true);
      return { x: cx + (isEvent(typeOf(id)) ? 0 : spread(index, count)), y: r.y + r.height };
    }
    // N: index 0 is the outermost (rightmost) exit for loops back
    if (gate) return onDiamond((count - 1 - index - (count - 1) / 2) * exitStep, false);
    return { x: cx + (isEvent(typeOf(id)) ? 0 : spread(count - 1 - index, count)), y: r.y };
  };
  const entryPoint = (id, side, index, count) => {
    const r = rect.get(id), cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const off = isEvent(typeOf(id)) || isGateway(typeOf(id)) ? 0 : (index - (count - 1) / 2) * g.portStep;
    if (side === 'W') return { x: r.x, y: cy };
    if (side === 'S') return { x: cx + off, y: r.y + r.height };
    return { x: cx + off, y: r.y };
  };

  for (const e of edges) {
    if (e.back) e.kind = 'back';
    else if (e.boundary) e.kind = 'boundary';
    else if (row.get(e.tgt) === row.get(e.src)) e.kind = 'straight';
    else e.kind = row.get(e.tgt) > row.get(e.src) ? 'down' : 'up';
  }
  // entries: the first flow into a node takes its left side, the others come from below (or above)
  const entrySide = new Map();
  for (const n of nodeEls) {
    const into = edges.filter((e) => e.tgt === n.id && !e.back).sort((a, b) => (a.kind === 'straight' ? 0 : 1) - (b.kind === 'straight' ? 0 : 1) || a.order - b.order);
    let westTaken = false;
    for (const e of into) {
      if (e.kind === 'boundary') { entrySide.set(e.id, 'S'); continue; }
      if (!westTaken) { entrySide.set(e.id, 'W'); westTaken = true; } else entrySide.set(e.id, e.kind === 'up' ? 'N' : 'S');
    }
  }
  // loop lanes: a loop that encloses another one runs in a lane further out
  const backs = edges.filter((e) => e.back);
  for (const e of backs) { const a = rect.get(e.tgt), b = rect.get(e.src); e.span = [a.x + a.width / 2, b.x + b.width / 2].sort((p, q) => p - q); }
  const lane = new Map();
  for (const e of [...backs].sort((a, b) => (a.span[1] - a.span[0]) - (b.span[1] - b.span[0]) || a.order - b.order)) {
    let k = 1;
    for (const o of backs) if (lane.has(o.id) && o.span[0] < e.span[1] && o.span[1] > e.span[0]) k = Math.max(k, lane.get(o.id) + 1);
    lane.set(e.id, k);
  }

  // Routing around shapes: a line may not come within routeClearance of any shape other than its own two ends.
  const pathClear = (points, ...own) => points.slice(1).every((q, i) => [...rect].every(([other, r]) => own.includes(other) || !segmentHitsRect(points[i], q, expanded(r, g.routeClearance))));
  const offsets = (preferred) => { const list = [preferred]; for (let d = g.portStep / 2; d <= g.portStep / 2 * g.routeSearchSteps; d += g.portStep / 2) list.push(preferred - d, preferred + d); return list; };
  /**
   * A loop leaves (or enters) a shape straight up to its lane. When another shape stands in that column, slide along the
   * shape's edge to a free column, and when none is free jog sideways above the shape first. Returns the points from the
   * border point `base` to the lane.
   */
  const loopLeg = (id, base, laneY) => {
    const r = rect.get(id), plain = !(isGateway(typeOf(id)) || isEvent(typeOf(id)));
    const lo = r.x + g.routeClearance, hi = r.x + r.width - g.routeClearance;
    const jogY = base.y + (laneY < base.y ? -1 : 1) * g.boundaryDrop;
    for (const x of offsets(base.x)) {
      const onEdge = x === base.x || (plain && x >= lo && x <= hi);
      const points = onEdge ? [{ x, y: base.y }, { x, y: laneY }] : [base, { x: base.x, y: jogY }, { x, y: jogY }, { x, y: laneY }];
      if (pathClear(points, id)) return points;
    }
    return [base, { x: base.x, y: laneY }];
  };
  /** Down or up to another row and then right into the west side; when the straight drop hits a shape, drop beside it instead. */
  const lShape = (a, b, from, to) => {
    const direct = [a, { x: a.x, y: b.y }, b];
    if (pathClear(direct, from, to)) return direct;
    const midY = a.y + (b.y > a.y ? 1 : -1) * g.boundaryDrop;
    for (const x of offsets(a.x).slice(1)) {
      if (x > b.x - 2 * g.routeClearance) continue;
      const points = [a, { x: a.x, y: midY }, { x, y: midY }, { x, y: b.y }, b];
      if (pathClear(points, from, to)) return points;
    }
    return direct;
  };

  const waypoints = new Map();
  const bySource = (n, pick) => edges.filter((e) => e.src === n && !e.boundary && pick(e));
  const entryUse = new Map();
  const nextEntry = (tgt, side) => { const key = tgt + side; const i = entryUse.get(key) || 0; entryUse.set(key, i + 1); return i; };
  const entryCounts = new Map();
  for (const e of edges) { const k = e.tgt + (e.back ? 'N' : entrySide.get(e.id)); entryCounts.set(k, (entryCounts.get(k) || 0) + 1); }

  for (const n of nodeEls) {
    const id = n.id;
    const east = bySource(id, (e) => e.kind === 'straight');
    east.forEach((e, i) => {
      const a = slotPoint(id, 'E', i, east.length);
      const b = entryPoint(e.tgt, 'W', 0, 1);
      waypoints.set(e.id, a.y === b.y ? [a, b] : [a, { x: (a.x + b.x) / 2, y: a.y }, { x: (a.x + b.x) / 2, y: b.y }, b]);
    });
    const down = bySource(id, (e) => e.kind === 'down').sort((a, b) => (entrySide.get(a.id) === 'S' ? 0 : 1) - (entrySide.get(b.id) === 'S' ? 0 : 1) || row.get(b.tgt) - row.get(a.tgt) || a.order - b.order);
    down.forEach((e, i) => {
      const a = slotPoint(id, 'S', i, down.length);
      if (entrySide.get(e.id) === 'W') { waypoints.set(e.id, lShape(a, entryPoint(e.tgt, 'W', 0, 1), id, e.tgt)); return; }
      const t = rect.get(e.tgt);
      const k = nextEntry(e.tgt, 'S');
      const b = entryPoint(e.tgt, 'S', k, entryCounts.get(e.tgt + 'S'));
      const laneY = t.y + t.height + g.boundaryDrop;
      waypoints.set(e.id, [a, { x: a.x, y: laneY }, { x: b.x, y: laneY }, b]);
    });
    const up = bySource(id, (e) => e.kind === 'up').sort((a, b) => (entrySide.get(a.id) === 'N' ? 0 : 1) - (entrySide.get(b.id) === 'N' ? 0 : 1) || row.get(a.tgt) - row.get(b.tgt) || a.order - b.order);
    const loops = bySource(id, (e) => e.kind === 'back').sort((a, b) => (b.span[1] - b.span[0]) - (a.span[1] - a.span[0]) || a.order - b.order);
    const northCount = loops.length + up.length;
    loops.forEach((e, i) => {
      const laneY = topEdge - lane.get(e.id) * g.loopLaneGap;
      const a = slotPoint(id, 'N', i, northCount);
      const k = nextEntry(e.tgt, 'N');
      const b = entryPoint(e.tgt, 'N', entryCounts.get(e.tgt + 'N') - 1 - k, entryCounts.get(e.tgt + 'N'));
      waypoints.set(e.id, [...loopLeg(id, a, laneY), ...loopLeg(e.tgt, b, laneY).reverse()]);
    });
    up.forEach((e, i) => {
      const a = slotPoint(id, 'N', loops.length + i, northCount);
      if (entrySide.get(e.id) === 'W') { waypoints.set(e.id, lShape(a, entryPoint(e.tgt, 'W', 0, 1), id, e.tgt)); return; }
      const t = rect.get(e.tgt);
      const k = nextEntry(e.tgt, 'N');
      const b = entryPoint(e.tgt, 'N', k, entryCounts.get(e.tgt + 'N'));
      const laneY = t.y - g.boundaryDrop;
      waypoints.set(e.id, [a, { x: a.x, y: laneY }, { x: b.x, y: laneY }, b]);
    });
  }
  for (const e of edges.filter((x) => x.boundary)) {
    const br = bRect.get(e.boundary), t = rect.get(e.tgt), host = rect.get(e.src);
    const a = { x: br.x + br.width / 2, y: br.y + br.height };
    const k = nextEntry(e.tgt, 'S');
    const b = entryPoint(e.tgt, 'S', k, entryCounts.get(e.tgt + 'S'));
    const laneY = Math.max(host.y + host.height, t.y + t.height) + g.boundaryDrop + cfg.sizes.event.height / 2;
    waypoints.set(e.id, [a, { x: a.x, y: laneY }, { x: b.x, y: laneY }, b]);
  }

  const result = { shapes: [], edges: [], extent: null };
  for (const n of nodeEls) {
    const nest = nested.get(n.id);
    result.shapes.push({ id: n.id, rect: rect.get(n.id), isExpanded: !!nest });
    // (a collapsed sub-process has no nested result: its content goes to its own plane)
    if (nest) {
      const moved = translate({ shapes: nest.inner.shapes.map((s) => ({ ...s })), edges: nest.inner.edges.map((e) => ({ ...e })), extent: { ...nest.inner.extent } }, rect.get(n.id).x + nest.dx, rect.get(n.id).y + nest.dy);
      result.shapes.push(...moved.shapes);
      result.edges.push(...moved.edges);
    }
  }
  for (const b of boundaries) if (bRect.has(b.id)) result.shapes.push({ id: b.id, rect: bRect.get(b.id), isExpanded: false });
  for (const e of edges) result.edges.push({ id: e.id, points: waypoints.get(e.id) });
  result.extent = extentOf(result);

  // 6. event sub-processes: their own band below the main flow, side by side while they fit the width of the main flow
  if (eventSubs.length) {
    const width = result.extent.maxX - result.extent.minX;
    let cursorX = result.extent.minX, bandY = result.extent.maxY + g.bandGap, bandHeight = 0;
    for (const sub of eventSubs) {
      const open = !collapsed.has(sub.id);
      const inner = open ? layoutScope(sub, cfg, collapsed) : { shapes: [], edges: [], extent: { minX: 0, minY: 0, maxX: 0, maxY: 0 } };
      const pad = g.subProcessPadding;
      const w = open ? Math.max(cfg.sizes.expandedSubProcessMinimum.width, inner.extent.maxX - inner.extent.minX + pad.left + pad.right) : cfg.sizes.task.width;
      const h = open ? Math.max(cfg.sizes.expandedSubProcessMinimum.height, inner.extent.maxY - inner.extent.minY + pad.top + pad.bottom) : cfg.sizes.task.height;
      if (cursorX > result.extent.minX && cursorX + w - result.extent.minX > width * g.maxBandWidthFactor) { cursorX = result.extent.minX; bandY += bandHeight + g.bandGap; bandHeight = 0; }
      const box = { x: cursorX, y: bandY, width: w, height: h };
      result.shapes.push({ id: sub.id, rect: box, isExpanded: open });
      const moved = translate(inner, box.x + pad.left - inner.extent.minX, box.y + pad.top - inner.extent.minY);
      result.shapes.push(...moved.shapes);
      result.edges.push(...moved.edges);
      cursorX += w + g.bandColumnGap;
      bandHeight = Math.max(bandHeight, h);
    }
    result.extent = extentOf(result);
  }
  return result;
}

// ---- labels ---------------------------------------------------------------------------------------------------------

function wrapped(text, cfg, width) { return textSize(text, width, cfg); }

function flowCandidates(points, sourceIsGateway, size, cfg) {
  const { sideGap, alongGap } = cfg.label;
  const segs = points.slice(1).map((b, i) => ({ a: points[i], b, len: Math.abs(b.x - points[i].x) + Math.abs(b.y - points[i].y), first: i === 0 }));
  const order = sourceIsGateway ? [...segs].sort((p, q) => (q.first ? 1 : 0) - (p.first ? 1 : 0) || q.len - p.len) : [...segs].sort((p, q) => q.len - p.len);
  const list = [];
  for (const s of order) {
    const horizontal = s.a.y === s.b.y;
    const lo = horizontal ? Math.min(s.a.x, s.b.x) : Math.min(s.a.y, s.b.y), hi = horizontal ? Math.max(s.a.x, s.b.x) : Math.max(s.a.y, s.b.y);
    const startFirst = horizontal ? s.a.x <= s.b.x : s.a.y <= s.b.y;
    const place = (t) => { // t: position of the label's low edge along the segment
      if (horizontal) return [{ x: t, y: s.a.y - sideGap - size.height }, { x: t, y: s.a.y + sideGap }];
      return [{ x: s.a.x + sideGap, y: t }, { x: s.a.x - sideGap - size.width, y: t }];
    };
    const length = horizontal ? size.width : size.height;
    const near = startFirst ? lo + alongGap : hi - alongGap - length;
    const far = startFirst ? hi - alongGap - length : lo + alongGap;
    const middle = (lo + hi) / 2 - length / 2;
    const ts = sourceIsGateway && s.first ? [near, middle, far] : [middle, near, far];
    for (const t of ts) for (const pos of place(t)) list.push({ ...pos, width: size.width, height: size.height });
  }
  return list;
}

function elementCandidates(r, size, cfg, gateway, further = 0) {
  const sideGap = cfg.label.sideGap + further;
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2, w = size.width, h = size.height;
  const corners = [
    { x: r.x - sideGap - w, y: r.y - sideGap - h }, { x: r.x + r.width + sideGap, y: r.y - sideGap - h },
    { x: r.x - sideGap - w, y: r.y + r.height + sideGap }, { x: r.x + r.width + sideGap, y: r.y + r.height + sideGap },
  ];
  // a gateway label sits at a corner (above first), so it never reads as the label of a line that leaves the gateway
  if (gateway) return [...corners, { x: cx - w / 2, y: r.y - sideGap - h }, { x: cx - w / 2, y: r.y + r.height + sideGap }, { x: r.x + r.width + sideGap, y: cy - h / 2 }, { x: r.x - sideGap - w, y: cy - h / 2 }].map((p) => ({ ...p, width: w, height: h }));
  return [
    { x: cx - w / 2, y: r.y + r.height + sideGap }, { x: cx - w / 2, y: r.y - sideGap - h },
    { x: r.x + r.width + sideGap, y: cy - h / 2 }, { x: r.x - sideGap - w, y: cy - h / 2 },
    { x: r.x - sideGap - w, y: r.y - sideGap - h }, { x: r.x + r.width + sideGap, y: r.y - sideGap - h },
    { x: r.x - sideGap - w, y: r.y + r.height + sideGap }, { x: r.x + r.width + sideGap, y: r.y + r.height + sideGap },
  ].map((p) => ({ ...p, width: w, height: h }));
}

/** A boundary event's name sits beside the line that leaves it downwards, on the outer side first. */
function boundaryCandidates(r, host, size, cfg) {
  const { sideGap, shapeClearance, edgeClearance } = cfg.label;
  const cx = r.x + r.width / 2, w = size.width, h = size.height;
  const sides = [cx - edgeClearance - 1 - w, cx + edgeClearance + 1];
  if (!host || cx > host.x + host.width / 2) sides.reverse();
  return [0, 1, 2, 3].flatMap((k) => sides.map((x) => ({ x, y: r.y + r.height + shapeClearance + k * (h + sideGap), width: w, height: h })));
}

/** Gives every named flow, event and gateway its label place; returns the labels for which no place is free of conflicts. */
function placeLabels(model, plane, cfg, first, reserved) {
  const placed = [], failed = [];
  for (const item of [...plane.shapes.values(), ...plane.edges.values()]) item.explicitLabel = null;
  const tryList = (owner, kind, text, build) => {
    let best = null;
    const candidates = function* () {
      if (reserved.has(owner)) yield reserved.get(owner);
      for (const width of cfg.label.wrapWidths) yield* build(wrapped(text, cfg, width));
    };
    for (const rect of candidates()) {
      const conflicts = labelConflicts(rect, owner, kind, model, plane, placed, cfg);
      const box = parentContainer(model, plane, kind, owner);
      if (box && !contains(box.rect, rect)) conflicts.push({ code: 'LABEL_OUTSIDE_CONTAINER' });
      if (!conflicts.length) return rect;
      // prefer a place that only lines are in the way of: those can be routed around it
      const score = conflicts.length + (conflicts.every((c) => c.code === 'EDGE_LABEL_CLEARANCE') ? 0 : 1000);
      if (!best || score < best.score) best = { rect, score, conflicts };
    }
    failed.push({ owner, rect: best.rect, conflicts: best.conflicts });
    return best.rect;
  };
  const gateway = (id) => isGateway(model.elements.get(id)?.type);
  const wanted = [
    ...[...plane.edges.values()].filter((e) => model.flows.get(e.id)?.name).map((item) => ({ item, kind: 'flow', rank: 0 })),
    ...[...plane.shapes.values()].filter((s) => { const e = model.elements.get(s.id); return e?.name && (isEvent(e.type) || isGateway(e.type)); }).map((item) => ({ item, kind: 'element', rank: gateway(item.id) ? 1 : 2 })),
  ].sort((a, b) => (first.has(b.item.id) ? 1 : 0) - (first.has(a.item.id) ? 1 : 0) || a.rank - b.rank);
  for (const { item, kind } of wanted) {
    if (kind === 'flow') {
      const flow = model.flows.get(item.id);
      item.explicitLabel = tryList(item.id, 'flow', flow.name, (size) => flowCandidates(item.points, gateway(flow.sourceRef), size, cfg));
    } else {
      const element = model.elements.get(item.id);
      const host = plane.shapes.get(element.attachedToRef)?.rect;
      item.explicitLabel = tryList(item.id, 'element', element.name, (size) => [
        ...(element.type === 'boundaryEvent' ? boundaryCandidates(item.rect, host, size, cfg) : []),
        // when every close place is taken, one a step or two further out
        ...[0, 1, 2].flatMap((ring) => elementCandidates(item.rect, size, cfg, isGateway(element.type), ring * cfg.label.alongGap)),
      ]);
    }
    placed.push({ owner: item.id, rect: item.explicitLabel });
  }
  return failed;
}

/**
 * Labels, and what to do for one that fits nowhere: it goes first in the next round, and when only lines are in its way
 * those lines are routed around the place it takes.
 */
function labelPlane(model, plane, cfg) {
  const first = new Set(), reserved = new Map();
  let failed = placeLabels(model, plane, cfg, first, reserved);
  for (let pass = 0; failed.length && pass < cfg.router.passes; pass++) {
    for (const f of failed) {
      first.add(f.owner);
      if (f.conflicts.every((c) => c.code === 'EDGE_LABEL_CLEARANCE')) {
        reserved.set(f.owner, f.rect);
        const avoid = [...reserved.values()].map((r) => expanded(r, cfg.label.edgeClearance + 0.5));
        for (const id of new Set(f.conflicts.map((c) => c.other))) routeAround(model, plane, cfg, id, avoid);
      } else reserved.delete(f.owner);
    }
    repairEdges(model, plane, cfg);
    failed = placeLabels(model, plane, cfg, first, reserved);
  }
  return failed.length;
}

// ---- the file around the diagram -------------------------------------------------------------------------------------

const DIAGRAM_NAMESPACES = Object.fromEntries(Object.entries(NAMESPACES).filter(([, prefix]) => prefix !== 'bpmn').map(([uri, prefix]) => [prefix, uri]));
const ROOT_TAG = /<(?:[\w.-]+:)?definitions\b(?:[^>"']|"[^"]*"|'[^']*')*>/;
/** The text with comments and CDATA blanked (same length), so a search never finds a tag inside them. */
const masked = (xml) => xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, (m) => ' '.repeat(m.length));

/** Where the diagrams begin and end (-1 when there is none) and where the root element closes. */
function diagramSpan(xml) {
  const text = masked(xml);
  const first = text.search(/<(?:[\w.-]+:)?BPMNDiagram[\s/>]/);
  const ends = [...text.matchAll(/<\/(?:[\w.-]+:)?BPMNDiagram\s*>|<(?:[\w.-]+:)?BPMNDiagram\b[^<>]*\/>/g)].map((m) => m.index + m[0].length);
  const close = [...text.matchAll(/<\/(?:[\w.-]+:)?definitions\s*>/g)].pop()?.index ?? -1;
  return { first, end: ends.length ? Math.max(...ends) : -1, close };
}

/** Declares bpmndi, dc and di on the root element when they are missing. */
function withDiagramNamespaces(xml) {
  const root = ROOT_TAG.exec(masked(xml));
  if (!root) throw new Error('The BPMN does not parse: there is no definitions element.');
  const tag = xml.slice(root.index, root.index + root[0].length);
  let missing = '';
  for (const [prefix, uri] of Object.entries(DIAGRAM_NAMESPACES)) {
    const bound = new RegExp(`\\sxmlns:${prefix}\\s*=\\s*(["'])(.*?)\\1`).exec(tag);
    if (bound && bound[2] !== uri) throw new Error(`The prefix "${prefix}" is bound to ${bound[2]} in this file; the diagram needs it for ${uri}. Rename that prefix first.`);
    if (!bound) missing += ` xmlns:${prefix}="${uri}"`;
  }
  return missing ? xml.slice(0, root.index) + tag.slice(0, -1) + missing + '>' + xml.slice(root.index + tag.length) : xml;
}

/** Everything outside the diagrams (the diagram namespaces aside), used to prove that a run changed nothing but the diagram. */
export function semanticPart(xml) {
  const { first, end } = diagramSpan(xml);
  const text = first < 0 ? xml : xml.slice(0, first) + xml.slice(end);
  const uris = Object.values(DIAGRAM_NAMESPACES);
  return text.replace(ROOT_TAG, (tag) => tag.replace(/\sxmlns:[\w.-]+\s*=\s*(["'])(.*?)\1/g, (attr, q, uri) => (uris.includes(uri) ? '' : attr)));
}

// ---- assembly -------------------------------------------------------------------------------------------------------

const num = (n) => String(r1(n));
const boundsXml = (r, pad) => `${pad}<dc:Bounds x="${num(r.x)}" y="${num(r.y)}" width="${num(r.width)}" height="${num(r.height)}" />`;

/** Every scope of the process: the process and, depth first in document order, its sub-processes. */
const scopesOf = (scope) => [scope, ...(scope.flowElements || []).filter((e) => CONTAINER_TYPES.has(kindOf(e))).flatMap(scopesOf)];

/** Refuses what this step cannot draw, naming it, so that no part of a diagram is ever lost. */
function refuseUndrawable(process) {
  const found = [];
  for (const scope of scopesOf(process)) {
    for (const set of scope.laneSets || []) for (const lane of set.lanes || []) found.push(`lane ${lane.id}`);
    for (const a of scope.artifacts || []) if (!isCompensation(a)) found.push(`${kindOf(a)} ${a.id}`);
    for (const e of scope.flowElements || []) if (/^data(Object|Store)Reference$/.test(kindOf(e))) found.push(`${kindOf(e)} ${e.id}`);
  }
  if (found.length) throw new Error(`This step does not draw ${found.join(', ')}. Remove them (use bpmn:documentation for notes) or lay the file out in the Modeler. Nothing was written.`);
}

/** The sub-processes that stay collapsed: drawn so in the file (own plane or collapsed shape), or named by the caller. */
function collapsedSubProcesses(process, input, requested) {
  const subs = scopesOf(process).slice(1);
  for (const id of requested) if (!subs.some((s) => s.id === id)) throw new Error(`--collapse: there is no sub-process with id ${id}.`);
  const owners = new Set(input.planes.map((p) => p.bpmnElement));
  const closed = (sub) => input.planes.some((plane) => {
    const shape = plane.shapes.get(sub.id);
    if (!shape) return false;
    // isExpanded left out means collapsed, unless the content is drawn beside it
    return shape.expandedAttr === 'false' || (shape.expandedAttr === undefined && !(sub.flowElements || []).some((e) => plane.shapes.has(e.id)));
  });
  return new Set(subs.filter((s) => requested.includes(s.id) || owners.has(s.id) || closed(s)).map((s) => s.id));
}

/** One plane placed, routed and labelled; `problems` counts what the audit would still report about its lines and labels. */
function arrange(owner, collapsed, cfg) {
  const result = layoutScope(owner, cfg, collapsed);
  const shift = cfg.grid.margin;
  translate(result, shift - result.extent.minX, shift - result.extent.minY);

  const elements = new Map(), flows = new Map(), associations = new Map();
  const collect = (scope) => {
    for (const a of (scope.artifacts || []).filter(isCompensation)) associations.set(a.id, { id: a.id, name: '', sourceRef: a.sourceRef.id, targetRef: a.targetRef.id });
    for (const el of scope.flowElements || []) {
      const kind = kindOf(el);
      if (kind === 'sequenceFlow') flows.set(el.id, { id: el.id, name: el.name || '', sourceRef: el.sourceRef?.id, targetRef: el.targetRef?.id });
      else if (NODE_KINDS.has(kind)) {
        elements.set(el.id, { id: el.id, type: kind, name: el.name || '', attachedToRef: el.attachedToRef?.id });
        if (CONTAINER_TYPES.has(kind) && !collapsed.has(el.id)) collect(el);
      }
    }
  };
  collect(owner);
  const plane = { shapes: new Map(result.shapes.map((s) => [s.id, { id: s.id, rect: s.rect, explicitLabel: null, isExpanded: s.isExpanded }])), edges: new Map(result.edges.map((e) => [e.id, { id: e.id, points: e.points || [], explicitLabel: null }])) };
  const drawn = { elements, flows: new Map([...flows, ...associations]), planes: [plane] };
  repairEdges(drawn, plane, cfg);
  const unplaced = labelPlane(drawn, plane, cfg);
  for (const e of result.edges) e.points = plane.edges.get(e.id).points;
  return { result, elements, plane, problems: unplaced + edgeConflicts(drawn, plane, cfg).length };
}

/** The first spacing that leaves no problem (wider ones only when needed), else the one with the fewest. */
function bestArrangement(owner, collapsed, cfg) {
  let best = null;
  for (const s of cfg.grid.spacing) {
    const g = cfg.grid;
    const wider = { ...cfg, grid: { ...g, columnGap: g.columnGap * s, rowPitch: cfg.sizes.task.height + (g.rowPitch - cfg.sizes.task.height) * s, loopLaneGap: g.loopLaneGap * s, boundaryDrop: g.boundaryDrop * s } };
    const made = arrange(owner, collapsed, wider);
    if (!best || made.problems < best.problems) best = made;
    if (!best.problems) break;
  }
  return best;
}

/** One BPMNDiagram (the process, or the drill-down of a collapsed sub-process) as XML lines. */
function planeXml(owner, ids, collapsed, input, cfg) {
  const { result, elements, plane } = bestArrangement(owner, collapsed, cfg);
  const shift = cfg.grid.margin;

  // keep everything on the page: move the whole diagram so that no label starts left of or above the margin
  let minX = Infinity, minY = Infinity;
  for (const s of plane.shapes.values()) for (const r of [s.rect, s.explicitLabel].filter(Boolean)) { minX = Math.min(minX, r.x); minY = Math.min(minY, r.y); }
  for (const e of plane.edges.values()) if (e.explicitLabel) { minX = Math.min(minX, e.explicitLabel.x); minY = Math.min(minY, e.explicitLabel.y); }
  const dx = Math.max(0, shift - minX) || 0, dy = Math.max(0, shift - minY) || 0;
  const moved = (r) => ({ x: r.x + dx, y: r.y + dy, width: r.width, height: r.height });

  const ind = '    ';
  const lines = [`  <bpmndi:BPMNDiagram id="${ids.diagramId}">`, `    <bpmndi:BPMNPlane id="${ids.planeId}" bpmnElement="${owner.id}">`];
  for (const s of result.shapes) {
    const type = elements.get(s.id)?.type;
    const label = plane.shapes.get(s.id).explicitLabel;
    const marker = input.planes.map((p) => p.shapes.get(s.id)?.markerAttr).find((v) => v !== undefined) ?? (type === 'exclusiveGateway' ? 'true' : undefined);
    const extra = (CONTAINER_TYPES.has(type) ? ` isExpanded="${s.isExpanded}"` : '') + (marker === undefined ? '' : ` isMarkerVisible="${marker}"`);
    lines.push(`${ind}<bpmndi:BPMNShape id="${s.id}_di" bpmnElement="${s.id}"${extra}>`, boundsXml(moved(s.rect), ind + '  '));
    if (label) lines.push(`${ind}  <bpmndi:BPMNLabel>`, boundsXml(moved(label), ind + '    '), `${ind}  </bpmndi:BPMNLabel>`);
    lines.push(`${ind}</bpmndi:BPMNShape>`);
  }
  for (const e of result.edges) {
    const label = plane.edges.get(e.id).explicitLabel;
    lines.push(`${ind}<bpmndi:BPMNEdge id="${e.id}_di" bpmnElement="${e.id}">`);
    for (const p of e.points) lines.push(`${ind}  <di:waypoint x="${num(p.x + dx)}" y="${num(p.y + dy)}" />`);
    if (label) lines.push(`${ind}  <bpmndi:BPMNLabel>`, boundsXml(moved(label), ind + '    '), `${ind}  </bpmndi:BPMNLabel>`);
    lines.push(`${ind}</bpmndi:BPMNEdge>`);
  }
  lines.push('    </bpmndi:BPMNPlane>', '  </bpmndi:BPMNDiagram>');
  return lines;
}

/** The result must read back: well-formed, no new parser warning, and exactly one shape or edge for every node and flow. */
async function proveReadable(xml, process, before) {
  const model = parseDiagram(xml);
  const { warnings } = await new BpmnModdle().fromXML(xml);
  const added = warnings.filter((w) => !before.includes(w.message));
  if (added.length) throw new Error(`The result does not read back (${added[0].message}). Nothing was written.`);
  const drawn = new Map();
  for (const plane of model.planes) for (const d of plane.di) drawn.set(d.bpmnElement, (drawn.get(d.bpmnElement) || 0) + 1);
  for (const scope of scopesOf(process)) {
    for (const el of [...(scope.flowElements || []).filter((e) => NODE_KINDS.has(kindOf(e)) || kindOf(e) === 'sequenceFlow'), ...(scope.artifacts || [])]) {
      if (drawn.get(el.id) !== 1) throw new Error(`The result would not draw ${el.id} exactly once (check its sourceRef, targetRef or attachedToRef). Nothing was written.`);
    }
  }
}

export async function relayoutXml(input, cfg = loadConfig(), { collapse = [] } = {}) {
  const xml = withDiagramNamespaces(input);
  const problems = wellFormedProblems(xml);
  if (problems.length) throw new Error(`The BPMN does not parse: ${problems[0]}`);
  const { rootElement: defs, warnings } = await new BpmnModdle().fromXML(xml);
  const fatal = (warnings || []).filter((w) => /unparsable|failed to parse/i.test(w.message || ''));
  if (fatal.length) throw new Error(`The BPMN does not parse: ${fatal[0].message}`);
  const roots = defs.rootElements || [];
  const processes = roots.filter((e) => e.$type === 'bpmn:Process');
  if (roots.some((e) => e.$type === 'bpmn:Collaboration')) throw new Error('This step does not draw pools (a collaboration); lay the file out in the Modeler. Nothing was written.');
  if (processes.length !== 1) throw new Error(`Expected one process, found ${processes.length}.`);
  const process = processes[0];
  refuseUndrawable(process);

  const existing = parseDiagram(xml);
  const collapsed = collapsedSubProcesses(process, existing, collapse);
  const owners = [process, ...scopesOf(process).slice(1).filter((s) => collapsed.has(s.id))];
  const lines = owners.flatMap((owner) => {
    // keep the ids of the diagram that showed this element before; a single stale diagram keeps its ids for the process
    const old = existing.planes.find((p) => p.bpmnElement === owner.id) || (owner === process ? existing.planes.find((p) => !collapsed.has(p.bpmnElement)) : null);
    return planeXml(owner, { diagramId: old?.diagramId || `BPMNDiagram_${owner.id}`, planeId: old?.planeId || `BPMNPlane_${owner.id}` }, collapsed, existing, cfg);
  });

  const eol = xml.includes('\r\n') ? '\r\n' : '\n';
  const { first, end, close } = diagramSpan(xml);
  let head = xml.slice(0, first >= 0 ? first : close).replace(/[ \t]+$/, '');
  if (!head.endsWith('\n')) head += eol;
  const tail = first >= 0 ? xml.slice(end).replace(/^\r?\n/, '') : xml.slice(close);
  const after = head + lines.join(eol) + eol + tail;
  await proveReadable(after, process, (warnings || []).map((w) => w.message));
  return after;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--collapse');
  const collapse = at >= 0 ? String(args.splice(at, 2)[1] || '').split(',').filter(Boolean) : [];
  const [input, output] = args;
  if (!input || (at >= 0 && !collapse.length)) { console.error('Usage: bpmn-relayout.mjs <in.bpmn> [out.bpmn] [--collapse <subProcessId,...>]'); process.exit(2); }
  try {
    const before = fs.readFileSync(input, 'utf8');
    const after = await relayoutXml(before, loadConfig(), { collapse });
    if (semanticPart(before).replace(/\s+/g, '') !== semanticPart(after).replace(/\s+/g, '')) throw new Error('Internal check failed: the process text changed. Nothing was written.');
    fs.writeFileSync(output || input, after, 'utf8');
    console.log(`Layout written to ${output || input}; the process text is unchanged.`);
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exit(1);
  }
}
