import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Engine, ModelFileKind, ModelStageVersions, ModelVersion, ModelVersionFile } from '../../shared/types.js';
import { stagesFor, titleCase, VERSIONS_DIR } from './engines.js';
import { realPathBelow } from './safe-path.js';
import type { GenerationState, StateVersion } from './stages.js';

/**
 * Saved versions of the model stages. The pipeline copies every model file of a version (process, decision table,
 * form) to `versions/<stage>/v<N>/`, keeping each file's path relative to the project, and writes a MANIFEST.json
 * beside them. Studio only reads that: nothing here writes a project file.
 */
export const VERSIONS_FOLDER = VERSIONS_DIR;

const KINDS: Record<string, ModelFileKind> = { '.bpmn': 'diagram', '.dmn': 'decision', '.form': 'form' };
const KIND_TITLES: Record<ModelFileKind, string> = { diagram: 'Process diagram', decision: 'Decision table', form: 'Task form' };
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const humanize = (stem: string) => titleCase(stem.replace(/[-_]+/g, ' ').trim());
const kindOf = (rel: string): ModelFileKind | undefined => KINDS[path.posix.extname(rel).toLowerCase()];
const sha256Of = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function fileEntry(rel: string, readablePath: string): ModelVersionFile | null {
  const kind = kindOf(rel);
  if (kind === undefined) return null;
  const ext = path.posix.extname(rel);
  return { name: path.posix.basename(rel), title: `${KIND_TITLES[kind]}: ${humanize(path.posix.basename(rel, ext))}`, kind, sourcePath: rel, path: readablePath };
}

/** A path from a manifest that stays inside the project: relative, no `..`, no drive or leading slash. */
function safeRelative(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || value.includes('\\')) return null;
  const rel = path.posix.normalize(value);
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel === '..' || rel.split('/').includes('..')) return null;
  return rel;
}

interface Manifest {
  partial?: unknown;
  note?: unknown;
  sha256Recorded?: unknown;
  name?: unknown;
  createdAt?: unknown;
  approvedAt?: unknown;
  approvedBy?: unknown;
  files?: unknown;
}

function readJson(projectDir: string, abs: string, limit: number): unknown {
  try {
    const real = realPathBelow(projectDir, abs);
    if (fs.statSync(real).size > limit) return null;
    return JSON.parse(fs.readFileSync(real, 'utf-8'));
  } catch {
    return null;
  }
}

/** True for a regular file (not a link) that lies below the project and is small enough to be served. */
function usableFile(projectDir: string, abs: string): boolean {
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return false;
    const stat = fs.statSync(realPathBelow(projectDir, abs));
    return stat.isFile() && stat.size <= MAX_FILE_BYTES;
  } catch {
    return false;
  }
}

/** The live model files below a project-relative folder, at any depth, as project-relative paths. Links are not followed. */
export function scanModelFiles(projectDir: string, folder: string, maxFiles = 500): string[] {
  const found: string[] = [];
  const walk = (rel: string, depth: number) => {
    if (depth > 8 || found.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(projectDir, ...rel.split('/')), { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = `${rel}/${e.name}`;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(child, depth + 1);
      else if (e.isFile() && kindOf(child) !== undefined) found.push(child);
    }
  };
  walk(folder, 0);
  return found;
}

const hashCache = new Map<string, { stamp: string; sha: string }>();
/** SHA-256 of a live file; reused while its size and modification time are unchanged. */
function liveSha(abs: string): string | null {
  try {
    const stat = fs.statSync(abs);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    const hit = hashCache.get(abs);
    if (hit?.stamp === stamp) return hit.sha;
    const sha = sha256Of(abs);
    hashCache.set(abs, { stamp, sha });
    return sha;
  } catch {
    return null;
  }
}

interface Saved {
  version: ModelVersion;
  /** Manifest hashes by project-relative path; empty for an older single-file version. */
  hashes: Map<string, string>;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function savedVersion(projectDir: string, stageId: string, entry: StateVersion): Saved | null {
  const folderRel = `${VERSIONS_FOLDER}/${stageId}/v${entry.version}`;
  const manifest = readJson(projectDir, path.join(projectDir, ...folderRel.split('/'), 'MANIFEST.json'), MAX_MANIFEST_BYTES) as Manifest | null;
  const base = { stageId, version: entry.version, status: entry.status ?? null, working: false, latest: false, differsFromLatest: false };
  if (manifest !== null && typeof manifest === 'object' && Array.isArray(manifest.files)) {
    const files: ModelVersionFile[] = [];
    const hashes = new Map<string, string>();
    let damaged = false;
    for (const listed of manifest.files as { path?: unknown; snapshot?: unknown; sha256?: unknown }[]) {
      const rel = safeRelative(listed?.path);
      if (rel === null) { damaged = true; continue; }
      // The engine records where the copy sits below the version folder (`snapshot`, relative to the models folder); without it the copy keeps the project path.
      const inside = listed.snapshot === undefined ? rel : safeRelative(listed.snapshot);
      if (inside === null) { damaged = true; continue; }
      const file = fileEntry(rel, `${folderRel}/${inside}`);
      if (file === null) continue; // not a model file
      if (!usableFile(projectDir, path.join(projectDir, ...folderRel.split('/'), ...inside.split('/')))) { damaged = true; continue; }
      files.push(file);
      // A version converted without a recorded hash has no trustworthy listed hash: its own bytes stand in for it.
      if (manifest.sha256Recorded === false) { try { hashes.set(rel, sha256Of(path.join(projectDir, ...folderRel.split('/'), ...inside.split('/')))); } catch { damaged = true; } }
      else if (typeof listed.sha256 === 'string') hashes.set(rel, listed.sha256);
    }
    if (files.length === 0 && !damaged) return null; // a version of a stage that holds no models (a plan)
    return {
      hashes,
      version: {
        ...base, files, partial: manifest.partial === true, damaged,
        note: text(manifest.note), hashUnrecorded: manifest.sha256Recorded === false,
        name: text(manifest.name) ?? entry.name ?? null,
        createdAt: text(manifest.createdAt) ?? entry.createdAt ?? null,
        approvedAt: text(manifest.approvedAt) ?? entry.approvedAt ?? null,
        approvedBy: text(manifest.approvedBy) ?? entry.approvedBy ?? null,
      },
    };
  }
  // An older project copied one file to .agents/artifacts/<stage>/<name>.<ext>: the main process only. Nothing else is invented.
  const legacyRel = safeRelative(entry.path);
  const legacy = legacyRel === null ? null : fileEntry(legacyRel, legacyRel);
  if (legacy === null || legacyRel === null || !usableFile(projectDir, path.join(projectDir, ...legacyRel.split('/')))) return null;
  return {
    hashes: new Map(),
    version: {
      ...base, files: [legacy], partial: true, damaged: false,
      name: entry.name ?? path.posix.basename(legacyRel, path.posix.extname(legacyRel)),
      createdAt: entry.createdAt ?? null, approvedAt: entry.approvedAt ?? null, approvedBy: entry.approvedBy ?? null,
    },
  };
}

function workingCopy(projectDir: string, stageId: string, live: string[], latest: Saved | null): ModelVersion | null {
  const files = live.map((rel) => fileEntry(rel, rel)).filter((f): f is ModelVersionFile => f !== null);
  if (files.length === 0) return null;
  const abs = (rel: string) => path.join(projectDir, ...rel.split('/'));
  let differs = false;
  if (latest !== null && latest.version.partial) {
    // Only some files were kept, and an older copy is named after the version, not the process: compare each kept file's bytes with the live files of the same kind.
    differs = latest.version.files.some((saved) => {
      let savedSha: string | null = null;
      try { savedSha = sha256Of(abs(saved.path)); } catch { /* unreadable: counts as different */ }
      return savedSha === null || !live.some((rel) => kindOf(rel) === saved.kind && liveSha(abs(rel)) === savedSha);
    });
  } else if (latest !== null) {
    const liveHashes = new Map(live.filter((rel) => kindOf(rel) !== undefined).map((rel) => [rel, liveSha(abs(rel))] as const));
    differs = latest.hashes.size !== liveHashes.size || [...latest.hashes].some(([rel, sha]) => liveHashes.get(rel) !== sha);
  }
  return {
    stageId, version: null, name: null, status: null, createdAt: null, approvedAt: null, approvedBy: null,
    working: true, latest: false, partial: false, damaged: false, differsFromLatest: differs, files,
    moreFilesThanLatest: latest !== null && latest.version.partial && files.length > latest.version.files.length,
  };
}

/**
 * The saved versions of every document stage of the engine that holds model files, each with the files of that
 * version, newest first, and the working copy last. `live` gives a stage's live model files, project-relative.
 * Which stages hold models is learned from the saved versions, never from stage ids.
 */
export function listModelVersions(projectDir: string, engine: Engine | null, state: GenerationState | null, live: (stageId: string) => string[]): ModelStageVersions[] {
  const defs = engine === null ? null : stagesFor(engine);
  if (defs === null || state === null) return [];
  const groups: ModelStageVersions[] = [];
  for (const def of defs) {
    if (def.kind !== 'document') continue;
    const entries = state.stages[def.id]?.versions;
    if (!Array.isArray(entries)) continue;
    const saved = [...entries].sort((a, b) => b.version - a.version)
      .map((entry) => savedVersion(projectDir, def.id, entry))
      .filter((s): s is Saved => s !== null);
    if (saved.length === 0) continue;
    saved[0].version.latest = true;
    const working = workingCopy(projectDir, def.id, live(def.id), saved[0]);
    groups.push({ stageId: def.id, versions: [...saved.map((s) => s.version), ...(working ? [working] : [])] });
  }
  return groups;
}
