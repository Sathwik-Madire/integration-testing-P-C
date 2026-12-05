import path from 'node:path';
import { PEGA_OUTPUT as O } from './config.js';
import { loadPegaFiles, readCached, ruleItemId, stepItemId, workflowItemId } from './pega-detail.js';

/**
 * The mind map of a Pega project: everything the export holds that the graph shows, as one compact tree plus secondary links.
 *
 * Root = the application, first ring = categories, then groups, then items. Flows carry their steps (a breadth-first tree from the start,
 * so every step has one parent); the other lines of a flow and the "uses" relations between rules are secondary links. Every node that
 * has details keeps the id the item route expects (`wf:`, `step:`, `rule:`); the other ids are `app:`, `cat:`, `grp:`, `rec:`, `stage:`, `more:`
 * and have no detail drawer. Built only from files the Pega service already wrote; nothing is estimated.
 */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export type MindCategoryId = 'cases' | 'flows' | 'decisions' | 'logic' | 'sla' | 'screens' | 'reports' | 'letters' | 'integration' | 'schedulers' | 'people' | 'data' | 'other';
export interface MindNode {
  id: string; parent: string | null; label: string; kind: string; category: MindCategoryId | 'root';
  itemId?: string; /** Facts for the small card of a node with no detail drawer. */ meta?: string;
  /** For a step: the line that leads to it from its parent. */ via?: { key: string; label: string; relation: string; workflow: string };
  /** Number of items hidden by the cap of a group (set on `more:` nodes). */ more?: number;
}
export interface MindLink { id: string; from: string; to: string; kind: string; label?: string; workflow?: string; key?: string }
export interface MindMap { version: 1; root: string; nodes: MindNode[]; links: MindLink[]; categories: { id: MindCategoryId; label: string; count: number }[]; totals: Record<string, number> }

export const CATEGORY_LABEL: Record<MindCategoryId, string> = {
  cases: 'Case types', flows: 'Flows', decisions: 'Decisions', logic: 'Activities and transforms', sla: 'Service levels', screens: 'Screens', reports: 'Reports',
  letters: 'Correspondence', integration: 'Integrations', schedulers: 'Job schedulers', people: 'People and access', data: 'Data', other: 'Other records',
};
const ORDER: MindCategoryId[] = ['cases', 'flows', 'decisions', 'logic', 'sla', 'screens', 'reports', 'letters', 'integration', 'schedulers', 'people', 'data', 'other'];
const KIND_CATEGORY: Record<string, MindCategoryId> = {
  case_type: 'cases', flow: 'flows', decision_table: 'decisions', decision_tree: 'decisions', map_value: 'decisions', when_rule: 'decisions',
  activity: 'logic', data_transform: 'logic', flow_action: 'logic', sla: 'sla', report_definition: 'reports',
};

/** The category of a record by its Pega class, or null for records that are noise (history, localization, tags, audit). */
export function categoryOfClass(cls: string): MindCategoryId | null {
  const c = cls.toUpperCase();
  if (c === 'HISTORY-RULE' || c === 'RULE-UI-LOCALIZATION' || c === 'DATA-TAG-RELEVANTRECORD' || c === 'LINK-FEATURE' || c.startsWith('DATA-ADMIN-SECURITY-AUDIT')) return null;
  if (c === 'RULE-OBJ-CASETYPE') return 'cases';
  if (c === 'RULE-OBJ-FLOW') return 'flows';
  if (/^RULE-(DECLARE-DECISION|OBJ-WHEN|DECLARE-EXPRESSIONS)|DECISIONTABLE|DECISIONTREE|MAPVALUE/.test(c)) return 'decisions';
  if (c === 'RULE-OBJ-ACTIVITY' || c === 'RULE-OBJ-FLOWACTION' || c === 'RULE-OBJ-MODEL') return 'logic';
  if (c === 'RULE-OBJ-SERVICELEVEL') return 'sla';
  if (c === 'RULE-OBJ-REPORT-DEFINITION') return 'reports';
  if (c === 'RULE-OBJ-CORR') return 'letters';
  if (/^RULE-(HTML|UI)-|^RULE-PORTAL|^RULE-OBJ-LIST/.test(c)) return 'screens';
  if (/^RULE-(CONNECT|SERVICE)-|DATA-ADMIN-CONNECT|SERVICEPACKAGE|DATA-EMAILACCOUNT|DATA-ADMIN-SERVICE/.test(c)) return 'integration';
  if (/JOBSCHEDULER|AGENT|SCHEDULER/.test(c)) return 'schedulers';
  if (/^RULE-ACCESS-|OPERATOR|WORKGROUP|WORKBASKET|ACCESSGROUP|WORKPARTIES/.test(c)) return 'people';
  if (/^RULE-OBJ-(CLASS|PROPERTY|FIELDVALUE)|^RULE-DECLARE-PAGES|DATA-ADMIN-DB-|^DATA-/.test(c) || !c.startsWith('RULE-')) return 'data';
  return 'other';
}

const GROUP_CAP = 30;
const strip = (s: string): string => s.replace(/\s*#\d{8}T\d{6}\.\d+\s*GMT.*$/, '').trim();
const words = (s: string): string => { const t = s.replace(/^(RULE|DATA)-/i, '').replace(/[-_]+/g, ' ').toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };
const conditionText = (c: unknown): string => (typeof c === 'string' ? c.trim() : isObj(c) ? str(c.label) || str(c.text) || str(c.expression) || str(c.name) || str(c.when) : '');
export const edgeKeyOf = (e: Json): string => str(e.id) || `${str(e.from)}>${str(e.to)}`;

export function buildMindMap(projectDir: string, fallbackName = 'Pega application'): MindMap {
  const files = loadPegaFiles(projectDir);
  const g = files.graph;
  const nodes: MindNode[] = [];
  const links: MindLink[] = [];
  const used = new Set<string>();
  const add = (n: MindNode): MindNode => { let id = n.id; for (let i = 2; used.has(id); i++) id = `${n.id}~${i}`; used.add(id); const made = { ...n, id }; nodes.push(made); return made; };
  const proj = isObj(g.project) ? g.project : {};
  const root = add({ id: 'app:root', parent: null, label: str(proj.application_name) || fallbackName, kind: 'application', category: 'root', meta: `${num(g.workflow_count)} flows, ${num(g.total_pega_records)} records in the export` });
  const cats = new Map<MindCategoryId, MindNode>();
  const cat = (id: MindCategoryId): MindNode => cats.get(id) ?? (() => { const n = add({ id: `cat:${id}`, parent: root.id, label: CATEGORY_LABEL[id], kind: 'category', category: id }); cats.set(id, n); return n; })();
  const groups = new Map<string, MindNode>();
  const group = (c: MindCategoryId, key: string, label: string): MindNode => {
    const k = `${c}|${key}`;
    return groups.get(k) ?? (() => { const n = add({ id: `grp:${k}`, parent: cat(c).id, label, kind: 'group', category: c }); groups.set(k, n); return n; })();
  };

  // ---- rules of the index (they have details) and their cross-links
  const ruleNodeOf = new Map<string, string>();
  const wfByRule = new Map<string, Json>();
  for (const w of arr(g.workflows)) if (str(w.rule_id)) wfByRule.set(str(w.rule_id), w);
  const indexed = new Set<string>();
  const ruleDetail = (r: Json): Json => {
    const name = str(r.detail_file);
    return name && name === path.basename(name) ? readCached<Json>(path.join(files.out, O.graph, O.rules, name)) ?? r : r;
  };
  const ruleCount = new Map<string, number>();
  for (const r of files.rules) {
    const kind = str(r.kind);
    indexed.add(str(r.id).replace(/^rule:/, ''));
    if (wfByRule.has(str(r.id))) continue; // drawn as the workflow
    const c = KIND_CATEGORY[kind] ?? 'other';
    const parent = c === 'cases' || c === 'flows' ? cat(c) : group(c, kind, words(kind.replace(/_/g, '-')) + 's');
    const n = add({ id: str(r.id), parent: parent.id, label: str(r.name) || strip(str(r.id)), kind, category: c, itemId: ruleItemId(str(r.id)), meta: str(r.class_name) });
    ruleNodeOf.set(str(r.id), n.id);
    ruleCount.set(c, (ruleCount.get(c) ?? 0) + 1);
    if (kind === 'case_type' && isObj(r.sla_scope)) {
      const stages = arr((r.sla_scope as Json).stages);
      const full = isObj(ruleDetail(r).sla_scope) ? arr((ruleDetail(r).sla_scope as Json).stages) : stages;
      for (const s of (full.length ? full : stages)) add({ id: `stage:${str(r.id)}|${str(s.name)}`, parent: n.id, label: str(s.name), kind: 'stage', category: 'cases', meta: `Stage. Service level: ${str(s.slaType) || 'not stated'}` });
    }
  }

  // ---- workflows and their steps
  for (const w of arr(g.workflows)) {
    const label = str(w.display_name) || str(w.flow_name) || str(w.id);
    const wn = add({ id: workflowItemId(str(w.id)), parent: cat('flows').id, label, kind: 'flow', category: 'flows', itemId: workflowItemId(str(w.id)), meta: `${arr(w.nodes).length} steps` });
    if (str(w.rule_id)) ruleNodeOf.set(str(w.rule_id), wn.id);
    const stepNodes = arr(w.nodes);
    const edges = arr(w.edges);
    const byId = new Map(stepNodes.map((n) => [str(n.id), n]));
    const out = new Map<string, Json[]>();
    for (const e of edges) { const k = str(e.from); out.set(k, [...(out.get(k) ?? []), e]); }
    const placed = new Map<string, string>();
    const treeEdges = new Set<Json>();
    const place = (n: Json, parent: string, via?: Json): void => {
      const nid = stepItemId(str(w.id), str(n.id));
      const type = str(n.type);
      const made = add({
        id: nid, parent, label: str(n.display_name) || str(n.name) || str(n.id), kind: type || 'step', category: 'flows', itemId: nid,
        via: via ? { key: edgeKeyOf(via), label: conditionText(via.condition), relation: str(via.relationship) || 'transition', workflow: str(w.id) } : undefined,
      });
      placed.set(str(n.id), made.id);
      if (via) treeEdges.add(via);
    };
    const start = stepNodes.find((n) => str(n.type) === 'start') ?? stepNodes[0];
    const queue: Json[] = [];
    if (start) { place(start, wn.id); queue.push(start); }
    while (queue.length) {
      const cur = queue.shift()!;
      for (const e of out.get(str(cur.id)) ?? []) {
        const next = byId.get(str(e.to));
        if (!next || placed.has(str(next.id))) continue;
        place(next, placed.get(str(cur.id))!, e);
        queue.push(next);
      }
    }
    for (const n of stepNodes) if (!placed.has(str(n.id))) { place(n, wn.id); queue.push(n); while (queue.length) { const cur = queue.shift()!; for (const e of out.get(str(cur.id)) ?? []) { const next = byId.get(str(e.to)); if (next && !placed.has(str(next.id))) { place(next, placed.get(str(cur.id))!, e); queue.push(next); } } } }
    for (const e of edges) {
      if (treeEdges.has(e)) continue;
      const a = placed.get(str(e.from)); const b = placed.get(str(e.to));
      if (a && b) links.push({ id: `link:${str(w.id)}|${edgeKeyOf(e)}`, from: a, to: b, kind: 'flow', label: conditionText(e.condition), workflow: str(w.id), key: edgeKeyOf(e) });
    }
  }

  // ---- other records of the catalog (no detail drawer), grouped by their Pega class, capped per group
  const perGroup = new Map<string, Json[]>();
  for (const rec of arr(g.record_catalog)) {
    const cls = str(rec.instance_class);
    const c = categoryOfClass(cls);
    if (!c || indexed.has(str(rec.instance_key))) continue;
    const key = `${c}|${cls}`;
    perGroup.set(key, [...(perGroup.get(key) ?? []), rec]);
  }
  for (const [key, recs] of [...perGroup.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const [c, cls] = key.split('|') as [MindCategoryId, string];
    const gn = group(c, cls, `${words(cls)} (${recs.length})`);
    recs.slice(0, GROUP_CAP).forEach((rec, i) => {
      const audit = isObj(rec.audit) ? rec.audit : {};
      add({ id: `rec:${str(rec.instance_key)}`, parent: gn.id, label: str(audit.label) || strip(str(rec.rule_name)) || str(rec.class_name) || strip(str(rec.instance_key)) || `Record ${i + 1}`, kind: cls.toLowerCase(), category: c, meta: [str(rec.class_name), str(rec.ruleset)].filter(Boolean).join(' · ') });
    });
    if (recs.length > GROUP_CAP) add({ id: `more:${key}`, parent: gn.id, label: `and ${recs.length - GROUP_CAP} more`, kind: 'more', category: c, more: recs.length - GROUP_CAP, meta: 'Shown only as a count: these records have no detail page in Studio.' });
  }
  for (const t of arr(g.schema_objects)) {
    const gn = group('data', 'db-table', 'Database tables');
    add({ id: `rec:table:${str(t.name)}`, parent: gn.id, label: str(t.name), kind: 'database_table', category: 'data', meta: `${num(t.column_count)} columns in ${str(t.database) || 'the database'}` });
  }

  // ---- secondary links: what a rule uses
  const seen = new Set<string>();
  for (const r of files.rules) {
    const from = ruleNodeOf.get(str(r.id));
    if (!from) continue;
    for (const u of arr(ruleDetail(r).uses)) {
      const t = isObj(u.target) ? str(u.target.id) : str(u.to);
      const to = ruleNodeOf.get(t);
      if (!to || to === from) continue;
      const kind = str(u.type) || 'uses';
      const id = `link:${from}|${to}|${kind}`;
      if (seen.has(id)) continue;
      seen.add(id);
      links.push({ id, from, to, kind, label: kind.replace(/_/g, ' ') });
    }
  }

  // ---- empty categories are never drawn; counts per category
  const present = new Set(nodes.map((n) => n.category));
  const catNodes = ORDER.filter((c) => present.has(c)).map((c) => ({ id: c, label: CATEGORY_LABEL[c], count: nodes.filter((n) => n.category === c && n.kind !== 'category' && n.kind !== 'group' && n.kind !== 'more').length }));
  return { version: 1, root: root.id, nodes, links, categories: catNodes, totals: { nodes: nodes.length, links: links.length, workflows: num(g.workflow_count), records: num(g.total_pega_records), history: num(arr(g.record_catalog).filter((r) => str(r.instance_class) === 'HISTORY-RULE').length) } };
}
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
