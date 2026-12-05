/**
 * Which implementation a Camunda 7 or Camunda 8 service step has, for the small badge the BPMN viewers draw under it. One module for both viewers
 * (.claude/skills/view-process/scripts/viewer/serve.js and Orkest AI Studio), so the rule is written once. It reads the XML text, not the diagram objects,
 * so it works the same in a page, in Studio and in a test. The words come from configuration/connector-options.json (`shortLabel` of
 * each option, profile camunda7) and the placement numbers from .claude/skills/camunda-bpmn/scripts/layout-config.json (`badge`); nothing is written here.
 */

/** The vocabulary a viewer needs: from the parsed connector-options.json and layout-config.json. */
export function buildVocabulary(optionsFile, layoutConfig, profile = 'camunda7') {
  // `profile` is one name or a list: a choice profile (`profiles`) or a badge-only vocabulary (`badgeProfiles`, Camunda 8). A diagram only matches its own engine's options.
  const sets = [].concat(profile).flatMap((name) => (optionsFile.profiles?.[name] ?? optionsFile.badgeProfiles?.[name])?.options ?? []);
  const options = sets.map((o) => ({ id: o.id, mechanism: o.mechanism, label: o.shortLabel || o.label, icon: o.icon || '', connectorIds: o.connectorIds || [], match: o.match || null }));
  return { options, placement: { ...layoutConfig.badge } };
}

const TASK_TAGS = ['serviceTask', 'sendTask', 'adHocSubProcess'];
const attr = (text, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(text)?.[1] ?? '';

/** The Camunda 8 facts of a step: its own zeebe:taskDefinition type and zeebe:modelerTemplate (null when it has no job type). Only the step's own extension elements count, never a child's. */
function zeebeStepOf(body, open) {
  const own = /^<[^>]*>\s*(<(?:\w+:)?extensionElements\b[\s\S]*?<\/(?:\w+:)?extensionElements>)/.exec(body)?.[1] ?? '';
  const taskType = /<(?:\w+:)?taskDefinition\b[^>]*\btype="([^"]*)"/.exec(own)?.[1];
  return taskType === undefined ? null : { taskType, template: attr(open, 'zeebe:modelerTemplate') };
}

/** Does a Camunda 8 option's `match` (configuration/connector-options.json, badgeProfiles) fit this step? */
function matches(match, { taskType, template }) {
  return (match.taskTypePrefixes || []).some((p) => taskType.startsWith(p))
    || (match.templateContains || []).some((t) => template.includes(t))
    || (match.anyTemplate === true && template !== '')
    || match.anyTaskType === true;
}

/**
 * Every service or send task with a Camunda connector, a delegate (delegateExpression or class) or an external task:
 * [{ id, name, optionId, label, mechanism, hasBoundary }]. A plain expression, or a task with no implementation, gets no badge.
 */
export function implementationsOf(xml, vocabulary) {
  const found = [];
  const attachedTo = new Set([...xml.matchAll(/<(?:\w+:)?boundaryEvent\b[^>]*>/g)].map((m) => attr(m[0], 'attachedToRef')));
  const tagPattern = new RegExp(`<(?:\\w+:)?(${TASK_TAGS.join('|')})\\b([^>]*?)(/?)>`, 'g');
  for (const m of xml.matchAll(tagPattern)) {
    const open = m[2];
    const id = attr(open, 'id');
    let body = '';
    if (!m[3]) {
      const end = xml.indexOf(`</${m[0].slice(1).split(/[\s>]/)[0]}>`, m.index);
      body = end > 0 ? xml.slice(m.index, end) : '';
    }
    const connectorId = /<(?:\w+:)?connectorId>\s*([^<\s]+)\s*</.exec(body)?.[1] ?? '';
    let option;
    const zeebe = zeebeStepOf(body, open);
    if (zeebe) option = vocabulary.options.find((o) => o.match && matches(o.match, zeebe));
    else if (connectorId) {
      option = vocabulary.options.find((o) => o.connectorIds.includes(connectorId))
        || vocabulary.options.find((o) => o.mechanism === 'connect' && o.connectorIds.length === 0);
    } else if (attr(open, 'camunda:type') === 'external') option = vocabulary.options.find((o) => o.mechanism === 'external-task');
    else if (attr(open, 'camunda:delegateExpression') || attr(open, 'camunda:class')) option = vocabulary.options.find((o) => o.mechanism === 'delegate');
    if (!option || !id) continue;
    found.push({ id, name: attr(open, 'name'), optionId: option.id, label: option.label, icon: option.icon, mechanism: option.mechanism, hasBoundary: attachedTo.has(id) });
  }
  return found;
}

/** The overlay position of a badge when there is no diagram geometry to consult (bpmn-js overlay `position`): under the task; above it when a boundary event and its flow already use the space below. */
export function badgePosition(hasBoundary, placement) {
  return hasBoundary ? { top: -placement.gapAboveWhenBoundaryEvent, left: 0 } : { bottom: -placement.gapBelow, left: 0 };
}

// ---- collision-aware placement ---------------------------------------------------------------------------------------
// The diagram interchange is read from the same XML text: shapes (BPMNShape bounds), flow lines (BPMNEdge waypoints) and label boxes.
// Each badge takes the first slot of `placement.slots` whose rectangle touches no flow line, shape, label box or earlier badge.

const CONTAINER = /^(?:lane|participant|subProcess|adHocSubProcess|transaction)$/;
const num = (text, name) => +(new RegExp(`\\b${name}="([^"]*)"`).exec(text)?.[1] ?? NaN);
const boundsIn = (text) => { const m = /<dc:Bounds\b([^>]*)>/.exec(text); return m ? { x: num(m[1], 'x'), y: num(m[1], 'y'), width: num(m[1], 'width'), height: num(m[1], 'height') } : null; };
const LABEL = /<(?:\w+:)?BPMNLabel\b[^>]*>([\s\S]*?)<\/(?:\w+:)?BPMNLabel>/;

/** { shapes: Map id -> { rect, container }, edges: [[point]], labels: [rect] } read from the diagram part of the XML. */
export function diagramGeometry(xml) {
  const types = new Map();
  for (const m of xml.matchAll(/<bpmn2?:(\w+)\b([^>]*)>/g)) { const id = /\bid="([^"]*)"/.exec(m[2])?.[1]; if (id) types.set(id, m[1]); }
  const shapes = new Map(), edges = [], labels = [];
  for (const m of xml.matchAll(/<(?:\w+:)?BPMNShape\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?BPMNShape>/g)) {
    const id = /\bbpmnElement="([^"]*)"/.exec(m[1])?.[1];
    const label = LABEL.exec(m[2]);
    const rect = boundsIn(label ? m[2].replace(label[0], '') : m[2]);
    if (id && rect) shapes.set(id, { rect, container: CONTAINER.test(types.get(id) || '') });
    const box = label && boundsIn(label[1]);
    if (box) labels.push(box);
  }
  for (const m of xml.matchAll(/<(?:\w+:)?BPMNEdge\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?BPMNEdge>/g)) {
    const label = LABEL.exec(m[2]);
    const body = label ? m[2].replace(label[0], '') : m[2];
    edges.push([...body.matchAll(/<(?:\w+:)?waypoint\b([^>]*)>/g)].map((w) => ({ x: num(w[1], 'x'), y: num(w[1], 'y') })));
    const box = label && boundsIn(label[1]);
    if (box) labels.push(box);
  }
  return { shapes, edges, labels };
}

const grow = (r, by) => ({ x: r.x - by, y: r.y - by, width: r.width + 2 * by, height: r.height + 2 * by });
const rectsTouch = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
/** Does the segment a-b (any direction) pass through the rectangle? (Liang-Barsky) */
function segmentTouches(a, b, r) {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x - r.x], [dx, r.x + r.width - a.x], [-dy, a.y - r.y], [dy, r.y + r.height - a.y]]) {
    if (p === 0) { if (q <= 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; t0 = Math.max(t0, t); } else { if (t < t0) return false; t1 = Math.min(t1, t); }
  }
  return t0 <= t1;
}

/** The rectangle (diagram coordinates) of a slot such as "below-left", "above-centre" or "right-bottom", for a badge of the given width. */
export function slotRect(slot, task, badgeWidth, placement) {
  const [side, align] = slot.split('-');
  if (side === 'left' || side === 'right') { // beside the task, level with its top or bottom edge
    return { x: side === 'right' ? task.x + task.width + placement.gap : task.x - placement.gap - badgeWidth, y: align === 'top' ? task.y : task.y + task.height - placement.height, width: badgeWidth, height: placement.height };
  }
  const x = align === 'right' ? task.x + task.width - badgeWidth : align === 'centre' ? task.x + (task.width - badgeWidth) / 2 : task.x;
  const y = side === 'above' ? task.y - placement.gap - placement.height : task.y + task.height + placement.gap;
  return { x, y, width: badgeWidth, height: placement.height };
}

/** The badge width estimated from its text (placement.charWidth, placement.paddingX). */
export const badgeWidth = (label, placement, icon = '') => String(label).length * placement.charWidth + placement.paddingX + (icon ? placement.iconWidth : 0);

/**
 * Chooses a slot per implementation: { [taskId]: { slot, rect, conflicts, position } }; `position` is the bpmn-js overlay position.
 * The first slot with no conflict wins; with none free, the slot with the fewest conflicts (the earlier slot on a tie).
 */
export function placeBadges(xml, implementations, placement) {
  const geo = diagramGeometry(xml);
  const slots = placement.slots || [];
  const placed = [], out = {};
  for (const item of implementations) {
    const task = geo.shapes.get(item.id)?.rect;
    if (!task || !slots.length) continue;
    const width = badgeWidth(item.label, placement, item.icon);
    let best = null;
    for (const slot of slots) {
      const rect = slotRect(slot, task, width, placement);
      const zone = grow(rect, placement.clearance);
      let conflicts = 0;
      for (const [id, s] of geo.shapes) if (id !== item.id && !s.container && rectsTouch(zone, s.rect)) conflicts++;
      for (const line of geo.edges) for (let i = 1; i < line.length; i++) if (segmentTouches(line[i - 1], line[i], zone)) conflicts++;
      for (const box of geo.labels) if (rectsTouch(zone, box)) conflicts++;
      for (const other of placed) if (rectsTouch(zone, other)) conflicts++;
      if (!best || conflicts < best.conflicts) best = { slot, rect, conflicts };
      if (!conflicts) break;
    }
    placed.push(best.rect);
    // a bpmn-js overlay position is the badge's top-left corner measured from the task's top-left corner
    const position = { top: best.rect.y - task.y, left: best.rect.x - task.x };
    out[item.id] = { ...best, position };
  }
  return out;
}

const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The inside of one badge: the glyph of its option (from connector-options.json) before the label. */
export const badgeInnerHtml = (item) => `${item.icon || ''}${escapeHtml(item.label)}`;

/** The legend: each implementation that occurs, once, in the order of the options file. */
export function legendOf(implementations, vocabulary) {
  const used = new Set(implementations.map((i) => i.optionId));
  return vocabulary.options.filter((o) => used.has(o.id)).map((o) => o.label);
}

/** Draws the badges and returns the legend entries. `viewer` is a bpmn-js viewer; `makeBadge(item)` returns the HTML element of one badge. */
export function addBadges(viewer, xml, vocabulary, makeBadge) {
  const overlays = viewer.get('overlays');
  const registry = viewer.get('elementRegistry');
  const items = implementationsOf(xml, vocabulary).filter((i) => registry.get(i.id));
  const placed = placeBadges(xml, items, vocabulary.placement);
  for (const item of items) overlays.add(item.id, 'implementation-badge', { position: placed[item.id]?.position || badgePosition(item.hasBoundary, vocabulary.placement), html: makeBadge(item), scale: { min: 0.85, max: 1.25 } });
  return legendOf(items, vocabulary);
}
