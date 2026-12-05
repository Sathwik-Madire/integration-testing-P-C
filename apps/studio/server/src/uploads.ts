import fs from 'node:fs';
import path from 'node:path';
import type { OrgGroupId, UploadedFile } from '../../shared/types.js';
import type { ExtractedBundle } from './bundle.js';
import { HttpError } from './errors.js';

/** Must match SUPPORTED_EXTS in .claude/skills/orkest-core/scripts/graph_common.py (a test enforces it). */
export const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.doc', '.md', '.txt', '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.tiff'];

/** The organization's own brand, design and company files. Separate from requirements: they are read as context, never extracted into the graph. */
export const ORGANIZATION_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.svg', '.pdf', '.docx', '.doc', '.md', '.txt', '.json', '.css', '.csv'];

/**
 * The working material of each group goes beyond documents, but it is only ever data: the coding agent reads it as text, and neither
 * Studio nor the document check runs, builds or imports it. Scripts for a shell, programs, macro files and archives are in no list.
 * Every type here has a row in `codeExtTypes` of .claude/skills/orkest-core/scripts/guard_rules.json (or is an organization type), so it can be inspected.
 */
const DATA_TYPES = ['.yaml', '.yml', '.xml'];
/** Rules: company policy and standards, as documents, data or pages. */
export const RULES_EXTENSIONS = [...ORGANIZATION_EXTENSIONS, ...DATA_TYPES, '.html', '.htm'];
/** Backend skills: SKILL.md folders with references, plus reusable code, SQL and configuration, kept as reference text. */
export const BACKEND_EXTENSIONS = [...ORGANIZATION_EXTENSIONS, ...DATA_TYPES, '.properties', '.sql', '.java', '.kt', '.groovy', '.gradle', '.js', '.ts', '.py'];
/** Frontend: a brand guide, and a UI template's source (pages, components, styles), fonts and icons. */
export const FRONTEND_EXTENSIONS = [...ORGANIZATION_EXTENSIONS, ...DATA_TYPES, '.html', '.htm', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.vue', '.svelte', '.scss', '.sass', '.less', '.lock', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.otf'];

/** What each group of the library accepts. */
export const GROUP_EXTENSIONS: Record<OrgGroupId, string[]> = { rules: RULES_EXTENSIONS, 'backend-skills': BACKEND_EXTENSIONS, frontend: FRONTEND_EXTENSIONS };

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_NAME = 120;

export interface IncomingFile {
  originalname: string;
  buffer: Buffer;
}

/** A safe single file name, or throws. Never returns a path. */
export function sanitizeFileName(original: string): string {
  const base = original.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (cleaned === '' || WINDOWS_RESERVED.test(cleaned)) throw new HttpError(`"${original}" is not a usable file name.`, 400);
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, cleaned.length - ext.length);
  return stem.length + ext.length > MAX_NAME ? stem.slice(0, MAX_NAME - ext.length).trimEnd() + ext : cleaned;
}

export interface UploadKind {
  allowed: string[];
  /** What the files are called in messages. */
  noun: string;
  /** Whether one zip is accepted: a zip of the BRD folder for requirements, or of a Camunda 7 project for the migration. Every other kind refuses archives. */
  bundle?: boolean;
}

/** The one archive type accepted, and only for requirements: a zip of the BRD folder, checked entry by entry (see bundle.ts). */
export const BUNDLE_EXTENSION = '.zip';

const REQUIREMENTS: UploadKind = { allowed: ALLOWED_EXTENSIONS, noun: 'requirements', bundle: true };

export const isBundleName = (name: string): boolean => path.extname(name).toLowerCase() === BUNDLE_EXTENSION;

export function validateUploads(files: IncomingFile[], limits: { maxFiles: number; maxFileBytes: number; maxBundleBytes?: number }, kind: UploadKind = REQUIREMENTS): void {
  if (files.length === 0) throw new HttpError(`Choose at least one ${kind.noun} file.`, 400);
  if (files.length > limits.maxFiles) throw new HttpError(`Upload up to ${limits.maxFiles} files at a time.`, 400);
  if (kind.bundle && files.filter((f) => isBundleName(f.originalname)).length > 1) throw new HttpError('Upload one zip at a time.', 400);
  for (const file of files) {
    const name = sanitizeFileName(file.originalname);
    const ext = path.extname(name).toLowerCase();
    const bundle = kind.bundle === true && ext === BUNDLE_EXTENSION;
    if (!bundle && (ext === BUNDLE_EXTENSION || !kind.allowed.includes(ext))) {
      throw new HttpError(
        `"${name}" is not a supported type. ${kind === REQUIREMENTS ? 'Use PDF, Word, Markdown, text, an image or a zip of the BRD folder.' : `Use ${kind.allowed.filter((e) => e !== BUNDLE_EXTENSION).map((e) => e.slice(1).toUpperCase()).join(', ')}${kind.bundle ? ' or a zip of the project' : ''}.`}`,
        400,
      );
    }
    const max = bundle ? (limits.maxBundleBytes ?? limits.maxFileBytes) : limits.maxFileBytes;
    if (file.buffer.length === 0) throw new HttpError(`"${name}" is empty.`, 400);
    // 413 like the upload middleware's own refusal: a loose file over its limit can only reach here because the zip limit is higher.
    if (file.buffer.length > max) throw new HttpError(`A file is too large to upload: "${name}" is larger than ${Math.round(max / 1024 / 1024)} MB.`, 413);
  }
}

/** Folder names Studio keeps for itself inside BRD/<slug>/; a bundle never takes one. */
const RESERVED_FOLDERS = ['organization'];
const FALLBACK_FOLDER = 'requirements';

/** A clean relative path: `/` separators only, no empty, `.` or `..` part, and every part exactly as sanitizeFileName would write it. */
function assertCleanPath(relative: string): string[] {
  const parts = relative.split('/');
  const bad = parts.some((part) => {
    try {
      return sanitizeFileName(part) !== part;
    } catch {
      return true;
    }
  });
  if (bad || relative === '' || /^[A-Za-z]:/.test(relative)) throw new HttpError(`"${relative}" cannot be saved.`, 400);
  return parts;
}

/**
 * Saves a checked bundle under BRD/<slug>/, keeping its folders: BRD/<slug>/<top folder>/<path>, or BRD/<slug>/requirements/<path>
 * when the files do not share one top folder. Never overwrites (a taken folder name gets " (2)"). Every path is re-checked here and
 * must be a plain file inside the extracted folder; on any failure nothing is left behind. Names are relative to `dir`, in saved order.
 */
export function saveBundle(dir: string, bundle: ExtractedBundle): UploadedFile[] {
  const top = bundle.topFolder;
  const root = top !== null && !RESERVED_FOLDERS.includes(top.toLowerCase()) ? top : FALLBACK_FOLDER;
  const planned = bundle.paths.map((relative) => {
    const parts = assertCleanPath(relative);
    if (top !== null && (parts.length < 2 || parts[0] !== top)) throw new HttpError(`"${relative}" cannot be saved.`, 400);
    return { relative, inside: (top !== null ? parts.slice(1) : parts).join('/') };
  });
  const source = path.resolve(bundle.dir);
  const sources = planned.map((p) => {
    const from = path.resolve(source, p.relative);
    const info = fs.lstatSync(from, { throwIfNoEntry: false });
    if (path.dirname(from).slice(0, source.length) !== source || !info?.isFile()) throw new HttpError(`"${p.relative}" cannot be saved.`, 400);
    return from;
  });
  fs.mkdirSync(dir, { recursive: true });
  let name = root;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${root} (${n})`;
  const target = path.resolve(dir, name);
  try {
    return planned.map((p, i) => {
      const to = path.resolve(target, p.inside);
      if (!to.startsWith(target + path.sep)) throw new HttpError(`"${p.relative}" cannot be saved.`, 400);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(sources[i], to, fs.constants.COPYFILE_EXCL);
      return { name: `${name}/${p.inside}`, size: fs.statSync(to).size };
    });
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

function uniqueName(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 2; fs.existsSync(path.join(dir, candidate)); n++) candidate = `${stem} (${n})${ext}`;
  return candidate;
}

/** Saves validated files into `dir` (already inside BRD/<slug>/). Returns what was stored. */
export function saveUploads(dir: string, files: IncomingFile[]): UploadedFile[] {
  fs.mkdirSync(dir, { recursive: true });
  const root = path.resolve(dir);
  return files.map((file) => {
    const name = uniqueName(dir, sanitizeFileName(file.originalname));
    const target = path.resolve(dir, name);
    if (path.dirname(target) !== root) throw new HttpError(`"${file.originalname}" cannot be saved.`, 400);
    fs.writeFileSync(target, file.buffer, { flag: 'wx' });
    return { name, size: file.buffer.length };
  });
}
