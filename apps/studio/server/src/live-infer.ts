import fs from 'node:fs';
import path from 'node:path';
import type { AgenticChoice, LiveBackend, LivePrerequisite, LiveStart } from '../../shared/types.js';
import { c7StartScript, installFor, installMatching, installNote, launcherPath, runtimeInstallNote, type CamundaInstall } from './camunda-install.js';
import { providerById, runtimeFamilyOf } from './engines.js';
import type { ValidLive } from './live.js';

/**
 * Works out where a generated frontend will answer from its files alone, for a project that has no address file.
 * Everything is read as text: no config, script or source file is ever imported or run, and nothing is invented.
 */

const FRONTEND_FOLDERS = ['frontend', 'ui', 'web', 'client', 'app'];
const MAX_SCREENS = 30;
const MAX_FILES = 400;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_DEPTH = 6;
const SOURCE = /\.(?:tsx?|jsx?|mjs|vue)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'target']);
const TEST_FILE = /\.(?:test|spec)\.|__tests__/;
/** Route-looking text only counts in a file that is plainly about routing. */
const ROUTER_HINT = /react-router|@tanstack\/react-router|vue-router|@angular\/router|wouter|createRouter|createBrowserRouter|RouterModule|<Routes\b/;
const HASH_ROUTER = /\bcreateHashRouter\b|\bHashRouter\b/;
const ROUTE_TEXT = [/\bpath\s*=\s*(?:\{\s*)?["'`]([^"'`]*)["'`]/g, /\bpath\s*:\s*["'`]([^"'`]*)["'`]/g];
const FRAMEWORK_PORTS: [string, number][] = [
  ['next', 3000], ['@angular/core', 4200], ['@angular/cli', 4200], ['react-scripts', 3000], ['@vue/cli-service', 8080], ['@sveltejs/kit', 5173], ['vite', 5173],
];
const NOT_PAGES = new Set(['_app', '_document', '_error', '404', '500']);
const SINGLE_PAGE_NOTE = 'This app switches screens inside one page, so this is its only address.';

function readText(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf-8') : null;
  } catch {
    return null;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  const text = readText(file);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const asPort = (value: string | undefined): number | null => {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
};

/** The text of the `{ ... }` that opens at `from`, with nested blocks emptied, or null when it never closes. */
function flatBlock(text: string, from: number): string | null {
  let depth = 0;
  let out = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return out;
    } else if (depth === 1) out += c;
  }
  return null;
}

function vitePort(frontend: string): number | null {
  for (const ext of ['ts', 'js', 'mjs', 'cjs']) {
    const text = readText(path.join(frontend, `vite.config.${ext}`));
    const open = text === null ? null : /\bserver\s*:\s*\{/.exec(text);
    if (text === null || !open) continue;
    const block = flatBlock(text, open.index + open[0].length - 1);
    const port = block === null ? null : asPort(/(?:^|[\s,])port\s*:\s*(\d+)/.exec(block)?.[1]);
    if (port) return port;
  }
  return null;
}

function scriptPort(scripts: Record<string, string>): number | null {
  const ordered = [scripts.dev, scripts.start, ...Object.values(scripts)].filter((s): s is string => typeof s === 'string');
  for (const script of ordered) {
    const port = asPort(/(?:--port(?:=|\s+)|(?:^|\s)-p\s+|\bPORT=)(\d+)/.exec(script)?.[1]);
    if (port) return port;
  }
  return null;
}

function frameworkPort(deps: Record<string, unknown>): number | null {
  return FRAMEWORK_PORTS.find(([name]) => name in deps)?.[1] ?? null;
}

/** Source files under `root`, in a stable order, within the caps. */
function sourceFiles(root: string): { file: string; text: string }[] {
  const found: { file: string; text: string }[] = [];
  const walk = (folder: string, depth: number) => {
    if (depth > MAX_DEPTH || found.length >= MAX_FILES) return;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of names) {
      if (found.length >= MAX_FILES) return;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full, depth + 1);
      } else if (entry.isFile() && SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) {
        const text = readText(full);
        if (text !== null) found.push({ file: full, text });
      }
    }
  };
  walk(root, 0);
  return found;
}

/** Folder-based routes: Next's `app/**\/page.*` and `pages/**`. Dynamic segments become `:name`. */
function nextRoutes(frontend: string): string[] {
  const routes = new Set<string>();
  const add = (segments: string[]) => {
    if (segments.some((s) => s.startsWith('@') || s.startsWith('_'))) return;
    const parts = segments.filter((s) => !(s.startsWith('(') && s.endsWith(')'))).map((s) => s.replace(/^\[\.\.\.(\w+)\]$/, ':$1').replace(/^\[(\w+)\]$/, ':$1'));
    routes.add(`/${parts.join('/')}`);
  };
  const walk = (folder: string, rel: string[], isApp: boolean, depth: number) => {
    if (depth > MAX_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // A top-level `api` folder holds handlers, not screens.
        if (!SKIP_DIRS.has(entry.name) && !(entry.name === 'api' && depth === 0)) walk(path.join(folder, entry.name), [...rel, entry.name], isApp, depth + 1);
        continue;
      }
      const match = /^(.+)\.(?:tsx|jsx|ts|js)$/.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      if (isApp) {
        if (match[1] === 'page') add(rel);
      } else if (!NOT_PAGES.has(match[1])) {
        add(match[1] === 'index' ? rel : [...rel, match[1]]);
      }
    }
  };
  for (const base of ['app', 'src/app']) walk(path.join(frontend, base), [], true, 0);
  for (const base of ['pages', 'src/pages']) walk(path.join(frontend, base), [], false, 0);
  return [...routes].sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
}

/** Routes written in code, in files that are about routing. Angular paths have no leading slash. */
function codeRoutes(files: { file: string; text: string }[], angular: boolean): { routes: string[]; hash: boolean } {
  const routes = new Set<string>();
  let hash = false;
  for (const { file, text } of files) {
    if (!ROUTER_HINT.test(text) && !/rout/i.test(path.basename(file))) continue;
    if (HASH_ROUTER.test(text)) hash = true;
    for (const pattern of ROUTE_TEXT) {
      for (const match of text.matchAll(pattern)) {
        const value = match[1];
        if (value.includes('*') || /[\s{}$]/.test(value)) continue;
        if (value.startsWith('/')) routes.add(value);
        else if (angular) routes.add(`/${value}`);
      }
    }
  }
  return { routes: [...routes], hash };
}

/** A readable name from the fixed words of a path: "/ticket-status" is "Ticket status", "/" is "Home". */
function nameOf(route: string): string {
  const words = route.split('/').filter((s) => s !== '' && !s.startsWith(':')).join(' ').replace(/[-_]+/g, ' ').trim();
  if (words === '') return route === '/' ? 'Home' : 'Page';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function titleOf(frontend: string, pkgName: unknown): string {
  for (const file of ['index.html', 'public/index.html']) {
    const title = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(readText(path.join(frontend, file)) ?? '')?.[1].trim();
    if (title) return title;
  }
  const name = typeof pkgName === 'string' ? pkgName.replace(/^@[^/]+\//, '').replace(/[-_]+/g, ' ').trim() : '';
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : 'Application';
}

/** A plain absolute path within the base address: one leading slash, no step up or sideways. */
const safeRoute = (route: string): boolean => /^\/(?!\/)/.test(route) && !route.includes('\\') && !route.split('/').some((s) => s === '.' || s === '..') && route.length <= 200;

export function inferLive(projectDir: string): ValidLive | null {
  const folder = FRONTEND_FOLDERS.find((name) => readJson(path.join(projectDir, name, 'package.json')) !== null);
  if (!folder) return null;
  const frontend = path.join(projectDir, folder);
  const pkg = readJson(path.join(frontend, 'package.json'))!;
  const scripts = Object.fromEntries(Object.entries((pkg.scripts as Record<string, unknown>) ?? {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  const deps = { ...(pkg.dependencies as object), ...(pkg.devDependencies as object) } as Record<string, unknown>;
  const port = vitePort(frontend) ?? scriptPort(scripts) ?? frameworkPort(deps);
  if (!port) return null;
  const base = `http://localhost:${port}/`;

  const next = 'next' in deps;
  const found = next ? { routes: nextRoutes(frontend), hash: false } : codeRoutes(sourceFiles(frontend), '@angular/core' in deps || '@angular/cli' in deps);
  const fixed = found.routes.filter((r) => !r.includes(':') && safeRoute(r));
  const dynamic = found.routes.filter((r) => r.includes(':') && safeRoute(r));
  const addressOf = (route: string) => (found.hash ? `${base}#${route}` : new URL(route, base).href);

  const screens: ValidLive['screens'] = fixed.slice(0, MAX_SCREENS).map((route) => ({ name: nameOf(route), url: addressOf(route) }));
  if (screens.length === 0) screens.push({ name: titleOf(frontend, pkg.name), url: base, description: SINGLE_PAGE_NOTE });
  const patterns = dynamic.slice(0, MAX_SCREENS).map((route) => ({ name: nameOf(route), route }));

  const script = scripts.dev ? 'npm run dev' : scripts.start ? 'npm start' : null;
  const start: LiveStart[] = script ? [{ name: 'Frontend', cwd: folder, command: script }] : [];
  return { updatedAt: null, baseUrl: base, screens, services: [], start, backend: null, patterns, inferred: true };
}

/** The backend as the file or the code describes it, before anyone has asked whether it answers. */
export type BackendSpec = Omit<LiveBackend, 'status'>;

/** What the project runs on, so the program that has to be running first can be named. */
export interface BackendContext {
  engine: string | null;
  engineVersion: string | null;
  installs: CamundaInstall[];
  /** The Camunda 7 Run installs, for a project whose engine runs on Camunda 7 Run (its version is then the full one, such as 7.24.0). */
  installs7?: CamundaInstall[];
  /** The agentic choice of the project, so the key the AI agent needs is listed as a prerequisite. Absent or null: none. */
  agentic?: AgenticChoice | null;
}

const BACKEND_FOLDERS = ['backend', 'server', 'api', 'service', 'worker', '.'];
// Spring Boot's own default server.port, a different thing from the Camunda Run port in configuration/ports.json (it only happens to be the same number).
const DEFAULT_MAVEN_PORT = 8080;
const NODE_START_SCRIPTS = ['worker', 'start', 'dev'];
const PYTHON_ENTRIES = ['worker.py', 'main.py', 'app.py'];
const RESOURCE_FILES = ['application.yml', 'application.yaml', 'application.properties'].map((name) => path.join('src', 'main', 'resources', name));

/** The port a `${PORT:8090}` placeholder or a plain number stands for. */
function portOf(value: string): number | null {
  return asPort(/^\s*(?:\$\{[^:}]*:)?(\d+)\}?\s*(?:#.*)?$/.exec(value)?.[1]);
}

/** The value at a dotted key of a YAML or properties text, found line by line; nothing is parsed beyond indentation. */
function configValue(text: string, key: string): string | null {
  const wanted = key.split('.');
  const parents: { name: string[]; indent: number }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const entry = /^([\w.-]+)\s*[=:]\s*(.*)$/.exec(line);
    if (!entry) continue;
    const indent = raw.length - raw.trimStart().length;
    while (parents.length > 0 && parents[parents.length - 1].indent >= indent) parents.pop();
    const full = [...parents.flatMap((p) => p.name), ...entry[1].split('.')];
    const value = entry[2].trim();
    if (value === '' || value.startsWith('#')) {
      parents.push({ name: entry[1].split('.'), indent });
    } else if (full.length === wanted.length && full.every((part, i) => part === wanted[i])) {
      return value;
    }
  }
  return null;
}

function mavenPort(folder: string, key: string): number {
  for (const file of RESOURCE_FILES) {
    const text = readText(path.join(folder, file));
    const port = text === null ? null : portOf(configValue(text, key) ?? '');
    if (port) return port;
  }
  return DEFAULT_MAVEN_PORT;
}

const relativeTo = (projectDir: string, folder: string): string => path.relative(projectDir, folder).split(path.sep).join('/');

function mavenBackend(projectDir: string, folder: string): BackendSpec | null {
  const pom = readText(path.join(folder, 'pom.xml'));
  if (pom === null || !/spring-boot/i.test(pom)) return null;
  const where = relativeTo(projectDir, folder);
  const baseUrl = `http://localhost:${mavenPort(folder, 'server.port')}/`;
  const healthPath = pom.includes('spring-boot-starter-actuator') ? '/actuator/health' : null;
  return {
    baseUrl,
    ...(healthPath ? { healthUrl: new URL(healthPath, baseUrl).href } : {}),
    start: [{ name: 'Backend', cwd: '.', command: `mvn${where === '' ? '' : ` -f ${where}/pom.xml`} spring-boot:run` }],
    prerequisites: [],
  };
}

function nodeBackend(projectDir: string, folder: string): BackendSpec | null {
  const pkg = readJson(path.join(folder, 'package.json'));
  if (!pkg) return null;
  const scripts = Object.fromEntries(Object.entries((pkg.scripts as Record<string, unknown>) ?? {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  const script = NODE_START_SCRIPTS.find((name) => name in scripts);
  if (!script) return null;
  const port = scriptPort(scripts);
  return {
    baseUrl: port ? `http://localhost:${port}/` : null,
    start: [{ name: 'Backend', cwd: relativeTo(projectDir, folder) || '.', command: script === 'start' ? 'npm start' : `npm run ${script}` }],
    prerequisites: [],
  };
}

function entryBackend(projectDir: string, folder: string): BackendSpec | null {
  const spec = (command: string): BackendSpec => ({ baseUrl: null, start: [{ name: 'Backend', cwd: relativeTo(projectDir, folder) || '.', command }], prerequisites: [] });
  if (readText(path.join(folder, 'go.mod')) !== null) {
    if (readText(path.join(folder, 'main.go')) !== null) return spec('go run .');
    let commands: string[] = [];
    try {
      commands = fs.readdirSync(path.join(folder, 'cmd'), { withFileTypes: true }).filter((e) => e.isDirectory() && readText(path.join(folder, 'cmd', e.name, 'main.go')) !== null).map((e) => e.name).sort();
    } catch {
      commands = [];
    }
    if (commands.length > 0) return spec(`go run ./cmd/${commands[0]}`);
  }
  const entry = PYTHON_ENTRIES.find((name) => readText(path.join(folder, name)) !== null);
  return entry ? spec(`python ${entry}`) : null;
}

/**
 * What an agentic project needs on this computer before its backend starts: one environment variable per model provider
 * (never the key itself), or Ollama running. The connector runtime of the project's Camunda version only reads variables that start with SECRET_.
 * A backup provider is listed too: the workflow keeps running on the next provider when the one before runs out of quota.
 */
function agenticPrerequisites(context: BackendContext): LivePrerequisite[] {
  const choice = context.agentic;
  if (!choice?.enabled || runtimeFamilyOf(context.engine) !== 'c8') return [];
  const needs: LivePrerequisite[] = [];
  (choice.providers && choice.providers.length > 0 ? choice.providers : [choice]).forEach((p, i) => {
    const provider = providerById(p.provider);
    if (provider?.local) {
      if (!needs.some((n) => n.command === 'ollama serve')) needs.push({ name: 'Ollama running on this computer', command: 'ollama serve' });
      return;
    }
    const label = provider?.label ?? p.provider;
    const variable = `SECRET_${p.secretName}`;
    const command = process.platform === 'win32' ? `$env:${variable} = "<your key>"` : `export ${variable}="<your key>"`;
    needs.push({
      name: i === 0
        ? `Set your ${label} key as ${variable} in the same window, before Camunda 8 Run starts`
        : `Set your backup ${label} key as ${variable} in the same window, before Camunda 8 Run starts: the workflow keeps running on it when the provider before it runs out`,
      command,
    });
  });
  return needs;
}

/** The program that has to be running before the backend can start, from the engine the project uses. */
function prerequisitesFor(context: BackendContext): Pick<BackendSpec, 'prerequisites' | 'note'> {
  const needs = engineProgramFor(context);
  return { ...needs, prerequisites: [...agenticPrerequisites(context), ...needs.prerequisites] };
}

function engineProgramFor(context: BackendContext): Pick<BackendSpec, 'prerequisites' | 'note'> {
  // A project on Camunda 7 Run: the install that is exactly its version, started with that install's own script (it stops Camunda 8 Run first when asked through Studio: both use port 8080).
  if (runtimeFamilyOf(context.engine) === 'c7') {
    const installs7 = context.installs7 ?? [];
    const found = installMatching(installs7, context.engineVersion);
    if (found?.runnable) {
      const program = c7StartScript(found);
      return { prerequisites: [{ name: `Camunda 7 Run ${found.version}`, command: /\s/.test(program) ? `"${program}"` : program }] };
    }
    const note = runtimeInstallNote('Camunda 7 Run', installs7, context.engineVersion);
    return { prerequisites: [], ...(note ? { note } : {}) };
  }
  if (runtimeFamilyOf(context.engine) !== 'c8') return { prerequisites: [] };
  const found = context.engineVersion === null ? context.installs.find((i) => i.runnable) ?? context.installs[0] ?? null : installFor(context.installs, context.engineVersion);
  if (found?.runnable) {
    const program = launcherPath(found);
    return { prerequisites: [{ name: `Camunda 8 Run ${found.version}`, command: `${/\s/.test(program) ? `"${program}"` : program} start` }] };
  }
  const note = context.engineVersion === null ? 'Camunda 8 Run is not installed on this computer.' : installNote(context.installs, context.engineVersion);
  return { prerequisites: [], ...(note ? { note } : {}) };
}

/** A backend with the engine's prerequisites added, unless it already names its own. */
export function withPrerequisites(backend: BackendSpec, context: BackendContext): BackendSpec {
  if (backend.prerequisites.length > 0) return backend;
  const needs = prerequisitesFor(context);
  return { ...backend, prerequisites: needs.prerequisites, ...(needs.note ? { note: needs.note } : {}) };
}

/**
 * Works out the backend's address and how to start it from the generated code, for a project whose address file has no
 * `backend`. Files are only read as text. Null when no backend folder holds anything startable.
 */
export function inferBackend(projectDir: string, context: BackendContext): BackendSpec | null {
  for (const name of BACKEND_FOLDERS) {
    const folder = path.join(projectDir, name);
    const found = mavenBackend(projectDir, folder) ?? nodeBackend(projectDir, folder) ?? entryBackend(projectDir, folder);
    if (found) return withPrerequisites(found, context);
  }
  return null;
}
