import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PegaCoverage, ScenarioKind, ScenarioRequirement, TestFile, TestScenario, TestRun, TestSuite, TestsReport } from '../../shared/types.js';
import { type BpmnElement, isContainer, parseBpmn } from './bpmn-parse.js';
import { createIgnore } from './ignore.js';
import { codeReportName, testsReportName } from './stages.js';
import { LAYOUT } from './config.js';

// Studio never runs a project's commands. This module only reads what a test run already left on disk: the scenario
// results file, the quality gate's report, JUnit XML (Maven and others) and the JSON of common frontend runners.

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEST_FILES = 500;
const MAX_VISITED = 20_000;
const MAX_RESULT_DEPTH = 4;
const MAX_GRAPH_BYTES = 16 * 1024 * 1024;

/** Folders read directly: they live under `target`, which the shared ignore rules hide from every other view. */
const JUNIT_FOLDERS = ['backend/target/surefire-reports', 'backend/target/failsafe-reports', 'target/surefire-reports', 'target/failsafe-reports'];
const RUNNER_JSON = ['frontend/vitest-report.json', 'frontend/test-results.json'];

const TEST_DIRS = new Set(['test', 'tests', '__tests__']);
const TEST_SOURCE_EXT = /\.(java|kt|ts|tsx|js|jsx|mjs|cjs|py|go|cs)$/i;
const TEST_NAME = /(\.(test|spec)\.[^.]+$)|(Tests?\.(java|kt)$)|(^test_.+\.py$)|(_test\.py$)/;

export type Outcome = 'passed' | 'failed';

const KINDS: readonly ScenarioKind[] = ['happy-path', 'gateway-branch', 'dmn-rule', 'error-boundary', 'negative', 'pega-coverage'];

/** A suite that runs the real process end to end: named for the process or CPT ("TicketProcessTest"), not merely containing the word. */
const PROCESS_SUITE = /(?:Process|Cpt|CPT|EndToEnd|E2E)(?:Tests?|IT)?$/;
const isProcessSuite = (name: string) => PROCESS_SUITE.test(name.split('.').filter((part) => part !== '').pop() ?? name);

/** What a results file may say about one scenario beyond its status. */
interface ResultDetail { durationMs?: number; assertions?: string[]; failure?: string }

/** The first line of what a failed scenario says went wrong, kept short; undefined when it says nothing usable. */
function reasonOf(rich: { message?: unknown; reason?: unknown; failure?: unknown }): string | undefined {
  for (const value of [rich.failure, rich.reason, rich.message]) {
    if (typeof value !== 'string') continue;
    const line = value.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '');
    if (line !== undefined) return line.length > 240 ? `${line.slice(0, 239)}…` : line;
  }
  return undefined;
}

const sentences = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((v) => (typeof v === 'string' && v.trim() !== '' ? [v.trim()] : [])) : [];

interface Collected {
  suites: TestSuite[];
  /** Scenario id to the outcome a source recorded. */
  results: Map<string, Outcome | 'not-run'>;
  /** Scenario id to the extra facts a results file recorded. */
  details: Map<string, ResultDetail>;
  sources: string[];
  mtimes: number[];
  problems: number;
  resultFolders: string[];
  /** The suites each result file or folder gave, by where they were read from. */
  bySource: Map<string, TestSuite[]>;
}

const posix = (...parts: string[]) => parts.join('/');
const inside = (dir: string, rel: string) => path.join(dir, ...rel.split('/'));

function readSmall(file: string): string | null {
  const stat = fs.statSync(file);
  return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf-8') : null;
}

function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
}

/** Every testsuite element of a JUnit file; null when the file is not a usable report. */
function parseJunit(xml: string): TestSuite[] | null {
  const suites: TestSuite[] = [];
  for (const match of xml.matchAll(/<testsuite\b([^>]*)>/g)) {
    const tag = match[1];
    const tests = Number(attr(tag, 'tests'));
    if (!Number.isInteger(tests) || tests < 0) return null;
    const count = (name: string) => Number(attr(tag, name) ?? 0) || 0;
    const failed = count('failures') + count('errors');
    const skipped = count('skipped');
    const name = attr(tag, 'name') ?? 'Tests';
    suites.push({ name, passed: Math.max(0, tests - failed - skipped), failed, skipped, ...(isProcessSuite(name) && { process: true as const }) });
  }
  const closed = /<\/testsuites?>/.test(xml) || /<testsuite\b[^>]*\/>/.test(xml);
  return suites.length > 0 && closed ? suites : null;
}

/** The suites of a vitest or jest JSON report; null when it has neither shape. */
function parseRunnerJson(text: string): TestSuite[] | null {
  const parsed = JSON.parse(text) as { testResults?: { name?: unknown; assertionResults?: { status?: unknown }[] }[] };
  if (!Array.isArray(parsed?.testResults)) return null;
  return parsed.testResults.map((file) => {
    const cases = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    const total = (...states: string[]) => cases.filter((c) => states.includes(String(c.status))).length;
    const name = typeof file.name === 'string' ? (file.name.split(/[\\/]/).pop() ?? file.name) : 'Tests';
    return { name, passed: total('passed'), failed: total('failed'), skipped: total('pending', 'skipped', 'todo', 'disabled') };
  });
}

const SCENARIO_LINE = [
  { pattern: /testScenario (\S+): executed and passed/, outcome: 'passed' as const },
  { pattern: /testScenario (\S+) did not pass/, outcome: 'failed' as const },
  { pattern: /testScenario (\S+) has no entry/, outcome: 'not-run' as const },
];

function collect(projectDir: string, slug: string): Collected {
  const found: Collected = { suites: [], results: new Map(), details: new Map(), sources: [], mtimes: [], problems: 0, resultFolders: [], bySource: new Map() };
  const stamp = (file: string) => found.mtimes.push(fs.statSync(file).mtimeMs);

  const addSuites = (suites: TestSuite[] | null, source: string) => {
    if (suites === null) return void (found.problems += 1);
    found.suites.push(...suites);
    found.bySource.set(source, [...(found.bySource.get(source) ?? []), ...suites]);
    if (!found.sources.includes(source)) found.sources.push(source);
  };
  const readFile = (file: string, handle: (text: string) => void) => {
    try {
      const text = readSmall(file);
      if (text === null) return void (found.problems += 1);
      handle(text);
      stamp(file);
    } catch {
      found.problems += 1;
    }
  };
  const exists = (file: string) => fs.existsSync(file) && fs.statSync(file).isFile();

  // Scenario results written by the pipeline: { results: { <scenarioId>: 'passed' | 'failed' | { status, durationMs, elementsVisited, flowsTaken, assertions } } }.
  const resultsName = `${slug}-test-results.json`;
  const resultsFile = path.join(projectDir, resultsName);
  const fromFile = new Map<string, Outcome>();
  if (exists(resultsFile)) {
    readFile(resultsFile, (text) => {
      const parsed = JSON.parse(text) as { results?: Record<string, unknown> };
      if (typeof parsed?.results !== 'object' || parsed.results === null) throw new Error('no results');
      for (const [id, entry] of Object.entries(parsed.results)) {
        const rich = typeof entry === 'object' && entry !== null ? (entry as { status?: unknown; durationMs?: unknown; assertions?: unknown; message?: unknown; reason?: unknown; failure?: unknown }) : null;
        fromFile.set(id, (rich === null ? entry : rich.status) === 'passed' ? 'passed' : 'failed');
        if (rich === null) continue;
        const durationMs = typeof rich.durationMs === 'number' && Number.isFinite(rich.durationMs) && rich.durationMs >= 0 ? Math.round(rich.durationMs) : undefined;
        const assertions = sentences(rich.assertions);
        const failure = rich.status === 'passed' ? undefined : reasonOf(rich);
        if (durationMs !== undefined || assertions.length > 0 || failure !== undefined) found.details.set(id, { ...(durationMs !== undefined && { durationMs }), ...(assertions.length > 0 && { assertions }), ...(failure !== undefined && { failure }) });
      }
      found.sources.push(resultsName);
    });
  }

  // The quality gate's own record of which scenarios it saw executed: the tests phase's report, and the code phase's (a complete run writes it there).
  const fromGate = new Map<string, Outcome | 'not-run'>();
  for (const gateName of [codeReportName(slug), testsReportName(slug)]) {
    const gateFile = path.join(projectDir, gateName);
    if (!exists(gateFile)) continue;
    let seen = false;
    readFile(gateFile, (text) => {
      for (const line of text.split('\n')) {
        let record: { message?: unknown };
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const message = typeof record?.message === 'string' ? record.message : '';
        for (const { pattern, outcome } of SCENARIO_LINE) {
          const id = pattern.exec(message)?.[1];
          if (id !== undefined) {
            fromGate.set(id, outcome);
            seen = true;
          }
        }
      }
      if (seen) found.sources.push(gateName);
    });
  }
  for (const [id, outcome] of fromGate) found.results.set(id, outcome);
  for (const [id, outcome] of fromFile) found.results.set(id, outcome);

  for (const folder of JUNIT_FOLDERS) {
    const base = inside(projectDir, folder);
    let names: string[];
    try {
      names = fs.readdirSync(base).filter((n) => /\.xml$/i.test(n)).sort();
    } catch {
      continue;
    }
    for (const name of names.slice(0, MAX_TEST_FILES)) {
      readFile(path.join(base, name), (text) => addSuites(parseJunit(text), folder));
    }
  }

  for (const rel of RUNNER_JSON) {
    const file = inside(projectDir, rel);
    if (exists(file)) readFile(file, (text) => addSuites(parseRunnerJson(text), rel));
  }
  return found;
}

/** Test files by walking the project like the Code tab does, but keeping the folders and names that hold tests. */
function walkProject(projectDir: string, found: Collected): string[] {
  const ignore = createIgnore(projectDir);
  const files: string[] = [];
  let visited = 0;
  const walk = (dir: string, rel: string, depth: number, inTestDir: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (++visited > MAX_VISITED || e.isSymbolicLink() || !(e.isDirectory() || e.isFile())) continue;
      const entryRel = rel === '' ? e.name : posix(rel, e.name);
      if (ignore.ignores(entryRel, e.isDirectory())) continue;
      if (e.isDirectory()) {
        walk(path.join(dir, e.name), entryRel, depth + 1, inTestDir || TEST_DIRS.has(e.name));
      } else if (path.basename(dir) === 'test-results' && depth <= MAX_RESULT_DEPTH && /\.xml$/i.test(e.name)) {
        found.resultFolders.push(entryRel);
      } else if (files.length < MAX_TEST_FILES && (TEST_NAME.test(e.name) || (inTestDir && TEST_SOURCE_EXT.test(e.name)))) {
        files.push(entryRel);
      }
    }
  };
  walk(projectDir, '', 0, false);
  return files;
}

interface BoundScenario {
  id: string; name: string; description?: string; covers: string[];
  purpose?: string; requirementIds?: string[]; kind?: ScenarioKind; assertions?: string[];
}

function readBindings(projectDir: string, slug: string): BoundScenario[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(projectDir, LAYOUT.requirements, `${slug}-design-bindings.json`), 'utf-8')) as { testScenarios?: unknown };
    if (!Array.isArray(parsed.testScenarios)) return [];
    type Raw = { scenarioId?: unknown; name?: unknown; description?: unknown; coveredBpmnElementIds?: unknown; purpose?: unknown; requirementIds?: unknown; kind?: unknown; assertions?: unknown };
    return parsed.testScenarios.flatMap((s: Raw) => {
      if (typeof s?.scenarioId !== 'string') return [];
      const description = typeof s.description === 'string' && s.description.trim() ? s.description.trim() : undefined;
      const purpose = typeof s.purpose === 'string' && s.purpose.trim() ? s.purpose.trim() : undefined;
      const covers = Array.isArray(s.coveredBpmnElementIds) ? s.coveredBpmnElementIds.filter((id): id is string => typeof id === 'string') : [];
      const requirementIds = Array.isArray(s.requirementIds) ? s.requirementIds.filter((id): id is string => typeof id === 'string' && id !== '') : [];
      const assertions = sentences(s.assertions);
      const kind = KINDS.find((k) => k === s.kind);
      return [{
        id: s.scenarioId, name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : humanize(s.scenarioId), description, covers,
        ...(purpose !== undefined && { purpose }), ...(requirementIds.length > 0 && { requirementIds }),
        ...(kind !== undefined && { kind }), ...(assertions.length > 0 && { assertions }),
      }];
    });
  } catch {
    return [];
  }
}

/** The requirement steps of the requirements graph by id, with the BRD's own name and rules. Reads nothing else; empty when the graph is missing or unreadable. */
function readRequirements(projectDir: string, slug: string): Map<string, ScenarioRequirement> {
  const found = new Map<string, ScenarioRequirement>();
  try {
    const file = path.join(projectDir, LAYOUT.requirements, `${slug}-req-graph.json`);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_GRAPH_BYTES) return found;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { nodes?: unknown };
    if (!Array.isArray(parsed.nodes)) return found;
    for (const node of parsed.nodes as { id?: unknown; type?: unknown; summary?: unknown; label?: unknown; rules?: unknown }[]) {
      if (node?.type !== 'step' || typeof node.id !== 'string') continue;
      const name = [node.summary, node.label].find((v): v is string => typeof v === 'string' && v.trim() !== '')?.trim() ?? '';
      const text = sentences(node.rules).join(' ');
      found.set(node.id, { id: node.id, name, text: text === '' ? name : text });
    }
  } catch {
    // Without the graph the ids stay as they were declared.
  }
  return found;
}

/** The Pega migration's coverage report, as `.claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py` writes it into the project folder. */
export const pegaCoverageName = (slug: string) => `${slug}-pega-coverage-report.json`;

const COUNT_KEYS = ['workflows', 'steps', 'edges', 'rows', 'mapped', 'deviation', 'unsupported', 'failing', 'withoutTest'] as const;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap((v) => (typeof v === 'string' && v !== '' ? [v] : [])) : []);

/**
 * The Pega coverage report of a project: null when the checker has not written one (the project is not a Pega migration, or the check has not run),
 * and undefined-by-problem is counted: a file that exists but cannot be used adds to `problems` and is never read as "nothing is wrong".
 */
function readPegaCoverage(projectDir: string, slug: string, found: Collected): PegaCoverage | null {
  const file = path.join(projectDir, pegaCoverageName(slug));
  if (!fs.existsSync(file)) return null;
  try {
    const raw = readSmall(file);
    if (raw === null) throw new Error('too large');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const given = parsed.counts as Record<string, unknown> | undefined;
    if (typeof given !== 'object' || given === null || COUNT_KEYS.some((k) => typeof given[k] !== 'number' || !Number.isFinite(given[k] as number))) throw new Error('no counts');
    const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, given[k] as number])) as PegaCoverage['counts'];
    const unsupported = (Array.isArray(parsed.unsupported) ? parsed.unsupported : []).flatMap((u: { pegaId?: unknown; reason?: unknown }) =>
      typeof u?.pegaId === 'string' ? [{ pegaId: u.pegaId, reason: typeof u.reason === 'string' ? u.reason : '' }] : []);
    found.mtimes.push(fs.statSync(file).mtimeMs);
    found.sources.push(pegaCoverageName(slug));
    return {
      target: text(parsed.target), phase: text(parsed.phase), checkedAt: text(parsed.checkedAt), counts, unsupported,
      failing: strings(parsed.failing), withoutTest: strings(parsed.withoutTest), errors: strings(parsed.errors), warnings: strings(parsed.warnings),
    };
  } catch {
    found.problems += 1;
    return null;
  }
}

/** True when the coverage report records a failure: a row whose test failed or does not prove it, or any error the checker found (a row missing from the matrix, an invented one). Unsupported rows alone are a warning. */
export const pegaCoverageFails = (c: PegaCoverage): boolean => c.counts.failing > 0 || c.failing.length > 0 || c.errors.length > 0;

/** Where a project keeps its process diagram. */
const DIAGRAM_FOLDERS = [LAYOUT.resources, `${LAYOUT.c7ModelRoot}/processes`];

/** The elements of the project's process diagram; none when there is no diagram or it cannot be read. */
function readDiagram(projectDir: string): BpmnElement[] {
  for (const folder of DIAGRAM_FOLDERS) {
    const base = inside(projectDir, folder);
    let names: string[];
    try {
      names = fs.readdirSync(base).filter((n) => /\.bpmn$/i.test(n)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const text = readSmall(path.join(base, name));
        if (text !== null) return parseBpmn(text);
      } catch {
        // An unreadable diagram only means the steps are left out.
      }
    }
  }
  return [];
}

/** The named steps a scenario walks through, outermost first: a covered subprocess stands for what is inside it. */
function stepNames(covers: string[], diagram: BpmnElement[]): string[] {
  const byId = new Map(diagram.map((e) => [e.id, e]));
  const covered = new Set(covers);
  const insideCovered = (e: BpmnElement) => {
    for (let parent = e.parentId; parent !== undefined; parent = byId.get(parent)?.parentId) if (covered.has(parent)) return true;
    return false;
  };
  const names = covers.flatMap((id) => {
    const e = byId.get(id);
    return e !== undefined && e.name !== '' && (e.isTask || isContainer(e.type)) && !insideCovered(e) ? [e.name] : [];
  });
  return [...new Set(names)];
}

/** "critical-ticket-escalates" becomes "Critical ticket escalates". */
function humanize(id: string): string {
  const words = id.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The suite a test file belongs to: the report suite named after its class or file, else the file's own name. */
function suiteOf(file: string, suites: TestSuite[]): string {
  const base = file.split('/').pop() ?? file;
  const stem = base.replace(/\.[^.]+$/, '');
  const java = /(?:^|\/)(?:java|kotlin)\/(.+)\.(?:java|kt)$/.exec(file)?.[1]?.replace(/\//g, '.');
  const match = suites.find((s) => s.name === java || s.name === base || s.name === stem || s.name.endsWith(`.${stem}`));
  return match?.name ?? base;
}

const sum = (suites: { passed: number; failed: number; skipped: number }[]) =>
  suites.reduce((t, s) => ({ passed: t.passed + s.passed, failed: t.failed + s.failed, skipped: t.skipped + s.skipped }), { passed: 0, failed: 0, skipped: 0 });

const MAX_RUNS = 50;
const MAX_TEXT = 300;
const clip = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t === '' ? undefined : t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
};
const whole = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** The run record the agent writes after the tests (`<slug>-tests-run.json`). A missing or unusable file gives no runs and never throws. */
export const testsRunName = (slug: string) => `${slug}-tests-run.json`;

function readRunRecord(projectDir: string, slug: string, found: Collected): TestRun[] {
  const file = path.join(projectDir, testsRunName(slug));
  try {
    if (!fs.existsSync(file)) return [];
    const raw = readSmall(file);
    if (raw === null) throw new Error('too large');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed) ? parsed : (parsed as { runs?: unknown; layers?: unknown } | null)?.runs ?? (parsed as { layers?: unknown } | null)?.layers;
    if (!Array.isArray(list)) throw new Error('no runs');
    const runs: TestRun[] = [];
    for (const item of list.slice(0, MAX_RUNS) as Record<string, unknown>[]) {
      const layer = clip(item?.layer);
      if (layer === undefined) continue;
      const fw = item.framework;
      const named = typeof fw === 'object' && fw !== null ? (fw as { name?: unknown; version?: unknown }) : null;
      const framework = clip(named === null ? fw : named.name);
      const version = clip(named === null ? item.version : named.version);
      const command = clip(item.command);
      const notRun = clip(item.notRun) ?? (item.notRun === true ? 'No reason was recorded.' : undefined);
      runs.push({
        layer, ...(framework !== undefined && { framework }), ...(version !== undefined && { version }), ...(command !== undefined && { command }),
        passed: whole(item.passed), failed: whole(item.failed), skipped: whole(item.skipped), ...(notRun !== undefined && { notRun }),
      });
    }
    found.mtimes.push(fs.statSync(file).mtimeMs);
    found.sources.push(testsRunName(slug));
    return runs;
  } catch {
    found.problems += 1;
    return [];
  }
}

interface LayerName { layer: string; framework?: string }
interface LayerConfig { sources: Record<string, LayerName>; processSuite?: LayerName }

/** The fallback names in configuration/test-layers.json; none when the file is missing or unreadable. */
function readLayerConfig(): LayerConfig {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'configuration', 'test-layers.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { sources?: unknown; processSuite?: unknown };
    const name = (v: unknown): LayerName | null => {
      const layer = clip((v as { layer?: unknown } | null)?.layer);
      const framework = clip((v as { framework?: unknown } | null)?.framework);
      return layer === undefined ? null : { layer, ...(framework !== undefined && { framework }) };
    };
    const sources: Record<string, LayerName> = {};
    if (typeof parsed.sources === 'object' && parsed.sources !== null) {
      for (const [key, v] of Object.entries(parsed.sources)) {
        const n = name(v);
        if (n !== null) sources[key] = n;
      }
    }
    return { sources, ...(name(parsed.processSuite) !== null && { processSuite: name(parsed.processSuite)! }) };
  } catch {
    return { sources: {} };
  }
}

/** Names the layers from the result files that were found, only as far as the configuration names them. */
function deriveRuns(found: Collected): TestRun[] {
  const config = readLayerConfig();
  const runs: TestRun[] = [];
  const add = (name: LayerName, suites: TestSuite[]) => {
    if (suites.length === 0) return;
    runs.push({ layer: name.layer, ...(name.framework !== undefined && { framework: name.framework }), ...sum(suites), derived: true });
  };
  for (const [source, suites] of found.bySource) {
    const name = config.sources[source];
    if (name === undefined) continue;
    const process = suites.filter((s) => s.process);
    if (config.processSuite !== undefined && process.length > 0) {
      add(config.processSuite, process);
      add(name, suites.filter((s) => !s.process));
    } else add(name, suites);
  }
  return runs;
}

function assemble(projectDir: string, slug: string, running: boolean): TestsReport {
  const found = collect(projectDir, slug);
  const fileRels = walkProject(projectDir, found);
  for (const rel of found.resultFolders) {
    try {
      const file = inside(projectDir, rel);
      const text = readSmall(file);
      const suites = text === null ? null : parseJunit(text);
      if (suites === null) found.problems += 1;
      else {
        found.suites.push(...suites);
        found.mtimes.push(fs.statSync(file).mtimeMs);
        const folder = rel.split('/').slice(0, -1).join('/');
        if (!found.sources.includes(folder)) found.sources.push(folder);
      }
    } catch {
      found.problems += 1;
    }
  }

  const scenarios: TestScenario[] = [];
  const seen = new Set<string>();
  const diagram = readDiagram(projectDir);
  const bound = readBindings(projectDir, slug);
  const requirements = bound.some((b) => b.requirementIds !== undefined) ? readRequirements(projectDir, slug) : new Map<string, ScenarioRequirement>();
  const detailOf = (id: string) => found.details.get(id);
  for (const { id, name, description, covers, purpose, requirementIds, kind, assertions } of bound) {
    seen.add(id);
    const steps = stepNames(covers, diagram);
    const resolved = (requirementIds ?? []).flatMap((rid) => requirements.get(rid) ?? []);
    const said = assertions ?? detailOf(id)?.assertions;
    const durationMs = detailOf(id)?.durationMs;
    const status = found.results.get(id) ?? 'not-run';
    const failure = status === 'failed' ? detailOf(id)?.failure : undefined;
    scenarios.push({
      id, name, status,
      ...(description !== undefined && { description }), ...(steps.length > 0 && { steps }),
      ...(purpose !== undefined && { purpose }), ...(requirementIds !== undefined && { requirementIds }),
      ...(resolved.length > 0 && { requirements: resolved }), ...(kind !== undefined && { kind }),
      ...(said !== undefined && { assertions: said }), ...(durationMs !== undefined && { durationMs }), ...(failure !== undefined && { failure }),
    });
  }
  for (const [id, status] of found.results) {
    if (seen.has(id)) continue;
    const { durationMs, assertions, failure } = detailOf(id) ?? {};
    scenarios.push({ id, name: humanize(id), status, ...(assertions !== undefined && { assertions }), ...(durationMs !== undefined && { durationMs }), ...(status === 'failed' && failure !== undefined && { failure }) });
  }

  // Real test counts when a runner wrote them; otherwise the scenarios are all there is to total.
  const summary = found.suites.length > 0
    ? sum(found.suites)
    : sum(scenarios.map((s) => ({ passed: s.status === 'passed' ? 1 : 0, failed: s.status === 'failed' ? 1 : 0, skipped: 0 })));
  const pegaCoverage = readPegaCoverage(projectDir, slug, found);
  const recorded = readRunRecord(projectDir, slug, found);
  const runs = recorded.length > 0 ? recorded : deriveRuns(found);
  const files: TestFile[] = fileRels.map((rel) => ({ path: rel, suite: suiteOf(rel, found.suites) }));
  const newest = found.mtimes.length > 0 ? Math.max(...found.mtimes) : null;
  return {
    updatedAt: newest === null ? null : new Date(newest).toISOString(),
    running, summary, suites: found.suites, scenarios, files, sources: found.sources, problems: found.problems,
    ...(pegaCoverage !== null && { pegaCoverage }), ...(runs.length > 0 && { runs }),
  };
}

/** What the Tests tab shows for one project, read from disk now. */
export const buildTestsReport = assemble;

/** True when results exist and none failed, false when any failed, undefined when no result exists yet. */
export function testsOutcome(projectDir: string, slug: string): boolean | undefined {
  const report = assemble(projectDir, slug, false);
  const { passed, failed, skipped } = report.summary;
  if (failed > 0 || report.scenarios.some((s) => s.status === 'failed')) return false;
  // A Pega migration whose coverage check fails fails the row, whatever the other tests say.
  if (report.pegaCoverage !== undefined && pegaCoverageFails(report.pegaCoverage)) return false;
  return passed + skipped > 0 ? true : undefined;
}
