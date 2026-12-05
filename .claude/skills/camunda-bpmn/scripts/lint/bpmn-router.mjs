/**
 * Second pass of the layout step: the lines the row-and-column routing left in conflict (through a shape, on top of another line,
 * sharing a gateway exit) are removed and routed again, each by an A* search on a grid, around shapes and the lines that stay.
 * Deterministic. Every number comes from layout-config.json.
 */
import { edgeConflicts, expanded, isContainerShape, isEvent, isGateway, segmentHitsRect, segmentsOf } from '../bpmn-layout-geometry.mjs';

const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]]; // east, south, west, north
const SIDES = { E: 0, S: 1, W: 2, N: 3 };

/** The points a line may leave or enter a shape at, with the direction away from the shape and how much the side is preferred. */
function ports(shape, type, role, cfg) {
  const r = shape.rect, cx = r.x + r.width / 2, cy = r.y + r.height / 2, step = cfg.grid.portStep;
  const preference = role === 'source' ? { E: 0, S: 1, N: 2, W: 4 } : { W: 0, S: 1, N: 2, E: 4 };
  const out = [];
  const add = (side, x, y, extra = 0) => out.push({ x, y, dir: SIDES[side], cost: preference[side] * step + extra });
  if (type === 'boundaryEvent' && role === 'source') {
    add('S', cx, r.y + r.height);
  } else if (isEvent(type)) {
    add('E', r.x + r.width, cy); add('S', cx, r.y + r.height); add('W', r.x, cy); add('N', cx, r.y);
    // two lines into one small circle: from below or above, half the shared-node gap beside the middle
    const dx = cfg.audit.minSharedNodeGap / 2, rise = Math.sqrt(Math.max(0, (r.width / 2) ** 2 - dx ** 2));
    for (const side of [-dx, dx]) { add('S', cx + side, cy + rise, step); add('N', cx + side, cy - rise, step); }
  } else if (isGateway(type)) {
    add('E', r.x + r.width, cy); add('S', cx, r.y + r.height); add('W', r.x, cy); add('N', cx, r.y);
    for (const dx of [-cfg.grid.gatewayExitStep, cfg.grid.gatewayExitStep]) {
      const rise = (r.height / 2) * (1 - Math.abs(dx) / (r.width / 2));
      add('S', cx + dx, cy + rise, step); add('N', cx + dx, cy - rise, step);
      // and sideways, as far above and below the middle, for a merge that many lines run into
      const inset = (r.width / 2) * (1 - Math.abs(dx) / (r.height / 2));
      add('W', cx - inset, cy + dx, 2 * step); add('E', cx + inset, cy + dx, 2 * step);
    }
  } else {
    for (const k of [0, -1, 1]) {
      const along = k * step, extra = Math.abs(k) * step / 2;
      add('E', r.x + r.width, cy + along, extra); add('W', r.x, cy + along, extra);
      add('S', cx + along, r.y + r.height, extra); add('N', cx + along, r.y, extra);
    }
  }
  return out;
}

const unique = (values) => [...new Set(values.map((v) => Math.round(v * 10) / 10))].sort((a, b) => a - b);
const firstAtLeast = (list, v) => { let lo = 0, hi = list.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < v) lo = mid + 1; else hi = mid; } return lo; };

/** A small binary heap of [priority, order, state]. */
function heap() {
  const items = [];
  let order = 0;
  const less = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  return {
    get size() { return items.length; },
    push(priority, state) {
      items.push([priority, order++, state]);
      for (let i = items.length - 1; i > 0;) { const p = (i - 1) >> 1; if (!less(items[i], items[p])) break; [items[i], items[p]] = [items[p], items[i]]; i = p; }
    },
    pop() {
      const top = items[0], last = items.pop();
      if (items.length) {
        items[0] = last;
        for (let i = 0; ;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < items.length && less(items[l], items[m])) m = l; if (r < items.length && less(items[r], items[m])) m = r; if (m === i) break; [items[i], items[m]] = [items[m], items[i]]; i = m; }
      }
      return top;
    },
  };
}

const simplify = (points) => points.filter((p, i) => {
  const a = points[i - 1], b = points[i + 1];
  return !a || !b || !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y));
});

/** One line from the source to the target of `flow`, or null when the grid has none. */
function route(flow, model, plane, others, cfg, reserved = []) {
  const source = plane.shapes.get(flow.sourceRef), target = plane.shapes.get(flow.targetRef);
  if (!source || !target) return null;
  const { cell, clearance, turnCost, crossCost, reach } = cfg.router;
  const gap = cfg.audit.minSharedNodeGap;
  const typeOf = (id) => model.elements.get(id)?.type;
  const holds = (box, shape) => box !== shape && shape.rect.x >= box.rect.x && shape.rect.y >= box.rect.y && shape.rect.x + shape.rect.width <= box.rect.x + box.rect.width && shape.rect.y + shape.rect.height <= box.rect.y + box.rect.height;
  const shapes = [...plane.shapes.values()];
  const containers = shapes.filter((s) => isContainerShape(model, s));
  // the line stays inside the innermost box that holds both ends, and never crosses a box that holds neither
  const room = containers.filter((c) => holds(c, source) && holds(c, target)).sort((a, b) => a.rect.width * a.rect.height - b.rect.width * b.rect.height)[0]?.rect;
  const obstacles = [
    ...reserved,
    ...shapes.filter((s) => !isContainerShape(model, s)).map((s) => expanded(s.rect, clearance)),
    ...containers.filter((c) => !holds(c, source) && !holds(c, target)).map((c) => expanded(c.rect, c === source || c === target ? 0 : clearance)),
  ];
  // a gateway exit another line already uses is taken
  const used = isGateway(typeOf(flow.sourceRef)) ? others.filter((e) => model.flows.get(e.id)?.sourceRef === flow.sourceRef).map((e) => e.points[0]) : [];
  const free = (p) => !used.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < cfg.audit.minParallelGap);
  const starts = ports(source, typeOf(flow.sourceRef), 'source', cfg).filter(free), goals = ports(target, typeOf(flow.targetRef), 'target', cfg);
  const stub = clearance + 2;
  // the first grid point lies outside the shape's box, also for a port on the slanted side of a diamond or on a circle
  const tip = (p, r) => {
    const [dx, dy] = DIRS[p.dir];
    return { x: dx ? (dx > 0 ? r.x + r.width + stub : r.x - stub) : p.x, y: dy ? (dy > 0 ? r.y + r.height + stub : r.y - stub) : p.y };
  };

  const ends = [source.rect, target.rect];
  const low = { x: Math.min(...ends.map((r) => r.x)) - reach, y: Math.min(...ends.map((r) => r.y)) - reach };
  const high = { x: Math.max(...ends.map((r) => r.x + r.width)) + reach, y: Math.max(...ends.map((r) => r.y + r.height)) + reach };
  if (room) { low.x = Math.max(low.x, room.x + 4); low.y = Math.max(low.y, room.y + 4); high.x = Math.min(high.x, room.x + room.width - 4); high.y = Math.min(high.y, room.y + room.height - 4); }
  const lines = (axis, size) => {
    const values = [];
    for (let v = Math.ceil(low[axis] / cell) * cell; v <= high[axis]; v += cell) values.push(v);
    for (const p of starts) values.push(tip(p, source.rect)[axis]);
    for (const p of goals) values.push(tip(p, target.rect)[axis]);
    return unique(values.filter((v) => v >= low[axis] - stub && v <= high[axis] + stub && v >= 0));
  };
  const xs = lines('x'), ys = lines('y');
  const nx = xs.length, ny = ys.length;
  // blocked moves: [0] to the east of a point, [1] to the south of it
  const blocked = [new Uint8Array(nx * ny), new Uint8Array(nx * ny)];
  const crossing = [new Uint8Array(nx * ny), new Uint8Array(nx * ny)];
  const mark = (axis, rect) => { // every move of this direction that enters the open rectangle
    const list = axis === 0 ? blocked[0] : blocked[1];
    const [along, across, alongSize, acrossSize] = axis === 0 ? [xs, ys, 'width', 'height'] : [ys, xs, 'height', 'width'];
    const [a, b] = axis === 0 ? ['x', 'y'] : ['y', 'x'];
    for (let j = firstAtLeast(across, rect[b] + 0.01); j < across.length && across[j] < rect[b] + rect[acrossSize] - 0.01; j++) {
      for (let i = Math.max(0, firstAtLeast(along, rect[a] + 0.01) - 1); i + 1 < along.length && along[i] < rect[a] + rect[alongSize] - 0.01; i++) {
        if (along[i + 1] > rect[a] + 0.01) list[axis === 0 ? j * nx + i : i * nx + j] = 1;
      }
    }
  };
  for (const r of obstacles) { mark(0, r); mark(1, r); }
  for (const edge of others) {
    for (const { a, b } of segmentsOf(edge.points)) {
      const horizontal = a.y === b.y;
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(a.x - b.x), h = Math.abs(a.y - b.y);
      // no parallel line closer than the gap; a perpendicular one may be crossed at a price
      mark(horizontal ? 0 : 1, horizontal ? { x, y: y - gap + 0.5, width: w, height: 2 * gap - 1 } : { x: x - gap + 0.5, y, width: 2 * gap - 1, height: h });
      const axis = horizontal ? 1 : 0;
      const [along, across] = axis === 0 ? [xs, ys] : [ys, xs];
      const [from, to, at] = horizontal ? [x, x + w, y] : [y, y + h, x];
      for (let j = firstAtLeast(across, from - 0.01); j < across.length && across[j] <= to + 0.01; j++) {
        const i = firstAtLeast(along, at - 0.01) - 1; // the move that reaches or passes the line
        if (i >= 0 && i + 1 < along.length) crossing[axis][axis === 0 ? j * nx + i : i * nx + j] = 1;
      }
    }
  }
  const clearStub = (a, b) => {
    const horizontal = a.y === b.y;
    if (b.x < 0 || b.y < 0) return false;
    if (reserved.some((r) => segmentHitsRect(a, b, r))) return false;
    if (shapes.some((s) => s !== source && s !== target && !isContainerShape(model, s) && !(typeOf(flow.sourceRef) === 'boundaryEvent' && model.elements.get(flow.sourceRef)?.attachedToRef === s.id) && segmentHitsRect(a, b, expanded(s.rect, cfg.audit.throughShapeMargin)))) return false;
    return !others.some((edge) => segmentsOf(edge.points).some((s) => {
      if ((s.a.y === s.b.y) !== horizontal) return false;
      const k = horizontal ? 'y' : 'x', along = horizontal ? 'x' : 'y';
      const overlap = Math.min(Math.max(a[along], b[along]), Math.max(s.a[along], s.b[along])) - Math.max(Math.min(a[along], b[along]), Math.min(s.a[along], s.b[along]));
      return overlap > cfg.audit.spanTolerance && Math.abs(a[k] - s.a[k]) < gap;
    }));
  };

  const index = (p) => {
    const i = firstAtLeast(xs, p.x - 0.01), j = firstAtLeast(ys, p.y - 0.01);
    return Math.abs((xs[i] ?? Infinity) - p.x) < 0.1 && Math.abs((ys[j] ?? Infinity) - p.y) < 0.1 ? j * nx + i : -1;
  };
  const goalAt = new Map();
  for (const goal of goals) {
    const at = index(tip(goal, target.rect));
    if (at >= 0 && clearStub(goal, tip(goal, target.rect))) goalAt.set(at * 4 + ((goal.dir + 2) % 4), goal);
  }
  const goalPoints = [...goalAt.keys()].map((s) => ({ x: xs[Math.floor(s / 4) % nx], y: ys[Math.floor(Math.floor(s / 4) / nx)] }));
  if (!goalPoints.length) return null;
  const estimate = (at) => Math.min(...goalPoints.map((g) => Math.abs(g.x - xs[at % nx]) + Math.abs(g.y - ys[Math.floor(at / nx)])));
  const best = new Float64Array(nx * ny * 4).fill(Infinity), from = new Int32Array(nx * ny * 4).fill(-1);
  const startOf = new Map();
  const queue = heap();
  for (const start of starts) {
    const at = index(tip(start, source.rect));
    if (at < 0 || !clearStub(start, tip(start, source.rect))) continue;
    const state = at * 4 + start.dir;
    if (start.cost >= best[state]) continue;
    best[state] = start.cost; startOf.set(state, start); queue.push(start.cost + estimate(at), state);
  }
  while (queue.size) {
    const [priority, , state] = queue.pop();
    const at = Math.floor(state / 4), dir = state % 4;
    if (priority > best[state] + estimate(at) + 0.01) continue; // reached cheaper since it was queued
    // arriving: the line must reach the goal stub heading into the shape (or turn into it there)
    for (let into = 0; into < 4; into++) {
      const key = at * 4 + into;
      const goal = goalAt.get(key);
      if (!goal || into === (dir + 2) % 4) continue;
      const points = [{ x: goal.x, y: goal.y }];
      let walk = state;
      for (;;) {
        points.push({ x: xs[Math.floor(walk / 4) % nx], y: ys[Math.floor(Math.floor(walk / 4) / nx)] });
        if (from[walk] < 0) break;
        walk = from[walk];
      }
      points.push({ x: startOf.get(walk).x, y: startOf.get(walk).y });
      return simplify(points.reverse());
    }
    const i = at % nx, j = Math.floor(at / nx);
    for (let next = 0; next < 4; next++) {
      if (next === (dir + 2) % 4) continue;
      const [dx, dy] = DIRS[next];
      const ni = i + dx, nj = j + dy;
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) continue;
      const axis = dx ? 0 : 1;
      const move = (dx < 0 || dy < 0) ? nj * nx + ni : at;
      if (blocked[axis][move]) continue;
      const cost = best[state] + Math.abs(xs[ni] - xs[i]) + Math.abs(ys[nj] - ys[j]) + (next === dir ? 0 : turnCost + (crossing[0][at] || crossing[1][at] ? crossCost : 0)) + (crossing[axis][move] ? crossCost : 0);
      const to = (nj * nx + ni) * 4 + next;
      if (cost < best[to]) { best[to] = cost; from[to] = state; queue.push(cost + estimate(nj * nx + ni), to); }
    }
  }
  return null;
}

/** Routes one line again so that it stays out of the reserved rectangles (label places) as well; false when there is no such way. */
export function routeAround(model, plane, cfg, id, reserved) {
  if (!model.flows.has(id)) return false;
  const others = [...plane.edges.values()].filter((e) => e.id !== id && e.points.length >= 2);
  const points = route(model.flows.get(id), model, plane, others, cfg, reserved);
  if (points) plane.edges.get(id).points = points;
  return !!points;
}

/** Re-routes the conflicting lines of one plane (in place). `model.flows` holds every edge to route, associations included. */
export function repairEdges(model, plane, cfg) {
  const kept = new Map();
  for (let pass = 0; pass < cfg.router.passes; pass++) {
    const bad = new Set(edgeConflicts(model, plane, cfg).flatMap((c) => c.edges));
    if (!bad.size) return;
    // later passes also move the neighbours that boxed a line in
    for (const id of bad) kept.set(id, (kept.get(id) || 0) + 1);
    // the line that failed most often goes first, then the short ones
    const queue = [...bad].filter((id) => model.flows.has(id)).sort((a, b) => kept.get(b) - kept.get(a) || span(plane, model.flows.get(a)) - span(plane, model.flows.get(b)));
    const pending = new Set(queue);
    for (const id of queue) {
      const others = [...plane.edges.values()].filter((e) => !pending.has(e.id) && e.points.length >= 2);
      const points = route(model.flows.get(id), model, plane, others, cfg);
      if (points) plane.edges.get(id).points = points; // without one it keeps its place and is tried again
      pending.delete(id);
    }
  }
}

function span(plane, flow) {
  const a = plane.shapes.get(flow.sourceRef)?.rect, b = plane.shapes.get(flow.targetRef)?.rect;
  return a && b ? Math.abs(a.x - b.x) + Math.abs(a.y - b.y) : 0;
}
