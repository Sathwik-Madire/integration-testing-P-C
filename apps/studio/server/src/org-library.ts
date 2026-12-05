import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DocumentReport, DocumentVerdict, OrgEntry, OrgGroupId, OrgLeftOut, OrgLibrary } from '../../shared/types.js';
import { HttpError } from './errors.js';
import { isBelow } from './safe-path.js';
import { leftOutFolder, splitLeftOut } from '../../shared/template.js';
import { readZip, type ZipReadLimits } from './zip-read.js';
import type { GuardKind } from './guardrails.js';
import { GROUP_EXTENSIONS, sanitizeFileName } from './uploads.js';

/** The groups of the library. The labels and purposes are what Settings shows and what the run's prompt is built from. */
export const ORG_GROUPS: { id: OrgGroupId; label: string; purpose: string; promptRule: string }[] = [
  {
    id: 'backend-skills',
    label: 'Backend skills',
    purpose: 'How your backend code is written: standards, libraries, layout, code patterns and database conventions.',
    promptRule: 'read before stages 3, 4 and 6 and followed when planning and implementing the backend and the database, including reusable code patterns, configuration conventions and SQL and database standards',
  },
  {
    id: 'frontend',
    label: 'Frontend',
    purpose: 'Your design system, brand guide, logos or a UI template. The screens are built on it.',
    promptRule: 'read before stage 7 and applied to the screens: colours, typography, logo, tone of voice, company name and legal text; a UI template (source files, components, styles) is the base the screens are built on',
  },
  {
    id: 'rules',
    label: 'Rules',
    purpose: 'Company rules every stage must follow, such as naming, security or compliance. A rule that clashes with the requirements is raised as a question.',
    promptRule: 'binding on every stage; a rule that clashes with the BRD becomes an open question, never a silent choice; every stage review says how each rule was met',
  },
];

const GROUP_IDS: string[] = ORG_GROUPS.map((g) => g.id);

/** The three group folders, in their fixed order. */
export const ORG_GROUP_IDS: OrgGroupId[] = ORG_GROUPS.map((g) => g.id);

/** `group/name`: how a project's set and the run's notes name one item of the library. */
export const itemKey = (group: string, name: string): string => `${group}/${name}`;

/** Splits `group/name` into its parts, or null when it is not a well-formed item name (an unknown group, no name, a path, a dot name). */
export function parseItem(item: unknown): { group: OrgGroupId; name: string } | null {
  if (typeof item !== 'string') return null;
  const slash = item.indexOf('/');
  if (slash <= 0) return null;
  const group = item.slice(0, slash);
  const name = item.slice(slash + 1);
  if (!GROUP_IDS.includes(group)) return null;
  if (name === '' || name.length > 200 || name.includes('/') || name.includes(String.fromCharCode(92)) || [...name].some((c) => c.charCodeAt(0) < 32) || name.startsWith('.')) return null;
  return { group: group as OrgGroupId, name };
}

/** How the document check treats a group's files: Frontend as a UI template, Backend skills as reference code, Rules as organization documents. */
export const guardKindOf = (group: string): GuardKind => (group === 'frontend' ? 'template' : group === 'backend-skills' ? 'reference' : 'organization');

/** Files that can run code on their own. A group takes the ones its working material is made of (a page, a component, a Java or SQL file) as text to read; the rest, and every program, shell or batch script and archive, are refused in every group. */
export const SCRIPT_EXTENSIONS = [
  '.py', '.pyw', '.js', '.mjs', '.cjs', '.ts', '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.wsf',
  '.jar', '.exe', '.dll', '.com', '.msi', '.rb', '.pl', '.php', '.lua', '.scr',
];

/** The archive type the library accepts: a zip is unpacked in memory into the same files a folder upload would send. */
export const ARCHIVE_EXTENSION = '.zip';
export const isArchiveName = (name: string): boolean => path.extname(name).toLowerCase() === ARCHIVE_EXTENSION;

/** Unpacking limits for one library zip. Dependency and build folders are skipped before they are unpacked, so they do not count. */
export const archiveLimits = (limits: { maxFiles: number; maxFileBytes: number }): ZipReadLimits => ({
  maxEntries: Math.max(limits.maxFiles * 40, 20000),
  maxEntryBytes: limits.maxFileBytes,
  maxTotalBytes: Math.max(limits.maxFileBytes * 10, 200 * 1024 * 1024),
  maxRatio: 200,
});

const hiddenPath = (p: string): boolean => p.split('/').some((s) => s.startsWith('.'));

/**
 * Replaces every zip in an upload by its files. Hidden files and dependency or build folders are left out (and counted).
 * A zip with one top folder keeps it as the item's name; one that holds files at its top is put in a folder named after the zip,
 * so a React template or a skill stays one item. Anything else in the upload is passed through untouched.
 */
export function expandArchives(files: IncomingEntry[], limits: ZipReadLimits): { files: IncomingEntry[]; leftOut: OrgLeftOut } {
  const out: IncomingEntry[] = [];
  const folders = new Set<string>();
  let count = 0;
  for (const file of files) {
    const base = file.relativePath.split(/[\/]/).pop() ?? file.relativePath;
    if (!isArchiveName(base)) { out.push(file); continue; }
    const entries = readZip(base, file.buffer, limits, (entry) => {
      if (hiddenPath(entry)) return true;
      const folder = leftOutFolder(entry);
      if (folder === null) return false;
      count += 1;
      folders.add(folder);
      return true;
    });
    // A file with nothing in it has nothing to read; it never makes the whole zip fail.
    const filled = entries.filter((e) => e.data.length > 0);
    if (filled.length === 0) throw new HttpError(`"${base}" holds no files this library can use.`, 400);
    const tops = new Set(filled.map((e) => (e.path.includes('/') ? e.path.split('/')[0] : '')));
    const single = tops.size === 1 && !tops.has('');
    const wrap = single ? '' : `${base.slice(0, base.length - ARCHIVE_EXTENSION.length)}/`;
    for (const e of filled) out.push({ relativePath: `${wrap}${e.path}`, buffer: e.data, origin: base });
  }
  return { files: out, leftOut: { count, folders: [...folders] } };
}

const META_FILE = '.library.json';
const SKILL_FILE = 'SKILL.md';
const MAX_DEPTH = 6;

export interface IncomingEntry {
  /** The file's name, or its path inside a chosen folder. */
  relativePath: string;
  buffer: Buffer;
  /** The zip this file was unpacked from, when it was. */
  origin?: string;
}

export interface PreparedFile {
  /** Cleaned path inside the group, with `/` separators. */
  relativePath: string;
  buffer: Buffer;
}

export interface SyncResult {
  added: string[];
  removed: string[];
  changed: string[];
  /** What the copy holds now, one `group/name@fingerprint` each, read from the same files that were copied. */
  fingerprints: string[];
}

interface Meta {
  [key: string]: { addedAt: string; check: { verdict: DocumentVerdict; findingIds: string[] } };
}

const RANK: Record<DocumentVerdict, number> = { ok: 0, warn: 1, block: 2 };

function walk(dir: string, prefix = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name), `${prefix}${e.name}/`) : e.isFile() ? [`${prefix}${e.name}`] : []);
}

function fingerprintOf(entryPath: string): string {
  const hash = crypto.createHash('sha256');
  const files = fs.statSync(entryPath).isDirectory() ? walk(entryPath).sort() : [''];
  for (const relative of files) {
    hash.update(`${relative}\0`);
    hash.update(fs.readFileSync(relative === '' ? entryPath : path.join(entryPath, relative)));
  }
  return hash.digest('hex').slice(0, 12);
}

const visible = (dir: string): fs.Dirent[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.') && (e.isFile() || e.isDirectory())).sort((a, b) => a.name.localeCompare(b.name)) : [];

/**
 * The organization's own skills, design guidance and rules, kept once for every project in Studio's own folder.
 * Files here are only ever read as text by the coding agent; nothing in it is run, and scripts are refused.
 */
export class OrganizationStore {
  constructor(
    private readonly root: string,
    private readonly limits: { maxFiles: number; maxFileBytes: number },
  ) {}

  private groupDir(group: string): string {
    if (!GROUP_IDS.includes(group)) throw new HttpError('Choose one of the three groups: Backend skills, Frontend or Rules.', 400);
    return path.join(this.root, group);
  }

  private readMeta(): Meta {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(this.root, META_FILE), 'utf-8'));
      return typeof parsed === 'object' && parsed !== null ? (parsed as Meta) : {};
    } catch {
      return {};
    }
  }

  private writeMeta(meta: Meta): void {
    fs.mkdirSync(this.root, { recursive: true });
    const file = path.join(this.root, META_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(meta, null, 2));
    fs.renameSync(temporary, file);
  }

  /** What is stored, group by group. */
  list(): OrgLibrary {
    const meta = this.readMeta();
    return {
      groups: ORG_GROUPS.map(({ id, label, purpose }) => ({
        id, label, purpose,
        files: visible(path.join(this.root, id)).map((e): OrgEntry => {
          const target = path.join(this.root, id, e.name);
          const stat = fs.statSync(target);
          const inside = e.isDirectory() ? walk(target) : [];
          const known = meta[`${id}/${e.name}`];
          return {
            name: e.name,
            kind: e.isDirectory() ? 'folder' : 'file',
            fileCount: e.isDirectory() ? inside.length : 1,
            size: e.isDirectory() ? inside.reduce((sum, f) => sum + fs.statSync(path.join(target, f)).size, 0) : stat.size,
            addedAt: known?.addedAt ?? stat.mtime.toISOString(),
            check: known?.check ?? { verdict: 'ok', findingIds: [] },
            // The projects an item is added to belong to the projects, not to the library; the route that answers fills this in.
            projects: [],
          };
        }),
      })),
      projects: [],
    };
  }

  /** Every item that is stored now, as `group/name`. */
  itemKeys(): string[] {
    return ORG_GROUPS.flatMap(({ id }) => visible(path.join(this.root, id)).map((e) => itemKey(id, e.name)));
  }

  /** Whether this exact `group/name` is stored. */
  has(item: string): boolean {
    const parsed = parseItem(item);
    return parsed !== null && visible(path.join(this.root, parsed.group)).some((e) => e.name === parsed.name);
  }

  /** Drops the files of dependency and build folders (node_modules, dist, .git ...) from a folder upload, in every group, and says what was left out. */
  leaveOut(group: string, files: IncomingEntry[]): { kept: IncomingEntry[]; leftOut: OrgLeftOut } {
    this.groupDir(group);
    return splitLeftOut(files);
  }

  /** Cleans and checks an upload without saving anything; throws a plain-language refusal for the first problem. */
  prepare(group: string, files: IncomingEntry[]): PreparedFile[] {
    this.groupDir(group);
    const allowed = GROUP_EXTENSIONS[group as OrgGroupId];
    if (files.length === 0) throw new HttpError('Choose at least one file or folder.', 400);
    if (files.length > this.limits.maxFiles) throw new HttpError(`That is ${files.length} files, and one upload takes up to ${this.limits.maxFiles}. Choose fewer files, or a smaller folder.`, 400);
    const prepared = files.map((file): PreparedFile => {
      const segments = file.relativePath.split(/[\\/]/).filter((s) => s !== '').map(sanitizeFileName);
      if (segments.length === 0 || segments.length > MAX_DEPTH) throw new HttpError(`"${file.relativePath}" cannot be saved.`, 400);
      const name = segments[segments.length - 1];
      const ext = path.extname(name).toLowerCase();
      if (SCRIPT_EXTENSIONS.includes(ext) && !allowed.includes(ext)) throw new HttpError(`"${name}" is a script. Scripts are not accepted here, so nothing was added. Remove it and try again.`, 400);
      if (!allowed.includes(ext)) {
        throw new HttpError(`"${name}" is not a supported type. Use ${allowed.map((e) => e.slice(1).toUpperCase()).join(', ')}.`, 400);
      }
      if (file.buffer.length === 0) throw new HttpError(`"${name}" is empty.`, 400);
      if (file.buffer.length > this.limits.maxFileBytes) throw new HttpError(`"${name}" is larger than ${Math.max(1, Math.round(this.limits.maxFileBytes / 1024 / 1024))} MB.`, 400);
      return { relativePath: segments.join('/'), buffer: file.buffer };
    });
    if (group === 'backend-skills') {
      for (const top of new Set(prepared.filter((p) => p.relativePath.includes('/')).map((p) => p.relativePath.split('/')[0]))) {
        if (!prepared.some((p) => p.relativePath === `${top}/${SKILL_FILE}`)) {
          throw new HttpError(`The folder "${top}" has no ${SKILL_FILE} at its top. A skill folder needs one, so nothing was added.`, 400);
        }
      }
    }
    return prepared;
  }

  /** Saves prepared files. `reports` holds the document check of each file, in the same order. A name already in the group is replaced. */
  add(group: string, prepared: PreparedFile[], reports: DocumentReport[]): string[] {
    const dir = this.groupDir(group);
    const tops = [...new Set(prepared.map((p) => p.relativePath.split('/')[0]))];
    const kept = visible(dir).filter((e) => !tops.includes(e.name)).reduce((sum, e) => sum + (e.isDirectory() ? walk(path.join(dir, e.name)).length : 1), 0);
    if (kept + prepared.length > this.limits.maxFiles) {
      throw new HttpError(`This group holds up to ${this.limits.maxFiles} files. Remove some first, then add these.`, 400);
    }
    const meta = this.readMeta();
    const root = path.resolve(dir);
    // Every target is checked before anything is removed, so a refused upload never costs the item it was to replace.
    const targets = prepared.map((file) => {
      const target = path.resolve(dir, ...file.relativePath.split('/'));
      if (!isBelow(target, root)) throw new HttpError(`"${file.relativePath}" cannot be saved.`, 400);
      return target;
    });
    for (const top of tops) fs.rmSync(path.join(dir, top), { recursive: true, force: true });
    prepared.forEach((file, i) => {
      const target = targets[i];
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.buffer);
    });
    const addedAt = new Date().toISOString();
    for (const top of tops) {
      const own = reports.filter((_, i) => prepared[i].relativePath.split('/')[0] === top);
      const verdict = own.reduce<DocumentVerdict>((worst, r) => (RANK[r.verdict] > RANK[worst] ? r.verdict : worst), 'ok');
      meta[`${group}/${top}`] = { addedAt, check: { verdict, findingIds: [...new Set(own.flatMap((r) => r.findings.map((f) => f.id)))] } };
    }
    this.writeMeta(meta);
    return tops;
  }

  remove(group: string, name: string): void {
    const dir = this.groupDir(group);
    if (!visible(dir).some((e) => e.name === name)) throw new HttpError('That item is not in the library.', 404);
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    const meta = this.readMeta();
    delete meta[`${group}/${name}`];
    this.writeMeta(meta);
  }

  /** One `group/name@fingerprint` per stored entry (or per entry named in `items`); it differs whenever an entry's name or content does. */
  fingerprints(items?: string[]): string[] {
    const wanted = items === undefined ? null : new Set(items);
    return ORG_GROUPS.flatMap(({ id }) => visible(path.join(this.root, id))
      .filter((e) => wanted === null || wanted.has(itemKey(id, e.name)))
      .map((e) => `${id}/${e.name}@${fingerprintOf(path.join(this.root, id, e.name))}`));
  }

  /**
   * Makes `<destination>/<group>/` match the library, or only the items named in `items` (one `group/name` each; one the library no longer
   * holds is skipped), and says what that changed. With no items, nothing is copied and no group folder is made. Anything else inside the destination is left alone.
   */
  syncInto(destination: string, items?: string[]): SyncResult {
    const result: SyncResult = { added: [], removed: [], changed: [], fingerprints: [] };
    const chosen = items === undefined ? null : new Set(items);
    for (const { id } of ORG_GROUPS) {
      const from = path.join(this.root, id);
      const to = path.join(destination, id);
      const wanted = visible(from).map((e) => e.name).filter((n) => chosen === null || chosen.has(itemKey(id, n)));
      if (wanted.length === 0 && !fs.existsSync(to)) continue;
      fs.mkdirSync(to, { recursive: true });
      const present = fs.readdirSync(to);
      for (const name of present.filter((n) => !wanted.includes(n))) {
        fs.rmSync(path.join(to, name), { recursive: true, force: true });
        result.removed.push(`${id}/${name}`);
      }
      for (const name of wanted) {
        const copy = path.join(to, name);
        const exists = present.includes(name);
        const fingerprint = fingerprintOf(path.join(from, name));
        result.fingerprints.push(`${id}/${name}@${fingerprint}`);
        if (exists && fingerprintOf(copy) === fingerprint) continue;
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(path.join(from, name), copy, { recursive: true });
        (exists ? result.changed : result.added).push(`${id}/${name}`);
      }
      // A group the project follows nothing of leaves no empty folder behind.
      if (wanted.length === 0) fs.rmSync(to, { recursive: true, force: true });
    }
    return result;
  }
}
