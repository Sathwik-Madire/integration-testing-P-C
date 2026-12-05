import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeEngineIds, VERSIONS_DIR } from './engines.js';

/** The one loopback address Studio listens on and probes local runtimes at. */
export const LOOPBACK_HOST = '127.0.0.1';

/**
 * How the BRD folder is written in a prompt or a command: relative to the repository (posix slashes) when it is inside it, the absolute path when it is not.
 * It follows BRD_DIR and configuration/paths.json, so no text names a folder the configuration moved.
 */
export function brdRef(cfg: Pick<StudioConfig, 'repoRoot' | 'brdDir'>): string {
  const relative = path.relative(cfg.repoRoot, cfg.brdDir);
  const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  return (inside ? relative : cfg.brdDir).replace(/\\/g, '/');
}

export interface StudioConfig {
  repoRoot: string;
  brdDir: string;
  projectsDir: string;
  /** Where a deleted project's metadata is kept. */
  backupsDir: string;
  host: string;
  port: number;
  /** The port of the web dev server (Vite). STUDIO_WEB_PORT, else configuration/ports.json. */
  webPort: number;
  /** The port of the Pega to Camunda service. PEGA_SERVICE_PORT, else configuration/ports.json. */
  pegaServicePort: number;
  maxFileBytes: number;
  maxFiles: number;
  /** The most files one Organization Artifacts upload (a skill folder has several) or one group may hold. */
  maxLibraryFiles: number;
  webDist: string;
  /** How long a run may print nothing before it is stopped and reported as failed. */
  agentIdleMs: number;
  /** The longest one agent run may last, however much it prints, before it is stopped. STUDIO_MAX_RUN_MINUTES, default 120. */
  agentMaxRunMs: number;
  /** The most turns one run may take, for agents whose CLI documents a flag for it (Claude Code). STUDIO_MAX_TURNS, default 1000. */
  agentMaxTurns: number;
  /** The conversation size (tokens) at which a run compacts itself, for a coding agent that can be told; 0 leaves it to the agent. STUDIO_AUTOCOMPACT_TOKENS, else configuration/agent-run.json. */
  agentAutoCompactTokens?: number;
  /** Whether runs leave out the person's own setup of the coding agent, as far as it can. STUDIO_AGENT_ISOLATION (1 or 0), else configuration/agent-run.json. */
  agentIsolation?: boolean;
  /** How many times in a row Studio resumes a stage the agent left unfinished, without being asked, before it stops and asks the person. STUDIO_AUTO_CONTINUES, default 8; 0 turns it off. */
  agentAutoContinues?: number;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// apps/studio/server/src -> repository root
const defaultRoot = path.resolve(here, '..', '..', '..', '..');

function intFromEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${key} must be a whole number ${max === Number.MAX_SAFE_INTEGER ? 'above 0' : `between 1 and ${max}`}, but it is '${raw}'. Fix it or remove it.`);
  }
  return value;
}

/** The data folders named in configuration/paths.json, the one file Studio and the Python tools (graph_common.py) both read. Plain names when it is missing or unreadable. */
function sharedFolders(repoRoot: string): { brdDir: string; projectsDir: string; backupsDir: string } {
  let file: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(repoRoot, 'configuration', 'paths.json'), 'utf-8'));
    if (typeof parsed === 'object' && parsed !== null) file = parsed as Record<string, unknown>;
  } catch {
    // No shared file: use the defaults below.
  }
  const name = (key: string, fallback: string): string => (typeof file[key] === 'string' && file[key] !== '' ? (file[key] as string) : fallback);
  return { brdDir: name('brdDir', 'BRD'), projectsDir: name('projectsDir', 'projects'), backupsDir: name('backupsDir', 'backups') };
}

/** The ports named in configuration/ports.json, the one file that holds them (Studio, the web dev server, the Pega service script). Missing or unreadable stops start-up with a plain sentence: no port is written in the code. */
export function sharedPorts(repoRoot: string, fallbackRoot: string = defaultRoot): { studio: number; studioWeb: number; pegaService: number } {
  // The repository Studio was pointed at, else the checkout Studio itself runs from.
  const file = [repoRoot, fallbackRoot].map((r) => path.join(r, 'configuration', 'ports.json')).find((f) => fs.existsSync(f)) ?? path.join(repoRoot, 'configuration', 'ports.json');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
  } catch {
    throw new Error(`Cannot read ${file}. It names the ports Orkest AI listens on; restore it from the repository, or set STUDIO_PORT, STUDIO_WEB_PORT and PEGA_SERVICE_PORT.`);
  }
  const port = (key: 'studio' | 'studioWeb' | 'pegaService'): number => {
    const value = parsed?.[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${file}: "${key}" must be a whole number from 1 to 65535.`);
    return value;
  };
  return { studio: port('studio'), studioWeb: port('studioWeb'), pegaService: port('pegaService') };
}

/**
 * The folders inside one generated project, read once from configuration/paths.json (the file engine.js and the Python tools, through .claude/skills/orkest-core/scripts/project_paths.py,
 * read too) from the checkout Studio runs from. The one place Studio names them: write `LAYOUT.docs`, never 'docs'.
 */
function projectLayout(): { requirements: string; docs: string; state: string; resources: string; schema: string; c7ModelRoot: string; versions: string } {
  const file = path.join(defaultRoot, 'configuration', 'paths.json');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
  } catch {
    throw new Error(`Cannot read ${file}. It names the folders inside a generated project; restore it from the repository.`);
  }
  const name = (key: string): string => {
    const value = parsed[key];
    if (typeof value !== 'string' || value === '') throw new Error(`${file}: "${key}" must name a folder.`);
    return value;
  };
  return { requirements: name('requirementsDir'), docs: name('docsDir'), state: name('stateDir'), resources: name('resourcesDir'), schema: name('schemaDir'), c7ModelRoot: name('c7ModelRoot'), versions: VERSIONS_DIR };
}
export const LAYOUT = projectLayout();

/** The folders and files the Pega to Camunda service writes inside a project's `pega-to-camunda/output`, and the Camunda target a flow converts to. Read here, never written again. */
export const PEGA_OUTPUT = {
  graph: 'graph', rules: 'rules', migration: 'migration', conversions: 'conversions', analysis: 'analysis', xml: 'xml',
  graphFile: 'graph_results.json', ruleIndex: 'index.json', manifest: 'manifest.json', conversionSummary: 'summary.json', coverage: 'coverage_report.json', analysisFile: 'analysis_results.json', xmlManifest: 'manifest.csv', planCandidates: 'plan-candidates.json',
  flowTarget: 'bpmn',
} as const;

/** The port the local Camunda 8 Run and Camunda 7 Run answer on (`camundaRun` in configuration/ports.json); C8RUN_PORT and C7RUN_PORT override it per runtime. */
export function sharedRuntimePort(repoRoot: string, fallbackRoot: string = defaultRoot): number {
  const file = [repoRoot, fallbackRoot].map((r) => path.join(r, 'configuration', 'ports.json')).find((f) => fs.existsSync(f)) ?? path.join(repoRoot, 'configuration', 'ports.json');
  let value: unknown;
  try {
    value = (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>).camundaRun;
  } catch {
    throw new Error(`Cannot read ${file}. It names the port the local Camunda Run answers on; restore it from the repository, or set C8RUN_PORT and C7RUN_PORT.`);
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${file}: "camundaRun" must be a whole number from 1 to 65535.`);
  return value;
}

/** How Studio starts a coding agent: configuration/agent-run.json, from the checkout Studio runs from. The one place these values are written. */
export interface AgentRunConfig {
  autoCompactTokens: number;
  isolation: boolean;
  otherEngineSkills: { usedBy: string[]; skills: string[] }[];
  claude: {
    forkSubagents: boolean;
    autoMemory: boolean;
    settingSources: string;
    strictMcp: boolean;
    tools: string[];
    disableBundledSkills: boolean;
    defaultModel: string;
    defaultEffort: string;
    effortLevels: string[];
    keepUserSettingsWhen: string[];
    carryOverUserSettings: Record<string, 'positive-integer' | 'text'>;
  };
  codex: { featuresOff: string[]; bundledSkills: boolean; personalSkillFolders: { inHome: string[]; inCodexHome: string[] }; maxSkillListChars: number };
  opencode: { isolationEnv: Record<string, string> };
  antigravity: { listModels: string[] };
}

export function agentRunConfig(): AgentRunConfig {
  const file = path.join(defaultRoot, 'configuration', 'agent-run.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as AgentRunConfig;
  } catch {
    throw new Error(`Cannot read ${file}. It says how Studio starts a coding agent; restore it from the repository.`);
  }
}

/** Claude Code treats a smaller compaction size as this one, so a smaller value would not do what it says. */
const SMALLEST_COMPACT_TOKENS = 100_000;

function compactTokensFrom(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.STUDIO_AUTOCOMPACT_TOKENS;
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (value !== 0 && !(Number.isInteger(value) && value >= SMALLEST_COMPACT_TOKENS)) {
    throw new Error(`STUDIO_AUTOCOMPACT_TOKENS must be 0 (off) or a whole number of at least ${SMALLEST_COMPACT_TOKENS}, but it is '${raw}'. Fix it or remove it.`);
  }
  return value;
}

function switchFrom(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  if (raw !== '0' && raw !== '1') throw new Error(`${key} must be 1 (on) or 0 (off), but it is '${raw}'. Fix it or remove it.`);
  return raw === '1';
}

/** Every setting has a default; override through the environment. The server only ever binds to loopback. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): StudioConfig {
  const repoRoot = path.resolve(env.STUDIO_REPO_ROOT ?? defaultRoot);
  const folders = sharedFolders(repoRoot);
  const ports = sharedPorts(repoRoot);
  // A mistyped ORKEST_ENGINES stops Studio at start-up with a plain sentence, not as an empty screen later.
  activeEngineIds(env);
  return {
    repoRoot,
    brdDir: path.resolve(repoRoot, env.BRD_DIR ?? folders.brdDir),
    // The same folder the Python tools use: both read configuration/paths.json (a test enforces it).
    projectsDir: path.resolve(repoRoot, env.PROJECTS_DIR ?? folders.projectsDir),
    backupsDir: path.resolve(repoRoot, env.BACKUPS_DIR ?? folders.backupsDir),
    host: LOOPBACK_HOST,
    port: intFromEnv(env, 'STUDIO_PORT', ports.studio, 65535),
    webPort: intFromEnv(env, 'STUDIO_WEB_PORT', ports.studioWeb, 65535),
    pegaServicePort: intFromEnv(env, 'PEGA_SERVICE_PORT', ports.pegaService, 65535),
    maxFileBytes: intFromEnv(env, 'STUDIO_MAX_FILE_MB', 25) * 1024 * 1024,
    maxFiles: intFromEnv(env, 'STUDIO_MAX_FILES', 10),
    maxLibraryFiles: intFromEnv(env, 'STUDIO_MAX_LIBRARY_FILES', 400),
    webDist: path.resolve(here, '..', '..', 'web', 'dist'),
    agentIdleMs: intFromEnv(env, 'STUDIO_AGENT_IDLE_SECONDS', 120) * 1000,
    agentMaxRunMs: intFromEnv(env, 'STUDIO_MAX_RUN_MINUTES', 120) * 60_000,
    agentMaxTurns: intFromEnv(env, 'STUDIO_MAX_TURNS', 1000),
    agentAutoContinues: intFromEnv(env, 'STUDIO_AUTO_CONTINUES', 8),
    agentAutoCompactTokens: compactTokensFrom(env),
    agentIsolation: switchFrom(env, 'STUDIO_AGENT_ISOLATION'),
  };
}
