import fs from 'node:fs';
import path from 'node:path';
import type { PegaEnglishSection, PegaItemDetail, PegaItemLink, PegaXmlSource } from '../../shared/types.js';
import { PEGA_OUTPUT as O } from './config.js';
import { HttpError } from './errors.js';
import { adaptText, type PegaTarget } from './pega-target.js';
import { extractElement, limitXml, parseCsv, renderXml } from './pega-xml.js';

/**
 * The details of one item of a Pega project's graph (a workflow, one of its steps, or a rule), served on demand.
 *
 * Both sides are built only from files the Pega to Camunda service already wrote under `projects/<slug>/pega-to-camunda/output`:
 * the plain English is templated from the parsed graph (no model, nothing estimated), the XML is the export's own XML file when it exists
 * and otherwise the decoded record rendered with the fixed mapping in pega-xml.ts. An item is found only by its id inside the project's own graph;
 * no part of the id is ever used as a path.
 */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export const outputDir = (projectDir: string): string => path.join(projectDir, 'pega-to-camunda', 'output');

// Large files are read once and kept until they change.
const cache = new Map<string, { mtime: number; value: unknown }>();
export function readCached<T>(file: string): T | null {
  let mtime: number;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return null; }
  const hit = cache.get(file);
  if (hit && hit.mtime === mtime) return hit.value as T;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    cache.set(file, { mtime, value });
    return value as T;
  } catch { return null; }
}

export interface PegaFiles { graph: Json; rules: Json[]; manifest: Json | null; decoded: Map<string, Json>; out: string }

const decodedCache = new Map<string, { mtime: number; map: Map<string, Json> }>();
function decodedRecords(out: string): Map<string, Json> {
  const file = path.join(out, O.analysis, O.analysisFile);
  let mtime: number;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return new Map(); }
  const hit = decodedCache.get(file);
  if (hit && hit.mtime === mtime) return hit.map;
  const map = new Map<string, Json>();
  const parsed = readCached<{ inventory?: { records?: unknown } }>(file);
  for (const r of arr(parsed?.inventory?.records)) if (isObj(r.properties)) map.set(str(r.instance_key), r);
  decodedCache.set(file, { mtime, map });
  return map;
}

/** Loads what the details are built from; throws a plain 404 when the graph has not been built yet. */
export function loadPegaFiles(projectDir: string): PegaFiles {
  const out = outputDir(projectDir);
  const graph = readCached<Json>(path.join(out, O.graph, O.graphFile));
  if (!isObj(graph)) throw new HttpError('No graph yet. Build the graph first.', 404);
  const index = readCached<Json>(path.join(out, O.graph, O.rules, O.ruleIndex));
  const manifest = readCached<Json>(path.join(out, O.graph, O.migration, O.manifest));
  return { graph, rules: arr(index?.rules), manifest: isObj(manifest) ? manifest : null, decoded: decodedRecords(out), out };
}

// ---------------------------------------------------------------- words

export const KIND_LABEL: Record<string, string> = {
  flow: 'Flow', case_type: 'Case type', decision_table: 'Decision table', decision_tree: 'Decision tree', map_value: 'Map value', when_rule: 'When condition', activity: 'Activity',
  flow_action: 'Flow action', data_transform: 'Data transform', sla: 'Service level', property: 'Property', report_definition: 'Report definition', correspondence: 'Correspondence',
  declare_pages: 'Data page', validate: 'Validation', edit_validate: 'Validation', function: 'Function', work_parties: 'Work parties', section: 'Screen section', model: 'Model',
};
const KIND_EXPLAIN: Record<string, string> = {
  flow: 'A flow is the process: the steps a case goes through, who does each one and which way it goes next.',
  case_type: 'A case type describes one kind of case: its stages, the processes that run in them and its default service level.',
  decision_table: 'A decision table picks a result by checking rows of conditions, one row after another.',
  decision_tree: 'A decision tree picks a result by following branches of conditions.',
  when_rule: 'A when condition is a yes or no test that other rules use to decide which way to go.',
  activity: 'An activity is a list of automatic steps that Pega runs: set values, call another system, send a mail.',
  flow_action: 'A flow action is what a person can do at a step: it names the screen they see and what happens when they submit it.',
  data_transform: 'A data transform copies and changes values from one place to another.',
  sla: 'A service level sets how long a task may take: a goal, a deadline, and what happens when they pass.',
  report_definition: 'A report definition is a saved list or summary of cases and their data.',
  declare_pages: 'A data page is a named set of data that Pega loads when it is first asked for.',
  correspondence: 'Correspondence is a template for a letter or e-mail.',
  property: 'A property is one named field of a case or a data object.',
};
const STEP_WORD: Record<string, string> = { start: 'Start', end: 'End', assignment: 'Task for a person', activity: 'Automatic step', decision: 'Decision', subprocess: 'Sub-process', wait: 'Wait', timer: 'Timer', utility: 'Automatic step', connector: 'Call to another system', screenflow: 'Screen flow' };
const stepWord = (t: string): string => STEP_WORD[t] ?? 'Step';
export const kindLabel = (k: string): string => KIND_LABEL[k] ?? (k ? k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Rule');

/** "pyStartActivity" as "Start activity". */
export function humanize(name: string): string {
  const s = name.replace(/^(py|px|pz)(?=[A-Z])/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

const sentence = (s: string): string => (s === '' || /[.!?]$/.test(s) ? s : `${s}.`);
const join = (a: string[]): string => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
/** How a connection is followed, in words: a When condition is tested, an Action is a button the person chooses, Always has no condition. */
const edgeWhen = (c: unknown): string => {
  if (isObj(c)) {
    const label = condText(c);
    const type = str(c.type).toLowerCase();
    if (type === 'always') return 'always';
    if (type === 'action') return label ? `when the person chooses "${label}"` : 'when the person submits the screen';
    if (label) return `when "${label}" is true`;
  }
  const t = condText(c);
  return t ? `when "${t}"` : '';
};
const condText = (c: unknown): string => {
  if (typeof c === 'string') return c.trim();
  if (isObj(c)) return str(c.label) || str(c.text) || str(c.expression) || str(c.name) || str(c.when);
  return '';
};

// ---------------------------------------------------------------- XML

interface XmlFile { text: string; file: string }
const xmlIndexCache = new Map<string, { mtime: number; byKey: Map<string, string> }>();
function xmlFor(out: string, instanceKey: string): XmlFile | null {
  const dir = path.join(out, O.xml);
  const manifest = path.join(dir, O.xmlManifest);
  let mtime: number;
  try { mtime = fs.statSync(manifest).mtimeMs; } catch { return null; }
  let hit = xmlIndexCache.get(manifest);
  if (!hit || hit.mtime !== mtime) {
    const rows = parseCsv(fs.readFileSync(manifest, 'utf-8'));
    const head = rows[0] ?? [];
    const fi = head.indexOf('file'), ki = head.indexOf('instanceKey');
    const byKey = new Map<string, string>();
    if (fi >= 0 && ki >= 0) for (const r of rows.slice(1)) if (r[fi] && r[ki]) byKey.set(r[ki], r[fi]);
    hit = { mtime, byKey };
    xmlIndexCache.set(manifest, hit);
  }
  const rel = hit.byKey.get(instanceKey);
  if (!rel) return null;
  // The file name comes from the project's own manifest, and still has to resolve inside the xml folder.
  const full = path.resolve(dir, rel);
  if (!full.startsWith(path.resolve(dir) + path.sep)) return null;
  try {
    if (fs.statSync(full).size > 30 * 1024 * 1024) return null;
    return { text: fs.readFileSync(full, 'utf-8'), file: rel.replace(/\\/g, '/') };
  } catch { return null; }
}

export function xmlOfRule(files: PegaFiles, ruleId: string): { text: string; source: PegaXmlSource; file?: string; note: string } {
  const key = ruleId.replace(/^rule:/, '');
  const real = xmlFor(files.out, key);
  if (real) return { text: real.text, source: 'export-xml', file: real.file, note: 'The rule as the Pega export holds it (xml/' + real.file + '), decoded from its binary record. Nothing was changed.' };
  const rec = files.decoded.get(key);
  if (rec) {
    const { properties, ...head } = rec as Json;
    const text = renderXml('pegaRule', { ...pick(head, ['rule_kind', 'class_name', 'rule_name', 'ruleset', 'instance_key', 'decoded']), ...(isObj(properties) ? properties : {}) },
      'Rendered by Studio from the decoded record in analysis/analysis_results.json. The export has no xml folder for this project; rebuild the graph to get the export XML.');
    return { text, source: 'rendered-record', note: 'This project has no XML files from the export yet, so the decoded record is shown as XML (keys as element names, lists as numbered items). Rebuild the graph to get the export XML.' };
  }
  return { text: '', source: 'none', note: 'The export holds no decoded record for this rule, so there is no XML to show. The rule is named in the graph only.' };
}
const pick = (o: Json, keys: string[]): Json => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

// ---------------------------------------------------------------- items

const ruleById = (files: PegaFiles, id: string): Json | undefined => files.rules.find((r) => r.id === id);
const detailOfRule = (files: PegaFiles, entry: Json): Json => {
  // The detail file name comes from the project's own index and must be a plain file name.
  const name = str(entry.detail_file);
  if (!name || name !== path.basename(name)) return entry;
  return { ...entry, ...(readCached<Json>(path.join(files.out, O.graph, O.rules, name)) ?? {}) };
};
const workflows = (files: PegaFiles): Json[] => arr(files.graph.workflows);
const wfLabel = (w: Json): string => str(w.display_name) || str(w.flow_name) || str(w.id);
const nodeLabel = (n: Json): string => str(n.display_name) || str(n.name) || str(n.id);

export const workflowItemId = (id: string): string => `wf:${id}`;
export const stepItemId = (wf: string, node: string): string => `step:${wf}|${node}`;
export const ruleItemId = (id: string): string => `rule:${id}`;

const RULE_NOTABLE = ['pyLabel', 'pyDescription', 'pyShortDescription', 'pyStartingModel', 'pyStartActivity', 'pyFlowType', 'pyWorkClass', 'pyClassName', 'pyMemo', 'pxCreateOpName', 'pxUpdateOpName', 'pxCreateDateTime', 'pxUpdateDateTime', 'pyRuleSet', 'pyRuleSetVersion', 'pyPurpose'];
const DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/;
const niceValue = (v: string): string => { const m = v.match(DATE); return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]} (GMT)` : v; };

/** What the parser found about the rule itself (an unclear reference, a table it could not rebuild). It says nothing about conversion. */
function foundSection(r: Json, target: PegaTarget): PegaEnglishSection | null {
  const ready = isObj(r.readiness) ? r.readiness : {};
  const reasons = (Array.isArray(ready.reasons) ? ready.reasons : []).map(str).filter(Boolean).map((x) => adaptText(x, target));
  return reasons.length > 0 ? { heading: 'What the parser found', items: reasons } : null;
}

function usesSection(r: Json): PegaEnglishSection[] {
  const typeWord = (t: string) => ({ calls: 'calls', uses_when: 'tests', uses_flow_action: 'offers the action', runs_flow: 'runs the flow', references: 'refers to', uses_decision: 'asks the decision' } as Record<string, string>)[t] ?? humanize(t).toLowerCase();
  const out: PegaEnglishSection[] = [];
  const uses = arr(r.uses);
  if (uses.length > 0) {
    out.push({ heading: 'What it uses', items: uses.map((u) => {
      const t = isObj(u.target) ? u.target : {};
      const name = str(t.name) || (str(u.evidence).split(':').pop() ?? '').trim() || 'a rule';
      const amb = str(u.status) === 'ambiguous' ? ` (matches ${plural(arr(u.candidates).length || (Array.isArray(u.candidates) ? u.candidates.length : 0), 'rule')}; a person must choose which one is meant)` : str(u.status) === 'unresolved' ? ' (not found in the export)' : '';
      return `It ${typeWord(str(u.type))} ${t.kind ? `the ${kindLabel(str(t.kind)).toLowerCase()} ` : ''}"${name}"${amb}.`;
    }) });
  }
  const usedBy = arr(r.used_by);
  if (usedBy.length > 0) out.push({ heading: 'Where it is used', items: usedBy.map((u) => `The ${kindLabel(str(u.kind)).toLowerCase()} "${str(u.name)}"${str(u.class_name) ? ` (class ${str(u.class_name)})` : ''} ${typeWord(str(u.type))} it.`) });
  return out;
}

function relatedOfRule(r: Json): PegaItemLink[] {
  const links: PegaItemLink[] = [];
  for (const u of arr(r.uses)) { const t = isObj(u.target) ? u.target : null; if (t && str(t.id)) links.push({ id: ruleItemId(str(t.id)), label: `${kindLabel(str(t.kind))}: ${str(t.name)}`, relation: 'Uses' }); }
  for (const u of arr(r.used_by)) if (str(u.id)) links.push({ id: ruleItemId(str(u.id)), label: `${kindLabel(str(u.kind))}: ${str(u.name)}`, relation: 'Used by' });
  return links;
}

function describeRule(files: PegaFiles, entry: Json, target: PegaTarget): PegaItemDetail {
  const r = detailOfRule(files, entry);
  const kind = str(r.kind);
  const name = str(r.name);
  const rec = files.decoded.get(str(r.id).replace(/^rule:/, ''));
  const english: PegaEnglishSection[] = [];
  english.push({ heading: 'What it is', paragraphs: [
    sentence(`This is a ${kindLabel(kind).toLowerCase()} named "${name}" for the class ${str(r.class_name) || 'not stated'}, in the rule set ${str(r.ruleset) || 'not stated'}`),
    ...(KIND_EXPLAIN[kind] ? [KIND_EXPLAIN[kind]] : []),
  ] });
  const found = foundSection(r, target);
  if (found) english.push(found);
  // What the parser read out of the rule itself.
  const facts: { label: string; value: string }[] = [];
  const summary = isObj(r.summary) ? r.summary : {};
  for (const [k, v] of Object.entries(summary)) if (['string', 'number', 'boolean'].includes(typeof v)) facts.push({ label: humanize(k), value: String(v) });
  if (isObj(r.sla_scope)) {
    const sc = r.sla_scope as Json;
    const ct = isObj(sc.caseType) ? sc.caseType : {};
    if (str(ct.pySLAType)) facts.push({ label: 'Case service level', value: `${str(ct.pySLAType)}${str(ct.pyReference) ? ` (${str(ct.pyReference)})` : ''}` });
    if (str(ct.pyInitialCaseUrgency)) facts.push({ label: 'Starting urgency', value: str(ct.pyInitialCaseUrgency) });
    const stages = arr(sc.stages);
    if (stages.length > 0) english.push({ heading: 'Stages', paragraphs: [`The case type has ${plural(stages.length, 'stage')}, in this order.`], items: stages.map((s, i) => `${i + 1}. ${str(s.name)} (service level: ${str(s.slaType) || 'not stated'})`) });
  }
  if (isObj(r.migration)) {
    const m = r.migration as Json;
    if (Array.isArray(m.inputs) && m.inputs.length) facts.push({ label: 'Inputs', value: m.inputs.map((i) => (isObj(i) ? str(i.name) || str(i.property) : str(i))).filter(Boolean).join(', ') });
    const review = arr(m.review);
    if (review.length > 0) english.push({ heading: 'What a person must check', items: review.map((x) => sentence(`${str(x.part) ? `${humanize(str(x.part))}: ` : ''}${str(x.source)}`)) });
  }
  if (facts.length > 0) english.push({ heading: 'What the parser read', facts });
  english.push(...usesSection(r));
  if (rec && isObj(rec.properties)) {
    const props = rec.properties as Json;
    const notable = RULE_NOTABLE.filter((k) => str(props[k]) !== '' && str(props[k]).length <= 300).map((k) => ({ label: humanize(k), value: niceValue(str(props[k])) }));
    const count = Object.keys(props).length;
    english.push({ heading: 'From the saved record', ...(notable.length ? { facts: notable } : {}), paragraphs: [`The saved record holds ${plural(count, 'field')}. The XML tab shows every one of them.`] });
  }
  const x = xmlOfRule(files, str(r.id));
  return { id: ruleItemId(str(r.id)), kind: 'rule', kindLabel: kindLabel(kind), title: name, subtitle: `${kindLabel(kind)} · ${str(r.class_name)}`, english, xml: { ...limit(x.text), source: x.source, file: x.file, note: x.note }, related: relatedOfRule(r) };
}

const limit = (text: string): { text: string; truncated: boolean; totalChars: number } => limitXml(text);

// ---- workflows and steps

function order(w: Json): Json[] {
  const nodes = arr(w.nodes), edges = arr(w.edges);
  const byId = new Map(nodes.map((n) => [str(n.id), n]));
  const seen = new Set<string>();
  const result: Json[] = [];
  const queue = nodes.filter((n) => str(n.type) === 'start').map((n) => str(n.id));
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id) || !byId.has(id)) continue;
    seen.add(id); result.push(byId.get(id)!);
    for (const e of edges) if (str(e.from) === id) queue.push(str(e.to));
  }
  for (const n of nodes) if (!seen.has(str(n.id))) result.push(n);
  return result;
}

function routingText(n: Json): string[] {
  const out: string[] = [];
  const routing = isObj(n.routing) ? n.routing : null;
  if (routing) {
    const to = str(routing.route_to);
    const who = str(routing.work_basket) || str(routing.operator) || str(routing.workbasket) || str(routing.access_group);
    if (to || who) out.push(`It is routed to ${to ? `a ${to.toLowerCase()}` : 'a person or queue'}${who ? ` (${who})` : ''}.`);
  }
  return out;
}
function slaText(n: Json): string[] {
  const sla = isObj(n.sla) ? n.sla : null;
  if (!sla) return [];
  const bits = [['goal', 'goal'], ['deadline', 'deadline'], ['passedDeadline', 'after the deadline'], ['urgency', 'urgency']].map(([k, l]) => (str(sla[k]) ? `${l} ${str(sla[k])}` : '')).filter(Boolean);
  if (bits.length > 0) return [`Time limits it sets itself: ${join(bits)}.`];
  return [str(sla.note) ? sentence(str(sla.note)) : 'It sets no time limit of its own.'];
}

function describeWorkflow(files: PegaFiles, w: Json, target: PegaTarget): PegaItemDetail {
  const nodes = arr(w.nodes), edges = arr(w.edges);
  const label = wfLabel(w);
  const byId = new Map(nodes.map((n) => [str(n.id), n]));
  const typeCount = new Map<string, number>();
  for (const n of nodes) typeCount.set(str(n.type), (typeCount.get(str(n.type)) ?? 0) + 1);
  const english: PegaEnglishSection[] = [];
  const topology = isObj(w.topology) ? w.topology : {};
  english.push({ heading: 'What it is', paragraphs: [
    sentence(`This is the ${w.is_system_flow ? 'system ' : ''}flow "${label}"${str(w.flow_name) && str(w.flow_name) !== label ? ` (rule name ${str(w.flow_name)})` : ''}, for the class ${str(w.class_name) || 'not stated'}`),
    nodes.length === 0
      ? 'The export holds the flow, but its steps could not be read from it. That means they are unknown, not that the flow is empty.'
      : `It has ${plural(nodes.length, 'step')} and ${plural(edges.length, 'connection')}: ${join([...typeCount].map(([t, c]) => `${c} ${stepWord(t).toLowerCase()}${c === 1 ? '' : 's'}`))}.`,
    ...(str(topology.status) ? [`How the steps were read: ${humanize(str(topology.status)).toLowerCase()}${str(topology.source) ? ` (from ${humanize(str(topology.source)).toLowerCase()})` : ''}.`] : []),
  ] });
  const steps = order(w);
  if (steps.length > 0) {
    english.push({ heading: 'How the case moves, step by step', items: steps.map((n, i) => {
      const out = edges.filter((e) => str(e.from) === str(n.id));
      const next = out.map((e) => {
        const to = byId.get(str(e.to));
        const c = edgeWhen(e.condition);
        return `${c ? `${c}, ` : ''}it goes to ${to ? `"${nodeLabel(to)}"` : str(e.to)}`;
      });
      return `${i + 1}. ${stepWord(str(n.type))}${str(n.type) === 'start' || str(n.type) === 'end' ? '' : ` "${nodeLabel(n)}"`}${next.length ? `: ${next.join('; ')}.` : str(n.type) === 'end' ? ': the flow finishes here.' : ': nothing follows it.'}`;
    }) });
  }
  const tasks = nodes.filter((n) => str(n.type) === 'assignment');
  if (tasks.length > 0) english.push({ heading: 'Who does what', items: tasks.map((n) => `"${nodeLabel(n)}" is a task for a person. ${[...routingText(n), ...slaText(n)].join(' ') || 'The export does not say who gets it.'}`) });
  const auto = nodes.filter((n) => ['activity', 'utility', 'connector'].includes(str(n.type)));
  if (auto.length > 0) english.push({ heading: 'What runs automatically', items: auto.map((n) => `"${nodeLabel(n)}" runs by itself${str(n.original && isObj(n.original) ? n.original.object_type : '') ? ` (Pega object ${str((n.original as Json).object_type)})` : ''}.`) });
  const decisions = nodes.filter((n) => str(n.type) === 'decision');
  if (decisions.length > 0) english.push({ heading: 'Decisions', items: decisions.map((n) => { const branches = edges.filter((e) => str(e.from) === str(n.id)).map((e) => condText(e.condition) || 'otherwise'); return `"${nodeLabel(n)}" chooses between ${branches.length} ${branches.length === 1 ? 'way' : 'ways'}: ${join(branches.map((b) => `"${b}"`))}.`; }) });
  const refs = arr(w.rule_refs);
  if (refs.length > 0) {
    english.push({ heading: 'Other rules it relies on', paragraphs: [`${plural(refs.length, 'rule reference')}, of which ${refs.filter((r) => str(r.status) === 'ambiguous').length} match more than one rule.`], items: refs.map((r) => {
      const target = ruleById(files, str(r.rule_id));
      return `${humanize(str(r.type)).replace(/^./, (c) => c.toLowerCase())}: ${target ? `${kindLabel(str(target.kind)).toLowerCase()} "${str(target.name)}"` : str(r.evidence) || 'a rule that is not named'}${str(r.status) === 'ambiguous' ? ' (several rules match; a person must choose)' : ''}`;
    }) });
  }
  const rule = ruleById(files, str(w.rule_id));
  if (rule) { const found = foundSection(rule, target); if (found) english.push(found); }
  const x = rule ? xmlOfRule(files, str(rule.id)) : { text: '', source: 'none' as PegaXmlSource, note: 'The graph does not link this flow to a rule record, so there is no XML to show.', file: undefined };
  const related: PegaItemLink[] = [...(rule ? [{ id: ruleItemId(str(rule.id)), label: `Rule: ${str(rule.name)}`, relation: 'Rule' }] : []), ...steps.map((n) => ({ id: stepItemId(str(w.id), str(n.id)), label: `${stepWord(str(n.type))}: ${nodeLabel(n)}`, relation: 'Step' }))];
  return { id: workflowItemId(str(w.id)), kind: 'workflow', kindLabel: 'Workflow', title: label, subtitle: `Flow · ${str(w.class_name)}`, english, xml: { ...limit(x.text), source: x.source, file: x.file, note: x.note }, related };
}

function describeStep(files: PegaFiles, w: Json, n: Json): PegaItemDetail {
  const nodes = arr(w.nodes), edges = arr(w.edges);
  const byId = new Map(nodes.map((x) => [str(x.id), x]));
  const type = str(n.type);
  const name = (id: string): string => { const o = byId.get(id); return o ? `"${nodeLabel(o)}"` : id; };
  const incoming = edges.filter((e) => str(e.to) === str(n.id));
  const outgoing = edges.filter((e) => str(e.from) === str(n.id));
  const english: PegaEnglishSection[] = [];
  english.push({ heading: 'What it is', paragraphs: [
    sentence(`This is ${type === 'end' || type === 'start' ? 'the' : 'a'} ${stepWord(type).toLowerCase()}${type === 'start' || type === 'end' ? '' : ` called "${nodeLabel(n)}"`} in the flow "${wfLabel(w)}"`),
    ...(isObj(n.original) && str(n.original.object_type) ? [`Pega stores it as ${str(n.original.object_type)}.`] : []),
  ] });
  english.push({ heading: 'Where it sits in the flow', items: [
    incoming.length ? `It is reached from ${join(incoming.map((e) => `${name(str(e.from))}${edgeWhen(e.condition) ? ` (${edgeWhen(e.condition)})` : ''}`))}.` : 'Nothing leads into it: it is where the flow begins.',
    outgoing.length ? `After it, ${outgoing.map((e) => `${edgeWhen(e.condition) ? `${edgeWhen(e.condition)} it goes to ` : 'it goes to '}${name(str(e.to))}`).join('; ')}.` : type === 'end' ? 'It ends the flow.' : 'Nothing follows it.',
  ] });
  const who = [...routingText(n), ...slaText(n)];
  if (who.length > 0) english.push({ heading: 'Who does it and how long it may take', paragraphs: who });
  const conf = typeof n.confidence === 'number' ? `${Math.round(n.confidence * 100)}% sure` : '';
  english.push({ heading: 'How well it was read', paragraphs: [sentence(`${conf ? `The parser is ${conf} about this step. ` : ''}${str(n.status) ? `Its status is "${str(n.status)}". ` : ''}${str(n.evidence_type) ? `It was read from ${humanize(str(n.evidence_type)).toLowerCase()}.` : ''}`.trim())].filter((p) => p !== '') });
  // XML: the step's shape inside the flow's XML when the export has it, else the step's own record.
  const rule = ruleById(files, str(w.rule_id));
  let xml: { text: string; source: PegaXmlSource; file?: string; note: string } | null = null;
  if (rule) {
    const flowXml = xmlOfRule(files, str(rule.id));
    if (flowXml.text) {
      const piece = extractElement(flowXml.text, 'pyShapes', str(n.id));
      if (piece) xml = { text: piece, source: flowXml.source === 'export-xml' ? 'export-xml-excerpt' : 'rendered-record', file: flowXml.file, note: `The step's shape taken whole from the flow's XML (${flowXml.file ?? 'decoded record'}), where Pega keeps it under pyShapes. The flow's whole XML is on the workflow.` };
    }
  }
  if (!xml) xml = { text: renderXml('pegaStep', { ...n, edgesIn: incoming, edgesOut: outgoing }, 'Rendered by Studio from the step in the graph; the flow rule holds no separate shape for it.'), source: 'rendered-record', note: 'The flow rule holds no separate XML shape for this step (start and end points are drawn by Pega itself), so the step as the graph records it is shown as XML.' };
  return {
    id: stepItemId(str(w.id), str(n.id)), kind: 'step', kindLabel: stepWord(type), title: nodeLabel(n), subtitle: `${stepWord(type)} · ${wfLabel(w)}`, english,
    xml: { ...limit(xml.text), source: xml.source, file: xml.file, note: xml.note },
    related: [...incoming.map((e) => ({ id: stepItemId(str(w.id), str(e.from)), label: nodeLabel(byId.get(str(e.from)) ?? { id: e.from }), relation: 'Comes from' })), ...outgoing.map((e) => ({ id: stepItemId(str(w.id), str(e.to)), label: nodeLabel(byId.get(str(e.to)) ?? { id: e.to }), relation: 'Goes to' }))],
    parent: { id: workflowItemId(str(w.id)), label: wfLabel(w), relation: 'Workflow' },
  };
}

/** The detail of one item by id (`wf:`, `step:` or `rule:`), or a plain 404 when the project's graph has no such item. */
export function pegaItemDetail(projectDir: string, id: string, target: PegaTarget): PegaItemDetail {
  return { ...itemDetail(projectDir, id, target), target: target.label };
}

function itemDetail(projectDir: string, id: string, target: PegaTarget): PegaItemDetail {
  if (id.length > 1000) throw new HttpError('That item is not in the graph.', 404);
  const files = loadPegaFiles(projectDir);
  const missing = new HttpError('That item is not in the graph. Rebuild the graph and try again.', 404);
  if (id.startsWith('wf:')) {
    const w = workflows(files).find((x) => str(x.id) === id.slice(3));
    if (!w) throw missing;
    return describeWorkflow(files, w, target);
  }
  if (id.startsWith('step:')) {
    const rest = id.slice(5);
    const cut = rest.lastIndexOf('|');
    const w = cut > 0 ? workflows(files).find((x) => str(x.id) === rest.slice(0, cut)) : undefined;
    const n = w ? arr(w.nodes).find((x) => str(x.id) === rest.slice(cut + 1)) : undefined;
    if (!w || !n) throw missing;
    return describeStep(files, w, n);
  }
  if (id.startsWith('rule:')) {
    const r = ruleById(files, id.slice(5)) ?? ruleById(files, id);
    if (!r) throw missing;
    return describeRule(files, r, target);
  }
  throw missing;
}
