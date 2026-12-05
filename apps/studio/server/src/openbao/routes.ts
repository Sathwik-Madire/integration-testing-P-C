import fs from 'node:fs';
import path from 'node:path';
import type { Router } from 'express';
import type { SecretReference, SecretRow, SecretsView } from '../../../shared/types.js';
import { HttpError } from '../errors.js';
import { migrationDir } from '../migration-report.js';
import { isBelow } from '../safe-path.js';
import { secretStore } from './store.js';

/**
 * Where the person keeps the secrets and settings a migration needs. Studio asks "where does it live?" and records ONLY the answer:
 * an environment variable's NAME, a file outside the project, or a secret-manager id. A value is never accepted, stored, returned or logged.
 *
 *   projects/<slug>/migration/<slug>-secrets-plan.json        written by .claude/skills/migrate-pipeline/scripts/secrets_plan.py (names only)
 *   projects/<slug>/migration/<slug>-secrets-references.json  written here (names, paths, ids)
 *
 * The rules below are the same as secrets_plan.py's `check_reference`.
 */
const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const MANAGER_REF = /^[A-Za-z0-9][A-Za-z0-9_./:@-]{2,199}$/;
const SOURCES = ['env', 'file', 'manager', 'later'] as const;

export interface SecretRouteDeps {
  projectsDir: string;
  repoRoot: string;
  exists: (slug: string) => boolean;
  /** The environment Studio sees, to say whether a named variable is set. A test supplies its own. */
  env?: NodeJS.ProcessEnv;
}

interface PlanRow { name: string; kind: 'secret' | 'setting'; purpose: string; usedBy: string[]; required: boolean }

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The KEY names of an .env style file, never its values. */
function keysOf(file: string): Set<string> {
  try {
    return new Set(fs.readFileSync(file, 'utf-8').split(/\r?\n/).flatMap((line) => {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\S/.exec(line);
      return m ? [m[1]] : [];
    }));
  } catch {
    return new Set();
  }
}

/** Why an answer is not acceptable, in words; null when it is. Reads nothing secret. */
export function checkReference(dir: string, repoRoot: string, name: string, known: Set<string>, ref: SecretReference): string | null {
  if (!known.has(name)) return `${name} is not a name this migration needs.`;
  if (!(SOURCES as readonly string[]).includes(ref.source)) return 'Choose where it lives: an environment variable, a file, a secret manager, or later.';
  if (ref.source === 'later') return null;
  const value = typeof ref.ref === 'string' ? ref.ref.trim() : '';
  if (value === '') return 'Say where it lives: a variable name, a file path or a secret-manager path.';
  if (ref.source === 'env' && !ENV_NAME.test(value)) return 'That is not an environment variable NAME (capital letters, digits and underscores). Studio never stores a value.';
  if (ref.source === 'manager' && !MANAGER_REF.test(value)) return 'A secret-manager reference is a path or an id without spaces. Studio never stores a value.';
  if (ref.source === 'file') {
    if (!path.isAbsolute(value)) return 'Use the full path of the file.';
    const resolved = path.resolve(value);
    if (resolved.includes('\0')) return 'That path is not valid.';
    if (resolved === path.resolve(dir) || isBelow(resolved, path.resolve(dir)) || resolved === path.resolve(repoRoot) || isBelow(resolved, path.resolve(repoRoot))) {
      return 'Keep the file outside the project and the repository, so it can never be committed.';
    }
  }
  return null;
}

export function registerSecretRoutes(api: Router, deps: SecretRouteDeps): void {
  const env = deps.env ?? process.env;
  const dirOf = (slug: string): string => {
    if (!deps.exists(slug)) throw new HttpError('There is no such project.', 404);
    return path.join(deps.projectsDir, slug);
  };
  const planFile = (dir: string, slug: string) => path.join(migrationDir(dir), `${slug}-secrets-plan.json`);
  const refsFile = (dir: string, slug: string) => path.join(migrationDir(dir), `${slug}-secrets-references.json`);

  const plan = (dir: string, slug: string): PlanRow[] => {
    const raw = readJson(planFile(dir, slug))?.secrets;
    return Array.isArray(raw) ? raw.flatMap((r) => {
      const x = r as Record<string, unknown> | null;
      return x && typeof x.name === 'string' && ENV_NAME.test(x.name)
        ? [{ name: x.name, kind: x.kind === 'secret' ? 'secret' as const : 'setting' as const, purpose: String(x.purpose ?? ''), usedBy: Array.isArray(x.usedBy) ? x.usedBy.map(String) : [], required: x.required !== false }]
        : [];
    }) : [];
  };
  const refs = (dir: string, slug: string): Record<string, SecretReference & { at?: string }> => {
    const raw = readJson(refsFile(dir, slug))?.references;
    return typeof raw === 'object' && raw !== null ? (raw as Record<string, SecretReference & { at?: string }>) : {};
  };
  const save = (dir: string, slug: string, next: Record<string, unknown>) => {
    const file = refsFile(dir, slug);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, references: next }, null, 2) + '\n', 'utf-8');
    fs.renameSync(temporary, file);
  };

  const presence = (slug: string, name: string, r: SecretReference | undefined): SecretRow['presence'] => {
    if (!r) return 'unreferenced';
    if (r.source === 'later') return 'later';
    // A variable counts as set when a run for this project would be given it: from this computer or from the secret store.
    if (r.source === 'env') return env[String(r.ref)] || secretStore().project(slug).has(String(r.ref)) || secretStore().shared().has(String(r.ref)) ? 'set' : 'missing';
    if (r.source === 'file') {
      const file = String(r.ref);
      return fs.existsSync(file) && (keysOf(file).has(name) || /\.(json|pem|key)$/i.test(file)) ? 'set' : 'missing';
    }
    return 'not-checked';
  };

  const view = (slug: string): SecretsView => {
    const dir = dirOf(slug);
    const saved = refs(dir, slug);
    const secrets = plan(dir, slug).map((p): SecretRow => {
      const r = saved[p.name];
      const reference = r ? { source: r.source, ...(r.ref ? { ref: r.ref } : {}) } : null;
      return { ...p, reference, presence: presence(slug, p.name, reference ?? undefined) };
    });
    return { secrets, waiting: secrets.filter((s) => s.required && s.presence === 'unreferenced').length };
  };

  api.get('/projects/:slug/secrets', (req, res) => void res.json(view(req.params.slug)));

  api.put('/projects/:slug/secrets/:name', (req, res) => {
    const { slug, name } = req.params;
    const dir = dirOf(slug);
    const body = (req.body ?? {}) as Partial<SecretReference>;
    const why = checkReference(dir, deps.repoRoot, name, new Set(plan(dir, slug).map((p) => p.name)), { source: body.source as SecretReference['source'], ref: typeof body.ref === 'string' ? body.ref : undefined });
    if (why) throw new HttpError(why, 400);
    save(dir, slug, { ...refs(dir, slug), [name]: { source: body.source, ...(body.source === 'later' ? {} : { ref: String(body.ref).trim() }), at: new Date().toISOString() } });
    res.json(view(slug));
  });

  api.delete('/projects/:slug/secrets/:name', (req, res) => {
    const { slug, name } = req.params;
    const dir = dirOf(slug);
    const { [name]: _removed, ...rest } = refs(dir, slug);
    save(dir, slug, rest);
    res.json(view(slug));
  });

  // "I keep them all in one file": every name the file holds a key for is pointed at it. Only key names are read.
  api.post('/projects/:slug/secrets/use-file', (req, res) => {
    const { slug } = req.params;
    const dir = dirOf(slug);
    const file = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    const names = plan(dir, slug).map((p) => p.name);
    const first = names[0];
    const why = first ? checkReference(dir, deps.repoRoot, first, new Set(names), { source: 'file', ref: file }) : 'There is nothing to answer yet.';
    if (why) throw new HttpError(why, 400);
    if (!fs.existsSync(file)) throw new HttpError('That file does not exist on this computer.', 400);
    const held = keysOf(file);
    const saved = refs(dir, slug);
    const next: Record<string, unknown> = { ...saved };
    for (const name of names) if (held.has(name) && !saved[name]) next[name] = { source: 'file', ref: file, at: new Date().toISOString() };
    save(dir, slug, next);
    res.json(view(slug));
  });
}
