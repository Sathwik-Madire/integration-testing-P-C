import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './helpers.js';

// A name counts only where it is read from the environment: env.NAME, env['NAME'], os.environ.get("NAME"), intFromEnv(env, 'NAME', ...).
const NAMES = /(?:\benv\.|\benv\[['"]|environ(?:\.get)?[(\[]['"]|getenv\(['"]|FromEnv\(env, ')([A-Z][A-Z0-9_]+)\b/g;

/**
 * Variables the operating system, the shell or a tool provides: a person never sets them for Orkest AI, so .env.example does not list them. Every other variable the code
 * reads must be listed there (commented, with its purpose). Add a name here only when it is not one of Orkest AI's own settings.
 */
const OS_VARIABLES = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'USERNAME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'LANG', 'TERM',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'NPM_CONFIG_PREFIX', 'PREFIX', 'WSLENV', 'WSL_DISTRO_NAME',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'JAVA_HOME','NODE_ENV', 'CI', 'VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONIOENCODING', 'PYTHONUTF8', 'PYTHONDONTWRITEBYTECODE',
]);

/** Source files whose environment variables must be listed; test files and fixtures are left out. */
function sources(dir: string, exts: string[], out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '__pycache__', 'tests', 'test', '.venv', 'dist', 'fixtures'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(full, exts, out);
    else if (exts.includes(path.extname(entry.name)) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
}

const example = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf-8');
const listed = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));

describe('.env.example', () => {
  it('lists every environment variable the code reads', () => {
    const files = [
      ...sources(path.join(REPO_ROOT, 'apps', 'studio', 'server', 'src'), ['.ts']),
      ...sources(path.join(REPO_ROOT, 'apps', 'studio', 'scripts'), ['.cjs']),
      ...sources(path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts'), ['.py', '.js']),
      ...sources(path.join(REPO_ROOT, '.claude', 'skills', 'migrate-pipeline', 'scripts', 'c7c8'), ['.py']),
    ];
    const used = new Map<string, string>();
    for (const file of files) for (const m of fs.readFileSync(file, 'utf-8').matchAll(NAMES)) used.set(m[1], path.relative(REPO_ROOT, file));
    const missing = [...used].filter(([name]) => !listed.has(name) && !OS_VARIABLES.has(name)).map(([name, where]) => `${name} (${where})`);
    expect(missing).toEqual([]);
  });

  it('names the variables the plan lists', () => {
    for (const name of ['STUDIO_PORT', 'STUDIO_REPO_ROOT', 'BRD_DIR', 'PROJECTS_DIR', 'BACKUPS_DIR', 'STUDIO_MAX_FILE_MB', 'STUDIO_MAX_FILES', 'STUDIO_SETTINGS_FILE', 'ORKEST_PYTHON', 'ORKEST_MVN']) {
      expect(listed.has(name), name).toBe(true);
    }
  });

  it('holds no value that looks like a secret', () => {
    // A value on the same line: `\s` here would run into the next line and take an empty `NAME=` for a value.
    expect(example).not.toMatch(/(KEY|TOKEN|SECRET|PASSWORD)[ \t]*=[ \t]*\S/i);
  });
});
