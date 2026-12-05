import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findPython, PYTHON_MISSING_TEXT, type PythonCommand } from './python.js';
import type { BundleEntry, BundleSummary, SecretChange, DocumentFinding, DocumentReport, DocumentVerdict, UploadKind } from '../../shared/types.js';
import type { BundleLimits, ExtractedBundle } from './bundle.js';

/**
 * What a file is checked as: a requirements document, an organization document (Rules), a file of a UI template (Frontend group), a
 * backend reference file (Backend skills group: code, SQL, configuration), or part of a Camunda 7 project (no requirements wording is
 * looked for). Template and reference code is data: read as text, flagged for loads from other sites, eval and started programs, never run.
 */
export type GuardKind = UploadKind | 'migration' | 'template' | 'reference';

export const CHECK_FAILED_MESSAGE = 'Studio could not check this file, so it was not uploaded.';

/** A first run after a start of the computer can take close to 20 seconds (Python and its libraries are read cold, often scanned by antivirus), and up to three files are checked at once. */
const TIMEOUT_MS = 60_000;
const TOOK_TOO_LONG = 'The checker took too long.';
const MAX_OUTPUT = 64 * 1024;
const CONCURRENCY = 3;
const MAX_FINDINGS = 30;
const MAX_MESSAGE = 400;
const MAX_EXCERPT = 120;
/** The most secrets one finding lists, and the longest example shown for one (the checker's own limit is lower). */
const MAX_CHANGES = 100;
const MAX_CHANGE_TEXT = 200;
const MAX_LIST = 30;
const MAX_ITEM = 80;
const MAX_PATH = 260;
const SEVERITIES = ['block', 'warn', 'note'] as const;
const RANK: Record<DocumentVerdict, number> = { ok: 0, warn: 1, block: 2 };

export interface GuardOptions {
  /** The repository holding .claude/skills/orkest-core/scripts/document_guard.py and, usually, its .venv. */
  repoRoot: string;
  /** Replaced in tests; the real spawn otherwise. */
  spawnImpl?: typeof spawn;
  timeoutMs?: number;
  /** Replaced in tests; the shared Python lookup otherwise (ORKEST_PYTHON, .venv, py -3, python3, python). */
  python?: (repoRoot: string) => PythonCommand | null;
}

export interface FileToCheck {
  name: string;
  buffer: Buffer;
}

export const PYTHON_MISSING_FINDING = 'python-missing';

const failed = (name: string, finding: { id: string; message: string } = { id: 'check-failed', message: CHECK_FAILED_MESSAGE }): DocumentReport => ({
  name,
  verdict: 'block',
  findings: [{ id: finding.id, severity: 'block', message: finding.message }],
  looksLikeBrd: null,
});

const defaultPython = (repoRoot: string): PythonCommand | null => findPython(repoRoot).found;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const cut = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) return null;
  return value.slice(0, MAX_LIST).map((v) => cut(v, MAX_ITEM));
}

/** The secrets a finding lists, kept only when each one is plain words and numbers: nothing else from the checker's answer is passed on. */
function parseChanges(items: unknown): SecretChange[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((c) => {
    if (!isRecord(c) || typeof c.kind !== 'string' || typeof c.masked !== 'string' || typeof c.becomes !== 'string') return [];
    if (c.line !== null && (typeof c.line !== 'number' || !Number.isInteger(c.line) || c.line < 1)) return [];
    return [{ kind: cut(c.kind, 64), line: c.line as number | null, masked: cut(c.masked, MAX_EXCERPT), becomes: cut(c.becomes, MAX_CHANGE_TEXT), ...(typeof c.file === 'string' ? { file: cut(c.file, MAX_PATH) } : {}) }];
  }).slice(0, MAX_CHANGES);
}

function parseFindings(items: unknown): DocumentFinding[] | null {
  if (!Array.isArray(items)) return null;
  const findings: DocumentFinding[] = [];
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.message !== 'string') return null;
    const severity = SEVERITIES.find((s) => s === item.severity);
    if (!severity || (item.excerpt !== undefined && typeof item.excerpt !== 'string')) return null;
    if (findings.length < MAX_FINDINGS) {
      const changes = parseChanges(item.changes);
      findings.push({
        id: cut(item.id, 64), severity, message: cut(item.message, MAX_MESSAGE),
        ...(item.excerpt !== undefined ? { excerpt: cut(item.excerpt, MAX_EXCERPT) } : {}),
        ...(typeof item.redactable === 'boolean' ? { redactable: item.redactable } : {}),
        ...(changes.length > 0 ? { changes } : {}),
      });
    }
  }
  return findings;
}

const worst = (findings: DocumentFinding[], start: DocumentVerdict): DocumentVerdict => {
  let verdict = start;
  for (const f of findings) {
    const level: DocumentVerdict = f.severity === 'note' ? 'ok' : f.severity;
    if (RANK[level] > RANK[verdict]) verdict = level;
  }
  return verdict;
};

const ENTRY_TYPES = ['image', 'text', 'document', 'file'] as const;
const MAX_IGNORED = 200;

/** The bundle part of a report; null for anything that is not exactly the checker's shape. Every number and name is checked, never trusted. */
function parseBundle(value: unknown, maxEntries: number): BundleSummary | null {
  if (!isRecord(value) || !Array.isArray(value.entries) || !Array.isArray(value.ignored) || !isRecord(value.counts)) return null;
  if (value.entries.length > maxEntries) return null;
  const entries: BundleEntry[] = [];
  for (const raw of value.entries) {
    if (!isRecord(raw) || typeof raw.path !== 'string' || typeof raw.size !== 'number' || !(raw.size >= 0)) return null;
    const type = ENTRY_TYPES.find((t) => t === raw.type);
    const findings = parseFindings(raw.findings);
    if (!type || !findings || (raw.verdict !== 'ok' && raw.verdict !== 'warn' && raw.verdict !== 'block')) return null;
    entries.push({ path: cut(raw.path, MAX_PATH), size: raw.size, type, verdict: worst(findings, raw.verdict), findings });
  }
  const ignored: BundleSummary['ignored'] = [];
  for (const raw of value.ignored.slice(0, MAX_IGNORED)) {
    if (!isRecord(raw) || typeof raw.path !== 'string' || typeof raw.reason !== 'string') return null;
    ignored.push({ path: cut(raw.path, MAX_PATH), reason: cut(raw.reason, MAX_MESSAGE) });
  }
  const { documents, text, images } = value.counts;
  const numbers = [documents, text, images, value.keptCount, value.totalBytes, value.ignoredCount];
  if (!numbers.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return null;
  const maybe = (v: unknown): string | null | undefined => (v === null ? null : typeof v === 'string' ? cut(v, MAX_PATH) : undefined);
  const topFolder = maybe(value.topFolder);
  const suggestedName = maybe(value.suggestedName);
  if (topFolder === undefined || suggestedName === undefined) return null;
  return {
    entries, ignored, ignoredCount: value.ignoredCount as number,
    counts: { documents: documents as number, text: text as number, images: images as number },
    keptCount: value.keptCount as number, totalBytes: value.totalBytes as number, topFolder, suggestedName,
  };
}

/** Keeps only what Studio shows. Returns null for anything that is not exactly the checker's shape. */
function parseReport(name: string, raw: string, bundleMaxEntries?: number): DocumentReport | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data) || !Array.isArray(data.findings)) return null;
  if (data.verdict !== 'ok' && data.verdict !== 'warn' && data.verdict !== 'block') return null;
  const findings = parseFindings(data.findings);
  if (!findings) return null;
  let bundle: BundleSummary | undefined;
  if (bundleMaxEntries !== undefined) {
    const parsed = parseBundle(data.bundle, bundleMaxEntries);
    if (!parsed) return null;
    bundle = parsed;
  }
  let looksLikeBrd: DocumentReport['looksLikeBrd'] = null;
  if (data.looksLikeBrd !== null && data.looksLikeBrd !== undefined) {
    const l = data.looksLikeBrd;
    if (!isRecord(l) || typeof l.score !== 'number' || !(l.score >= 0 && l.score <= 1)) return null;
    const found = stringList(l.found);
    const missing = stringList(l.missing);
    if (!found || !missing) return null;
    looksLikeBrd = { score: l.score, found, missing };
  }
  // A verdict is never milder than the worst finding, nor (for a zip) than the worst of its files.
  let verdict = worst(findings, data.verdict);
  for (const entry of bundle?.entries ?? []) if (RANK[entry.verdict] > RANK[verdict]) verdict = entry.verdict;
  return { name, verdict, findings, looksLikeBrd, ...(bundle ? { bundle } : {}) };
}

/** An extension that is safe to put in a file name: letters and digits only, or nothing. */
function neutralExtension(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '';
}

function runChecker(python: PythonCommand, file: string, kind: GuardKind | 'bundle' | null, opts: GuardOptions, extra: string[] = [], maxOutput = MAX_OUTPUT, timeoutMs = opts.timeoutMs ?? TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const script = path.join(opts.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'document_guard.py');
    const child = (opts.spawnImpl ?? spawn)(python.file, [...python.args, script, '--file', file, ...(kind === null ? [] : ['--kind', kind]), ...extra], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '';
    let done = false;
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(out);
    };
    const timer = setTimeout(() => finish(new Error(TOOK_TOO_LONG)), timeoutMs);
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
      if (out.length > maxOutput) finish(new Error('The checker printed too much.'));
    });
    // Nothing the checker prints elsewhere is kept: only its one verdict on stdout is read.
    child.stderr?.resume();
    child.on('error', (error) => finish(error));
    child.on('close', (code) => finish(code === 0 ? null : new Error('The checker stopped with an error.')));
  });
}

async function checkOne(file: FileToCheck, kind: GuardKind, opts: GuardOptions): Promise<DocumentReport> {
  let dir: string | null = null;
  const python = (opts.python ?? defaultPython)(opts.repoRoot);
  if (!python) return failed(file.name, { id: PYTHON_MISSING_FINDING, message: PYTHON_MISSING_TEXT });
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), `studio-check-${crypto.randomBytes(4).toString('hex')}-`));
    const target = path.join(dir, `document${neutralExtension(file.name)}`);
    fs.writeFileSync(target, file.buffer, { flag: 'wx', mode: 0o600 });
    // A run that only ran out of time is tried once more: the second run is warm. Any other problem is a block at once.
    const raw = await runChecker(python, target, kind, opts).catch((error: unknown) => (error instanceof Error && error.message === TOOK_TOO_LONG ? runChecker(python, target, kind, opts) : Promise.reject(error)));
    return parseReport(file.name, raw) ?? failed(file.name);
  } catch {
    return failed(file.name);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Checks each file with the repository's document checker, a local program: nothing leaves the computer.
 * Any problem at all (no Python, a crash, a timeout, an answer of the wrong shape) is reported as a block, so a file
 * that could not be checked is never uploaded. Only the checker's masked findings are kept; the file's text never is.
 */
export async function checkDocuments(files: FileToCheck[], kind: GuardKind, opts: GuardOptions): Promise<DocumentReport[]> {
  const reports: DocumentReport[] = new Array(files.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < files.length; i = next++) reports[i] = await checkOne(files[i], kind, opts);
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
  return reports;
}

/** A zip (a Pega export) can be large: it is given as long as a whole BRD zip gets. */
const REDACT_TIMEOUT_MS = 120_000;

/** What a cleaned copy of a text file is: its bytes, with every secret replaced by an example, and the list of what changed. */
export interface Redacted { buffer: Buffer; changes: SecretChange[] }

/**
 * A copy of a plain text file with every secret replaced by an example of the same shape (the checker's `--redact-to`, from the rules in
 * guard_rules.json). The original is never changed. Null when the file cannot be cleaned (not plain text, no Python, a crash): the caller then
 * keeps asking the person, it never saves a file it believes still holds a secret as if it were clean.
 */
export async function redactDocument(file: FileToCheck, opts: GuardOptions): Promise<Redacted | null> {
  const python = (opts.python ?? defaultPython)(opts.repoRoot);
  if (!python) return null;
  let dir: string | null = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), `studio-redact-${crypto.randomBytes(4).toString('hex')}-`));
    const source = path.join(dir, `document${neutralExtension(file.name)}`);
    const target = path.join(dir, 'cleaned');
    fs.writeFileSync(source, file.buffer, { flag: 'wx', mode: 0o600 });
    const raw = await runChecker(python, source, null, opts, ['--redact-to', target], MAX_OUTPUT, opts.timeoutMs ?? REDACT_TIMEOUT_MS);
    const answer: unknown = JSON.parse(raw);
    if (!isRecord(answer) || answer.redacted !== true) return null;
    return { buffer: fs.readFileSync(target), changes: parseChanges(answer.changes) };
  } catch {
    return null;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Scans one file with the antivirus on this computer (Microsoft Defender, ClamAV) and nothing else: for a file the document checker does not otherwise
 * read, such as a Pega export zip. Any problem (no Python, a crash, a timeout, an answer of the wrong shape) is a block, never an ok.
 */
export async function scanMalware(file: FileToCheck, opts: GuardOptions): Promise<DocumentReport> {
  const python = (opts.python ?? defaultPython)(opts.repoRoot);
  if (!python) return failed(file.name, { id: PYTHON_MISSING_FINDING, message: PYTHON_MISSING_TEXT });
  let dir: string | null = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), `studio-scan-${crypto.randomBytes(4).toString('hex')}-`));
    const target = path.join(dir, `document${neutralExtension(file.name)}`);
    fs.writeFileSync(target, file.buffer, { flag: 'wx', mode: 0o600 });
    const raw = await runChecker(python, target, null, opts, ['--av-scan'], MAX_OUTPUT, opts.timeoutMs ?? REDACT_TIMEOUT_MS);
    return parseReport(file.name, JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), looksLikeBrd: null })) ?? failed(file.name);
  } catch {
    return failed(file.name);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The most a zip's report may print: one entry per file, each with its findings. */
const BUNDLE_MAX_OUTPUT = 4 * 1024 * 1024;
const BUNDLE_TIMEOUT_MS = 120_000;

export interface BundleCheck {
  report: DocumentReport;
  /** The kept, checked files, left in a temporary folder; null when anything blocked. The caller must call its `cleanup`. */
  extracted: ExtractedBundle | null;
}

/** What a zip holds: a BRD folder (requirements) or a Camunda 7 project (migration). The checker keeps different file types for each. */
export type BundleEntries = 'requirements' | 'migration';

/** A project has far more files and folders than a BRD. The same numbers are MIGRATION_LIMITS in .claude/skills/orkest-core/scripts/document_guard.py, which raises the limits to them. */
export const MIGRATION_BUNDLE_LIMITS = { maxEntries: 20_000, maxDepth: 12 };

/**
 * Checks a zip of a BRD folder (or of a Camunda 7 project, with `entries: 'migration'`) with the repository's document checker: every
 * entry gets the checks of a direct upload, and the kept ones are left in a private temporary folder, only when nothing blocked.
 * A failure of any kind is a block, never an ok.
 */
export async function checkBundle(file: FileToCheck, limits: BundleLimits, opts: GuardOptions, entries: BundleEntries = 'requirements'): Promise<BundleCheck> {
  const python = (opts.python ?? defaultPython)(opts.repoRoot);
  if (!python) return { report: failed(file.name, { id: PYTHON_MISSING_FINDING, message: PYTHON_MISSING_TEXT }), extracted: null };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `studio-bundle-${crypto.randomBytes(4).toString('hex')}-`));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const zip = path.join(dir, 'bundle.zip');
    const out = path.join(dir, 'files');
    fs.writeFileSync(zip, file.buffer, { flag: 'wx', mode: 0o600 });
    const raw = await runChecker(python, zip, 'bundle', opts, ['--extract-to', out, '--limits-json', JSON.stringify(limits), ...(entries === 'migration' ? ['--entries', 'migration'] : [])], BUNDLE_MAX_OUTPUT, opts.timeoutMs ?? BUNDLE_TIMEOUT_MS);
    const report = parseReport(file.name, raw, entries === 'migration' ? Math.max(limits.maxEntries, MIGRATION_BUNDLE_LIMITS.maxEntries) : limits.maxEntries);
    if (!report) throw new Error('The checker answered in a form Studio does not know.');
    if (report.verdict === 'block') {
      cleanup();
      return { report, extracted: null };
    }
    const paths = (report.bundle?.entries ?? []).filter((e) => e.verdict !== 'block').map((e) => e.path);
    return { report, extracted: { dir: out, paths, topFolder: report.bundle?.topFolder ?? null, cleanup } };
  } catch {
    cleanup();
    return { report: failed(file.name), extracted: null };
  }
}
