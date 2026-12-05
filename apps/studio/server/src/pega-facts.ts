import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.js';
import { pegaOutputDir } from './pega-chat.js';
import { findPython } from './python.js';

/**
 * Service levels, deadlines, routing and timers that the Pega export may not state. A person can add what a document, a screenshot or they
 * themselves know; it is saved beside the graph by the repository's own tool (.claude/skills/orkest-core/scripts/pega_graph.py), always as "needs review", with
 * where it comes from and the exact words. Everything the person types is data: it reaches the tool as one argument each, never through a shell.
 */

/** What the person chooses, and how the tool names it: its kind and the name of the value. */
export const FACT_CHOICES = {
  deadline: { kind: 'sla', value: 'deadline', word: 'Deadline' },
  goal: { kind: 'sla', value: 'goal', word: 'Goal' },
  urgency: { kind: 'urgency', value: 'urgency', word: 'Urgency' },
  routing: { kind: 'routing', value: 'routing', word: 'Who it goes to' },
  timer: { kind: 'timer', value: 'timer', word: 'Timer or wait' },
  escalation: { kind: 'escalation', value: 'escalation', word: 'What happens when it is late' },
} as const;
export type FactChoice = keyof typeof FACT_CHOICES;
export const PROVENANCE_WORD = { document: 'A document', screenshot: 'A screenshot', person: 'You' } as const;
export type Provenance = keyof typeof PROVENANCE_WORD;

/** How much of each graph text is shown: a cut length per kind of text, and the most step rows listed. */
const CUT = { time: 60, name: 80, source: 120, quote: 200, urgency: 160, sentence: 500, rows: 500 } as const;
const LIMITS = { value: 200, source: 200, quote: 500, name: 200 } as const;

export interface FactInput { choice: FactChoice; provenance: Provenance; source: string; quote: string; value: string; workflow?: string; step?: string }

const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim() : '');

/** Checks what the page sent against the allowed choices and lengths. Throws a plain sentence naming the field that is wrong. */
export function validateFactInput(body: unknown): FactInput {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b.choice !== 'string' || !Object.hasOwn(FACT_CHOICES, b.choice)) throw new HttpError('Choose what kind of fact this is.', 400);
  if (typeof b.provenance !== 'string' || !Object.hasOwn(PROVENANCE_WORD, b.provenance)) throw new HttpError('Say where this comes from: a document, a screenshot or you.', 400);
  const text = (key: 'value' | 'source' | 'quote' | 'workflow' | 'step', label: string, limit: number, required: boolean): string => {
    const v = clean(b[key]);
    if (required && v.length < 1) throw new HttpError(`Fill in ${label}.`, 400);
    if (v.length > limit) throw new HttpError(`${label.charAt(0).toUpperCase()}${label.slice(1)} is too long: keep it under ${limit} characters.`, 400);
    return v;
  };
  const value = text('value', 'the value, for example "2 days"', LIMITS.value, true);
  const source = text('source', 'where it comes from (a file name, or a short note)', LIMITS.source, true);
  const quote = text('quote', 'the exact words or a short note', LIMITS.quote, true);
  if (source.length < 3 || quote.length < 3) throw new HttpError('Say where it comes from and give the exact words (at least a few letters each).', 400);
  const workflow = text('workflow', 'the flow', LIMITS.name, false);
  const step = text('step', 'the step', LIMITS.name, false);
  return { choice: b.choice as FactChoice, provenance: b.provenance as Provenance, source, quote, value, ...(workflow ? { workflow } : {}), ...(step ? { step } : {}) };
}

/**
 * The argument list for the tool, one entry per option and always in the `--name=value` form, so a quote or a value that starts with a dash
 * is still only text. No shell is ever involved, and the graph path is the project's own.
 */
export function factArguments(script: string, graph: string, input: FactInput): string[] {
  const c = FACT_CHOICES[input.choice];
  return [
    script, '--graph', graph, `--kind=${c.kind}`, `--provenance=${input.provenance}`, `--source=${input.source}`, `--quote=${input.quote}`, `--value=${c.value}=${input.value}`,
    ...(input.workflow ? [`--workflow=${input.workflow}`] : []), ...(input.step ? [`--step=${input.step}`] : []),
  ];
}

/**
 * The graph the facts belong to. Once a project is handed over to Camunda that is the copy in its BRD folder (the one Stage 1 reads and the migration report
 * checks, so the facts saved beside it are the facts they count); before that it is the one the Pega service built. Null when there is none.
 */
export function factsGraphPath(projectsDir: string, brdDir: string, slug: string): string | null {
  for (const candidate of [path.join(brdDir, 'pega-graph.json'), path.join(pegaOutputDir(projectsDir, slug), 'graph', 'graph_results.json')]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** The file the facts are kept in, beside the graph. It is the name the repository's tools (pega_graph.py, graph_common.py) look for. */
export const FACTS_NAME = 'pega-operational-facts.json';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export interface StoredFact { id: string; word: string; summary: string; /** The flow and step the fact is tied to, as the graph names them; empty when it is not tied to one. */ workflow: string; step: string; where: string; from: string; source: string; quote: string; needsReview: boolean; refused: boolean }

const KIND_WORD: Record<string, string> = { sla: 'Service level', urgency: 'Urgency', timer: 'Timer or wait', escalation: 'Escalation', routing: 'Routing' };
const VALUE_WORD: Record<string, string> = { goal: 'Goal', deadline: 'Deadline', passedDeadline: 'After the deadline', urgency: 'Urgency', timer: 'Timer', escalation: 'Escalation', routing: 'Goes to', note: 'Note' };

/** The saved facts, in plain words. A fact that does not pass the tool's own rules is listed as refused, never shown as a fact. */
export function readFacts(graph: string): StoredFact[] {
  const file = path.join(path.dirname(graph), FACTS_NAME);
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return [];
  }
  const items = isObject(data) && Array.isArray(data.facts) ? data.facts : [];
  return items.map((raw, i): StoredFact => {
    const f = isObject(raw) ? raw : {};
    const values = isObject(f.values) ? f.values : {};
    const summary = Object.entries(values).map(([k, v]) => `${VALUE_WORD[k] ?? k}: ${text(v)}`).join(' · ');
    const known = typeof f.kind === 'string' && Object.hasOwn(KIND_WORD, f.kind) && text(f.source) !== '' && text(f.quote) !== '' && summary !== '';
    const from = typeof f.provenance === 'string' && Object.hasOwn(PROVENANCE_WORD, f.provenance) ? PROVENANCE_WORD[f.provenance as Provenance] : 'Not stated';
    return {
      id: `F${i + 1}`, word: KIND_WORD[String(f.kind)] ?? 'Fact', summary, workflow: text(f.workflow), step: text(f.step), where: [text(f.workflow), text(f.step)].filter(Boolean).join(' › ') || 'Not tied to a step',
      from, source: text(f.source), quote: text(f.quote), needsReview: true, refused: !known,
    };
  });
}

/** Removes one saved fact by its id (F1, F2, ...). The graph is never changed. Throws when there is no such fact. */
export function removeFact(graph: string, id: string): void {
  const file = path.join(path.dirname(graph), FACTS_NAME);
  if (!/^F[1-9][0-9]{0,3}$/.test(id)) throw new HttpError('There is no such fact.', 404);
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (!isObject(parsed) || !Array.isArray(parsed.facts)) throw new Error('shape');
    data = parsed;
  } catch {
    throw new HttpError('There is no such fact.', 404);
  }
  const items = data.facts as unknown[];
  const index = Number(id.slice(1)) - 1;
  if (index >= items.length) throw new HttpError('There is no such fact.', 404);
  items.splice(index, 1);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmp, file);
}

export interface StepRow { workflow: string; step: string; id: string; says: string; known: boolean; /** True when the step sets no deadline of its own and the graph states a deadline for the whole case, which applies to it. */ follows: boolean }

const asNumber = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const short = (v: unknown, n: number): string => { const t = text(v) || asNumber(v); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
/** The units of an ISO 8601 duration, in the order the pattern below captures them. */
const DURATION_UNITS = ['week', 'day', 'hour', 'minute', 'second'] as const;
const ISO_DURATION =/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/** Writes an ISO 8601 duration as words (each non-zero unit, singular or plural). Anything that is not an ISO duration is returned exactly as it is. */
export function isoWords(value: unknown): string {
  const t = (text(value) || asNumber(value)).trim();
  const m = ISO_DURATION.exec(t);
  if (!m || !m.slice(1).some((g) => g !== undefined)) return t;
  const parts = m.slice(1).flatMap((g, i) => (g !== undefined && Number(g) > 0 ? [`${Number(g)} ${DURATION_UNITS[i]}${Number(g) === 1 ? '' : 's'}`] : []));
  return parts.length > 0 ? parts.join(' ') : t;
}

/** A time as the graph holds it: a text, or an object with an "iso" text. Empty when it states none. */
const interval = (v: unknown): string => (isObject(v) ? short(v.iso, CUT.time) : short(v, CUT.time));

interface Times { goal?: string; deadline?: string; late?: string }
const timesWords = (t: Times, withLate: boolean): string => ([['goal', t.goal], ['deadline', t.deadline], ...(withLate ? [['late after', t.late]] : [])] as [string, string | undefined][]).flatMap(([label, v]) => (v ? [`${label} ${isoWords(v)}`] : [])).join(', ');
const readTimes = (rule: Record<string, unknown> | null): Times => ({ goal: interval(rule?.goal), deadline: interval(rule?.deadline), late: interval(rule?.passedDeadline) });

/** The urgency the graph states, in the same words the migration report uses (where it starts, then what it becomes at each time). Null when the graph states none. */
function urgencyWords(urgency: unknown, after: unknown): string | null {
  const initial = isObject(urgency) ? urgency.initial : urgency;
  const has = (v: unknown) => v !== undefined && v !== null && v !== '' && v !== 0;
  const later: string[] = [];
  for (const [label, key] of [['goal', 'goal'], ['deadline', 'deadline'], ['late', 'passedDeadline']] as const) {
    let v = isObject(after) ? after[key] : undefined;
    if (!has(v) && isObject(urgency)) v = urgency[key];
    if (has(v)) later.push(label === 'late' ? `${String(v)} once late` : `${String(v)} at the ${label}`);
  }
  if (!has(initial) && later.length === 0) return null;
  const head = has(initial) ? `Urgency starts at ${String(initial)}` : 'Urgency';
  return short(later.length === 0 ? head : `${head}${has(initial) ? ', then ' : ' '}${later.join(' and ')}`, CUT.urgency);
}

/** Times a rule takes from a property: known only when a case runs, so neither a value nor none. */
function propertyWords(rule: Record<string, unknown> | null): string {
  const props = rule && isObject(rule.intervalProperties) ? rule.intervalProperties : {};
  const parts = [['goal', 'goal'], ['deadline', 'deadline'], ['late time', 'passedDeadline']].flatMap(([label, k]) => (text(props[k]) ? [`${label} comes from the property ${short(props[k], CUT.time)}`] : []));
  return parts.length > 0 ? `${parts.join('; ')} (known only when a case runs)` : '';
}

const candidatesOf = (level: Record<string, unknown>): string[] => [...new Set((Array.isArray(level.candidates) ? level.candidates : []).filter(isObject).map((c) => short(c.class || c.ruleset || c.id, CUT.name)).filter(Boolean))].sort();

/** Plain words for a level whose rule is not linked: the setting alone, an unknown rule, several rules of one name. */
function ruleStatusWords(level: Record<string, unknown>): string {
  const name = short(level.ruleName, CUT.name);
  if (level.ruleStatus === 'never') return 'its setting is Never: the export states no service level here';
  if (level.ruleStatus === 'ambiguous') return `it names the service level “${name}” and the export holds more than one rule of that name (${candidatesOf(level).join(', ')}); a person must confirm which applies`;
  if (level.ruleStatus === 'referenced_not_in_export') return `it names the service level “${name}”, which is referenced but not in the export, so its times are unknown, not none`;
  return 'the export states a service-level setting but not which rule it uses, so its times are unknown, not none';
}

export type LevelKind = 'case' | 'stage' | 'process' | 'step';
export interface LevelItem {
  kind: LevelKind; kindWord: string; name: string; /** The whole sentence for the page. */ plain: string; /** The stated times in words, one "label duration" per time; empty when no fixed time is stated. */ times: string;
  urgency: string | null; /** The rule's status in the graph: linked, ambiguous, referenced_not_in_export, not_named or never. */ status: string; candidates: string[]; needsReview: boolean;
  /** Set only on the whole-case level, when a fact the person gave about the whole case exists. */ confirmed: { source: string; quote: string; differs: string[] } | null;
}
export interface ServiceLevels { items: LevelItem[]; /** The graph's own sentence about which level applies; empty when it states none. */ precedence: string; /** True when the graph carries no service-level fields at all, so it has to be built again to read them. */ rebuild: boolean }

const KIND_WORDS: Record<LevelKind, string> = { case: 'Whole case', stage: 'Stage', process: 'Process', step: 'Assignment steps' };

/** The fact the person gave about the whole case (kind sla, provenance person, naming no flow or step), the same one the migration report counts as confirming it. */
function caseConfirmation(graph: string): { source: string; quote: string; values: Record<string, unknown> } | null {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(path.join(path.dirname(graph), FACTS_NAME), 'utf-8'));
    for (const f of isObject(data) && Array.isArray(data.facts) ? data.facts : []) {
      if (isObject(f) && f.kind === 'sla' && f.provenance === 'person' && !text(f.workflow) && !text(f.step) && text(f.source) !== '' && text(f.quote) !== '' && isObject(f.values) && Object.keys(f.values).length > 0) {
        return { source: short(f.source, CUT.source), quote: short(f.quote, CUT.quote), values: f.values };
      }
    }
  } catch { /* no facts file: nothing is confirmed */ }
  return null;
}

/** The deadline of the whole case, and of any stage, process and assignment step, in words, read only from the graph. Nothing is assumed, and no level is said to win over another. */
export function serviceLevels(graph: string): ServiceLevels {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(graph, 'utf-8'));
  } catch {
    return { items: [], precedence: '', rebuild: true };
  }
  const ops = isObject(data) && isObject(data.operational_facts) ? data.operational_facts : {};
  const hasCases = Array.isArray(ops.case_service_levels);
  const sl = isObject(ops.service_levels) ? ops.service_levels : null;
  const confirm = caseConfirmation(graph);
  const items: LevelItem[] = [];
  for (const c of hasCases ? (ops.case_service_levels as unknown[]) : []) {
    if (!isObject(c)) continue;
    const rule = isObject(c.rule) ? c.rule : null;
    const name = short(c.ruleName, CUT.name);
    const stages = (Array.isArray(c.stages) ? c.stages : []).filter(isObject);
    const never = stages.filter((s) => text(s.slaType).toLowerCase() === 'never');
    const where = stages.length === 0 || never.length === stages.length ? 'Set once on the case type, not on stages or steps.'
      : `Set on the case type. Some stages have a setting of their own: ${stages.filter((s) => !never.includes(s)).map((s) => short(s.name, CUT.name)).join(', ')}.`;
    const t = readTimes(rule);
    const times = timesWords(t, false);
    const urgency = rule ? urgencyWords(rule.urgency, rule.urgencyAfter) : null;
    const status = text(c.ruleStatus) || 'linked';
    let plain: string;
    if (!rule) {
      plain = status === 'never' ? `The case type’s own setting is Never: the export states no deadline for the whole case. ${where}`
        : status === 'ambiguous' || status === 'not_named' ? `The case has a service level, but ${ruleStatusWords(c)}. ${where}`
        : `A service level named “${name}” applies to the whole case, but its times are not in the export (referenced but not in the export: unknown, not none). ${where}`;
    } else {
      const extra = propertyWords(rule);
      const inner = [...(t.late ? [`late after ${isoWords(t.late)}`] : []), ...(urgency ? [urgency.charAt(0).toLowerCase() + urgency.slice(1)] : [])];
      plain = `Deadline for the whole case: ${times || (extra ? 'the export states no fixed times' : 'the export states no times')}${extra ? `; ${extra}` : ''}${inner.length > 0 ? ` (${inner.join('; ')})` : ''}. ${where}`;
    }
    let confirmed: LevelItem['confirmed'] = null;
    if (confirm) {
      const differs = (['goal', 'deadline', 'passedDeadline'] as const).filter((k) => {
        const given = text(confirm.values[k]);
        const stated = interval(rule?.[k]);
        return given !== '' && stated !== '' && isoWords(given) !== isoWords(stated);
      });
      confirmed = { source: confirm.source, quote: confirm.quote, differs: differs.map((k) => (k === 'passedDeadline' ? 'late after' : k)) };
    }
    items.push({ kind: 'case', kindWord: KIND_WORDS.case, name, plain: short(plain, CUT.sentence), times: status === 'never' ? '' : times, urgency, status, candidates: candidatesOf(c), needsReview: status !== 'never' && (confirmed ? confirmed.differs.length > 0 : true), confirmed });
  }
  for (const lv of sl && Array.isArray(sl.levels) ? sl.levels : []) {
    if (!isObject(lv) || lv.level === 'case') continue; // the whole case is read from case_service_levels, in full
    if (lv.level === 'assignment') {
      const counts = isObject(lv.counts) ? lv.counts : {};
      const parts = ([['configured', 'state a service level'], ['not_set_on_step', 'are set to Never'], ['not_in_export', 'have none in the export'], ['not_parsed', 'could not be read']] as const)
        .flatMap(([k, w]) => (Number(counts[k]) > 0 ? [`${Number(counts[k])} ${w}`] : []));
      items.push({ kind: 'step', kindWord: KIND_WORDS.step, name: '', plain: `Assignment steps: ${parts.join(', ') || 'none read'}.`, times: '', urgency: null, status: 'counts', candidates: [], needsReview: false, confirmed: null });
      continue;
    }
    if (lv.level !== 'stage' && lv.level !== 'process') continue;
    const kind: LevelKind = lv.level;
    const label = short(lv.name, CUT.name);
    const rule = isObject(lv.rule) ? lv.rule : null;
    const status = text(lv.ruleStatus) || (rule ? 'linked' : 'not_named');
    let plain: string;
    let times = '';
    if (rule) {
      times = timesWords(readTimes(rule), true);
      const extra = propertyWords(rule);
      plain = `${KIND_WORDS[kind]} “${label}”: ${times || (extra ? 'the export states no fixed times' : 'the export states no times')}${extra ? `; ${extra}` : ''} (service level “${short(rule.name, CUT.name)}”).`;
    } else {
      plain = `${KIND_WORDS[kind]} “${label}”: ${ruleStatusWords(lv)}.`;
    }
    items.push({ kind, kindWord: KIND_WORDS[kind], name: label, plain: short(plain, CUT.sentence), times, urgency: rule ? urgencyWords(rule.urgency, rule.urgencyAfter) : null, status, candidates: candidatesOf(lv), needsReview: lv.needsReview !== false && status !== 'never', confirmed: null });
  }
  return { items, precedence: sl ? text(sl.precedence) : '', rebuild: !hasCases && sl === null };
}

/** What the export states about each step's deadline, in words. A step it says nothing about is said to have nothing stated, never given a value.
 * A step that sets no deadline of its own while the graph states one for the whole case follows that one, and says so. */
export function stepRows(graph: string): StepRow[] {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(graph, 'utf-8'));
  } catch {
    return [];
  }
  const levels = serviceLevels(graph).items;
  const caseLevel = levels.find((l) => l.kind === 'case' && l.status !== 'never');
  const stageLevel = levels.some((l) => (l.kind === 'stage' || l.kind === 'process') && l.status !== 'never');
  const caseTimes = caseLevel?.times ? ` (${caseLevel.times})` : '';
  const rows: StepRow[] = [];
  for (const w of isObject(data) && Array.isArray(data.workflows) ? data.workflows : []) {
    if (!isObject(w) || !Array.isArray(w.nodes)) continue;
    const wf = text(w.display_name) || text(w.flow_name) || text(w.id);
    for (const n of w.nodes) {
      if (!isObject(n) || rows.length >= CUT.rows) continue;
      const sla = isObject(n.sla) ? n.sla : null;
      if (!sla && n.type !== 'assignment') continue;
      const status = sla ? text(sla.status) : '';
      const stated = ['goal', 'deadline', 'passedDeadline', 'urgency'].flatMap((k) => (text(sla?.[k]) !== '' || typeof sla?.[k] === 'number' ? [`${VALUE_WORD[k]}: ${String(sla?.[k])}`] : []));
      const noOwn = stated.length === 0 && (status === 'not_set_on_step' || status === 'none_configured');
      const follows = noOwn && caseLevel !== undefined;
      const says = stated.length > 0 ? stated.join(' · ')
        : follows ? `No separate deadline on this step: it follows the case deadline${caseTimes}.`
        : noOwn && stageLevel && status === 'not_set_on_step' ? 'No separate deadline on this step. A stage or process service level exists (see above); the export does not say which steps it covers.'
        : status === 'none_configured' ? 'The Pega export says this step has no deadline.'
        : status === 'not_parsed' ? 'The Pega export could not be read for a deadline on this step.'
        : status === 'not_in_export' || sla ? 'The Pega export does not state a deadline for this step.'
        : 'This graph carries no deadline information for this step. Build the graph again to read it.';
      rows.push({ workflow: wf, step: text(n.display_name) || text(n.name) || text(n.id), id: text(n.id), says, known: stated.length > 0 || follows, follows });
    }
  }
  return rows;
}

/** Everything the panel shows: the steps, the facts a person added and the service levels of the whole case, stages and processes. */
export function factsResponse(graph: string): { steps: StepRow[]; facts: StoredFact[]; levels: ServiceLevels } {
  return { steps: stepRows(graph), facts: readFacts(graph), levels: serviceLevels(graph) };
}

/** Runs the tool with one argument per entry and no shell. Rejects with a plain sentence that never repeats what the tool printed. */
export function saveFact(repoRoot: string, graph: string, input: FactInput): Promise<void> {
  const python = findPython(repoRoot).found;
  if (!python) return Promise.reject(new HttpError('Studio cannot save this: Python is not installed on this computer.', 500));
  const script = path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'pega_graph.py');
  return new Promise((resolve, reject) => {
    execFile(python.file, [...python.args, '-I', ...factArguments(script, graph, input)], { timeout: 20_000, windowsHide: true, cwd: repoRoot, maxBuffer: 1 << 20 }, (error) => {
      if (error) reject(new HttpError('That fact was not accepted. Check each field and try again.', 422));
      else resolve();
    });
  });
}
