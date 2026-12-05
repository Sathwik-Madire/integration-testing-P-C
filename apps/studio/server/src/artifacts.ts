import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSummary, BuildGroup, Engine, ModelStageVersions, OutputItem } from '../../shared/types.js';
import { LAYOUT, type StudioConfig } from './config.js';
import { HttpError } from './errors.js';
import type { ProjectStore } from './projects.js';
import { realPathBelow } from './safe-path.js';
import { PEGA_MATRIX_DOC_SUFFIX, PEGA_MATRIX_TITLE, PEGA_START } from '../../shared/pega-rows.js';
import { documentStageIds, graphViewFor, importsPegaPlan, startsFromOf, modelStagesOf, modelFolderFor, modelFolders, modelRootFor, stageLabel, stagesFor, titleCase } from './engines.js';
import { buildStageId, readChecks, readGenerationState, UI_STAGE, VALIDATION_STAGE } from './stages.js';
import { isRealSkillsPath, isSkillsPath } from './skills-hidden.js';
import { listModelVersions, scanModelFiles, VERSIONS_FOLDER } from './versions.js';

// Review documents are written as docs/<slug>-<stage id>-vN.md by any engine's document stages.
const DOC_PATTERN = new RegExp(String.raw`-(${documentStageIds.join('|')})-v(\d+)\.md$`);

// Where a project's reviewable files live. Nothing outside these roots can be read through the API.
const READABLE_ROOTS = [LAYOUT.docs, ...modelFolders, LAYOUT.requirements, `${LAYOUT.state}/artifacts`, VERSIONS_FOLDER];
/** Single files at the top of a migration project that people may open: its two written reports. */
export const READABLE_REPORTS = ['MIGRATION_REPORT.md', 'MIGRATION_OUTCOME_REPORT.md'];
const READABLE_TYPES: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bpmn': 'application/xml; charset=utf-8',
  '.dmn': 'application/xml; charset=utf-8',
  '.form': 'application/json; charset=utf-8',
};
const MAX_READ_BYTES = 2 * 1024 * 1024;

const MODEL_TITLES: Record<string, string> = { '.bpmn': 'Process diagram', '.dmn': 'Decision table', '.form': 'Task form' };

function humanize(stem: string): string {
  return titleCase(stem.replace(/[-_]+/g, ' ').trim());
}

// A generated interface is any top-level folder holding an index.html and a package.json. Its screens and
// reusable parts live in conventional folders, listed here in the order a reader meets them.
const SCREEN_FOLDERS = ['pages', 'screens', 'views', 'components'];
const SCREEN_FILE = /\.(tsx|jsx|vue|svelte)$/;
const TEST_FILE = /\.(test|spec)\./;

// What the backend build contains is recorded by the pipeline in the design bindings, whatever the language. Each
// entry names a list in that file and the field holding the name of each item; lists a project lacks are skipped.
// A list may name its items by the first of several fields; a class name is shown without its package.
const BUILD_LISTS: { heading: string; key: string; nameFields: string[] }[] = [
  { heading: 'Workers', key: 'workerBindings', nameFields: ['workerType'] },
];

/** `DecisionPanel`, `decision-panel` and `decision_panel.tsx` all become "Decision panel". */
function readable(text: string): string {
  return humanize(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase());
}

function readBuild(projectDir: string, slug: string): BuildGroup[] {
  let bindings: Record<string, unknown>;
  try {
    bindings = JSON.parse(fs.readFileSync(path.join(projectDir, LAYOUT.requirements, `${slug}-design-bindings.json`), 'utf-8'));
  } catch {
    return [];
  }
  const groups: BuildGroup[] = [];
  for (const { heading, key, nameFields } of BUILD_LISTS) {
    const entries = Array.isArray(bindings[key]) ? (bindings[key] as Record<string, unknown>[]) : [];
    const items = entries
      .map((entry) => nameFields.map((field) => entry?.[field]).find((name) => typeof name === 'string' && name !== '') as string | undefined)
      .filter((name): name is string => name !== undefined)
      .map((name) => readable(name.split('.').pop()!));
    if (items.length > 0) groups.push({ heading, items: [...new Set(items)] });
  }
  return groups;
}

/** `DecisionPanel.tsx` becomes "Decision panel". */
function readableName(file: string): string {
  const stem = path.basename(file).replace(/\.[^.]+$/, '');
  return readable(stem);
}

function findScreens(projectDir: string): string[] {
  const found: string[] = [];
  let top: fs.Dirent[];
  try {
    top = fs.readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of top) {
    const module = path.join(projectDir, entry.name);
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_TOP.has(entry.name)) continue;
    if (!fs.existsSync(path.join(module, 'index.html')) || !fs.existsSync(path.join(module, 'package.json'))) continue;
    for (const folder of SCREEN_FOLDERS) {
      const names = listDir(path.join(module, 'src', folder), SCREEN_FILE).filter((name) => !TEST_FILE.test(name)).map(readableName);
      found.push(...names.sort((a, b) => a.localeCompare(b)));
    }
  }
  return [...new Set(found)];
}

function listDir(dir: string, ext: RegExp): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => ext.test(name)).sort();
  } catch {
    return [];
  }
}

/** Every model stage's saved versions with their own files, and the live working copy beside them. */
export function listModelVersionsFor(store: ProjectStore, slug: string, engine: Engine | null): ModelStageVersions[] {
  const dir = store.projectPath(slug);
  // The folder a stage's versions cover is the one the state engine declares for it; an engine that declares none falls back to its model folder.
  const live = (stageId: string) => {
    const root = engine === null ? null : modelRootFor(engine, stageId);
    return root !== null ? scanModelFiles(dir, root) : scanModelFiles(dir, modelFolderFor(engine));
  };
  return listModelVersions(dir, engine, readGenerationState(dir), live);
}

function realOrNull(root: string, absolute: string): string | null {
  try {
    const real = realPathBelow(root, absolute);
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function listOutputs(store: ProjectStore, slug: string, engine: Engine | null): OutputItem[] {
  const dir = store.projectPath(slug);
  const outputs: OutputItem[] = [];

  // Plan versions come from the project's state, so a version approved after docs/ last got a copy still appears, from the
  // pipeline's saved copy. A docs file the state does not know (a review or a report, or no state at all) is listed as itself.
  const docNames = listDir(path.join(dir, LAYOUT.docs), /\.md$/);
  const covered = new Set<string>();
  const state = engine === null ? null : readGenerationState(dir);
  for (const def of engine === null || state === null ? [] : stagesFor(engine) ?? []) {
    if (def.kind !== 'document') continue;
    for (const entry of state!.stages[def.id]?.versions ?? []) {
      if (path.posix.extname(entry.path ?? '').toLowerCase() !== '.md') continue;
      const suffix = `-${def.id}-v${entry.version}.md`;
      // the engine's own name first, so a stray second copy (`<slug>-pega-<stage>-vN.md`) is never taken for the version
      const copy = docNames.find((n) => n === `${slug}${suffix}`) ?? docNames.find((n) => n.endsWith(suffix));
      const snapshot = entry.path.split('\\').join('/');
      // The pipeline's saved copy is the authority for a version. A file in docs/ is that version only when its bytes are the
      // recorded ones: an earlier edit in place can leave the same text under several version names.
      const snapshotAbs = snapshot.startsWith('/') || snapshot.split('/').includes('..') ? null : realOrNull(dir, path.resolve(dir, snapshot));
      const docsAbs = copy ? realOrNull(dir, path.join(dir, LAYOUT.docs, copy)) : null;
      const recorded = entry.sha256 ?? (snapshotAbs ? sha256(snapshotAbs) : null);
      const docsMatch = docsAbs !== null && recorded !== null && sha256(docsAbs) === recorded;
      const file = docsMatch ? `${LAYOUT.docs}/${copy}` : snapshotAbs !== null ? snapshot : null;
      if (copy) covered.add(copy); // a docs file a version claims is never listed again as a version of its own
      if (file === null) continue; // neither the saved copy nor a matching docs copy exists: this version cannot be shown
      outputs.push({
        id: file, kind: 'document', title: stageLabel(def.id), stageId: def.id, path: file, version: entry.version,
        name: entry.name ?? path.posix.basename(snapshot, '.md'), status: entry.status, approvedAt: entry.approvedAt ?? null, approvedBy: entry.approvedBy ?? null,
        recorded: true,
        ...(docsMatch ? {} : { snapshotOnly: true }),
        ...(copy && !docsMatch ? { docsDiffers: true } : {}),
      });
    }
  }
  // A Pega to Camunda 8 build has no stage of its own for the matrix: it is written with the process design, so it belongs to that stage.
  const designStage = engine === null ? undefined : modelStagesOf(engine)[0];
  const matrixName = engine !== null && designStage !== undefined && startsFromOf(engine) === PEGA_START && importsPegaPlan(engine) ? docNames.find((n) => n === `${slug}${PEGA_MATRIX_DOC_SUFFIX}`) : undefined;
  if (matrixName !== undefined) covered.add(matrixName);
  for (const name of docNames.filter((n) => !covered.has(n))) {
    const match = DOC_PATTERN.exec(name);
    outputs.push({
      id: `${LAYOUT.docs}/${name}`,
      kind: 'document',
      title: match ? stageLabel(match[1]) : humanize(path.basename(name, '.md')),
      stageId: match ? match[1] : null,
      path: `${LAYOUT.docs}/${name}`,
      version: match ? Number(match[2]) : null,
    });
  }
  // Each engine keeps its models in one folder (see modelFolderFor); Camunda 7 spreads them over processes/, dmn/ and forms/ inside it. The extension decides what each is.
  const modelFolder = modelFolderFor(engine);
  const models = scanModelFiles(dir, modelFolder);
  for (const rel of models) {
    const ext = path.extname(rel);
    outputs.push({
      id: rel,
      kind: ext === '.bpmn' ? 'diagram' : ext === '.dmn' ? 'decision' : 'file',
      title: `${MODEL_TITLES[ext]}: ${humanize(path.basename(rel, ext))}`,
      stageId: ext === '.bpmn' || ext === '.dmn' ? 'bpmn' : null,
      path: rel,
      version: null,
    });
  }
  // After the models, so the diagram stays the first thing the stage opens. It has no version, so it never joins the version picker.
  if (matrixName !== undefined && designStage !== undefined) {
    outputs.push({ id: `${LAYOUT.docs}/${matrixName}`, kind: 'document', title: PEGA_MATRIX_TITLE, stageId: designStage, path: `${LAYOUT.docs}/${matrixName}`, version: null });
  }
  if (fs.existsSync(path.join(dir, LAYOUT.requirements, `${slug}-req-graph.json`))) {
    outputs.push({ id: 'graph', kind: 'graph', title: 'Requirements graph', stageId: 'implementation-plan', path: 'graph', version: null });
  }
  const buildStage = engine === null ? null : buildStageId(engine);
  if (buildStage !== null && readBuild(dir, slug).length > 0) {
    outputs.push({ id: 'build', kind: 'build', title: 'What was built', stageId: buildStage, path: 'build', version: null });
  }
  if (findScreens(dir).length > 0) {
    outputs.push({ id: 'screens', kind: 'screens', title: 'Screens', stageId: UI_STAGE, path: 'screens', version: null });
  }
  if ((readChecks(dir, slug) ?? []).length > 0) {
    outputs.push({ id: 'checks', kind: 'checks', title: 'Checks', stageId: VALIDATION_STAGE, path: 'checks', version: null });
  }
  // Newest document first within the list the user reads.
  return outputs.sort((a, b) => (b.version ?? 0) - (a.version ?? 0));
}

export interface ReadableFile {
  absolute: string;
  contentType: string;
}

/**
 * The project's own state folder (.agents) holds the pipeline's saved documents under artifacts/, which a person may read. Only that exact prefix is let
 * through: everything after it, and every other path, is judged as a possible skills folder (skills-hidden.ts).
 */
const belowStateRoot = (rel: string): string => (rel.startsWith(`${LAYOUT.state}/artifacts/`) ? rel.slice(LAYOUT.state.length + '/artifacts/'.length) : rel);

/** Resolves a user-supplied relative path to a readable file, or throws. Confined to the project's review folders. */
export function resolveReadable(store: ProjectStore, slug: string, requested: string): ReadableFile {
  const rel = path.posix.normalize(requested.replace(/\\/g, '/'));
  const inside = READABLE_ROOTS.some((root) => rel.startsWith(`${root}/`)) || READABLE_REPORTS.includes(rel);
  const contentType = READABLE_TYPES[path.extname(rel).toLowerCase()];
  if (requested.includes('\0') || isSkillsPath(belowStateRoot(rel)) || rel.startsWith('/') || rel.split('/').includes('..') || !inside || !contentType) {
    throw new HttpError('That file is not available.', 404);
  }
  const root = store.projectPath(slug);
  const absolute = path.resolve(root, rel);
  try {
    const real = realPathBelow(root, absolute);
    if (isRealSkillsPath(belowStateRoot(path.relative(fs.realpathSync(root), real).split(path.sep).join('/')))) throw new Error('skills');
    if (fs.statSync(real).size > MAX_READ_BYTES) throw new Error('large');
    return { absolute: real, contentType };
  } catch {
    throw new HttpError('That file is not available.', 404);
  }
}

/** Builds (or reuses) the engine's own standalone requirements-graph page. Returns its path or null. */
export function ensureGraphView(cfg: StudioConfig, store: ProjectStore, slug: string, engine: Engine | null): Promise<string | null> {
  const view = engine === null ? null : graphViewFor(engine);
  if (view === null) return Promise.resolve(null);
  const reqDir = path.join(store.projectPath(slug), LAYOUT.requirements);
  const json = path.join(reqDir, `${slug}-req-graph.json`);
  const html = path.join(reqDir, view.html(slug));
  if (!fs.existsSync(json)) return Promise.resolve(null);
  if (fs.existsSync(html) && fs.statSync(html).mtimeMs >= fs.statSync(json).mtimeMs) return Promise.resolve(html);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(cfg.repoRoot, ...view.script), json, '--no-open'], {
      cwd: cfg.repoRoot,
      stdio: 'ignore',
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('error', () => resolve(null));
    child.on('close', () => {
      clearTimeout(timer);
      resolve(fs.existsSync(html) ? html : null);
    });
  });
}

const PASSED = new Set(['passed', 'pass', 'ok', 'success']);
const SKIP_TOP = new Set(['node_modules', LAYOUT.requirements, LAYOUT.docs, 'dist', 'build', 'target', VERSIONS_FOLDER]);

function testCounts(dir: string, slug: string): { passed: number; failed: number } | null {
  for (const name of [`${slug}-test-results.json`, 'test-results.json', path.join('coverage', 'test-results.json')]) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8'));
      const entries = data.results ?? data;
      const statuses: unknown[] = Array.isArray(entries)
        ? entries.map((e) => e?.status ?? e?.outcome ?? (e?.passed ? 'passed' : 'failed'))
        : Object.values(entries);
      const passed = statuses.filter((s) => PASSED.has(String(s).toLowerCase())).length;
      return { passed, failed: statuses.length - passed };
    } catch {
      continue;
    }
  }
  return null;
}

/** What was generated, for the "Application" tab: top-level files and folders, and test results when recorded. */
export function appSummary(store: ProjectStore, slug: string): AppSummary | null {
  const dir = store.projectPath(slug);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries
    .filter((e) => !e.name.startsWith('.') && !SKIP_TOP.has(e.name) && !e.name.endsWith('.jsonl'))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
  const tests = testCounts(dir, slug);
  return { files, build: readBuild(dir, slug), screens: findScreens(dir), checks: readChecks(dir, slug) ?? [], testsPassed: tests?.passed ?? null, testsFailed: tests?.failed ?? null };
}
