import fs from 'node:fs';
import path from 'node:path';
import type { Response, Router } from 'express';
import multer from 'multer';
import type { DocumentChecks, DocumentReport, MigrationNameCheck, MigrationRequest, MigrationSourceCheck, UploadedFile } from '../../shared/types.js';
import type { StudioConfig } from './config.js';
import { commandFor, defaultVersionFor, versionsFor } from './engines.js';
import { HttpError } from './errors.js';
import type { ProjectStore } from './projects.js';
import { isBelow } from './safe-path.js';
import { chosenProjectSlug } from './slug.js';
import { validateUploads, type UploadKind } from './uploads.js';

export const MIGRATION_ENGINE = 'migration';

/**
 * What a Camunda 7 project is made of that Studio accepts as a loose upload: models, forms, build files, code and settings. Scripts
 * are never accepted. The one archive taken is a zip of the whole project: the checker keeps only these types from it and leaves out
 * build output, jars and scripts (.claude/skills/orkest-core/scripts/document_guard.py, `--entries migration`, which mirrors this list).
 */
export const MIGRATION_EXTENSIONS = ['.bpmn', '.dmn', '.form', '.xml', '.java', '.properties', '.yml', '.yaml', '.json'];
const MIGRATION_KIND: UploadKind = { allowed: MIGRATION_EXTENSIONS, noun: 'Camunda 7', bundle: true };

/** The most entries a folder check looks at, how deep it goes, and the folders that are never a project's own models. */
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 12;
const SKIPPED_FOLDERS = new Set(['node_modules', 'target', 'build', 'dist', 'out', '.git', '.svn', '.idea', '.gradle', '.mvn']);
const MAX_POM_BYTES = 256 * 1024;

export interface SourceLimits {
  repoRoot: string;
  projectsDir: string;
  /** For tests: a smaller cap than the real one. */
  maxEntries?: number;
}

const empty = (message: string, kind: MigrationSourceCheck['kind'] = null): MigrationSourceCheck =>
  ({ ok: false, kind, processes: 0, decisions: 0, forms: 0, projectFiles: 0, truncated: false, title: null, message });

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The suggested solution name from a pom: its own name, else its artifact id (the parent's is ignored). Reads only that one file, capped. */
function titleFromPom(file: string): string | null {
  try {
    if (fs.statSync(file).size > MAX_POM_BYTES) return null;
    const xml = fs.readFileSync(file, 'utf-8').replace(/<parent>[\s\S]*?<\/parent>/, '').replace(/<(dependencies|build|dependencyManagement|profiles)>[\s\S]*?<\/\1>/g, '');
    const pick = (tag: string) => new RegExp(`<${tag}>\\s*([^<]{1,120}?)\\s*</${tag}>`).exec(xml)?.[1]?.trim() || null;
    return pick('name') ?? pick('artifactId');
  } catch {
    return null;
  }
}

/** True when `inner` is the same place as `outer` or lies below it. */
const within = (inner: string, outer: string) => inner === outer || isBelow(inner, outer);

/**
 * Looks at the folder or file a person named as their Camunda 7 project and says in plain words what it holds. Reads names only (and one
 * pom's title), never contents; follows no links; stops at a cap. Anything it cannot use becomes a message, not an error.
 */
export function inspectSource(raw: unknown, limits: SourceLimits): MigrationSourceCheck {
  if (typeof raw !== 'string' || raw.trim() === '') return empty('Enter the folder or file of your Camunda 7 project.');
  const text = raw.trim();
  if (text.length > 1000 || /[\u0000-\u001f"<>|?*]/.test(text)) return empty('That path contains characters a folder cannot have.');
  if (text.startsWith('\\\\') || text.startsWith('//')) return empty('Use a folder or file on this computer, not a network address.');
  if (text.split(/[\\/]+/).includes('..')) return empty('Use the full path without ".." in it.');
  if (!path.isAbsolute(text)) return empty('Use the full path, starting from the drive or the root folder.');

  const target = path.resolve(text);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return empty('That folder or file does not exist on this computer.');
  }
  if (stat.isSymbolicLink()) return empty('Use the real folder or file, not a shortcut to it.');

  const repo = path.resolve(limits.repoRoot);
  if (within(target, path.resolve(limits.projectsDir))) return empty("That folder is one of Studio's own results. Choose your original Camunda 7 project.");
  if (within(target, path.join(repo, '.claude'))) return empty("That folder belongs to Studio's instructions. Choose your Camunda 7 project.");
  if (within(repo, target)) return empty('That folder contains Studio itself. Choose the folder of your Camunda 7 project.');

  if (stat.isFile()) {
    const ext = path.extname(target).toLowerCase();
    const kind = ext === '.bpmn' ? 'processes' : ext === '.dmn' ? 'decisions' : null;
    if (kind === null) return empty('Choose a process or decision file (.bpmn or .dmn), or the project folder.', 'file');
    return { ...empty('', 'file'), ok: true, [kind]: 1, message: kind === 'processes' ? 'Found 1 process model.' : 'Found 1 decision table.' };
  }
  if (!stat.isDirectory()) return empty('Choose a folder or a .bpmn or .dmn file.');

  try {
    fs.accessSync(target, fs.constants.R_OK);
  } catch {
    return empty('Studio cannot read that folder. Check that you have access to it.', 'folder');
  }

  const cap = limits.maxEntries ?? MAX_ENTRIES;
  const found = { processes: 0, decisions: 0, forms: 0, projectFiles: 0 };
  let seen = 0;
  let truncated = false;
  let title: string | null = null;
  let firstPom: string | null = null;
  // Breadth first, so a cap keeps the shallow files (a project's pom and models) over deep ones.
  const queue: { dir: string; depth: number }[] = [{ dir: target, depth: 0 }];
  scan: while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > cap) {
        truncated = true;
        break scan;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name) && depth < MAX_DEPTH) queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.bpmn')) found.processes++;
      else if (lower.endsWith('.dmn')) found.decisions++;
      else if (lower.endsWith('.form')) found.forms++;
      else if (lower === 'pom.xml') {
        found.projectFiles++;
        firstPom ??= full;
      }
    }
  }
  if (firstPom) title = titleFromPom(firstPom);

  if (found.processes + found.decisions === 0) return { ...empty('No Camunda 7 process or decision files (.bpmn or .dmn) were found in that folder.', 'folder'), ...found, truncated };
  const parts = [plural(found.processes, 'process model'), ...(found.decisions ? [plural(found.decisions, 'decision table')] : []), ...(found.forms ? [plural(found.forms, 'form')] : []), ...(found.projectFiles ? [plural(found.projectFiles, 'project file')] : [])].filter((p) => !p.startsWith('0 '));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return { ok: true, kind: 'folder', ...found, truncated, title, message: `Found ${list}.${truncated ? ' The folder is large, so only part of it was counted.' : ''}` };
}

// ---------------------------------------------------------------- what the command is told
const slashed = (value: string) => value.replace(/\\/g, '/');
const inputOf = (slug: string, request: MigrationRequest, brd: string) => `"${request.source.kind === 'folder' ? slashed(request.source.path) : `${brd}/${slug}`}"`;

/** The first line of the first prompt: the migration command with the answers as its arguments. Flags appear only when chosen. */
export function migrationInvocation(slug: string, name: string, request: MigrationRequest, brd: string): string {
  const quoted = name.replace(/["\\]/g, '');
  return `/${commandFor(MIGRATION_ENGINE)} ${inputOf(slug, request, brd)} --target ${request.target} --name "${quoted}"${request.auto ? ' --auto' : ''}${request.optimize ? ' --optimize' : ''}`;
}

/** What the first prompt states so the agent never asks it in chat. */
export function migrationStatements(slug: string, request: MigrationRequest, brd: string): string[] {
  return [
    `Camunda 7 input: ${inputOf(slug, request, brd)} (read-only: never change, complete or add files there)`,
    `Camunda version: ${request.target} (chosen by the user; do not ask)`,
    request.auto
      ? 'Approval: automatic where there are no blockers or open decisions (the user chose this; do not ask). A blocker, a pending decision or a failed check must always stop the run and be asked as one plain question.'
      : 'Approval: the user approves each stage (the user chose this; do not ask). Wait for the approval of every document before the next stage.',
    request.optimize ? 'Optimizations: requested (propose them only after a green migration; never apply one without approval)' : 'Optimizations: not requested',
    'At the start of every stage, run `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inventory> --bindings <bindings> stage-skills --stage <stage> --receipt` and invoke every skill it lists with the Skill tool before any other work in that stage. The pipeline refuses to approve or complete a stage without that receipt.',
    'Ask every decision the stages raise (message correlation keys, DMN hit policies, expressions that cannot be translated, form strategy, target platform, data strategy) as one short plain question in the chat, and wait for the answer. Never decide them yourself.',
  ];
}

/** The folder a run must be able to read besides the repository: the Camunda 7 folder, when it is read in place. */
export const readableSource = (request: MigrationRequest | null): string | null => (request?.source.kind === 'folder' ? request.source.path : null);

// ---------------------------------------------------------------- routes
/** The files of one upload after the checker: a report per file, and any zip's kept files waiting in a temporary folder until saved. */
export interface CheckedProject {
  /** One report per file, in the order the files were sent. */
  reports: DocumentReport[];
  /** Removes the temporary folders; call it whatever happened. */
  release: () => void;
}

export interface MigrationDeps {
  cfg: StudioConfig;
  store: ProjectStore;
  upload: multer.Multer;
  /** The largest zip of a project, in bytes (the same limit as a zip of a BRD folder). */
  maxBundleBytes: number;
  /** Checks files like every other upload, with the checks for Camunda 7 files; a zip of the project is read entry by entry. */
  checkProject: (files: Express.Multer.File[]) => Promise<CheckedProject>;
  /** Saves what `checkProject` checked: loose files by name, a zip's files in their folders. Returns what was stored with each file's report. */
  saveProject: (slug: string, files: Express.Multer.File[], checked: CheckedProject) => { saved: UploadedFile[]; reports: DocumentReport[] };
  /** Sends the 422 or 409 answer and returns false when the checks do not allow the upload. */
  gate: (res: Response, reports: DocumentChecks, acknowledged: Set<string>) => boolean;
  acknowledged: (body: unknown) => Set<string>;
  /** Remembers each file's verdict, as for every upload. */
  record: (slug: string, files: UploadedFile[], reports: DocumentReport[]) => void;
  /** Starts the run for the new project; resolves once it is queued. */
  begin: (slug: string) => void;
}

/** A Camunda 7 project has many files, so it gets the library's file count rather than the requirements' few. A zip gets its own, larger size. */
const limitsOf = (cfg: StudioConfig, maxBundleBytes: number) => ({ maxFiles: cfg.maxLibraryFiles, maxFileBytes: cfg.maxFileBytes, maxBundleBytes });
const flag = (value: unknown): boolean => value === true || value === 'true' || value === 'on';
const field = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The Camunda version a person chose, or a plain refusal listing the ones the table allows. */
function target(value: unknown): string {
  const versions = versionsFor(MIGRATION_ENGINE);
  const given = field(value);
  if (given === '') return defaultVersionFor(MIGRATION_ENGINE) ?? versions[versions.length - 1];
  if (!versions.includes(given)) throw new HttpError(`Choose one of the Camunda versions in the list: ${versions.join(', ')}.`, 400);
  return given;
}

export function registerMigrationRoutes(api: Router, deps: MigrationDeps): void {
  const { cfg, store, upload } = deps;
  const limits: SourceLimits = { repoRoot: cfg.repoRoot, projectsDir: cfg.projectsDir };

  api.get('/migration/check-source', (req, res) => {
    res.json(inspectSource(req.query.path, limits));
  });

  api.get('/migration/check-name', (req, res) => {
    const name = field(req.query.name);
    let slug: string;
    try {
      slug = chosenProjectSlug(name);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return void res.json({ slug: '', available: false, message: error.message } satisfies MigrationNameCheck);
    }
    const taken = store.exists(slug) || fs.existsSync(store.projectPath(slug));
    res.json({ slug, available: !taken, message: taken ? 'A project with this name already exists. Choose another name.' : '' } satisfies MigrationNameCheck);
  });

  // Shows the results for Camunda 7 files before anything is created; saves nothing. A type Studio does not take is reported as blocked.
  api.post('/migration/check-files', upload.fields([{ name: 'files' }]), async (req, res) => {
    const files = (req.files as Record<string, Express.Multer.File[]> | undefined)?.files ?? [];
    const refused = files.map((file): DocumentReport | undefined => {
      try {
        validateUploads([file], limitsOf(cfg, deps.maxBundleBytes), MIGRATION_KIND);
        return undefined;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { name: file.originalname, verdict: 'block', looksLikeBrd: null, findings: [{ id: 'unsupported-type', severity: 'block', message: error.message }] };
      }
    });
    const accepted = files.filter((_, i) => refused[i] === undefined);
    const checked = accepted.length === 0 ? null : await deps.checkProject(accepted);
    try {
      let next = 0;
      res.json({ requirements: refused.map((r) => r ?? checked!.reports[next++]), organization: [] } satisfies DocumentChecks);
    } finally {
      checked?.release();
    }
  });

  api.post('/migration/start', upload.fields([{ name: 'files' }]), async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const files = (req.files as Record<string, Express.Multer.File[]> | undefined)?.files ?? [];
    const name = field(body.name);
    const slug = chosenProjectSlug(name);
    const version = target(body.target);
    const sourcePath = field(body.sourcePath);
    if (sourcePath !== '' && files.length > 0) throw new HttpError('Use either a folder path or uploaded files, not both.', 400);
    if (sourcePath === '' && files.length === 0) throw new HttpError('Choose your Camunda 7 project: give its folder or file path, or upload its files.', 400);

    let request: MigrationRequest;
    if (files.length > 0) {
      request = { source: { kind: 'upload' }, target: version, auto: flag(body.auto), optimize: flag(body.optimize) };
    } else {
      const found = inspectSource(sourcePath, limits);
      if (!found.ok) throw new HttpError(found.message, 400);
      request = { source: found.kind === 'file' ? { kind: 'upload' } : { kind: 'folder', path: path.resolve(sourcePath) }, target: version, auto: flag(body.auto), optimize: flag(body.optimize) };
    }
    if (store.exists(slug) || fs.existsSync(store.projectPath(slug))) throw new HttpError('A project with this name already exists. Choose another name.', 409);

    // A single model file is copied into the project's upload folder (its only content is that one file); a folder is read where it is.
    const incoming = files.length > 0 ? files : single(sourcePath, request, cfg.maxFileBytes);
    if (incoming.length > 0) {
      validateUploads(incoming, limitsOf(cfg, deps.maxBundleBytes), MIGRATION_KIND);
      const checked = await deps.checkProject(incoming);
      try {
        if (!deps.gate(res, { requirements: checked.reports, organization: [] }, deps.acknowledged(body))) return;
        store.create(slug, name);
        try {
          const stored = deps.saveProject(slug, incoming, checked);
          deps.record(slug, stored.saved, stored.reports);
        } catch (error) {
          fs.rmSync(store.brdPath(slug), { recursive: true, force: true });
          throw error;
        }
      } finally {
        checked.release();
      }
    } else {
      store.create(slug, name);
    }
    store.update(slug, { engine: MIGRATION_ENGINE, engineVersion: version, migration: request });
    deps.begin(slug);
    res.status(201).json({ slug });
  });
}

/** The one model file a person named by path, read for copying; nothing else beside it is touched. */
function single(sourcePath: string, request: MigrationRequest, maxBytes: number): Express.Multer.File[] {
  if (request.source.kind !== 'upload' || sourcePath === '') return [];
  const file = path.resolve(sourcePath);
  if (fs.statSync(file).size > maxBytes) throw new HttpError(`"${path.basename(file)}" is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, 400);
  const buffer = fs.readFileSync(file);
  return [{ originalname: path.basename(file), buffer } as Express.Multer.File];
}
