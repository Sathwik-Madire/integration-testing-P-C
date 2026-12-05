import type { RequestHandler, Router } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.js';
import type { SecretChange } from '../../shared/types.js';
import { wholeFromEnv } from './bundle.js';
import { PEGA_SCHEMA_VERSION } from './pega-migrate.js';
import type { ProjectStore } from './projects.js';
import { chosenProjectSlug } from './slug.js';
import { approvePlan, candidatesRequired, interviewRequired, planState } from './pega-stages.js';
import { readPegaInterview } from './pega-interview.js';
import { buildEdgeDetail } from './pega-edge.js';
import { pegaItemDetail } from './pega-detail.js';
import { buildMindMap } from './pega-mindmap.js';
import { pegaConversionReport } from './pega-conversion-report.js';
import { resolvePegaTarget, type PegaTargetRecord } from './pega-target.js';
import { buildPlanCandidates, writePlanCandidates } from './pega-plan-questions.js';

/**
 * Studio's front door to the separate Pega to Camunda service (services/pega-to-camunda, FastAPI).
 * The browser never talks to that service: these routes check the project, add the service's API key and forward the call.
 * No Python runs inside Studio.
 */
export interface PegaRouteDeps {
  exists: (slug: string) => boolean;
  /** Checks the target the person chose against the engine registry (an engine that starts from Pega, shown under the setting); returns its id or throws a 4xx HttpError. No default. */
  target: (value: unknown) => string;
  /** Creates a Studio project for a Pega export, records its target as the project's engine and marks it as a Pega project (see createPegaProject). */
  create: (name: string, target: string) => NewPegaProject;
  /** One multer middleware reading the `file` (the export zip), `screens` and `docs` fields into memory (see pegaUpload). */
  uploadOne: RequestHandler;
  /** The largest export zip that is taken (see pegaZipLimit). Absent means only the upload's own limit applies (tests). */
  maxZipBytes?: number;
  /** The document guard, for the screens and documentation that come with the export. Absent means unchecked (tests). */
  /** Word text as Markdown, so the agent can read it. The original is kept too. */
  convertDocx?: (buffer: Buffer, name: string) => Promise<string>;
  /** The antivirus scan of the export zip itself (it is not otherwise read by the document guard). Absent means unscanned (tests). */
  scanFile?: (file: { name: string; buffer: Buffer }) => Promise<{ name: string; verdict: string; findings: { id?: string; severity: string; message: string }[] }>;
  checkFiles?: (files: { name: string; buffer: Buffer }[]) => Promise<{ name: string; verdict: string; findings: { id?: string; severity: string; message: string; redactable?: boolean }[] }[]>;
  /** Replaces the secrets of a plain text file with examples of the same shape; null when it cannot. Absent means nothing is replaced (tests). */
  redact?: (file: { name: string; buffer: Buffer }) => Promise<{ buffer: Buffer; changes: SecretChange[] } | null>;
  /** The project's folder under projects/. */
  projectDir: (slug: string) => string;
  /** The engine and version Studio's project record holds for the project (its target); the generation state, once it exists, wins. Absent means none is known. */
  targetRecord?: (slug: string) => PegaTargetRecord;
  /** True once the project was handed over to the Camunda build: its Pega graph and plan are then frozen. */
  handedOver?: (slug: string) => boolean;
  /** Asks the project's locked agent to write the implementation plan. */
  requestPlan: (slug: string) => void;
  /** Turns the project into a Camunda build from the approved plan and starts it (see pega-build.ts). Absent in tests that do not cover it. */
  startBuild?: (slug: string, body: Record<string, unknown> | undefined) => { slug: string; name: string; created: boolean };
  baseUrl: string;
  /** What the person typed in the project's chat; an answer in the planning interview counts only when its quoted words are among them. */
  userMessages?: (slug: string) => string[];
  /** Test seam. */
  fetchImpl?: typeof fetch;
}

/** The refusal when the service does not answer. It names the address Studio tried, because a full address in .env (PEGA_SERVICE_URL) overrides the port. */
export const serviceDown = (address: string): string => `The Pega to Camunda service is not running, or not at the address Studio tried (${address}). Start it with \`npm run pega:serve\` in apps/studio. If it runs at another address, set that address as PEGA_SERVICE_URL in the .env file; it is used instead of the port.`;

/** What a Pega project may bring besides its export: pictures of the screens and the documentation, both read by the agent as context. */
export const PEGA_SCREEN_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];
export const PEGA_DOC_EXTS = ['.pdf', '.docx', '.md', '.txt'];
export const PEGA_MAX_SCREENS = 30;
export const PEGA_MAX_DOCS = 10;
const safeName = (n: string): string => path.basename(n.replace(/\\/g, '/')).replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'file';

const MB = 1024 * 1024;
const tooLarge = (maxBytes: number): HttpError => new HttpError(`The Pega export is larger than the ${Math.floor(maxBytes / MB)} MB limit.`, 413);
/** A refusal of the service's own key is Studio's set-up problem, never the browser's sign-in: it is passed on as a bad gateway. */
const passedOn = (status: number): number => (status === 401 ? 502 : status);

/**
 * The largest export zip Studio takes: its own zip limit, or the service's when that is lower, so Studio never sends on a file the service then
 * refuses. The service's limit is PEGA_MAX_ZIP_MB, else the same default Studio's zip limit starts from (guard_rules.json).
 */
export function pegaZipLimit(studioZipBytes: number, defaultZipBytes: number, env: NodeJS.ProcessEnv): number {
  return Math.min(studioZipBytes, wholeFromEnv(env, 'PEGA_MAX_ZIP_MB', defaultZipBytes, MB));
}

/** The upload of a new Pega project. It has its own file count: one export plus as many screens and documents as the form allows. */
export function pegaUpload(opts: { fileFilter?: multer.Options['fileFilter']; maxFileBytes: number; maxZipBytes: number }): RequestHandler {
  const read = multer({
    storage: multer.memoryStorage(),
    ...(opts.fileFilter ? { fileFilter: opts.fileFilter } : {}),
    limits: { fileSize: Math.max(opts.maxFileBytes, opts.maxZipBytes), files: 1 + PEGA_MAX_SCREENS + PEGA_MAX_DOCS },
  }).fields([{ name: 'file', maxCount: 1 }, { name: 'screens', maxCount: PEGA_MAX_SCREENS }, { name: 'docs', maxCount: PEGA_MAX_DOCS }]);
  return (req, res, next) => read(req, res, (error?: unknown) => {
    next(error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE' && error.field === 'file' ? tooLarge(opts.maxZipBytes) : error);
  });
}

export interface NewPegaProject {
  slug: string;
  /** Takes back what making this project wrote, for a request that fails afterwards. */
  undo: () => void;
}

/**
 * Makes the Studio record of a new Pega project. A name that is already a project is refused before anything is touched. `undo` removes only
 * what came with this project: a folder that was there before is kept, and a record that is no longer the one made here is left alone.
 */
export function createPegaProject(store: ProjectStore, name: string, target: string): NewPegaProject {
  const slug = chosenProjectSlug(name);
  const brd = store.brdPath(slug);
  const project = store.projectPath(slug);
  const pega = path.join(project, 'pega-to-camunda');
  const had = { brd: fs.existsSync(brd), project: fs.existsSync(project), pega: fs.existsSync(pega) };
  const made = store.create(slug, name, { engine: target });
  const remove = (target: string): void => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  const undo = (): void => {
    if (!store.exists(slug) || store.get(slug).createdAt !== made.createdAt) return;
    // The record goes first: it is what keeps the name taken.
    remove(path.join(brd, '.studio.json'));
    if (!had.brd) remove(brd);
    if (!had.project) remove(project);
    else if (!had.pega) remove(pega);
  };
  try {
    store.update(slug, { pega: true, schemaVersion: PEGA_SCHEMA_VERSION });
  } catch (error) {
    undo();
    throw error;
  }
  return { slug, undo };
}

export function registerPegaRoutes(api: Router, deps: PegaRouteDeps): void {
  const f = deps.fetchImpl ?? fetch;
  const url = (slug: string, tail: string): string => `${deps.baseUrl}/v1/projects/${encodeURIComponent(slug)}/${tail}`;

  async function call(slug: string, tail: string, init: RequestInit = {}): Promise<Response> {
    try {
      // A redirect is refused: it would carry the person's export to another address.
      return await f(url(slug, tail), { ...init, headers: { ...(init.headers as Record<string, string> | undefined) }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    } catch {
      throw new HttpError(serviceDown(deps.baseUrl), 503);
    }
  }

  /** Passes the service's JSON answer through; its error text is a plain sentence made for people. */
  async function relay(r: Response, res: import('express').Response): Promise<void> {
    const body = (await r.json().catch(() => ({}))) as { detail?: unknown };
    if (!r.ok) throw new HttpError(typeof body.detail === 'string' ? body.detail : 'The Pega to Camunda service refused the request.', passedOn(r.status));
    res.json(body);
  }

  const known = (slug: string): string => {
    if (!deps.exists(slug)) throw new HttpError('No such project.', 404);
    return slug;
  };
  /**
   * After the hand-over the Camunda Plan stage holds the approved plan, so the Pega graph and plan may not change: a second, edited copy would
   * silently disagree with it. A change to the plan is made in the Camunda build (request changes on its Plan stage), which marks later stages stale.
   */
  const open = (slug: string): string => {
    known(slug);
    if (deps.handedOver?.(slug)) throw new HttpError('This project has been handed over to the Camunda build, so its Pega graph and plan are frozen. To change the plan, ask for changes on the Plan stage.', 409);
    return slug;
  };

  /** New project from a Pega export zip. The service files the zip under the project, so the project is made first and taken back if anything after that fails. */
  api.post('/pega-to-camunda/projects', deps.uploadOne, async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
    const groups = (req as unknown as { files?: Record<string, Express.Multer.File[]> }).files ?? {};
    const file = groups.file?.[0];
    const screens = groups.screens ?? [];
    const docs = groups.docs ?? [];
    if (!name) throw new HttpError('Give the project a name.', 400);
    const target = deps.target(req.body?.target);
    if (!file || !/\.zip$/i.test(file.originalname)) throw new HttpError('Upload the Pega export as one .zip file.', 400);
    if (deps.maxZipBytes !== undefined && file.buffer.length > deps.maxZipBytes) throw tooLarge(deps.maxZipBytes);
    const wrong = (list: Express.Multer.File[], exts: string[], what: string): void => {
      const bad = list.find((f) => !exts.includes(path.extname(f.originalname).toLowerCase()));
      if (bad) throw new HttpError(`"${bad.originalname}" is not a ${what} Studio can read. Use ${exts.join(', ')}.`, 400);
    };
    wrong(screens, PEGA_SCREEN_EXTS, 'screen picture');
    wrong(docs, PEGA_DOC_EXTS, 'documentation file');
    // The extras are checked like every upload before anything is created; a blocked file refuses the whole request.
    const extras = [...screens, ...docs].map((f) => ({ name: safeName(f.originalname), buffer: f.buffer }));
    const secrets = new Set<number>();
    if (deps.checkFiles && extras.length > 0) {
      const reports = await deps.checkFiles(extras);
      const blocked = reports.find((r) => r.verdict === 'block');
      if (blocked) throw new HttpError(`"${blocked.name}" was refused: ${blocked.findings.find((x) => x.severity === 'block')?.message ?? 'it did not pass the document check.'}`, 422);
      reports.forEach((r, i) => { if (r.findings.some((f) => /^(secret|pii)-/.test(f.id ?? ''))) secrets.add(i); });
    }
    // Secrets in the documentation are replaced by examples before anything is kept, and what was replaced is told in the answer. A plain text
    // file is cleaned itself; a Word file is cleaned after it is turned into Markdown, since the Markdown is what the agent reads.
    const replaced: { file: string; changes: SecretChange[] }[] = [];
    const everyExtra = [...screens, ...docs];
    const cleanDocument = async (name: string, buffer: Buffer): Promise<Buffer> => {
      const result = deps.redact ? await deps.redact({ name, buffer }) : null;
      if (!result) throw new HttpError(`Studio could not replace the secrets or personal data in "${name}", so nothing was created. Remove them and try again.`, 422);
      if (result.changes.length > 0) replaced.push({ file: name, changes: result.changes });
      return result.buffer;
    };
    // The export is scanned for malware before anything reads it.
    if (deps.scanFile) {
      const scan = await deps.scanFile({ name: safeName(file.originalname), buffer: file.buffer });
      if (scan.verdict === 'block') throw new HttpError(`"${scan.name}" was refused: ${scan.findings.find((x) => x.severity === 'block')?.message ?? 'it did not pass the antivirus scan.'}`, 422);
    }
    // The export itself: its text files (rules, settings) are searched too, and the zip that is sent on is the cleaned copy.
    if (deps.redact) {
      const cleanedExport = await deps.redact({ name: safeName(file.originalname), buffer: file.buffer });
      if (!cleanedExport) throw new HttpError('Studio could not check the export for secrets, so nothing was created. Make sure it is a valid .zip and try again.', 422);
      if (cleanedExport.changes.length > 0) {
        replaced.push({ file: safeName(file.originalname), changes: cleanedExport.changes });
        file.buffer = cleanedExport.buffer;
      }
    }
    for (const i of secrets) {
      const f = everyExtra[i];
      if (path.extname(f.originalname).toLowerCase() === '.docx') continue;
      f.buffer = await cleanDocument(safeName(f.originalname), f.buffer);
    }
    // A Word file is turned into Markdown first, so a file that cannot be read refuses the request before anything is created.
    const converted = new Map<Express.Multer.File, string>();
    for (const d of docs.filter((x) => path.extname(x.originalname).toLowerCase() === '.docx')) {
      if (!deps.convertDocx) throw new HttpError(`"${d.originalname}" cannot be read here. Upload it as PDF or Markdown.`, 400);
      const markdown = await deps.convertDocx(d.buffer, safeName(d.originalname));
      converted.set(d, secrets.has(everyExtra.indexOf(d)) ? (await cleanDocument(`${path.parse(safeName(d.originalname)).name}.md`, Buffer.from(markdown))).toString('utf-8') : markdown);
    }
    // Like every other upload: what was found is shown first, and nothing is created until the person says to replace it.
    if (replaced.length > 0 && req.body?.confirmSecrets !== 'true') {
      res.status(409).json({ error: 'Secrets or personal data were found in your files. Choose to replace them with examples to go on.', secrets: replaced });
      return;
    }
    const made = deps.create(name, target);
    const slug = made.slug;
    try {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(file.buffer)]), 'export.zip');
      const r = await call(slug, 'upload', { method: 'POST', body: form });
      if (!r.ok) {
        const body = (await r.json().catch(() => ({}))) as { detail?: unknown };
        throw new HttpError(typeof body.detail === 'string' ? body.detail : 'The export was refused.', passedOn(r.status));
      }
      // Kept beside the export, in a folder of their own that a rebuild of the graph never clears.
      const context = path.join(deps.projectDir(slug), 'pega-to-camunda', 'context');
      const save = (list: Express.Multer.File[], folder: string): void => {
        if (list.length === 0) return;
        fs.mkdirSync(path.join(context, folder), { recursive: true });
        const used = new Set<string>();
        for (const f of list) {
          let name = safeName(f.originalname);
          for (let n = 2; used.has(name.toLowerCase()); n++) name = `${path.parse(safeName(f.originalname)).name}-${n}${path.extname(name)}`;
          used.add(name.toLowerCase());
          fs.writeFileSync(path.join(context, folder, name), f.buffer);
        }
      };
      save(screens, 'screens');
      save(docs.filter((d) => !converted.has(d)), 'docs');
      // The agent reads the Markdown; the Word original is kept in a sub-folder it is not pointed at.
      if (converted.size > 0) {
        fs.mkdirSync(path.join(context, 'docs', 'original'), { recursive: true });
        for (const [d, md] of converted) {
          const base = path.parse(safeName(d.originalname)).name;
          fs.writeFileSync(path.join(context, 'docs', `${base}.md`), `<!-- Converted from ${safeName(d.originalname)} -->

${md}`);
          fs.writeFileSync(path.join(context, 'docs', 'original', safeName(d.originalname)), d.buffer);
        }
      }
    } catch (error) {
      try {
        made.undo();
      } catch (undone) {
        // The person is told why the project was not made; what could not be removed is noted for them in the Studio window.
        console.error(`Could not remove the unfinished Pega project "${slug}":`, undone instanceof Error ? undone.message : undone);
      }
      throw error;
    }
    res.status(201).json({ slug, screens: screens.length, docs: docs.length, secretsReplaced: replaced });
  });

  api.post('/projects/:slug/pega-to-camunda/runs', async (req, res) => {
    await relay(await call(open(String(req.params.slug)), `runs${req.query.force === '1' ? '?force=true' : ''}`, { method: 'POST' }), res);
  });
  api.get('/projects/:slug/pega-to-camunda/status', async (req, res) => {
    const slug = known(String(req.params.slug));
    const r = await call(slug, 'status');
    // A finished build gets its conversion report written under docs/ (rewritten only when the graph changed); a failure here never hides the status.
    const body = (await r.clone().json().catch(() => ({}))) as { state?: unknown; hasGraph?: unknown };
    if (r.ok && body.state === 'done' && body.hasGraph === true) { try { pegaConversionReport(deps.projectDir(slug), slug, targetOf(slug)); } catch { /* the report is also built when the screen asks for it */ } }
    await relay(r, res);
  });
  api.post('/projects/:slug/pega-to-camunda/cancel', async (req, res) => {
    await relay(await call(known(String(req.params.slug)), 'cancel', { method: 'POST' }), res);
  });
  /** The Camunda engine and version selected for the project; refuses (409) when none is, so nothing is reported for an unselected version. */
  const targetOf = (slug: string) => resolvePegaTarget(deps.projectDir(slug), deps.targetRecord?.(slug) ?? {});
  /** The open points of the conversion report the interview must cover; none for a plan asked for before the rule existed. */
  const candidatesOf = (slug: string): { id: string; question: string }[] => (candidatesRequired(deps.projectDir(slug)) ? buildPlanCandidates(deps.projectDir(slug), targetOf(slug)) : []);
  const planFile = (slug: string): string => path.join(deps.projectDir(slug), 'pega-to-camunda', 'docs', 'implementation-plan.md');
  api.get('/projects/:slug/pega-to-camunda/plan', (req, res) => {
    const slug = known(String(req.params.slug));
    const state = planState(deps.projectDir(slug));
    const interview = readPegaInterview(deps.projectDir(slug), deps.userMessages?.(slug) ?? [], candidatesOf(slug));
    res.json({ state, text: state === 'none' ? null : fs.readFileSync(planFile(slug), 'utf-8'), interview, interviewRequired: interviewRequired(deps.projectDir(slug)) });
  });
  /** Projects whose plan request is being started: a second press (a double click, a second tab) while the first is under way asks for nothing again. */
  const starting = new Set<string>();
  api.post('/projects/:slug/pega-to-camunda/plan/generate', async (req, res) => {
    const slug = open(String(req.params.slug));
    if (starting.has(slug)) { res.status(202).json({ started: true }); return; }
    starting.add(slug);
    try {
      if (!fs.existsSync(path.join(deps.projectDir(slug), 'pega-to-camunda', 'output', 'graph', 'graph_results.json'))) throw new HttpError('Build the graph first: the plan is written from it.', 409);
      // The checks are computed again now, and the report the agent reads is rebuilt, so documents added after the analysis are compared in both
      // and the agent is told what needs a decision.
      try {
        for (const tail of ['checks', 'report']) await (await call(slug, tail)).arrayBuffer();
      } catch { /* the service being down is reported by the other steps; the plan can still be asked for */ }
      // The questions the interview must cover are made from the conversion report, for the selected target, and written where the agent can read them.
      writePlanCandidates(deps.projectDir(slug), targetOf(slug));
      deps.requestPlan(slug);
      res.status(202).json({ started: true });
    } finally { starting.delete(slug); }
  });
  api.post('/projects/:slug/pega-to-camunda/plan/approve', (req, res) => {
    const slug = open(String(req.params.slug));
    const interview = readPegaInterview(deps.projectDir(slug), deps.userMessages?.(slug) ?? [], candidatesOf(slug));
    const approved = approvePlan(deps.projectDir(slug), interview);
    if (approved === 'no-plan') throw new HttpError('There is no plan to approve yet.', 409);
    if (approved === 'interview-open') throw new HttpError(interview.unverified.length > 0 ? `Some answers in the planning interview do not match anything you wrote in the chat (${interview.unverified.join(', ')}), so the plan cannot be approved. Answer those questions in the chat.` 
      : (interview.missingCandidates?.length ?? 0) > 0 ? `The planning interview does not yet cover every open point of the conversion report (${interview.missingCandidates?.length} left, for example: ${interview.missingCandidates?.[0].question}). Each one needs a question that you answer in the chat.`
      : `The planning interview is not finished: ${interview.open.length} question${interview.open.length === 1 ? ' is' : 's are'} still open. Answer them in the chat first.`, 409);
    res.json({ state: 'approved' });
  });
  // Hands the approved plan over: the same project becomes a Camunda build that runs the normal pipeline. Asked once, here, with the version and agentic choice.
  api.post('/projects/:slug/pega-to-camunda/build', (req, res) => {
    const slug = known(String(req.params.slug));
    if (!deps.startBuild) throw new HttpError('Building the Camunda application is not available here.', 501);
    const made = deps.startBuild(slug, req.body as Record<string, unknown> | undefined);
    res.status(made.created ? 201 : 200).json(made);
  });
  // Everything known about one connection of a workflow graph, put together from the files Studio holds. No agent is run.
  api.get('/projects/:slug/pega-to-camunda/edge', (req, res) => {
    const slug = known(String(req.params.slug));
    const workflow = typeof req.query.workflow === 'string' ? req.query.workflow : '';
    const edge = typeof req.query.edge === 'string' ? req.query.edge : '';
    if (!workflow || !edge) throw new HttpError('Say which connection you mean.', 400);
    const detail = buildEdgeDetail(deps.projectDir(slug), workflow, edge);
    if (!detail) throw new HttpError('That connection is not in the graph. Rebuild the graph and try again.', 404);
    res.json(detail);
  });
  // What the graph holds about one workflow, step or rule: its plain English and its XML, read from the project's own output on demand.
  api.get('/projects/:slug/pega-to-camunda/item', (req, res) => {
    const slug = known(String(req.params.slug));
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    if (!id) throw new HttpError('Say which item you mean.', 400);
    res.json(pegaItemDetail(deps.projectDir(slug), id, targetOf(slug)));
  });
  // The mind map: the whole export as one compact tree (application, categories, flows with their steps, rules, records) with secondary links.
  api.get('/projects/:slug/pega-to-camunda/mindmap', (req, res) => {
    const slug = known(String(req.params.slug));
    res.json(buildMindMap(deps.projectDir(slug), slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase())));
  });
  // The conversion report: every modelled rule, what it becomes in Camunda and why, counted from the graph (also written under docs/).
  api.get('/projects/:slug/pega-to-camunda/conversion-report', (req, res) => {
    const slug = known(String(req.params.slug));
    res.json(pegaConversionReport(deps.projectDir(slug), slug, targetOf(slug)));
  });
  // The checks on the export (version, records read, what it contains, do the sources agree), computed now from the graph and the documents added so far.
  api.get('/projects/:slug/pega-to-camunda/checks', async (req, res) => {
    const r = await call(known(String(req.params.slug)), 'checks');
    if (!r.ok) throw new HttpError(r.status === 404 ? 'No checks yet. Build the graph first.' : 'The checks could not be read.', passedOn(r.status));
    res.json(await r.json());
  });
  api.get('/projects/:slug/pega-to-camunda/report', async (req, res) => {
    const r = await call(known(String(req.params.slug)), 'report');
    if (!r.ok) throw new HttpError(r.status === 404 ? 'No report yet. Build the graph first.' : 'The report could not be read.', passedOn(r.status));
    res.type('text/markdown').send(await r.text());
  });
  api.get('/projects/:slug/pega-to-camunda/graph', async (req, res) => {
    const r = await call(known(String(req.params.slug)), 'graph');
    if (!r.ok) throw new HttpError(r.status === 404 ? 'No graph yet. Run the build first.' : 'The graph could not be read.', passedOn(r.status));
    res.type('application/json').send(Buffer.from(await r.arrayBuffer()));
  });
}
