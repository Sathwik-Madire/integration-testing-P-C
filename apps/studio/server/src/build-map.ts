import fs from 'node:fs';
import path from 'node:path';
import type { BuildMap, BuildMapElement, BuildMapImplementation, CodeNode, TestScenario } from '../../shared/types.js';
import { listCodeTree } from './code.js';
import { type BpmnElement, parseBpmn } from './bpmn-parse.js';
import { titleCase } from './engines.js';
import { buildTestsReport } from './tests-report.js';
import { LAYOUT } from './config.js';

// Studio never runs a project's commands. The map is read from files the pipeline already wrote: the process diagram,
// the design bindings, the build plan's process-to-code table, the test results and the code tree.

const MAX_ELEMENTS = 500;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const CODE_EXT = /\.(java|kt|ts)$/;

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const rows = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) : [];
const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const lastSegment = (name: string) => name.split('.').pop() ?? name;

interface TableRow {
  names: string;
  type: string;
  worker: string;
  reads: string[];
  writes: string[];
  errors: string[];
}

const NONE = /^(none|n\/a|-|—|–|)$/i;

/** Splits on a separator that is not inside brackets, so "state (A, B), other" is two items. */
function splitOutside(value: string, separators: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && separators.includes(ch)) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p !== '');
}

const variables = (cell: string) => (NONE.test(cell.trim()) ? [] : splitOutside(cell, ',;').map((v) => v.replace(/\s*\([^)]*\)/g, '').trim()).filter((v) => v !== ''));
const errorsOf = (cell: string) => (NONE.test(cell.trim()) ? [] : splitOutside(cell, ';'));

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').replace(/`/g, '').trim());
}

/** The "Process-to-code mapping" table of the build plan, by header names rather than positions. */
function parseTable(markdown: string): { rows: TableRow[]; malformed: string[] } {
  const lines = markdown.split(/\r?\n/);
  const found: TableRow[] = [];
  const malformed: string[] = [];
  const heading = lines.findIndex((l) => /^#+\s.*process-to-code/i.test(l));
  let i = heading < 0 ? 0 : heading + 1;
  for (; i < lines.length; i += 1) {
    if (heading >= 0 && i > heading && /^#+\s/.test(lines[i])) return { rows: found, malformed };
    if (!lines[i].trim().startsWith('|')) continue;
    const header = cells(lines[i]).map((h) => h.toLowerCase());
    const column = (pattern: RegExp) => header.findIndex((h) => pattern.test(h));
    const element = column(/process element|^element$|^step$/);
    const worker = column(/worker|class/);
    if (element < 0 || worker < 0) {
      // Another table: skip it whole.
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) i += 1;
      continue;
    }
    const [type, reads, writes, errors] = [/task type|^type$/, /^reads?$/, /^writes?$/, /error/].map(column);
    for (i += 1; i < lines.length && lines[i].trim().startsWith('|'); i += 1) {
      if (/^[\s|:-]+$/.test(lines[i])) continue;
      const row = cells(lines[i]);
      const at = (index: number) => (index >= 0 ? row[index] ?? '' : '');
      if (row.length < 3 || at(element) === '') {
        malformed.push(lines[i].trim());
        continue;
      }
      found.push({ names: at(element), type: at(type), worker: at(worker), reads: variables(at(reads)), writes: variables(at(writes)), errors: errorsOf(at(errors)) });
    }
    return { rows: found, malformed };
  }
  return { rows: found, malformed };
}

const classOf = (cell: string): string | undefined => {
  if (NONE.test(cell.trim())) return undefined;
  const token = /[A-Za-z_$][\w.$]*/.exec(cell)?.[0];
  return token === undefined ? undefined : lastSegment(token);
};

function latestPlan(dir: string): string | null {
  let best: { version: number; file: string } | null = null;
  try {
    for (const name of fs.readdirSync(path.join(dir, LAYOUT.docs))) {
      const version = /-(?:backend|code)-plan-v(\d+)\.md$/.exec(name)?.[1];
      if (version !== undefined && (best === null || Number(version) > best.version)) best = { version: Number(version), file: name };
    }
  } catch {
    return null;
  }
  if (best === null) return null;
  const file = path.join(dir, LAYOUT.docs, best.file);
  try {
    return fs.statSync(file).size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf-8') : null;
  } catch {
    return null;
  }
}

function flatten(node: CodeNode, into: string[] = []): string[] {
  if (node.type === 'file') into.push(node.path);
  for (const child of node.children ?? []) flatten(child, into);
  return into;
}

interface Parts {
  className?: string;
  packagePath?: string;
  workerType?: string;
  templateId?: string;
  templateVersion?: string;
  decision?: string;
  decisionFile?: string;
  reasons: string[];
  reads: string[];
  writes: string[];
  errors: string[];
}

const blank = (): Parts => ({ reasons: [], reads: [], writes: [], errors: [] });
const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

/** "io.camunda.connectors.email.v1" becomes "Email connector". */
function connectorName(templateId: string): string {
  const parts = templateId.split('.').filter((p) => !/^v\d+$/.test(p));
  return `${titleCase((parts[parts.length - 1] ?? templateId).replace(/[-_]+/g, ' '))} connector`;
}

export function readBuildMap(projectDir: string, slug: string, diagramPath: string | null): BuildMap {
  if (diagramPath === null) {
    return { diagramPath: null, elements: [], notes: ['This project has no process diagram, so there is nothing to map the build onto.'], scenarios: [] };
  }
  const notes: string[] = [];
  let xml = '';
  try {
    const file = path.join(projectDir, ...diagramPath.split('/'));
    if (fs.statSync(file).size > MAX_FILE_BYTES) throw new Error('large');
    xml = fs.readFileSync(file, 'utf-8');
  } catch {
    return { diagramPath, elements: [], notes: ['The process diagram could not be read.'], scenarios: [] };
  }
  const diagram = parseBpmn(xml);
  const byId = new Map(diagram.map((e) => [e.id, e]));

  const bindings = readJson(path.join(projectDir, LAYOUT.requirements, `${slug}-design-bindings.json`));
  if (bindings === null) notes.push('No design bindings were found, so no step is linked to its code yet.');
  const planText = latestPlan(projectDir);
  const table = planText === null ? null : parseTable(planText);
  if (table === null || (table.rows.length === 0 && table.malformed.length === 0)) {
    notes.push('The build plan has no process-to-code table, so what each step reads, writes and can raise is not shown.');
  }

  const tree = listCodeTree(projectDir, slug);
  const files = flatten(tree);
  const classFile = (className: string, packagePath?: string): string | undefined => {
    const candidates = files.filter((f) => CODE_EXT.test(f) && path.posix.basename(f).replace(/\.[^.]+$/, '') === className);
    const score = (f: string) => (packagePath !== undefined && f.includes(`${packagePath}/`) ? 0 : 4) + (/(^|\/)(test|tests|__tests__)\//.test(f) ? 2 : 0);
    return candidates.sort((a, b) => score(a) - score(b) || a.length - b.length || a.localeCompare(b))[0];
  };
  const modelFile = (declared: string | undefined, decisionId: string | undefined): string | undefined => {
    const wanted = declared?.replace(/\\/g, '/');
    const byPath = wanted === undefined ? undefined : files.find((f) => f === wanted || wanted.endsWith(`/${f}`));
    if (byPath !== undefined) return byPath;
    return decisionId === undefined ? undefined : files.find((f) => /\.dmn$/.test(f) && path.posix.basename(f, '.dmn') === decisionId);
  };

  // Everything known about a step, from the bindings first, then the table, then the diagram itself.
  const parts = new Map<string, Parts>();
  const partsFor = (id: string) => {
    let p = parts.get(id);
    if (p === undefined) parts.set(id, (p = blank()));
    return p;
  };
  const bindingOrder: string[] = [];
  const touch = (id: string) => {
    if (!bindingOrder.includes(id)) bindingOrder.push(id);
    return partsFor(id);
  };
  const setClass = (p: Parts, qualified: string | undefined) => {
    if (qualified === undefined || p.className !== undefined) return;
    p.className = lastSegment(qualified);
    p.packagePath = qualified.includes('.') ? qualified.split('.').slice(0, -1).join('/') : undefined;
  };
  const reason = (p: Parts, text: unknown) => {
    const value = str(text);
    if (value !== undefined && !p.reasons.includes(value)) p.reasons.push(value);
  };
  for (const b of rows(bindings?.workerBindings)) {
    const id = str(b.bpmnElementId);
    if (id === undefined) continue;
    const p = touch(id);
    setClass(p, str(b.owningClass));
    p.workerType ??= str(b.workerType);
    reason(p, b.decisionReason);
  }
  for (const b of rows(bindings?.connectorBindings)) {
    const id = str(b.bpmnElementId);
    const templateId = str(b.templateId);
    if (id === undefined || templateId === undefined) continue;
    const p = touch(id);
    p.templateId = templateId;
    if (b.templateVersion !== undefined && b.templateVersion !== null) p.templateVersion = String(b.templateVersion);
    reason(p, b.decisionReason);
  }
  for (const b of rows(bindings?.decisionBindings)) {
    const id = str(b.bpmnElementId);
    const declared = str(b.dmnFile);
    const name = declared === undefined ? undefined : path.posix.basename(declared.replace(/\\/g, '/')).replace(/\.[^.]+$/, '');
    if (id === undefined || name === undefined) continue;
    const p = touch(id);
    p.decision = name;
    p.decisionFile = declared;
  }

  // The table: a row names one or several steps, joined by " / ", and the class that carries them out.
  const names = new Map<string, string[]>();
  for (const e of diagram) if (e.isTask && e.name !== '') names.set(e.name.toLowerCase(), [...(names.get(e.name.toLowerCase()) ?? []), e.id]);
  for (const row of table?.rows ?? []) {
    const className = classOf(row.worker);
    const wholeName = names.get(row.names.toLowerCase());
    const ids = new Set<string>(wholeName ?? row.names.split(' / ').flatMap((n) => names.get(n.trim().toLowerCase()) ?? []));
    if (className !== undefined) for (const [id, p] of parts) if (p.className === className) ids.add(id);
    if (ids.size === 0) {
      notes.push(`The build plan lists "${row.names}"${className === undefined ? '' : ` (${className})`}, which is not a task in the diagram.`);
      continue;
    }
    for (const id of ids) {
      const p = partsFor(id);
      setClass(p, className);
      if (!NONE.test(row.type.trim())) p.workerType ??= row.type;
      p.reads = union(p.reads, row.reads);
      p.writes = union(p.writes, row.writes);
      p.errors = union(p.errors, row.errors);
    }
  }
  for (const line of table?.malformed ?? []) notes.push(`A row of the build plan's process-to-code table could not be read: "${line.slice(0, 80)}".`);

  // Scenarios and what they cover.
  const covers = new Map<string, string[]>();
  const order: string[] = [];
  for (const s of rows(bindings?.testScenarios)) {
    const id = str(s.scenarioId);
    if (id === undefined || !Array.isArray(s.coveredBpmnElementIds)) continue;
    order.push(id);
    for (const element of s.coveredBpmnElementIds) if (typeof element === 'string') covers.set(element, [...(covers.get(element) ?? []), id]);
  }
  const report = covers.size === 0 ? null : buildTestsReport(projectDir, slug, false);
  const scenarioById = new Map<string, TestScenario>((report?.scenarios ?? []).map((s) => [s.id, s]));
  const testsOf = (id: string): BuildMapElement['tests'] => {
    const ids = covers.get(id) ?? [];
    const statuses = ids.map((s) => scenarioById.get(s)?.status ?? 'not-run');
    const status = ids.length === 0 ? 'none' : statuses.includes('failed') ? 'failed' : statuses.every((s) => s === 'passed') ? 'passed' : 'not-run';
    return { scenarioIds: ids, status };
  };

  const build = (id: string, source: BpmnElement | undefined, p: Parts): BuildMapElement | null => {
    const type = source?.type;
    const templateId = p.templateId ?? source?.templateId;
    const decision = p.decision ?? (type === 'businessRuleTask' ? source?.decisionId : undefined);
    const workerType = p.workerType ?? (source?.jobType !== undefined && templateId === undefined && type !== 'businessRuleTask' ? source.jobType : undefined);
    const kind: BuildMapElement['kind'] =
      type === 'userTask' ? 'user' : decision !== undefined || type === 'businessRuleTask' ? 'decision'
        : templateId !== undefined ? 'connector' : p.className !== undefined || workerType !== undefined ? 'worker' : 'other';
    let implementation: BuildMapImplementation | undefined;
    if (kind === 'decision' && decision !== undefined) {
      implementation = { label: decision, decision, file: modelFile(p.decisionFile, source?.decisionId ?? decision) };
    } else if (kind === 'user') {
      implementation = { label: 'Person task' };
    } else if (kind === 'connector' || kind === 'worker') {
      const label = p.className !== undefined && templateId !== undefined ? `Connector + worker: ${p.className}`
        : templateId !== undefined ? connectorName(templateId) : (p.className ?? workerType)!;
      implementation = { label, className: p.className, workerType, templateId, templateVersion: p.templateVersion };
      if (p.className !== undefined) implementation.file = classFile(p.className, p.packagePath);
    } else if (source?.hasScript) {
      implementation = { label: 'Script' };
    } else if (type === 'callActivity') {
      implementation = { label: source?.calledElement === undefined ? 'Calls another process' : `Calls ${source.calledElement}` };
    }
    if (implementation !== undefined && p.reasons.length > 0) implementation.reason = p.reasons.join(' ');
    if (implementation !== undefined) for (const key of Object.keys(implementation) as (keyof BuildMapImplementation)[]) if (implementation[key] === undefined) delete implementation[key];
    // Events and gateways appear only when something was built for them; a stale binding likewise.
    if (implementation === undefined && (source === undefined || !source.isTask)) return null;
    const element: BuildMapElement = {
      id, name: source?.name || id, kind, reads: p.reads, writes: p.writes, errors: p.errors, tests: testsOf(id),
    };
    if (implementation !== undefined) element.implementation = implementation;
    if (source === undefined) element.missingInDiagram = true;
    return element;
  };

  const elements: BuildMapElement[] = [];
  for (const source of diagram) {
    const p = parts.get(source.id);
    if (p === undefined && !source.isTask) continue;
    const element = build(source.id, source, p ?? blank());
    if (element !== null) elements.push(element);
  }
  for (const id of bindingOrder) {
    if (byId.has(id)) continue;
    const element = build(id, undefined, partsFor(id));
    if (element !== null) elements.push(element);
  }

  const shown = elements.slice(0, MAX_ELEMENTS);
  if (elements.length > MAX_ELEMENTS) notes.push(`The diagram has ${elements.length} steps; the map shows the first ${MAX_ELEMENTS}.`);
  const used = new Set(shown.flatMap((e) => e.tests.scenarioIds));
  const scenarios = [...new Set(order)].filter((id) => used.has(id)).map((id) => scenarioById.get(id) ?? { id, name: id, status: 'not-run' as const });
  return { diagramPath, elements: shown, notes, scenarios };
}
