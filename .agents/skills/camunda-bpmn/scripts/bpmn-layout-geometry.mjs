/**
 * The geometry of a BPMN diagram, shared by the layout audit (bpmn-layout-audit.mjs) and the layout step
 * (lint/bpmn-relayout.mjs): reading the diagram, the size and default place of a label, and every deterministic check.
 * The XML is read by a namespace-aware parser, so any prefix (or none) works. Every number comes from layout-config.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function loadConfig(file = path.join(HERE, 'layout-config.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export const NODE_TYPES = [
  'startEvent', 'endEvent', 'intermediateCatchEvent', 'intermediateThrowEvent', 'boundaryEvent',
  'task', 'userTask', 'serviceTask', 'businessRuleTask', 'scriptTask', 'manualTask', 'sendTask', 'receiveTask',
  'exclusiveGateway', 'parallelGateway', 'inclusiveGateway', 'eventBasedGateway', 'complexGateway',
  'subProcess', 'adHocSubProcess', 'transaction', 'callActivity', 'lane', 'participant',
];
export const EXTERNALLY_LABELED = new Set([
  'startEvent', 'endEvent', 'intermediateCatchEvent', 'intermediateThrowEvent', 'boundaryEvent',
  'exclusiveGateway', 'inclusiveGateway', 'eventBasedGateway', 'parallelGateway', 'complexGateway',
]);
export const CONTAINER_TYPES = new Set(['lane', 'subProcess', 'adHocSubProcess', 'transaction', 'participant']);
export const isGateway = (type) => /Gateway$/.test(type || '');
export const isEvent = (type) => /Event$/.test(type || '');

// saxen (the XML parser of bpmn-js) comes with bpmn-moddle: `npm install` in .claude/skills/camunda-bpmn/scripts/lint (or .claude/skills/camunda7-bpmn/scripts).
let Parser = null;
for (const home of [path.join(HERE, 'lint'), path.join(HERE, '..', '..', 'camunda7-bpmn', 'scripts')]) {
  try {
    ({ Parser } = await import(pathToFileURL(createRequire(path.join(home, 'package.json')).resolve('saxen'))));
    break;
  } catch { /* try the next install; every parse fails loudly when there is none */ }
}
export const parserAvailable = () => !!Parser;

export const NAMESPACES = {
  'http://www.omg.org/spec/BPMN/20100524/MODEL': 'bpmn',
  'http://www.omg.org/spec/BPMN/20100524/DI': 'bpmndi',
  'http://www.omg.org/spec/DD/20100524/DC': 'dc',
  'http://www.omg.org/spec/DD/20100524/DI': 'di',
};

function sax(xml, namespaces, handlers) {
  if (!Parser) throw new Error('No XML parser: run `npm install` in .claude/skills/camunda-bpmn/scripts/lint.');
  const parser = new Parser();
  parser.ns(namespaces);
  for (const [name, handler] of Object.entries(handlers)) parser.on(name, handler);
  parser.parse(xml.replace(/^\uFEFF/, ''));
}

/** Why the text is not namespace-well-formed XML (unclosed tags, undeclared prefixes, double attributes); empty when it is. */
export function wellFormedProblems(xml) {
  if (!Parser) sax(xml, {}, {});
  const problems = [];
  const add = (problem) => problems.push(String(problem.message || problem).split('\n')[0]);
  try {
    sax(xml, {}, { openTag: (name, attributes) => { attributes(); }, error: add, warn: add });
  } catch (error) {
    add(error);
  }
  return problems;
}

/** The XML as a tree of { name, attrs, children, text }; the BPMN namespaces get their usual prefix whatever the file calls them. */
function readTree(xml) {
  const top = { name: '', attrs: {}, children: [], text: '' };
  const stack = [top];
  sax(xml, NAMESPACES, {
    openTag: (name, attributes, decode) => {
      const attrs = {};
      for (const [key, value] of Object.entries(attributes())) attrs[key] = decode(value);
      const node = { name, attrs, children: [], text: '' };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    },
    closeTag: () => { stack.pop(); },
    text: (value, decode) => { stack[stack.length - 1].text += decode(value); },
  });
  return top.children[0];
}

const childrenOf = (node, name) => node.children.filter((c) => c.name === name);
function boundsOf(node) {
  const box = node && childrenOf(node, 'dc:Bounds')[0];
  if (!box) return null;
  const number = (v) => (v === undefined || v === '' ? NaN : Number(v));
  return { x: number(box.attrs.x), y: number(box.attrs.y), width: number(box.attrs.width), height: number(box.attrs.height) };
}

const HOLDS_ELEMENTS = new Set(['process', 'lane', 'subProcess', 'adHocSubProcess', 'transaction']);

/**
 * Reads the semantic elements and, per diagram plane, the shapes and edges. A label with no explicit bounds has `label: null`.
 * `ids` maps every BPMN id to its tag; an element's `parent` is the id of the process, lane or sub-process that holds it.
 */
export function parseDiagram(xml) {
  const problems = wellFormedProblems(xml);
  if (problems.length) throw new Error(`The file is not well-formed XML: ${problems[0]}`);
  const root = readTree(xml);
  if (root?.name !== 'bpmn:definitions') throw new Error('The root element is not "definitions" of the BPMN 2.0 model namespace.');
  const elements = new Map(), flows = new Map(), ids = new Map(), planes = [];
  const walk = (node, parent) => {
    for (const child of node.children) {
      if (child.name === 'bpmndi:BPMNDiagram') continue;
      const a = child.attrs;
      const type = child.name.startsWith('bpmn:') ? child.name.slice(5) : null;
      if (type && a.id) ids.set(a.id, type);
      if (type && a.id && NODE_TYPES.includes(type)) {
        elements.set(a.id, {
          id: a.id, type, name: a.name || '', attachedToRef: a.attachedToRef, triggeredByEvent: a.triggeredByEvent === 'true', parent, processRef: a.processRef,
          members: type === 'lane' ? childrenOf(child, 'bpmn:flowNodeRef').map((r) => r.text.trim()) : undefined,
        });
      }
      if (type === 'sequenceFlow' && a.id) flows.set(a.id, { id: a.id, name: a.name || '', sourceRef: a.sourceRef, targetRef: a.targetRef });
      walk(child, type && a.id && HOLDS_ELEMENTS.has(type) ? a.id : parent);
    }
  };
  walk(root, null);
  for (const diagram of childrenOf(root, 'bpmndi:BPMNDiagram')) {
    for (const node of childrenOf(diagram, 'bpmndi:BPMNPlane')) {
      const plane = { diagramId: diagram.attrs.id, planeId: node.attrs.id, bpmnElement: node.attrs.bpmnElement, shapes: new Map(), edges: new Map(), di: [] };
      for (const child of node.children) {
        const a = child.attrs;
        const label = boundsOf(childrenOf(child, 'bpmndi:BPMNLabel')[0]);
        if (child.name === 'bpmndi:BPMNShape') {
          const rect = boundsOf(child);
          plane.di.push({ kind: 'shape', id: a.id, bpmnElement: a.bpmnElement, rect });
          if (a.bpmnElement && rect) plane.shapes.set(a.bpmnElement, { id: a.bpmnElement, rect, explicitLabel: label, isExpanded: a.isExpanded === 'true', expandedAttr: a.isExpanded, markerAttr: a.isMarkerVisible });
        } else if (child.name === 'bpmndi:BPMNEdge') {
          const points = childrenOf(child, 'di:waypoint').map((p) => ({ x: Number(p.attrs.x), y: Number(p.attrs.y) }));
          plane.di.push({ kind: 'edge', id: a.id, bpmnElement: a.bpmnElement });
          if (a.bpmnElement) plane.edges.set(a.bpmnElement, { id: a.bpmnElement, points, explicitLabel: label });
        }
      }
      planes.push(plane);
    }
  }
  const shapes = planes.reduce((n, p) => n + p.di.filter((d) => d.kind === 'shape').length, 0);
  if (shapes && !elements.size) throw new Error(`The diagram has ${shapes} shape(s) but no BPMN element was read, so nothing can be checked.`);
  return { elements, flows, ids, planes };
}

/** Size of a label text wrapped at `maxWidth` pixels (the estimate the layout and the audit both use). */
export function textSize(text, maxWidth, cfg) {
  const { charWidth, lineHeight, padding } = cfg.label;
  const limit = Math.max(1, Math.floor(maxWidth / charWidth));
  const lines = [];
  let line = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line && (line + ' ' + word).length > limit) { lines.push(line); line = word; } else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  const longest = Math.max(1, ...lines.map((l) => l.length));
  return { lines: lines.length || 1, width: longest * charWidth + padding, height: (lines.length || 1) * lineHeight + padding };
}

/** Fewest lines the text needs at a given label width. */
export function linesNeeded(text, width, cfg) {
  return textSize(text, Math.max(cfg.label.charWidth, width - cfg.label.padding), cfg).lines;
}

/** Where bpmn-js puts the label of a shape that has no explicit label bounds: centred under the shape. */
export function defaultShapeLabel(rect, text, cfg) {
  const size = textSize(text, cfg.label.defaultWidth, cfg);
  const midX = rect.x + rect.width / 2;
  const midY = rect.y + rect.height + cfg.label.defaultHeight / 2;
  return { x: midX - size.width / 2, y: midY - size.height / 2, width: size.width, height: size.height };
}

/** Where bpmn-js puts the label of a flow with no explicit label bounds: the middle of the middle segment, lifted by flowDefaultOffset (or pushed right on a vertical segment). */
export function defaultFlowLabel(points, text, cfg) {
  const size = textSize(text, cfg.label.defaultWidth, cfg);
  const mid = points.length / 2 - 1;
  const first = points[Math.floor(mid)];
  const second = points[Math.ceil(mid + 0.01)] || first;
  let x = first.x + (second.x - first.x) / 2;
  let y = first.y + (second.y - first.y) / 2;
  const angle = Math.atan((second.y - first.y) / (second.x - first.x));
  if (Math.abs(angle) < Math.PI / 2) y -= cfg.label.flowDefaultOffset; else x += cfg.label.flowDefaultOffset;
  return { x: x - size.width / 2, y: y - size.height / 2, width: size.width, height: size.height };
}

export const expanded = (r, amount) => ({ x: r.x - amount, y: r.y - amount, width: r.width + amount * 2, height: r.height + amount * 2 });
export const intersects = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
export const contains = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

export function segmentHitsRect(a, b, rect) {
  const lowX = Math.min(a.x, b.x), highX = Math.max(a.x, b.x), lowY = Math.min(a.y, b.y), highY = Math.max(a.y, b.y);
  return highX > rect.x && lowX < rect.x + rect.width && highY > rect.y && lowY < rect.y + rect.height
    && (a.x !== b.x || (a.x > rect.x && a.x < rect.x + rect.width))
    && (a.y !== b.y || (a.y > rect.y && a.y < rect.y + rect.height));
}

/** Shortest distance between a rectangle and an axis-parallel segment (0 when they touch or cross). */
export function rectSegmentDistance(rect, a, b) {
  const lowX = Math.min(a.x, b.x), highX = Math.max(a.x, b.x), lowY = Math.min(a.y, b.y), highY = Math.max(a.y, b.y);
  const dx = Math.max(rect.x - highX, lowX - (rect.x + rect.width), 0);
  const dy = Math.max(rect.y - highY, lowY - (rect.y + rect.height), 0);
  return Math.hypot(dx, dy);
}

export const segmentsOf = (points) => points.slice(1).map((p, i) => ({ a: points[i], b: p, index: i + 1 }));

/** Everything the checks need about one diagram: shapes, edges and the label rectangle of each (explicit, or the renderer's default). */
export function resolveLabels(model, plane, cfg) {
  const labels = [];
  for (const shape of plane.shapes.values()) {
    const element = model.elements.get(shape.id);
    if (!element?.name || !EXTERNALLY_LABELED.has(element.type)) continue;
    labels.push({ owner: shape.id, kind: 'element', name: element.name, rect: shape.explicitLabel || defaultShapeLabel(shape.rect, element.name, cfg), explicit: !!shape.explicitLabel });
  }
  for (const edge of plane.edges.values()) {
    const flow = model.flows.get(edge.id);
    if (!flow?.name || edge.points.length < 2) continue;
    labels.push({ owner: edge.id, kind: 'flow', name: flow.name, rect: edge.explicitLabel || defaultFlowLabel(edge.points, flow.name, cfg), explicit: !!edge.explicitLabel });
  }
  return labels;
}

/** A box that holds other shapes in this plane: a pool, a lane or an open sub-process (a collapsed one is an ordinary shape). */
export function isContainerShape(model, shape) {
  const type = model.elements.get(shape.id)?.type;
  return type === 'lane' || type === 'participant' || (CONTAINER_TYPES.has(type) && !!shape.isExpanded);
}
const planeShapeList = (model, plane) => [...plane.shapes.values()].filter((s) => !isContainerShape(model, s));
const planeContainers = (model, plane) => [...plane.shapes.values()].filter((s) => isContainerShape(model, s));

/** The conflicts one label rectangle has with everything else in the diagram (used by the audit and by the layout when it chooses a place). */
export function labelConflicts(rect, owner, ownerKind, model, plane, labels, cfg) {
  const out = [];
  const { shapeClearance, edgeClearance, labelClearance, ownLineGap } = cfg.label;
  for (const other of labels) {
    if (other.owner === owner) continue;
    if (intersects(expanded(rect, labelClearance), expanded(other.rect, labelClearance))) out.push({ code: 'LABEL_OVERLAP', message: `${owner} label overlaps the ${other.owner} label.`, other: other.owner });
  }
  for (const shape of planeShapeList(model, plane)) {
    if (ownerKind === 'element' && shape.id === owner) continue;
    if (intersects(expanded(rect, shapeClearance), shape.rect)) out.push({ code: 'LABEL_SHAPE_CLEARANCE', message: `${owner} label is too close to ${shape.id}.`, other: shape.id });
  }
  for (const edge of plane.edges.values()) {
    const own = edge.id === owner;
    const gap = own ? ownLineGap : edgeClearance;
    for (const seg of segmentsOf(edge.points)) {
      if (segmentHitsRect(seg.a, seg.b, expanded(rect, gap))) {
        out.push(own
          ? { code: 'LABEL_ON_OWN_FLOW', message: `${owner} label sits on its own line (segment ${seg.index}); it must sit beside it.`, other: edge.id }
          : { code: 'EDGE_LABEL_CLEARANCE', message: `${edge.id} segment ${seg.index} runs through or too close to the ${owner} label.`, other: edge.id });
      }
    }
  }
  if (ownerKind === 'flow') {
    const own = plane.edges.get(owner);
    const distanceTo = (e) => Math.min(...segmentsOf(e.points).map((seg) => rectSegmentDistance(rect, seg.a, seg.b)));
    const ownDistance = own && own.points.length >= 2 ? distanceTo(own) : 0;
    for (const other of plane.edges.values()) {
      if (other.id === owner || other.points.length < 2) continue;
      const d = distanceTo(other);
      if (d < ownDistance + cfg.audit.labelOwnerMargin) out.push({ code: 'LABEL_NEARER_OTHER_FLOW', message: `${owner} label is ${d.toFixed(1)}px from ${other.id} but ${ownDistance.toFixed(1)}px from its own line; it must be clearly closer (by ${cfg.audit.labelOwnerMargin}px) to its own flow.`, other: other.id });
    }
  }
  return out;
}

/** The innermost box around the element of a label (for a flow label, around its source), or null. */
export function parentContainer(model, plane, ownerKind, owner) {
  // the element the label names, or the element its flow leaves; that element never counts as its own box
  const subject = ownerKind === 'element' ? owner : model.flows.get(owner)?.sourceRef;
  const probe = plane.shapes.get(subject)?.rect;
  if (!probe) return null;
  let best = null;
  for (const c of planeContainers(model, plane)) {
    if (c.id === subject) continue;
    if (contains(c.rect, probe) && (!best || c.rect.width * c.rect.height < best.rect.width * best.rect.height)) best = c;
  }
  return best;
}

function onShapeBorder(point, shape, type, tolerance) {
  const { x, y, width, height } = shape.rect;
  const cx = x + width / 2, cy = y + height / 2;
  if (isGateway(type)) return Math.abs(Math.abs(point.x - cx) / (width / 2) + Math.abs(point.y - cy) / (height / 2) - 1) * (width / 2) <= tolerance;
  if (isEvent(type)) return Math.abs(Math.hypot(point.x - cx, point.y - cy) - width / 2) <= tolerance;
  const inside = point.x >= x - tolerance && point.x <= x + width + tolerance && point.y >= y - tolerance && point.y <= y + height + tolerance;
  const edge = Math.abs(point.x - x) <= tolerance || Math.abs(point.x - (x + width)) <= tolerance || Math.abs(point.y - y) <= tolerance || Math.abs(point.y - (y + height)) <= tolerance;
  return inside && edge;
}

/** Whether an axis-parallel segment passes through the inside of a shape (a diamond for a gateway, a circle for an event). */
function entersShape(a, b, shape, type, tolerance) {
  if (a.x !== b.x && a.y !== b.y) return false; // reported as DIAGONAL_EDGE
  const { x, y, width, height } = shape.rect;
  const cx = x + width / 2, cy = y + height / 2;
  const nearest = { x: Math.min(Math.max(cx, Math.min(a.x, b.x)), Math.max(a.x, b.x)), y: Math.min(Math.max(cy, Math.min(a.y, b.y)), Math.max(a.y, b.y)) };
  if (isGateway(type)) return (Math.abs(nearest.x - cx) / (width / 2) + Math.abs(nearest.y - cy) / (height / 2) - 1) * (width / 2) < -tolerance;
  if (isEvent(type)) return Math.hypot(nearest.x - cx, nearest.y - cy) < width / 2 - tolerance;
  return segmentHitsRect(a, b, expanded(shape.rect, -tolerance));
}

/** Every element that holds this one: sub-processes and the process, the lanes that list it (or a holder) and its pool. */
function holdersOf(model, id) {
  const out = new Set();
  const queue = [id];
  while (queue.length) {
    const current = queue.pop();
    const holders = [model.elements.get(current)?.parent, ...[...model.elements.values()].filter((e) => e.members?.includes(current) || (e.type === 'participant' && e.processRef === current)).map((e) => e.id)];
    for (const holder of holders) if (holder && !out.has(holder)) { out.add(holder); queue.push(holder); }
  }
  return out;
}

const centreOf = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2, width: 0, height: 0 });
const within = (outer, inner) => contains(expanded(outer, 1), inner);

/** One diagram entry per element, every entry pointing at an element of the right kind. */
function checkReferences(model, error) {
  const LINES = new Set(['sequenceFlow', 'association', 'messageFlow', 'dataInputAssociation', 'dataOutputAssociation', 'conversationLink']);
  const drawn = new Map();
  for (const plane of model.planes) {
    if (!model.ids.has(plane.bpmnElement)) error('ORPHAN_DI', `The diagram plane ${plane.planeId} shows ${plane.bpmnElement || 'nothing'}, which is not in the model.`);
    for (const entry of plane.di) {
      const type = model.ids.get(entry.bpmnElement);
      if (!type || LINES.has(type) !== (entry.kind === 'edge')) {
        error('ORPHAN_DI', `The ${entry.kind} ${entry.id} refers to ${entry.bpmnElement || 'no element'}, which is ${type ? `a ${type}` : 'not in the model'}.`);
      } else if (drawn.has(entry.bpmnElement)) error('DUPLICATE_DI', `${entry.bpmnElement} is drawn twice (${drawn.get(entry.bpmnElement)} and ${entry.id}).`);
      else drawn.set(entry.bpmnElement, entry.id);
    }
  }
}

/** Sizes, attachment, planes and containment of the shapes of one plane. */
function checkShapes(model, plane, cfg, error) {
  const { shapeSize, boundaryTolerance } = cfg.audit;
  const planeType = model.ids.get(plane.bpmnElement);
  const lanes = [...model.elements.values()].filter((e) => e.type === 'lane');
  for (const shape of plane.shapes.values()) {
    const element = model.elements.get(shape.id);
    if (!element) continue;
    const { x, y, width, height } = shape.rect;
    const box = isContainerShape(model, shape);
    const round = isEvent(element.type) ? shapeSize.event : isGateway(element.type) ? shapeSize.gateway : null;
    const least = box ? shapeSize.openSubProcess : shapeSize.activity;
    const sized = [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
      && (round ? [width, height].every((v) => v >= round.min && v <= round.max) : width >= least.minWidth && height >= least.minHeight);
    if (!sized) { error('BAD_SHAPE_SIZE', `${shape.id} (${element.type}) is ${width}x${height} at ${x},${y}.`); continue; }
    if (element.type === 'boundaryEvent') {
      const host = plane.shapes.get(element.attachedToRef)?.rect;
      const c = centreOf(shape.rect);
      const outside = host ? Math.hypot(Math.max(host.x - c.x, 0, c.x - host.x - host.width), Math.max(host.y - c.y, 0, c.y - host.y - host.height)) : Infinity;
      const off = host && !outside ? Math.min(c.x - host.x, host.x + host.width - c.x, c.y - host.y, host.y + host.height - c.y) : outside;
      if (off > boundaryTolerance) error('DETACHED_BOUNDARY', `${shape.id} does not sit on the border of ${element.attachedToRef || 'any task'}.`);
    }
    if (element.type !== 'lane' && element.type !== 'participant') {
      // walk up to the element this plane shows; a collapsed or foreign holder on the way means the wrong plane
      for (let up = element.parent; up && up !== plane.bpmnElement; up = model.elements.get(up)?.parent) {
        const holder = model.elements.get(up);
        const drawn = plane.shapes.get(up);
        if (holder && drawn && !drawn.isExpanded && holder.type !== 'lane') { error('WRONG_PLANE', `${shape.id} is drawn inside ${up}, which is collapsed; it belongs on the plane of ${up}.`); break; }
        if (!holder && planeType !== 'collaboration') { error('WRONG_PLANE', `${shape.id} is not part of ${plane.bpmnElement}, whose plane draws it.`); break; }
      }
    }
    const at = element.type === 'boundaryEvent' ? centreOf(shape.rect) : shape.rect;
    const holders = [
      element.parent,
      ...lanes.filter((l) => l.members.includes(shape.id)).map((l) => l.id),
      ...[...model.elements.values()].filter((e) => e.type === 'participant' && e.processRef === element.parent).map((e) => e.id),
    ];
    for (const id of holders) {
      const holder = plane.shapes.get(id);
      if (holder && isContainerShape(model, holder) && !within(holder.rect, at)) error('OUTSIDE_CONTAINER', `${shape.id} is outside ${id}, which holds it.`);
    }
  }

  const boxes = planeContainers(model, plane).filter((s) => s.rect.width > 0 && s.rect.height > 0);
  const owners = new Map([...plane.shapes.keys()].map((id) => [id, holdersOf(model, id)]));
  const related = (a, b) => owners.get(a)?.has(b) || owners.get(b)?.has(a);
  const unassigned = (id) => model.elements.get(id)?.type !== 'lane' && !lanes.some((l) => l.id === id || l.members.includes(id) || l.members.some((m) => owners.get(id)?.has(m)));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (related(a.id, b.id) || !intersects(expanded(a.rect, -1), b.rect)) continue;
      const lane = [a, b].some((s) => model.elements.get(s.id).type === 'lane');
      if (lane && (unassigned(a.id) || unassigned(b.id))) continue;
      error('CONTAINER_OVERLAP', `${a.id} and ${b.id} overlap and neither holds the other.`);
    }
  }
  for (const box of boxes) {
    if (['lane', 'participant'].includes(model.elements.get(box.id).type)) continue;
    for (const shape of planeShapeList(model, plane)) {
      const element = model.elements.get(shape.id);
      if (!element || element.attachedToRef === box.id || related(shape.id, box.id)) continue;
      if (intersects(expanded(shape.rect, -1), box.rect)) error('SHAPE_OVERLAP', `${shape.id} overlaps ${box.id}, which does not hold it.`);
    }
  }
}

/** Lines that cross each other: unavoidable at times, so a warning. */
function crossings(plane) {
  const all = [...plane.edges.values()].flatMap((e) => segmentsOf(e.points).map((s) => ({ ...s, edge: e.id })));
  const flat = all.filter((s) => s.a.y === s.b.y), upright = all.filter((s) => s.a.x === s.b.x);
  const inside = (v, p, q) => v > Math.min(p, q) + 0.5 && v < Math.max(p, q) - 0.5;
  const pairs = new Set();
  for (const h of flat) for (const v of upright) if (h.edge !== v.edge && inside(v.a.x, h.a.x, h.b.x) && inside(h.a.y, v.a.y, v.b.y)) pairs.add([h.edge, v.edge].sort().join(' and '));
  return [...pairs];
}

/** The conflicts of the lines of one plane with shapes and with each other; `edges` names the lines involved. */
export function edgeConflicts(model, plane, cfg) {
  const { minParallelGap, minSharedNodeGap, throughShapeMargin, spanTolerance } = cfg.audit;
  const out = [];
  const found = (code, message, ...edges) => out.push({ code, message, edges });
  const shapes = planeShapeList(model, plane);
  const containers = planeContainers(model, plane);
  for (const [flowId, edge] of plane.edges) {
    const flow = model.flows.get(flowId);
    if (!flow) continue;
    for (const seg of segmentsOf(edge.points)) {
      for (const end of new Set([flow.sourceRef, flow.targetRef])) {
        const own = plane.shapes.get(end);
        if (own && entersShape(seg.a, seg.b, own, model.elements.get(end)?.type, cfg.audit.borderTolerance)) found('EDGE_THROUGH_OWN_SHAPE', `${flowId} segment ${seg.index} runs through the inside of ${end}.`, flowId);
      }
      for (const shape of shapes) {
        if (shape.id === flow.sourceRef || shape.id === flow.targetRef) continue;
        if (segmentHitsRect(seg.a, seg.b, expanded(shape.rect, throughShapeMargin))) found('EDGE_THROUGH_SHAPE', `${flowId} segment ${seg.index} crosses ${shape.id}.`, flowId);
      }
      for (const box of containers) {
        if (box.id === flow.sourceRef || box.id === flow.targetRef) continue;
        const inside = (id) => { const s = plane.shapes.get(id); return !!s && contains(box.rect, s.rect); };
        if (inside(flow.sourceRef) || inside(flow.targetRef)) continue;
        if (segmentHitsRect(seg.a, seg.b, box.rect)) found('EDGE_THROUGH_SHAPE', `${flowId} segment ${seg.index} crosses the box ${box.id}.`, flowId);
      }
    }
  }

  const all = [...plane.edges.values()].flatMap((e) => segmentsOf(e.points).map((s) => ({ ...s, edge: e.id })));
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const p = all[i], q = all[j];
      if (p.edge === q.edge) continue;
      const bothH = p.a.y === p.b.y && q.a.y === q.b.y, bothV = p.a.x === p.b.x && q.a.x === q.b.x;
      if (!bothH && !bothV) continue;
      const k = bothH ? 'y' : 'x', along = bothH ? 'x' : 'y';
      const distance = Math.abs(p.a[k] - q.a[k]);
      const overlap = Math.min(Math.max(p.a[along], p.b[along]), Math.max(q.a[along], q.b[along])) - Math.max(Math.min(p.a[along], p.b[along]), Math.min(q.a[along], q.b[along]));
      if (overlap <= spanTolerance) continue;
      if (distance < minParallelGap) {
        found('PARALLEL_SEGMENTS', `${p.edge} segment ${p.index} and ${q.edge} segment ${q.index} ${distance === 0 ? 'lie on top of each other' : `run only ${distance}px apart`} (minimum ${minParallelGap}px).`, p.edge, q.edge);
      } else if (distance < minSharedNodeGap) {
        const fp = model.flows.get(p.edge), fq = model.flows.get(q.edge);
        const shared = fp && fq && [fp.sourceRef, fp.targetRef].find((n) => n === fq.sourceRef || n === fq.targetRef);
        if (shared) found('CROWDED_FLOWS', `${p.edge} segment ${p.index} and ${q.edge} segment ${q.index} both touch ${shared} and run only ${distance}px apart (minimum ${minSharedNodeGap}px for flows at one node); their labels would look attached to the wrong arrow.`, p.edge, q.edge);
      }
    }
  }

  for (const [id, element] of model.elements) {
    if (!isGateway(element.type) || !plane.shapes.has(id)) continue;
    const exits = [...model.flows.values()].filter((f) => f.sourceRef === id && plane.edges.get(f.id)?.points.length >= 2);
    for (let i = 0; i < exits.length; i++) {
      for (let j = i + 1; j < exits.length; j++) {
        const a = plane.edges.get(exits[i].id).points[0], b = plane.edges.get(exits[j].id).points[0];
        if (Math.hypot(a.x - b.x, a.y - b.y) < minParallelGap) found('GATEWAY_EXIT', `${id}: ${exits[i].id} and ${exits[j].id} leave the gateway from the same exit; give each flow its own exit (top, bottom or right).`, exits[i].id, exits[j].id);
      }
    }
  }
  return out;
}

/** Every deterministic check. Returns [{ severity, code, message }]; all are ERROR except crossing lines (WARN). */
export function auditModel(model, cfg) {
  const issues = [];
  const error = (code, message) => issues.push({ severity: 'ERROR', code, message });
  const { borderTolerance } = cfg.audit;
  const everyShape = new Set(model.planes.flatMap((p) => [...p.shapes.keys()]));
  const everyEdge = new Set(model.planes.flatMap((p) => [...p.edges.keys()]));
  for (const id of model.elements.keys()) if (!everyShape.has(id)) error('MISSING_SHAPE', `${id} has no BPMNShape.`);
  for (const id of model.flows.keys()) if (!everyEdge.has(id)) error('MISSING_EDGE', `${id} has no BPMNEdge.`);
  checkReferences(model, error);

  for (const plane of model.planes) {
    checkShapes(model, plane, cfg, error);
    for (const pair of crossings(plane)) issues.push({ severity: 'WARN', code: 'EDGE_CROSSING', message: `${pair} cross each other.` });
    const labels = resolveLabels(model, plane, cfg);
    for (const label of labels) {
      if (!label.explicit) error(label.kind === 'element' ? 'AUTO_LABEL' : 'AUTO_FLOW_LABEL', `${label.owner} (${label.name}) needs explicit BPMNLabel bounds.`);
    }
    for (const edge of plane.edges.values()) {
      if (edge.points.length < 2) error('WAYPOINT_COUNT', `${edge.id} has fewer than two waypoints.`);
      for (const seg of segmentsOf(edge.points)) {
        if (seg.a.x !== seg.b.x && seg.a.y !== seg.b.y) error('DIAGONAL_EDGE', `${edge.id} segment ${seg.index} is diagonal (${seg.a.x},${seg.a.y}) -> (${seg.b.x},${seg.b.y}).`);
      }
      const flow = model.flows.get(edge.id);
      if (flow && edge.points.length >= 2) {
        const source = plane.shapes.get(flow.sourceRef), target = plane.shapes.get(flow.targetRef);
        if (source && !onShapeBorder(edge.points[0], source, model.elements.get(flow.sourceRef)?.type, borderTolerance)) error('WAYPOINT_OFF_SHAPE', `${edge.id} does not start on the border of ${flow.sourceRef}.`);
        if (target && !onShapeBorder(edge.points[edge.points.length - 1], target, model.elements.get(flow.targetRef)?.type, borderTolerance)) error('WAYPOINT_OFF_SHAPE', `${edge.id} does not end on the border of ${flow.targetRef}.`);
      }
    }

    const shapes = planeShapeList(model, plane);
    for (let i = 0; i < shapes.length; i++) {
      for (let j = i + 1; j < shapes.length; j++) {
        const ae = model.elements.get(shapes[i].id), be = model.elements.get(shapes[j].id);
        if (ae?.attachedToRef === shapes[j].id || be?.attachedToRef === shapes[i].id) continue;
        if (intersects(shapes[i].rect, shapes[j].rect)) error('SHAPE_OVERLAP', `${shapes[i].id} overlaps ${shapes[j].id}.`);
      }
    }

    for (const label of labels) {
      for (const c of labelConflicts(label.rect, label.owner, label.kind, model, plane, labels, cfg)) {
        if (c.code === 'LABEL_OVERLAP' && label.owner > c.other) continue; // report a pair once
        error(c.code, c.message);
      }
      const need = linesNeeded(label.name, label.rect.width, cfg) * cfg.label.lineHeight + cfg.label.padding;
      if (label.explicit && label.rect.height + 0.5 < need) error('LABEL_TEXT_FIT', `${label.owner} label box is ${label.rect.width}x${label.rect.height}; "${label.name}" needs ${need} high at that width.`);
      const parent = parentContainer(model, plane, label.kind, label.owner);
      if (parent && !contains(parent.rect, label.rect)) error('LABEL_OUTSIDE_CONTAINER', `${label.owner} label leaves the box ${parent.id} that holds it.`);
    }

    for (const c of edgeConflicts(model, plane, cfg)) error(c.code, c.message);
  }
  return issues;
}
