import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT, PEGA_OUTPUT as O } from './config.js';
import { kindLabel, loadPegaFiles, outputDir, readCached, xmlOfRule } from './pega-detail.js';
import { vocabOf, type PegaTarget } from './pega-target.js';

/**
 * The candidate questions of the planning interview, made from the conversion report and the files behind it (the graph, the rule index with its readiness
 * verdicts, the migration manifest, the coverage report and the conversion packages). Deterministic: the same files and the same target give the same
 * candidates and the same ids. No agent and no model takes part, and nothing here answers anything.
 *
 * A candidate is one open point that a person must decide: a partly converted or not converted rule, a reference that matches several rules, a condition
 * nobody translated, a service level the export leaves open, a record nobody could read. Rows that raise the same point are grouped into one candidate, so
 * the person is asked once with every affected rule named, not once per rule. The interview must cover every candidate (a question names the candidate in
 * `check`, or in `covers` when one question stands for several); Studio recomputes the candidates from the files, so the agent cannot drop one.
 */
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export type CandidateCategory = 'partial' | 'manual' | 'ambiguous-reference' | 'decision' | 'service-level' | 'unreadable' | 'review';
export interface CandidateItem { id: string; name: string; className: string; reason: string; /** The rule's XML file under output/xml, when the export has one. */ xmlFile?: string }
export interface PlanCandidate {
  id: string;
  category: CandidateCategory;
  /** The rule or flow the point is about: its kind and every affected item. */
  ref: { kind: string; kindLabel: string; items: CandidateItem[] };
  /** Why it is open, from the graph and the conversion. */
  reason: string;
  question: string;
  options: string[];
  recommended: string;
  /** The practice behind the recommendation. */
  bestPractice: string;
}
export interface PlanCandidateFile {
  schema: 1;
  /** The Camunda target the questions are written for. */
  target: { engine: string; version: string; label: string };
  /** How the interview must use this file. */
  instructions: string;
  candidates: PlanCandidate[];
}

const idOf = (...parts: string[]): string => `cq-${crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 8)}`;
const names = (items: CandidateItem[], max = 6): string => {
  const n = items.map((i) => `"${i.name}"`);
  return n.length <= max ? n.join(', ') : `${n.slice(0, max).join(', ')} and ${n.length - max} more`;
};

function itemOf(files: ReturnType<typeof loadPegaFiles>, r: Json, reason: string): CandidateItem {
  const x = xmlOfRule(files, str(r.id));
  return { id: str(r.id), name: str(r.name), className: str(r.class_name), reason, ...(x.source === 'export-xml' && x.file ? { xmlFile: `${O.xml}/${x.file}` } : {}) };
}

/** Every open point of the conversion that a person must decide, for the selected target. Empty when the export holds nothing open. */
export function buildPlanCandidates(projectDir: string, t: PegaTarget): PlanCandidate[] {
  const files = loadPegaFiles(projectDir);
  const out = outputDir(projectDir);
  const found: PlanCandidate[] = [];
  const groups = new Map<string, { category: CandidateCategory; goal: string; kind: string; items: CandidateItem[] }>();
  const add = (category: CandidateCategory, goal: string, kind: string, it: CandidateItem): void => {
    const key = `${category}|${goal}|${kind}`;
    const g = groups.get(key) ?? { category, goal, kind, items: [] };
    g.items.push(it);
    groups.set(key, g);
  };
  for (const r of files.rules) {
    const refs = isObj(r.metrics) ? num(r.metrics.ambiguous_out) : 0;
    if (refs > 0) add('ambiguous-reference', '', str(r.kind), itemOf(files, r, `${refs} reference${refs === 1 ? '' : 's'} match more than one rule.`));
  }
  for (const g of [...groups.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.goal.localeCompare(b.goal))) {
    const label = kindLabel(g.kind).toLowerCase();
    const n = g.items.length;
    const plural = n === 1 ? label : `${label}s`;
    const id = idOf(g.category, g.goal, g.kind);
    const ref = { kind: g.kind, kindLabel: kindLabel(g.kind), items: g.items };
    if (g.category === 'ambiguous-reference') {
      found.push({ id, category: g.category, ref, reason: `The graph links these ${plural} to more than one rule with the same name. Pega picks one by class and rule set at run time; the export does not say which.`, question: `Which rule does each ambiguous reference mean, for ${names(g.items)}?`, options: ['The rule in the same class and rule set as the caller, else the highest rule-set version', 'A person names the rule for each reference', 'Drop the reference'], recommended: 'The rule in the same class and rule set as the caller, else the highest rule-set version; a person confirms each choice and the plan records it.', bestPractice: 'A reference that matches several rules is never resolved silently: Pega resolves by class hierarchy then rule-set version, and the same order is a sound default to propose, but the person confirms it per reference.' });
      continue;
    }
  }

  // Decisions nobody translated or resolved in a generated flow.
  for (const f of arr(files.manifest?.flows)) {
    const rep = isObj(f.report) ? f.report : {};
    const needs = Array.isArray(rep.needs_translation) ? rep.needs_translation : [];
    const unresolved = arr(rep.unresolved);
    if (needs.length === 0 && unresolved.length === 0) continue;
    const rule = files.rules.find((r) => r.id === f.rule_id);
    const name = str(rule?.name) || str(f.rule_id);
    const conds = needs.map((x) => (isObj(x) ? `"${str(x.source)}" (${str(x.from)} to ${str(x.to)})` : str(x))).slice(0, 6);
    const left = 'Conditions or references left open in the generated model.';
    const expr = vocabOf(t).expression;
    found.push({
      id: idOf('decision', str(f.rule_id)), category: 'decision',
      ref: { kind: 'flow', kindLabel: kindLabel('flow'), items: [rule ? itemOf(files, rule, left) : { id: str(f.rule_id), name, className: '', reason: left }] },
      reason: `The generated model of the flow "${name}" holds ${needs.length} condition${needs.length === 1 ? '' : 's'} nobody translated${conds.length ? `: ${conds.join('; ')}` : ''}${unresolved.length ? ` and ${unresolved.length} unresolved reference${unresolved.length === 1 ? '' : 's'}` : ''}.`,
      question: `What do the open conditions of the flow "${name}" mean in ${t.label}?`,
      options: [`A person writes each condition as a ${expr}`, 'Move the branching into a DMN decision', 'Remove the branch'],
      recommended: `A person writes each condition as a ${expr} from the Pega rule it names, tests it with example data, and the gateway keeps a default flow.`,
      bestPractice: `Conditions on gateways are ${expr}s in ${t.label}; one that was not translated is decided by a person from the source rule, never guessed.`,
    });
  }

  // Service levels the export leaves open.
  const ops = isObj(files.graph.operational_facts) ? files.graph.operational_facts : null;
  const slaOpen: string[] = [];
  if (ops && num(ops.sla_rule_count) > 0 && ops.sla_stated_in_export === true && ops.sla_used_by_steps === false) slaOpen.push('The export holds service-level rules, but no step uses them directly; which deadlines apply is not known.');
  if (arr(ops?.case_service_levels).some((c) => !str((isObj(c.rule) ? c.rule : {}).goal))) slaOpen.push('The case-level service level states no goal or deadline in the export.');
  if (slaOpen.length > 0) {
    found.push({
      id: idOf('service-level'), category: 'service-level',
      ref: { kind: 'sla', kindLabel: kindLabel('sla'), items: files.rules.filter((r) => r.kind === 'sla').map((r) => itemOf(files, r, 'Service level rule.')) },
      reason: slaOpen.join(' '), question: 'Which service levels (goal, deadline, passed deadline) apply, and what are the times?',
      options: ['The person states the times for the case, each stage and each task', 'Use the case-level service level for the whole case only', 'No service levels in this migration'],
      recommended: 'The person states the times; the case-level one becomes a due date and a timer on the whole process with an escalation, a stage- or task-level one a timer on that part.',
      bestPractice: 'A deadline is a business decision: a time the export does not state is asked, never defaulted, and a rule that is referenced but not in the export is unknown, not none.',
    });
  }

  // Records and flows that could not be read, and conversion packages that ask for review.
  const coverage = readCached<Json>(path.join(out, O.coverage));
  const undecoded = Array.isArray(coverage?.undecoded) ? (coverage!.undecoded as unknown[]) : [];
  if (undecoded.length > 0) {
    found.push({
      id: idOf('unreadable', 'records'), category: 'unreadable',
      ref: { kind: 'record', kindLabel: 'Record', items: undecoded.slice(0, 20).map((u) => ({ id: str(isObj(u) ? u.instance_key : u), name: str(isObj(u) ? u.instance_key : u), className: '', reason: 'Could not be decoded.' })) },
      reason: `${undecoded.length} record${undecoded.length === 1 ? '' : 's'} in the export could not be decoded.`, question: 'Does the application need anything that is in the records that could not be read?',
      options: ['Check the listed records by hand and add what the application needs', 'Accept that they are out of scope'],
      recommended: 'Check the listed records by hand, add what the application needs as facts or documentation, and record the rest as out of scope.',
      bestPractice: 'What the tools could not read is checked by a person once, and the plan states what was left out and why.',
    });
  }
  for (const w of arr(files.graph.workflows)) {
    if (arr(w.nodes).length > 0 || w.is_system_flow) continue;
    const name = str(w.display_name) || str(w.flow_name);
    found.push({
      id: idOf('unreadable', 'flow', str(w.id)), category: 'unreadable',
      ref: { kind: 'flow', kindLabel: kindLabel('flow'), items: [{ id: `wf:${str(w.id)}`, name, className: str(w.class_name), reason: 'The steps could not be read from the export.' }] },
      reason: 'The steps of this flow could not be read from the export, so nothing is known about them.', question: `What are the steps of the flow "${name}"?`,
      options: ['The person describes the steps, or adds documentation or screen pictures', 'Leave the flow out of this migration'],
      recommended: 'The person describes the steps, or adds documentation or screen pictures; the plan marks the flow as an assumption until then.',
      bestPractice: 'An unread flow is unknown, not empty: nothing is invented for it.',
    });
  }
  const summary = readCached<Json>(path.join(out, O.conversions, O.conversionSummary));
  for (const [id, v] of Object.entries(isObj(summary?.kinds) ? (summary!.kinds as Json) : {})) {
    if (!isObj(v) || str(v.status) !== 'review') continue;
    const title = str(v.title) || id;
    found.push({
      id: idOf('review', id), category: 'review',
      ref: { kind: id, kindLabel: title, items: [{ id, name: title, className: '', reason: `${num(v.issues)} item(s) to review.` }] },
      reason: `The conversion package "${title}" finished with ${num(v.issues)} item(s) to review.`, question: `How are the ${num(v.issues)} reviewed items of "${title}" handled in ${t.label}?`,
      options: ['A person reviews each item before the result is used', 'Use the package result as it is'],
      recommended: 'A person reviews each item before the result is used, and each is recorded as a decision or a deviation.',
      bestPractice: 'A conversion that asks for review is reviewed; a green result shows which checks ran, not that the conversion is right.',
    });
  }
  return found;
}

export const planCandidatesPath = (projectDir: string): string => path.join(projectDir, 'pega-to-camunda', LAYOUT.docs, O.planCandidates);

/** The file the agent reads before it writes a word of the plan: the candidates and how to use them. Rewritten by Studio; what Studio checks is recomputed from the export, not read from here. */
export function writePlanCandidates(projectDir: string, t: PegaTarget): PlanCandidateFile {
  const file: PlanCandidateFile = {
    schema: 1,
    target: { engine: t.engine, version: t.version, label: t.label },
    instructions: 'Every candidate is an open point the person must decide. Put each one to the person as one question (its question, why, options, recommended and bestPractice), and name its id in the question\'s "check" field (or in a "covers" list when one question stands for several). The plan holds their decisions.',
    candidates: buildPlanCandidates(projectDir, t),
  };
  const target = planCandidatesPath(projectDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(file, null, 2) + '\n', 'utf-8');
  return file;
}

/** The candidates no question of the ledger names. A question names one in `check` or, for several, in a `covers` list. */
export function uncoveredCandidates<T extends { id: string }>(candidates: T[], questions: Json[]): T[] {
  const named = new Set<string>();
  for (const q of questions) {
    if (str(q.check)) named.add(str(q.check));
    if (Array.isArray(q.covers)) for (const c of q.covers) named.add(str(c));
  }
  return candidates.filter((c) => !named.has(c.id));
}
