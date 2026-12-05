import fs from 'node:fs';
import path from 'node:path';
import { isSkillsPath } from './skills-hidden.js';
import { VERSIONS_FOLDER } from './versions.js';

// What a generated project does not show and does not ship: dependencies, virtual environments, build output,
// caches, logs, editor and operating-system files, the pipeline's own state, secrets, and whatever the project's
// own .gitignore files ignore. The code tree, the file route and the ZIP download all use this one module, so
// they cannot disagree about what belongs to the code base.

/** Folders skipped by name wherever they appear. */
export const IGNORED_FOLDERS: ReadonlySet<string> = new Set([
  // dependencies and virtual environments
  'node_modules', '.venv', 'venv',
  // build output
  'target', 'build', 'dist', 'out', '.next', '.nuxt', '.turbo', '.parcel-cache', '.gradle',
  // caches and test output
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.cache', 'coverage', '.nyc_output',
  // logs, editors, version control, and the pipeline's own state and graph output
  'logs', '.idea', '.vscode', '.git', '.agents', 'graphify-out',
]);
/** Folders skipped by a pattern on their name. */
export const IGNORED_FOLDER_PATTERNS: readonly RegExp[] = [/\.egg-info$/i];
/** A folder called `env` is a virtual environment only when it holds this file. */
export const VENV_FOLDER = 'env';
export const VENV_MARKER = 'pyvenv.cfg';
/** Files skipped by a pattern on their name: compiled and cache files, logs, editor leftovers, OS files. */
export const IGNORED_FILE_PATTERNS: readonly RegExp[] = [
  /\.(pyc|pyo|class|log|iml|swp|tmp|bak)$/i, /~$/, /^\.DS_Store$/i, /^Thumbs\.db$/i,
];
/** Secrets are never shown or shipped; `.env.example` is the one safe member of the family. */
export const SECRET_NAME = /^(\.env(\..*)?|id_rsa.*|.*\.(pem|key|p12|pfx|keystore|jks)|credentials\.json|secrets?\.ya?ml|application-local\.ya?ml|\.npmrc|\.pgpass)$/i;
/** A Windows name can carry a data-stream suffix (`.env::$DATA`) or trailing dots and spaces and still open the same file, so those are removed before the name is judged. */
export const isSecret = (name: string) => {
  const plain = name.split(':')[0]!.replace(/[. ]+$/, '');
  return (SECRET_NAME.test(plain) || SECRET_NAME.test(name)) && plain.toLowerCase() !== '.env.example';
};

const MAX_GITIGNORE_BYTES = 256 * 1024;

export interface GitRule {
  regex: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

/**
 * The common subset of .gitignore: blank and comment lines, plain names, `dir/`, `*`, `?`, `[abc]` and `[!abc]`,
 * `**`, a leading or inner `/` that anchors a pattern to the file's own folder, and `!` negation. Not supported:
 * backslash escapes, trailing-space rules, .git/info/exclude and global ignore files, and re-including a file
 * inside a folder that is already ignored (as in Git itself, the folder is skipped whole).
 */
export function parseGitignore(text: string): GitRule[] {
  const rules: GitRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trimEnd();
    if (line === '' || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.replace(/\/+$/, '');
    if (line === '') continue;
    // A pattern with many wildcards can make the matcher take exponential time and freeze the server: such a line is ignored.
    if (line.length > 300 || (line.match(/\*/g)?.length ?? 0) > 8) continue;
    const anchored = line.includes('/');
    line = line.replace(/^\/+/, '');
    let body = '';
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (c === '*' && line[i + 1] === '*') {
        if (line[i + 2] === '/') { body += '(?:.*/)?'; i += 2; } else { body += '.*'; i += 1; }
      } else if (c === '*') body += '[^/]*';
      else if (c === '?') body += '[^/]';
      else if (c === '[') {
        const close = line.indexOf(']', i + 2);
        if (close < 0) body += '\\[';
        else {
          const set = line.slice(i + 1, close);
          body += `[${set.startsWith('!') ? `^${set.slice(1)}` : set}]`;
          i = close;
        }
      } else body += c.replace(/[.+^${}()|\\/-]/g, '\\$&');
    }
    body = body.replace(/(?:\[\^\/\]\*){2,}/g, '[^/]*');
    try {
      rules.push({ regex: new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`), negate, dirOnly });
    } catch {
      // A pattern that is not a valid expression (such as [z-a]) is ignored, as Git ignores it.
    }
  }
  return rules;
}

/** The last rule that matches decides; null when none does. `rel` is relative to the folder of the .gitignore. */
export function gitDecision(rules: readonly GitRule[], rel: string, isDir: boolean): boolean | null {
  let decision: boolean | null = null;
  for (const rule of rules) if ((!rule.dirOnly || isDir) && rule.regex.test(rel)) decision = !rule.negate;
  return decision;
}

export interface Ignore {
  /** Whether a path (relative to the project, with forward slashes) is left out of the tree and the download. */
  ignores(rel: string, isDir: boolean): boolean;
}

/** Rules for one project folder. .gitignore files are read as they are needed, from the root down to the file's folder. */
export function createIgnore(projectDir: string): Ignore {
  const cache = new Map<string, GitRule[]>();
  const rulesIn = (dirRel: string): GitRule[] => {
    let rules = cache.get(dirRel);
    if (rules === undefined) {
      rules = [];
      try {
        const file = path.join(projectDir, ...dirRel.split('/').filter(Boolean), '.gitignore');
        if (fs.statSync(file).size <= MAX_GITIGNORE_BYTES) rules = parseGitignore(fs.readFileSync(file, 'utf-8'));
      } catch {
        // No .gitignore here, or it cannot be read: nothing extra is ignored.
      }
      cache.set(dirRel, rules);
    }
    return rules;
  };
  const builtIn = (rel: string, name: string, isDir: boolean): boolean => {
    // The agent instructions (.claude, .agents, .kiro) are never shown or shipped, in any case or spelling (skills-hidden.ts).
    if (isSkillsPath(name)) return true;
    if (isDir) {
      // The pipeline's saved copies of each model version are not source code: they would show every model again under versions/.
      if (rel === VERSIONS_FOLDER) return true;
      return IGNORED_FOLDERS.has(name) || IGNORED_FOLDER_PATTERNS.some((p) => p.test(name)) ||
        (name === VENV_FOLDER && fs.existsSync(path.join(projectDir, ...rel.split('/'), VENV_MARKER)));
    }
    return isSecret(name) || IGNORED_FILE_PATTERNS.some((p) => p.test(name));
  };
  return {
    ignores(rel, isDir) {
      const segments = rel.split('/');
      if (builtIn(rel, segments[segments.length - 1], isDir)) return true;
      let ignored = false;
      for (let depth = 0; depth < segments.length; depth += 1) {
        const dirRel = segments.slice(0, depth).join('/');
        const decision = gitDecision(rulesIn(dirRel), segments.slice(depth).join('/'), isDir);
        if (decision !== null) ignored = decision;
      }
      return ignored;
    },
  };
}
