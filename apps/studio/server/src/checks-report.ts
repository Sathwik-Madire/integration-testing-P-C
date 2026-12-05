import fs from 'node:fs';
import path from 'node:path';
import type { CheckGroup, CheckOutcome, CheckPhase, CheckProblem, CheckRow, ChecksReport, ChecksSeverity } from '../../shared/types.js';
import { attributes } from './bpmn-parse.js';
import { checkNamesFor, type CheckName } from './check-names.js';
import { codeReportName, testsReportName } from './stages.js';
import { LAYOUT } from './config.js';

// Studio never runs the checks. This module only reads what the build's `graph_check` left in the project folder (the code
// phase's report, and the tests phase's once it exists) and puts it in plain words.

const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_PROBLEMS = 2000;
const MAX_DIAGRAM_BYTES = 2 * 1024 * 1024;
const MAX_DIAGRAMS = 30;
const MAX_VISITED = 2000;
const TITLE_CHARS = 90;

export const NOT_NAMED = 'Check';
// Camunda 8 keeps its models in resources/; Camunda 7 in its backend's classpath (see modelFolderFor in engines.ts).
const RESOURCE_FOLDERS = [LAYOUT.resources, LAYOUT.c7ModelRoot];

interface RuleName { name: string; severity: string }
export type RuleNames = Map<string, RuleName>;

const ruleCache = new Map<string, RuleNames>();

/** The governance rules' ids, plain names and priorities, from the lint plugin's one table. Empty when the table cannot be read. */
export function loadRuleNames(repoRoot: string): RuleNames {
  const file = path.join(repoRoot, '.claude', 'skills', 'camunda-bpmn', 'scripts', 'lint', 'bpmnlint-plugin-orkest', 'rules.json');
  const cached = ruleCache.get(file);
  if (cached) return cached;
  const rules: RuleNames = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    for (const rule of Array.isArray(parsed?.rules) ? parsed.rules : []) {
      if (typeof rule?.id === 'string' && typeof rule?.name === 'string') rules.set(rule.id, { name: rule.name, severity: String(rule.severity ?? '') });
    }
  } catch {
    // The plain names fall back to the words of each message.
  }
  ruleCache.set(file, rules);
  return rules;
}

interface Issue { check: string; checkName: string | null; phase: CheckPhase; level: string; message: string; detail: string }
interface Loaded { issues: Issue[]; seen: { id: string; phase: CheckPhase; name: string | null }[]; at: number; truncated: boolean; tooLarge: boolean }

const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const upperFirst = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const sentence = (value: string) => upperFirst(value.trim().toLowerCase());

function load(file: string, phase: CheckPhase): Loaded | null {
  let raw: string;
  let at: number;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    at = stat.mtimeMs;
    if (stat.size > MAX_REPORT_BYTES) return { issues: [], seen: [], at, truncated: false, tooLarge: true };
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  const loaded: Loaded = { issues: [], seen: [], at, truncated: false, tooLarge: false };
  const add = (issue: Omit<Issue, 'phase'>) => {
    if (loaded.issues.length >= MAX_PROBLEMS) loaded.truncated = true;
    else loaded.issues.push({ ...issue, phase });
  };
  for (const line of raw.split('\n')) {
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      record = parsed as Record<string, unknown>;
    } catch {
      continue; // A line that is not a record is skipped.
    }
    const id = text(record.check);
    if (id === '') continue;
    if (typeof record.level === 'string' && typeof record.message === 'string') {
      loaded.seen.push({ id, phase, name: null });
      add({ check: id, checkName: null, level: record.level, message: record.message, detail: text(record.detail) });
    } else if (typeof record.name === 'string') {
      loaded.seen.push({ id, phase, name: sentence(record.name) });
      const issues = Array.isArray(record.issues) ? (record.issues as Record<string, unknown>[]) : [];
      for (const issue of issues) {
        if (typeof issue?.message === 'string') add({ check: id, checkName: sentence(record.name), level: text(issue.level) || 'ERROR', message: issue.message, detail: text(issue.detail) });
      }
      // A check that failed without naming a problem still counts, through its own detail.
      if (issues.length === 0 && record.status === 'ERROR') add({ check: id, checkName: sentence(record.name), level: 'ERROR', message: text(record.detail) || sentence(record.name), detail: '' });
    }
  }
  return loaded;
}

interface Named { name: string; kind: string }

/** The names of the diagram's elements by id, from the project's own models. Read-only, size-capped, links skipped. */
function elementNames(projectDir: string): Map<string, Named> {
  const names = new Map<string, Named>();
  let files = 0;
  let visited = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++visited > MAX_VISITED || files >= MAX_DIAGRAMS) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.bpmn')) {
        try {
          if (fs.lstatSync(full).size > MAX_DIAGRAM_BYTES) continue;
          files += 1;
          const xml = fs.readFileSync(full, 'utf-8').replace(/<!--[\s\S]*?-->/g, '');
          for (const tag of xml.matchAll(/<(?:[\w.-]+:)?([\w.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*\/?>/g)) {
            const attrs = attributes(tag[2]);
            if (attrs.id && attrs.name && !names.has(attrs.id)) names.set(attrs.id, { name: attrs.name, kind: tag[1] });
          }
        } catch {
          // A diagram that cannot be read gives no names.
        }
      }
    }
  };
  for (const folder of RESOURCE_FOLDERS) walk(path.join(projectDir, ...folder.split('/')));
  return names;
}

const GOVERNANCE = /^(GOV-\d{2,3})\s*(.*)$/s;
/** What follows a rule id: its name, its priority in brackets, the file in square brackets, then "element: what is wrong". */
const GOVERNANCE_BODY = /^([^([]*)\s*(?:\((Critical|High|Medium|Low)\))?\s*(?:\[([^\]]*)\])?\s*(?:([^\s:]+):\s+)?(.*)$/s;
const COULD_NOT_RUN = /could not run|cannot validate|not installed|\bnot available \(/i;
const SEVERITY_RANK: Record<ChecksSeverity, number> = { serious: 0, fix: 1, look: 2 };

const fromPriority = (priority: string): ChecksSeverity | null =>
  priority === 'Critical' || priority === 'High' ? 'serious' : priority === 'Medium' ? 'fix' : priority === 'Low' ? 'look' : null;
const fromLevel = (level: string): ChecksSeverity => (level.toUpperCase().startsWith('WARN') ? 'look' : 'fix');

interface Parsed { problem: CheckProblem; ruleId: string; ruleName: string; unrunnable: boolean }

/** What kind of thing an element is, in the words a person uses for it. */
function kindWord(kind: string): string {
  if (kind === 'process') return 'process';
  if (kind === 'subProcess' || kind === 'transaction' || kind === 'adHocSubProcess') return 'group of steps';
  if (/Gateway$/.test(kind)) return 'decision point';
  if (/Event$/.test(kind)) return 'event';
  return 'step';
}

function whereOf(file: string, element: Named | undefined): string {
  if (element) return `The ${kindWord(element.kind)} "${element.name}"`;
  if (file.endsWith('.bpmn')) return 'In the process diagram';
  if (file.endsWith('.dmn')) return 'In a decision table';
  return '';
}

function parse(issue: Issue, rules: RuleNames, names: Map<string, Named>, question: boolean): Parsed {
  const base = { check: issue.check, level: issue.level, message: issue.message, detail: issue.detail };
  const gov = GOVERNANCE.exec(issue.message);
  if (gov) {
    const body = GOVERNANCE_BODY.exec(gov[2])!;
    const rule = rules.get(gov[1]);
    const ruleName = (body[1] ?? '').trim() || rule?.name || gov[1];
    const element = body[4] ?? '';
    const file = body[3] ?? '';
    const severity = fromPriority(body[2] ?? '') ?? fromPriority(rule?.severity ?? '') ?? fromLevel(issue.level);
    return {
      ruleId: gov[1], ruleName, unrunnable: false,
      problem: { severity, title: ruleName, where: whereOf(file, names.get(element)), whatIsWrong: upperFirst(body[5].trim()), howToFix: issue.detail.trim(), details: { ...base, rule: gov[1], file, element } },
    };
  }
  // Another check: the message is the title, with the name of a step in place of its id when the diagram has one.
  let element = '';
  const message = issue.message.replace(/[A-Za-z_][\w.-]{2,}/g, (word) => {
    const named = names.get(word);
    if (named === undefined) return word;
    if (element === '') element = word;
    return `"${named.name}"`;
  });
  const file = /[\w.-]+\.(?:bpmn|dmn|form)\b/.exec(issue.message)?.[0] ?? '';
  // An open question carries the question itself as its detail: that says what is wrong, and there is nothing to fix in the check.
  const wrong = question && issue.detail.trim() !== '' ? `${message}. ${issue.detail.trim()}` : message;
  const title = message.length <= TITLE_CHARS ? message : `${message.slice(0, TITLE_CHARS).replace(/\s+\S*$/, '')}…`;
  return {
    ruleId: '', ruleName: '', unrunnable: COULD_NOT_RUN.test(issue.message),
    problem: { severity: fromLevel(issue.level), title: upperFirst(title), where: whereOf(file, element ? names.get(element) : undefined), whatIsWrong: upperFirst(wrong), howToFix: question ? '' : issue.detail.trim(), details: { ...base, rule: '', file, element } },
  };
}

const idOrder = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** The project's automatic checks in plain words; a project with no report reads as "not run yet". */
export function readChecksReport(projectDir: string, slug: string, engine: string | null, rules: RuleNames): ChecksReport {
  const code = load(path.join(projectDir, codeReportName(slug)), 'code');
  const tests = load(path.join(projectDir, testsReportName(slug)), 'tests');
  const reports = [code, tests].filter((r): r is Loaded => r !== null);
  const notChecked: ChecksReport['notChecked'] = [];
  for (const [label, report] of [['The checks of the code', code], ['The checks of the tests', tests]] as const) {
    if (report?.tooLarge) notChecked.push({ what: label, why: 'The report is too large to read here.', technical: '' });
  }
  const readable = reports.filter((r) => !r.tooLarge);
  if (readable.length === 0) {
    return { state: 'not-run', checkedAt: null, phases: [], checks: [], groups: [], problemCount: 0, seriousCount: 0, notChecked, truncated: false };
  }
  const phases: CheckPhase[] = [...(code && !code.tooLarge ? (['code'] as const) : []), ...(tests && !tests.tooLarge ? (['tests'] as const) : [])];
  const names = elementNames(projectDir);
  const known = checkNamesFor(engine);
  const nameOf = (id: string, phase: CheckPhase, recorded: string | null): string =>
    known.find((k) => k.id === id && (k.phase ?? 'code') === phase)?.name ?? recorded ?? `${NOT_NAMED} ${id}`;

  const issues = readable.flatMap((r) => r.issues);
  const parsed = issues.map((issue) => ({ issue, ...parse(issue, rules, names, known.some((k) => k.id === issue.check && k.question === true)) }));
  const problems = parsed.filter((p) => !p.unrunnable);

  // The rows: what the engine checks, in its order, then any check the report names that the table does not know.
  const recorded = new Map<string, string | null>();
  for (const r of readable) for (const s of r.seen) recorded.set(`${s.phase}:${s.id}`, s.name ?? recorded.get(`${s.phase}:${s.id}`) ?? null);
  for (const p of parsed) if (!recorded.has(`${p.issue.phase}:${p.issue.check}`)) recorded.set(`${p.issue.phase}:${p.issue.check}`, p.issue.checkName);
  const rowKeys: { id: string; phase: CheckPhase }[] = [];
  const addRow = (id: string, phase: CheckPhase) => {
    if (!rowKeys.some((k) => k.id === id && k.phase === phase)) rowKeys.push({ id, phase });
  };
  for (const k of known as CheckName[]) {
    const phase = k.phase ?? 'code';
    if (phases.includes(phase) && (!k.optional || recorded.has(`${phase}:${k.id}`))) addRow(k.id, phase);
  }
  const extra = [...recorded.keys()].map((key) => ({ phase: key.split(':')[0] as CheckPhase, id: key.slice(key.indexOf(':') + 1) })).sort((a, b) => idOrder(a.id, b.id));
  for (const k of extra) addRow(k.id, k.phase);

  const checks: CheckRow[] = rowKeys.map(({ id, phase }) => {
    const mine = parsed.filter((p) => p.issue.check === id && p.issue.phase === phase);
    const found = mine.filter((p) => !p.unrunnable);
    const failing = found.filter((p) => p.problem.severity === 'serious' || !p.issue.level.toUpperCase().startsWith('WARN'));
    const outcome: CheckOutcome = failing.length > 0 ? 'problems' : found.length === 0 && mine.length > 0 ? 'could-not-run' : 'passed';
    return {
      id, phase, name: nameOf(id, phase, recorded.get(`${phase}:${id}`) ?? null), outcome, problems: found.length,
      serious: found.filter((p) => p.problem.severity === 'serious').length, notes: found.length - failing.length,
    };
  });
  const rowName = (id: string, phase: CheckPhase) => checks.find((c) => c.id === id && c.phase === phase)!.name;

  const groups = new Map<string, CheckGroup>();
  for (const p of problems) {
    const checkName = rowName(p.issue.check, p.issue.phase);
    const key = p.ruleId !== '' ? `${p.issue.check}:${p.ruleId}` : `${p.issue.phase}:${p.issue.check}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, checkId: p.issue.check, title: p.ruleId !== '' ? p.ruleName : checkName, checkName, serious: 0, problems: [] };
      groups.set(key, group);
    }
    group.problems.push(p.problem);
    if (p.problem.severity === 'serious') group.serious += 1;
  }
  const worst = (g: CheckGroup) => Math.min(...g.problems.map((p) => SEVERITY_RANK[p.severity]));
  const order = [...groups.values()];
  for (const g of order) g.problems = g.problems.map((p, i) => ({ p, i })).sort((a, b) => SEVERITY_RANK[a.p.severity] - SEVERITY_RANK[b.p.severity] || a.i - b.i).map(({ p }) => p);
  const ranked = order.map((g, i) => ({ g, i })).sort((a, b) => b.g.serious - a.g.serious || worst(a.g) - worst(b.g) || b.g.problems.length - a.g.problems.length || a.i - b.i).map(({ g }) => g);

  for (const p of parsed.filter((x) => x.unrunnable)) {
    notChecked.push({ what: rowName(p.issue.check, p.issue.phase), why: 'A program this check needs could not be run on this computer, so it could not be checked.', technical: p.issue.message });
  }
  return {
    state: checks.some((c) => c.outcome !== 'passed') ? 'problems' : 'passed',
    checkedAt: new Date(Math.max(...readable.map((r) => r.at))).toISOString(),
    phases, checks, groups: ranked,
    problemCount: problems.length,
    seriousCount: problems.filter((p) => p.problem.severity === 'serious').length,
    notChecked,
    truncated: readable.some((r) => r.truncated),
  };
}
