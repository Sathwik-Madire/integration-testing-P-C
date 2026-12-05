import fs from 'node:fs';
import path from 'node:path';
import type { PegaEdgeDetail, PegaEdgeField, PegaEdgeNode } from '../../shared/types.js';

/**
 * Everything the project knows about one connection (edge) of a workflow graph, put together from the files Studio already holds:
 * the graph the Pega export was turned into, the decoded rules of that export (the flow action the connection fires, the screen that action
 * shows and the properties on it), and the documentation the person added. Nothing is invented and nothing is project-specific: each fact is read from
 * the rule the Pega export itself names, and what is not there is said to be missing.
 */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

const root = (projectDir: string): string => path.join(projectDir, 'pega-to-camunda');
const out = (projectDir: string): string => path.join(root(projectDir), 'output');

// The decoded rules are one large file; it is read once and kept until it changes.
interface Decoded { flowActions: Json[]; properties: Map<string, Json>; sections: Json[]; validates: Map<string, Json>; mtime: number }
const cache = new Map<string, Decoded>();

function decodedRules(projectDir: string): Decoded | null {
  const file = path.join(out(projectDir), 'analysis', 'analysis_results.json');
  let mtime: number;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return null; }
  const hit = cache.get(file);
  if (hit && hit.mtime === mtime) return hit;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { inventory?: { records?: Json[] } };
    const flowActions: Json[] = [];
    const sections: Json[] = [];
    const properties = new Map<string, Json>();
    const validates = new Map<string, Json>();
    for (const r of parsed.inventory?.records ?? []) {
      if (!isObj(r) || !isObj(r.properties)) continue;
      const kind = str(r.rule_kind);
      const key = str(r.instance_key);
      if (kind === 'flow_action') flowActions.push(r);
      else if (kind === 'property') properties.set(`${norm(str(r.class_name))}|${norm(str(r.rule_name))}`, r);
      else if (kind === 'edit_validate' || kind === 'validate') validates.set(norm(str(r.rule_name)), r);
      else if (key.startsWith('RULE-HTML-SECTION')) sections.push(r);
    }
    const value = { flowActions, properties, sections, validates, mtime };
    cache.set(file, value);
    return value;
  } catch {
    return null;
  }
}

function readJson(file: string): Json | null {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf-8')); return isObj(v) ? v : null; } catch { return null; }
}

const nodeOf = (n: Json | undefined, id: string): PegaEdgeNode => ({
  id,
  label: str(n?.display_name) || str(n?.name) || id,
  type: str(n?.type) || 'unknown',
  ...(isObj(n?.original) && str(n.original.object_type) ? { objectType: str(n.original.object_type) } : {}),
});

/** The values of the `tools.putSaveValue("name", "value")` calls in a flow action's generated source: how the screen behaves (validation, expressions). */
function savedValues(stream: unknown): Record<string, string> {
  const text = (Array.isArray(stream) ? stream : [stream]).map(str).join('\n');
  const found: Record<string, string> = {};
  for (const m of text.matchAll(/putSaveValue\(\s*"([^"]+)"\s*,\s*"([^"]*)"\s*\)/g)) found[m[1]] = m[2];
  return found;
}

/** Property names a screen refers to as `.Name`, without Pega's own structural names (py*, px*, pz* are Pega's system prefix). */
function propertyRefs(props: Json): string[] {
  const seen = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/(?<![\w.])\.([A-Za-z][A-Za-z0-9_]{2,})\b/g)) if (!/^(py|px|pz)[A-Z]/.test(m[1])) seen.add(m[1]);
    } else if (Array.isArray(v)) v.forEach(visit);
  };
  Object.values(props).forEach(visit);
  return [...seen];
}

/**
 * A value that a person could pick, as opposed to what Pega stores beside it in the same list: time stamps, hashes, its own system names (py*, px*, pz*),
 * caption keys (`PYCAPTION!...`), class names (`ABC-DEF-GHI`), `@baseclass`, and its `RuleReference` marker.
 */
const looksLikeChoice = (s: string): boolean => s.length > 2
  && !/^\d{8}T/.test(s) && !/^[A-Z]{1,3}$/.test(s) && !/^[0-9a-f-]{20,}$/i.test(s)
  && !/^p[xyz][A-Z]/i.test(s) && !/[!@]/.test(s) && !/^[A-Z0-9_]+(-[A-Z0-9_]+)+$/.test(s) && s !== 'RuleReference';

function fieldOf(name: string, className: string, d: Decoded): PegaEdgeField {
  const rec = d.properties.get(`${norm(className)}|${norm(name)}`) ?? [...d.properties.entries()].find(([k]) => k.endsWith(`|${norm(name)}`))?.[1];
  const p = isObj(rec?.properties) ? rec!.properties as Json : {};
  const validate = str(p.pyEditValidate);
  const choices = [str(p.pyStandardValue), ...(Array.isArray(p.pyLocalizedValue) ? p.pyLocalizedValue.map(str) : [])].filter(looksLikeChoice);
  return {
    property: name,
    label: str(p.pyLabel) || name,
    ...(str(p.pyStringType) || str(p.pyPropertyMode) ? { type: str(p.pyStringType) || str(p.pyPropertyMode) } : {}),
    ...(validate ? { validation: validate } : {}),
    ...(choices.length > 0 ? { choices: [...new Set(choices)] } : {}),
    ...(rec ? {} : { decoded: false }),
  };
}

/** Passages of the person's own documentation that mention any of the terms, with a line of context each side. */
function documentPassages(projectDir: string, terms: string[]): { file: string; text: string }[] {
  const dir = path.join(root(projectDir), 'context', 'docs');
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => /\.(md|txt)$/i.test(n)).sort(); } catch { return []; }
  const wanted = [...new Set(terms.map((t) => t.trim()).filter((t) => t.length >= 4))];
  const found: { file: string; text: string; hits: number }[] = [];
  for (const name of names) {
    let lines: string[];
    try { lines = fs.readFileSync(path.join(dir, name), 'utf-8').split(/\r?\n/); } catch { continue; }
    lines.forEach((line, i) => {
      const lower = line.toLowerCase();
      const hits = wanted.filter((t) => lower.includes(t.toLowerCase())).length;
      if (hits === 0 || line.trim().length < 8) return;
      const text = lines.slice(Math.max(0, i - 1), i + 2).map((l) => l.trim()).filter(Boolean).join(' ').slice(0, 420);
      found.push({ file: name, text, hits });
    });
  }
  // The passages that mention the most of the terms come first; the same text is listed once.
  const unique = new Map<string, { file: string; text: string; hits: number }>();
  for (const f of found.sort((a, b) => b.hits - a.hits)) if (!unique.has(f.text)) unique.set(f.text, f);
  return [...unique.values()].slice(0, 6).map(({ file, text }) => ({ file, text }));
}

function screenFiles(projectDir: string): string[] {
  try { return fs.readdirSync(path.join(root(projectDir), 'context', 'screens')).filter((n) => /\.(png|jpe?g|webp)$/i.test(n)).sort(); } catch { return []; }
}

/**
 * The detail of one edge. `workflow` is the workflow's id and `edge` the edge's id (or `from>to` for an edge that has none).
 * Returns null when the graph or that edge cannot be found.
 */
export function buildEdgeDetail(projectDir: string, workflow: string, edge: string): PegaEdgeDetail | null {
  const graph = readJson(path.join(out(projectDir), 'graph', 'graph_results.json'));
  const wf = (Array.isArray(graph?.workflows) ? graph!.workflows : []).find((w): w is Json => isObj(w) && str(w.id) === workflow);
  if (!wf) return null;
  const edges = (Array.isArray(wf.edges) ? wf.edges : []).filter(isObj);
  const e = edges.find((x, i) => (str(x.id) ? str(x.id) === edge : `${str(x.from)}>${str(x.to)}` === edge) || `${i}` === edge);
  if (!e) return null;
  const nodes = (Array.isArray(wf.nodes) ? wf.nodes : []).filter(isObj);
  const byId = new Map(nodes.map((n) => [str(n.id), n]));
  const from = nodeOf(byId.get(str(e.from)), str(e.from));
  const to = nodeOf(byId.get(str(e.to)), str(e.to));
  const cond = isObj(e.condition) ? e.condition : null;
  const trigger = cond ? { kind: str(cond.type), name: str(cond.when), label: str(cond.label) } : null;
  const className = str(wf.class_name);
  const notes: string[] = [];

  // The flow action the connection fires: named by the condition, defined in the flow's class (or the nearest other class that has it).
  const d = decodedRules(projectDir);
  let action: PegaEdgeDetail['flowAction'];
  let fields: PegaEdgeField[] = [];
  let screen: { section: string; label: string } | undefined;
  if (trigger && (trigger.name || trigger.label) && d) {
    const names = [norm(trigger.name), norm(trigger.label)].filter(Boolean);
    const candidates = d.flowActions.filter((r) => names.includes(norm(str(r.rule_name))));
    const rec = candidates.find((r) => norm(str(r.class_name)) === norm(className)) ?? candidates[0];
    if (rec && isObj(rec.properties)) {
      const p = rec.properties as Json;
      const audit = isObj(rec.audit) ? rec.audit : {};
      action = {
        name: str(rec.rule_name),
        label: str(p.pyLabel) || str(audit.label) || str(rec.rule_name),
        className: str(rec.class_name),
        ruleset: str(rec.ruleset),
        ...(str(p.pyUsedAs) ? { usedAs: str(p.pyUsedAs) } : {}),
        ...(str(p.pyVisible) ? { visible: str(p.pyVisible) } : {}),
        buttons: Object.fromEntries(['pySubmitLabel', 'pyCancelLabel', 'pyNextLabel', 'pyPreviousLabel'].flatMap((k) => (str(p[k]) ? [[k.replace(/^py|Label$/g, '').toLowerCase(), str(p[k])]] : []))),
        behaviour: savedValues(p.pySourceStream),
        ...(str(audit.created) ? { created: str(audit.created) } : {}),
        ...(str(audit.updated) ? { updated: str(audit.updated) } : {}),
        ...(str(audit.updated_by) ? { updatedBy: str(audit.updated_by) } : {}),
      };
      // The screen it shows: the section of the same name in the same class (how Pega names a flow action's own screen).
      const section = d.sections.find((s) => norm(str(s.rule_name)) === norm(str(rec.rule_name)) && norm(str(s.class_name)) === norm(str(rec.class_name))) ?? d.sections.find((s) => norm(str(s.rule_name)) === norm(str(rec.rule_name)));
      if (section && isObj(section.properties)) {
        fields = propertyRefs(section.properties as Json).map((n) => fieldOf(n, str(section.class_name), d));
        screen = { section: str(section.rule_name), label: str((section.properties as Json).pyLabel) || str(section.rule_name) };
      } else notes.push(`The screen of the flow action "${action.name}" was not found among the decoded rules, so its fields are not listed.`);
    } else notes.push(`The flow action "${trigger.name || trigger.label}" named by this connection was not found among the decoded rules.`);
  } else if (!trigger) notes.push('This connection has no trigger: it is followed automatically when the step before it finishes.');
  if (!d) notes.push('The decoded rules of the export are not available, so only what the graph itself records is shown.');

  // The other rules the workflow ties to this action.
  const refs = (Array.isArray(wf.rule_refs) ? wf.rule_refs : []).filter(isObj).filter((r) => action && norm(str(r.rule_id)).includes(norm(action.name))).map((r) => ({ type: str(r.type), status: str(r.status), evidence: str(r.evidence) }));

  const terms = [trigger?.label ?? '', trigger?.name ?? '', action?.label ?? '', from.type === 'start' ? '' : from.label, to.type === 'end' ? '' : to.label, ...fields.map((f) => f.label)];
  const passages = documentPassages(projectDir, terms);
  const docsDir = path.join(root(projectDir), 'context', 'docs');
  const hasDocs = fs.existsSync(docsDir);
  if (hasDocs && passages.length === 0) notes.push('No passage of the documentation you added mentions this connection by name.');
  if (!hasDocs) notes.push('No documentation was added to this project, so nothing from it can be shown here.');

  const sentence = trigger
    ? `When ${from.label} ${trigger.kind ? `is completed with the ${trigger.kind.toLowerCase()} "${trigger.label || trigger.name}"` : `finishes`}, the process goes to ${to.label}.`
    : `When ${from.label} finishes, the process goes straight on to ${to.label}.`;

  return {
    edge: { id: str(e.id) || `${str(e.from)}>${str(e.to)}`, relationship: str(e.relationship) || 'transition', ...(typeof e.confidence === 'number' ? { confidence: e.confidence } : {}), ...(str(e.status) ? { status: str(e.status) } : {}), ...(str(e.evidence_type) ? { evidence: str(e.evidence_type) } : {}) },
    workflow: { id: workflow, name: str(wf.display_name) || str(wf.flow_name) || workflow, className, ruleset: str(wf.ruleset) },
    from, to, trigger, summary: sentence,
    ...(action ? { flowAction: action } : {}),
    ...(screen ? { screen: { ...screen, fields } } : {}),
    relatedRules: refs,
    documentation: passages,
    screenPictures: screenFiles(projectDir),
    notes,
  };
}
