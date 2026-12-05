import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { LiveBackend, LiveInfo, LiveLink, LivePattern, LivePrerequisite, LiveStart } from '../../shared/types.js';
import { detectCamunda7Installs, detectCamundaInstalls, type CamundaInstall } from './camunda-install.js';
import { baseEngineOf, runtimeFamilyOf, versionShapeOf } from './engines.js';
import { inferBackend, inferLive, withPrerequisites, type BackendContext, type BackendSpec } from './live-infer.js';
import type { ProjectStore } from './projects.js';
import { readGenerationState } from './stages.js';
import { LAYOUT } from './config.js';

/** Where the pipeline records the running application's addresses; the contract is in .claude/standards/live-urls.md. */
const LIVE_FILE = path.join(LAYOUT.state, 'live-urls.json');
const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 50;
const MAX_NAME = 80;
const MAX_DESCRIPTION = 200;
const MAX_URL = 300;
const MAX_COMMAND = 300;
const MAX_CONCURRENT = 8;

// Nothing but this computer is ever asked or linked.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface ValidLive {
  updatedAt: string | null;
  baseUrl: string | null;
  screens: { name: string; url: string; description?: string }[];
  services: { name: string; url: string }[];
  start: LiveStart[];
  /** The backend as the pipeline wrote it; null when the file has none. */
  backend: BackendSpec | null;
  /** Routes that need a value in the address; only ever worked out from the code. */
  patterns: LivePattern[];
  /** True when the addresses were worked out from the generated code, not written by the pipeline. */
  inferred: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function label(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || CONTROL.test(value)) return null;
  const text = value.trim();
  return text !== '' && text.length <= max ? text : null;
}

/** An absolute address Studio may link and ask: plain http, a loopback host, no sign-in details. */
function localUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > MAX_URL || CONTROL.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname) && url.username === '' && url.password === '' ? url : null;
  } catch {
    return null;
  }
}

/** A path that stays inside the base address: it starts with one slash, and no segment steps up or sideways. */
function resolvePath(value: unknown, base: URL | null): string | null {
  if (!base || typeof value !== 'string' || value.length > MAX_URL || CONTROL.test(value)) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  const onlyPath = value.split(/[?#]/)[0];
  const steps = onlyPath.split('/').some((segment) => {
    try {
      return ['.', '..'].includes(decodeURIComponent(segment));
    } catch {
      return true;
    }
  });
  if (steps) return null;
  const resolved = new URL(value, base);
  return resolved.origin === base.origin ? resolved.href : null;
}

/** A folder relative to the project folder, never leaving it. */
function relativeFolder(value: unknown): string | null {
  const text = label(value, MAX_URL);
  if (!text || text.includes('\\') || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null;
  return text.split('/').includes('..') ? null : text;
}

/**
 * Normalizes start commands for cross-shell compatibility (specifically PowerShell on Windows).
 * In PowerShell, unquoted -Dkey.name=val gets split at the dots and fails with
 * "Unknown lifecycle phase". Wrapping in quotes ensures it runs cleanly in PowerShell, cmd, and bash.
 */
export function normalizeCommand(cmd: string): string {
  return cmd.replace(/(?<=^|\s)(-D[a-zA-Z0-9_.-]+=[^\s"']+)/g, '"$1"');
}

/** One way to start a server: a name, a folder inside the project and a command. */
function startEntry(item: Record<string, unknown>): LiveStart | null {
  const name = label(item.name, MAX_NAME);
  const cwd = relativeFolder(item.cwd);
  const rawCommand = label(item.command, MAX_COMMAND);
  const command = rawCommand ? normalizeCommand(rawCommand) : null;
  return name && cwd && command ? { name, cwd, command } : null;
}

/** Keeps the entries that are shaped right, up to the cap; everything else is counted, not shown. */
function entries<T>(raw: unknown, keep: (item: Record<string, unknown>) => T | null): { kept: T[]; problems: number } {
  if (raw === undefined) return { kept: [], problems: 0 };
  if (!Array.isArray(raw)) return { kept: [], problems: 1 };
  const kept: T[] = [];
  let problems = Math.max(0, raw.length - MAX_ENTRIES);
  for (const item of raw.slice(0, MAX_ENTRIES)) {
    const entry = isRecord(item) ? keep(item) : null;
    if (entry === null) problems++;
    else kept.push(entry);
  }
  return { kept, problems };
}

/** The `backend` object of the file, reduced to what is safe to show. A bad address drops the whole object; a bad entry only itself. */
function validateBackend(raw: unknown): { backend: BackendSpec | null; problems: number } {
  if (raw === undefined) return { backend: null, problems: 0 };
  if (!isRecord(raw)) return { backend: null, problems: 1 };
  let problems = 0;
  let baseUrl: string | null = null;
  if (raw.baseUrl !== undefined) {
    baseUrl = localUrl(raw.baseUrl)?.href ?? null;
    if (baseUrl === null) return { backend: null, problems: 1 };
  }
  let healthUrl: string | undefined;
  if (raw.healthUrl !== undefined) {
    healthUrl = localUrl(raw.healthUrl)?.href;
    if (healthUrl === undefined) problems++;
  }
  const start = entries<LiveStart>(raw.start, startEntry);
  const prerequisites = entries<LivePrerequisite>(raw.prerequisites, (item) => {
    const name = label(item.name, MAX_NAME);
    const rawCommand = label(item.command, MAX_COMMAND);
    const command = rawCommand ? normalizeCommand(rawCommand) : null;
    return name && command ? { name, command } : null;
  });
  return { backend: { baseUrl, ...(healthUrl ? { healthUrl } : {}), start: start.kept, prerequisites: prerequisites.kept }, problems: problems + start.problems + prerequisites.problems };
}

/** Reduces whatever the file held to what is safe to show, and counts what was dropped. `live` is null when the file is not an object. */
export function validateLive(raw: unknown): { live: ValidLive | null; problems: number } {
  if (!isRecord(raw)) return { live: null, problems: 1 };
  let problems = 0;
  let base: URL | null = null;
  if (raw.baseUrl !== undefined) {
    base = localUrl(raw.baseUrl);
    if (!base) problems++;
  }
  const screens = entries(raw.screens, (item) => {
    const name = label(item.name, MAX_NAME);
    if (!name || (item.path === undefined) === (item.url === undefined)) return null;
    const url = item.path !== undefined ? resolvePath(item.path, base) : localUrl(item.url)?.href ?? null;
    if (!url) return null;
    if (item.description === undefined) return { name, url };
    const description = label(item.description, MAX_DESCRIPTION);
    return description ? { name, url, description } : null;
  });
  const services = entries(raw.services, (item) => {
    const name = label(item.name, MAX_NAME);
    const url = localUrl(item.url)?.href;
    return name && url ? { name, url } : null;
  });
  const start = entries<LiveStart>(raw.start, startEntry);
  const backend = validateBackend(raw.backend);
  const stamp = typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt)) ? raw.updatedAt : null;
  return {
    live: { updatedAt: stamp, baseUrl: base?.href ?? null, screens: screens.kept, services: services.kept, start: start.kept, backend: backend.backend, patterns: [], inferred: false },
    problems: problems + screens.problems + services.problems + start.problems + backend.problems,
  };
}

/** Identifies the set of addresses, so a change of what is running can be told from a re-check of the same thing. */
export function liveSignature(live: ValidLive): string {
  const text = JSON.stringify({
    base: live.baseUrl,
    screens: live.screens.map((s) => `${s.name}|${s.url}`).sort(),
    services: live.services.map((s) => `${s.name}|${s.url}`).sort(),
  });
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** What the conversation says when the addresses first appear or change. Built from the validated file only. */
export function liveNotice(live: ValidLive): string {
  const parts = ['The application is running.'];
  if (live.baseUrl) parts.push(`Base address: ${live.baseUrl}.`);
  if (live.screens.length > 0) parts.push(`Screens: ${live.screens.map((s) => `${s.name} at ${s.url}`).join('; ')}.`);
  return parts.join(' ');
}

type Read = { kind: 'absent' } | { kind: 'unusable' } | { kind: 'file'; raw: string };

function readFile(projectDir: string): Read {
  const file = path.join(projectDir, LIVE_FILE);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return { kind: 'unusable' };
    return { kind: 'file', raw: fs.readFileSync(file, 'utf-8') };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unusable' };
  }
}

function parse(read: Read): { live: ValidLive | null; problems: number } {
  if (read.kind === 'absent') return { live: null, problems: 0 };
  if (read.kind === 'unusable') return { live: null, problems: 1 };
  try {
    return validateLive(JSON.parse(read.raw));
  } catch {
    return { live: null, problems: 1 };
  }
}

interface Answer {
  status: 'up' | 'down';
  headers: http.IncomingHttpHeaders;
}

/** Asks one address with a plain GET: any answer below 500 means something is serving. No redirect is followed and the body is thrown away. */
function probe(url: string, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (answer: Answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const req = http.request(url, { method: 'GET', agent: false, headers: { accept: '*/*' } }, (res) => {
      finish({ status: (res.statusCode ?? 500) < 500 ? 'up' : 'down', headers: res.headers });
      res.destroy();
    });
    const timer = setTimeout(() => {
      finish({ status: 'down', headers: {} });
      req.destroy();
    }, timeoutMs);
    req.on('error', () => finish({ status: 'down', headers: {} }));
    req.end();
  });
}

const headerText = (value: string | string[] | undefined): string => (Array.isArray(value) ? value.join(',') : value ?? '');

/** Does one frame-ancestors source name the page that would show this one? Only the origin Studio is open at counts. */
function allowsOrigin(source: string, origin: string | undefined): boolean {
  const text = source.toLowerCase();
  if (text === '*' || text === 'http:') return true;
  if (!origin || text.startsWith("'")) return false;
  // A star stands for a port or a sub-domain; everything else is matched literally.
  const literal = text.replace(/\/$/, '').split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`^${literal.join('[^/]*')}$`);
  return pattern.test(origin) || pattern.test(origin.replace(/^http:\/\//, ''));
}

/**
 * Whether a page's own headers let it be shown inside Studio: not X-Frame-Options DENY or SAMEORIGIN, and no frame-ancestors
 * that leaves out the origin Studio is open at (or a star). Every policy the page sends must allow it.
 */
export function embeddableFrom(headers: http.IncomingHttpHeaders, studioOrigin: string | undefined): boolean {
  const frameOptions = headerText(headers['x-frame-options']).split(',').map((v) => v.trim().toLowerCase());
  if (frameOptions.some((v) => v === 'deny' || v === 'sameorigin')) return false;
  for (const policy of headerText(headers['content-security-policy']).split(',')) {
    const directive = policy.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0]?.toLowerCase() === 'frame-ancestors');
    if (directive && !directive.slice(1).some((source) => allowsOrigin(source, studioOrigin))) return false;
  }
  return true;
}

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface LiveOptions {
  timeoutMs?: number;
  /** How long the answers of the last check are reused while the file is unchanged. */
  cacheMs?: number;
  /** Looks for Camunda 8 Run on this computer; only called for a Camunda project. Reads folders and starts nothing. */
  detectInstalls?: () => CamundaInstall[];
  /** Looks for Camunda 7 Run on this computer; only called for a project whose engine runs on it. */
  detectInstalls7?: () => CamundaInstall[];
}

/** A Camunda version as the state file and the project record it: major and minor. */
const MINOR_VERSION = /^\d+\.\d+(?:\.\d+)?$/;

/** Reads each project's address file, checks the addresses from this computer, and notices when the set changes. */
export class LiveService {
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly detectInstalls: () => CamundaInstall[];
  private readonly detectInstalls7: () => CamundaInstall[];
  private readonly cache = new Map<string, { raw: string; at: number; result: Promise<LiveInfo> }>();
  private readonly announced = new Map<string, string>();

  constructor(private readonly store: ProjectStore, options: LiveOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.cacheMs = options.cacheMs ?? 3000;
    this.detectInstalls = options.detectInstalls ?? detectCamundaInstalls;
    this.detectInstalls7 = options.detectInstalls7 ?? detectCamunda7Installs;
  }

  /** What the project runs on: the engine and Camunda version chosen for it, else the ones its state file records. */
  private backendContext(slug: string): BackendContext {
    const meta = this.store.get(slug);
    const state = readGenerationState(this.store.projectPath(slug));
    // An engine that starts from Pega runs as the engine it is built on.
    const named = meta.engine ?? state?.engine ?? null;
    const engine = named === null ? null : baseEngineOf(named);
    const version = [meta.engineVersion, state?.engineVersion].find((v): v is string => typeof v === 'string' && MINOR_VERSION.test(v)) ?? null;
    // A Camunda 8 project records a minor version (8.9); a Camunda 7 project the full one (7.24.0).
    const family = runtimeFamilyOf(engine);
    const onC7 = family === 'c7';
    const minorOnly = version !== null && versionShapeOf(engine) === 'minor' ? version.split('.').slice(0, 2).join('.') : version;
    return { engine, engineVersion: family !== null ? minorOnly : null, installs: family === 'c8' ? this.detectInstalls() : [], installs7: onC7 ? this.detectInstalls7() : [], agentic: meta.agentic ?? null };
  }

  /**
   * `studioOrigin` is the address Studio is open at, which decides whether a page's frame-ancestors lets it be shown here.
   * Without the pipeline's file, the addresses are worked out from the generated code and marked inferred.
   */
  async info(slug: string, studioOrigin?: string): Promise<LiveInfo> {
    const projectDir = this.store.projectPath(slug);
    const read = readFile(projectDir);
    let { live, problems } = parse(read);
    if (read.kind === 'absent') live = inferLive(projectDir);
    // The backend is the file's, else worked out from the code; a project with only a backend still has a page to show it on.
    const context = this.backendContext(slug);
    const backend = live?.backend ? withPrerequisites(live.backend, context) : read.kind === 'unusable' ? null : inferBackend(projectDir, context);
    if (!live && backend) live = { updatedAt: null, baseUrl: null, screens: [], services: [], start: [], backend: null, patterns: [], inferred: true };
    if (!live) return { available: false, problems };
    live = { ...live, backend };
    const key = `${slug}|${studioOrigin ?? ''}`;
    const identity = read.kind === 'file' ? read.raw : JSON.stringify(live);
    const cached = this.cache.get(key);
    if (cached && cached.raw === identity && Date.now() - cached.at < this.cacheMs) return cached.result;
    const result = this.check(live, problems, studioOrigin);
    this.cache.set(key, { raw: identity, at: Date.now(), result });
    return result;
  }

  private async check(live: ValidLive, problems: number, studioOrigin: string | undefined): Promise<LiveInfo> {
    const watched = live.backend?.healthUrl ?? live.backend?.baseUrl ?? null;
    const targets = [...(live.baseUrl ? [live.baseUrl] : []), ...live.screens.map((s) => s.url), ...live.services.map((s) => s.url), ...(watched ? [watched] : [])];
    const answers = await mapLimited(targets, MAX_CONCURRENT, (url) => probe(url, this.timeoutMs));
    let at = 0;
    const next = (url: string): Pick<LiveLink, 'status' | 'embeddable'> => {
      const { status, headers } = answers[at++];
      // Studio's own frame policy cannot name an IPv6 host, so the browser would block such a frame whatever the page says.
      return status === 'up' ? { status, embeddable: new URL(url).hostname !== '[::1]' && embeddableFrom(headers, studioOrigin) } : { status };
    };
    const baseStatus = live.baseUrl ? next(live.baseUrl).status : null;
    const withStatus = <T extends { url: string }>(list: T[]): (T & Pick<LiveLink, 'status' | 'embeddable'>)[] => list.map((item) => ({ ...item, ...next(item.url) }));
    const screens = withStatus(live.screens);
    const services = withStatus(live.services);
    const backend: LiveBackend | null = live.backend ? { ...live.backend, status: watched ? next(watched).status : null } : null;
    const { updatedAt, baseUrl, start, patterns, inferred } = live;
    return { available: true, updatedAt, baseUrl, baseStatus, screens, services, patterns, inferred, start, backend, problems, checkedAt: new Date().toISOString() };
  }

  /**
   * The message to post when this project's addresses first appear or differ from the last ones announced, otherwise null.
   * The last set is also kept with the project, so a restart does not announce the same thing again.
   */
  notice(slug: string): string | null {
    const { live } = parse(readFile(this.store.projectPath(slug)));
    if (!live || (live.baseUrl === null && live.screens.length === 0 && live.services.length === 0)) return null;
    const signature = liveSignature(live);
    const last = this.announced.get(slug) ?? this.store.get(slug).liveSignature;
    this.announced.set(slug, signature);
    if (last === signature) return null;
    this.store.update(slug, { liveSignature: signature });
    return liveNotice(live);
  }
}
