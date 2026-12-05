import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgenticChoice, Engine, MigrationRequest, UploadedFile } from '../../shared/types.js';
import type { StudioConfig } from './config.js';
import { naturalCompare, type SourceFolder } from './bundle.js';
import { HttpError } from './errors.js';
import { ALLOWED_EXTENSIONS } from './uploads.js';
import { SLUG_PATTERN } from './slug.js';
import { currentActor } from './auth/actor.js';
import { itemKey, ORG_GROUP_IDS, parseItem } from './org-library.js';

/** A person's sign-in name as Studio accepts it in a member list. */
export const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
export const MAX_MEMBERS = 50;

/**
 * Who may open a project (audits DEPL-01 and STUDIO-03): an administrator, the person who created it, and the members that person (or an administrator) added.
 * A project made before the creator was recorded has none and stays open to every signed-in person until an administrator claims it.
 */
export function canAccessProject(meta: { createdBy?: string | null; members?: string[] }, username: string, admin: boolean): boolean {
  if (admin) return true;
  if (!meta.createdBy) return true;
  const me = username.toLowerCase();
  return meta.createdBy.toLowerCase() === me || (meta.members ?? []).some((m) => m.toLowerCase() === me);
}

export interface ProjectMeta {
  slug: string;
  name: string;
  /** The sign-in name of the person who created the project; absent or null for one made before this was recorded (open to everyone signed in). */
  createdBy?: string | null;
  /** Sign-in names of the other people who may open it. The creator and administrators always may. */
  members?: string[];
  engine: Engine | null;
  /** The Camunda version chosen when the first message was sent; null for a migration, and for a project that never chose one (it behaves as before). */
  engineVersion: string | null;
  /** Whether the workflow is agentic, and with which provider, model and secret NAME (never a key); null before the person chose, and for an engine without the option. */
  agentic: AgenticChoice | null;
  /** What a person answered on the Migration page (Camunda 7 source, target version, approval and optimization choices). Null for a project that is not a migration. */
  migration: MigrationRequest | null;
  /** True for a project made on the Migration page's Pega to Camunda tab (a Pega export read by the separate service). Null otherwise. */
  pega: boolean | null;
  /** A Pega project whose approved plan was handed over: the same project is now a Camunda build (engine, version and agentic choice are set), and `pega` only tells where it came from. */
  pegaHandedOver?: boolean | null;
  /**
   * The layout of a Pega project's record: absent (before the Pega engines existed, a handed-over project then had engine `camunda`) or 2 (its engine is
   * `pega-camunda8` or `pega-camunda7`). Written when such a project is created or handed over, and by `migratePegaProjects` (see pega-migrate.ts).
   */
  schemaVersion?: number;
  sessionId: string | null;
  /** The coding agent that made `sessionId`; a session is only resumed by the same agent. Null in records written before this was kept. */
  agentId: string | null;
  createdAt: string;
  lastRunSucceeded: boolean;
  /** The Organization Artifacts library as of the last run, one `group/name@fingerprint` each, to tell the next run what changed. Empty before any run, and in older records (which held file names only: they read as all changed). */
  organizationSeen: string[];
  /**
   * The Organization Artifacts this project follows, as `group/name`. Only these are copied into the project and named to the coding agent.
   * A record written before projects chose their own has none: it is read as exactly what its own `organization/` copy holds (see `get`), so nothing is lost.
   */
  organizationItems: string[];
  /** Identifies the set of running addresses last announced in the conversation, so a restart does not announce them again. Null before any. */
  liveSignature: string | null;
  /** The model id the agent reported at the start of its latest run. Null before any, and in records written before this was kept. */
  model: string | null;
  /** What the document check found for each uploaded file: the verdict and the finding ids only, never messages or excerpts. */
  documentChecks: Record<string, { verdict: 'ok' | 'warn' | 'block'; findingIds: string[] }>;
}

const META_FILE = '.studio.json';
/** How many times swapping the new record in is tried when Windows briefly refuses it. */
const RENAME_ATTEMPTS = 6;
const ORGANIZATION_DIR = 'organization';
const HIDDEN = (name: string) => name.startsWith('.');

/** Projects are folders under BRD/<slug>/ with a .studio.json beside the uploaded requirements. */
export class ProjectStore {
  constructor(private readonly cfg: StudioConfig) {}

  assertSlug(slug: string): void {
    if (!SLUG_PATTERN.test(slug) || slug.length > 48) throw new HttpError('Unknown project.', 404);
  }

  brdPath(slug: string): string {
    this.assertSlug(slug);
    return path.join(this.cfg.brdDir, slug);
  }

  projectPath(slug: string): string {
    this.assertSlug(slug);
    return path.join(this.cfg.projectsDir, slug);
  }

  get(slug: string): ProjectMeta {
    const file = path.join(this.brdPath(slug), META_FILE);
    try {
      // A record written before Camunda versions existed has none, one from before sessions named their agent has no agent, an older one has seen no organization files, and one from before addresses were announced has announced none.
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<ProjectMeta>;
      const meta = { engineVersion: null, agentic: null, migration: null, pega: null, agentId: null, organizationSeen: [], liveSignature: null, model: null, documentChecks: {}, ...raw } as ProjectMeta;
      if (!Array.isArray(raw.organizationItems)) {
        // A project from before each project chose its own Organization Artifacts keeps exactly what its copy already holds, and the choice is written down once.
        meta.organizationItems = this.itemsOnDisk(slug);
        try {
          this.write(meta);
        } catch {
          /* read again, and written, next time */
        }
      } else {
        meta.organizationItems = raw.organizationItems.filter((i): i is string => parseItem(i) !== null);
      }
      return meta;
    } catch {
      throw new HttpError('Unknown project.', 404);
    }
  }

  /** What a project's own `organization/` copy holds now, as `group/name`: the folders of the three groups only (never `connectors`). */
  private itemsOnDisk(slug: string): string[] {
    const root = this.organizationPath(slug);
    return ORG_GROUP_IDS.flatMap((group) => {
      try {
        return fs.readdirSync(path.join(root, group), { withFileTypes: true })
          .filter((e) => !HIDDEN(e.name) && (e.isFile() || e.isDirectory()))
          .map((e) => itemKey(group, e.name))
          .sort();
      } catch {
        return [];
      }
    });
  }

  exists(slug: string): boolean {
    return fs.existsSync(path.join(this.brdPath(slug), META_FILE));
  }

  list(): ProjectMeta[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.cfg.brdDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.isDirectory() && SLUG_PATTERN.test(e.name))
      .flatMap((e) => (this.exists(e.name) ? [this.get(e.name)] : []))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** `choices` are what the New project page recorded: the engine and its options, fixed for the project from the start. */
  create(slug: string, name: string, choices: Partial<Pick<ProjectMeta, 'engine' | 'engineVersion' | 'agentic' | 'organizationItems'>> = {}): ProjectMeta {
    if (this.exists(slug)) throw new HttpError('A project with this name already exists. Add files to it instead.', 409);
    const meta: ProjectMeta = { slug, name, createdBy: currentActor() ?? null, members: [], engine: choices.engine ?? null, engineVersion: choices.engineVersion ?? null, agentic: choices.agentic ?? null, migration: null, pega: null, sessionId: null, agentId: null, createdAt: new Date().toISOString(), lastRunSucceeded: false, organizationSeen: [], organizationItems: [...new Set(choices.organizationItems ?? [])], liveSignature: null, model: null, documentChecks: {} };
    fs.mkdirSync(this.brdPath(slug), { recursive: true });
    this.write(meta);
    return meta;
  }

  update(slug: string, patch: Partial<Omit<ProjectMeta, 'slug'>>): ProjectMeta {
    const meta = { ...this.get(slug), ...patch };
    this.write(meta);
    return meta;
  }

  /** Where the run's copy of the Organization Artifacts library goes, inside the project's folder. */
  organizationPath(slug: string): string {
    return path.join(this.brdPath(slug), ORGANIZATION_DIR);
  }

  /** The requirements files: only the top level of the folder, so the organization subfolder is never listed here. */
  files(slug: string): UploadedFile[] {
    return this.filesIn(this.brdPath(slug));
  }

  /** The folders a zip of a BRD folder left in the project: each with its supported files, relative to it, in reading order. Never the Organization copy. */
  sourceFolders(slug: string): SourceFolder[] {
    const root = this.brdPath(slug);
    const walk = (dir: string, prefix: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (HIDDEN(e.name) || e.isSymbolicLink()) return [];
        if (e.isDirectory()) return walk(path.join(dir, e.name), `${prefix}${e.name}/`);
        return e.isFile() && ALLOWED_EXTENSIONS.includes(path.extname(e.name).toLowerCase()) ? [`${prefix}${e.name}`] : [];
      });
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !HIDDEN(e.name) && e.name !== ORGANIZATION_DIR)
      .sort((a, b) => naturalCompare(a.name, b.name))
      .map((e) => ({ name: e.name, files: walk(path.join(root, e.name), '').sort(naturalCompare) }))
      .filter((folder) => folder.files.length > 0);
  }

  private filesIn(dir: string): UploadedFile[] {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !HIDDEN(e.name))
      .map((e) => ({ name: e.name, size: fs.statSync(path.join(dir, e.name)).size }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Writes the record through a temporary file of its own (no two writers share one name, even in two Studio programs), then swaps it in. On Windows the swap is
   * refused for a moment while a virus scanner or another reader holds the file, so it is tried a few times. A failed write leaves no stray temporary file.
   */
  private write(meta: ProjectMeta): void {
    const file = path.join(this.brdPath(meta.slug), META_FILE);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
      for (let attempt = 1; ; attempt++) {
        try {
          fs.renameSync(tmp, file);
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= RENAME_ATTEMPTS || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
        }
      }
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
      throw error;
    }
  }
}

/** True while a project is still in its Pega steps (graph, plan): its chat and runs are the Pega ones. After the hand-over it is a normal Camunda project. */
export const inPegaPhase = (meta: Pick<ProjectMeta, 'pega' | 'pegaHandedOver'>): boolean => meta.pega === true && meta.pegaHandedOver !== true;
