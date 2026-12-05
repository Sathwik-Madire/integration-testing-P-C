import fs from 'node:fs';
import { keyStates } from './openbao/keys.js';
import { ignoredCredentials, ignoredCredentialsWarning } from './credential-warning.js';
import net from 'node:net';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import type { AgenticProvider, DoctorCheck, DoctorReport, ProbeResult } from '../../shared/types.js';
import { resolveProgram, spawnSpec, whichProgram } from './agents/exec.js';
import { C7RUN_ENV, C8RUN_ENV, type CamundaInstall, detectCamunda7Installs, detectCamundaInstalls, installFor, installMatching, minorOf, runtimeInstallNote } from './camunda-install.js';
import type { StudioConfig } from './config.js';
import { findPython, PYTHON_MISSING_TEXT, type PythonLookup } from './python.js';
import { loadSettings, settingsProblem, studioFolder, type StudioSettings } from './settings.js';
import { probeEnv, probeExecutable, runProgram } from './settings-probe.js';
import { isEngine, providerById, requirementsFor, type Requirement } from './engines.js';
import { nodeMinimum } from './startup.js';
import { olderThan } from './version.js';

/** What running a tool by name told us: not on the computer, failed, or its first lines of output. */
export interface ToolRun {
  found: boolean;
  ok: boolean;
  output: string;
}

export interface DoctorDeps {
  cfg: StudioConfig;
  settings: StudioSettings;
  /** The engine being built (any id; one the registry does not know is ignored); decides which rows are shown, from the registry's requirements. */
  engine?: string | null;
  /** The engine version of the project (for example 8.10), when known: the Camunda 8 Run row then looks for that version. */
  engineVersion?: string | null;
  /** True when this runs inside the running Studio server, so the port being busy is Studio itself. */
  running?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  /** Where the settings file is looked up (STUDIO_SETTINGS_FILE); the real environment by default. */
  settingsEnv?: NodeJS.ProcessEnv;
  // The rest is replaced in tests so no real program is started.
  runTool?: (name: string, args: string[]) => Promise<ToolRun>;
  python?: (repoRoot: string) => PythonLookup;
  pythonPackages?: (python: { file: string; args: string[] }) => Promise<boolean>;
  portFree?: (port: number, host: string) => Promise<boolean>;
  /** Whether a Studio already answers on this address (so a busy port is Studio itself, not another program). */
  studioAnswers?: (port: number, host: string) => Promise<boolean>;
  writable?: (dir: string) => boolean;
  installs?: () => CamundaInstall[];
  /** The Camunda 7 Run installs; the real search unless a test supplies one. */
  installs7?: () => CamundaInstall[];
  probe?: (settings: StudioSettings) => Promise<ProbeResult>;
  /** The model providers of the workflow (names only): one row each says whether the key's environment variable is visible to Studio. */
  providers?: AgenticProvider[];
  /** Whether a name is set for this user or computer outside Studio's running environment (Windows only); absent when it cannot be checked. */
  persistentKey?: (name: string) => Promise<boolean>;
}

const TOOL_TIMEOUT_MS = 20_000;
const TOOL_MAX_BYTES = 4096;
/** The modules the document guard and graph tools import; installed by `npm run setup`. */
const PYTHON_IMPORTS = 'import fitz, pdfplumber, docx, jsonschema';

/** Runs a command by name (or by full path) the way Studio runs agents: PATHEXT lookup, .cmd launchers through cmd.exe, no shell. */
export async function defaultRunTool(name: string, args: string[], { env = process.env, platform = process.platform }: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<ToolRun> {
  const file = whichProgram(name, { env, platform });
  if (!file) return { found: false, ok: false, output: '' };
  const spec = spawnSpec(resolveProgram(file, { platform }), args, probeEnv(env));
  if ('problem' in spec) return { found: true, ok: false, output: '' };
  const result = await runProgram(nodeSpawn, spec.file, spec.args, TOOL_TIMEOUT_MS, TOOL_MAX_BYTES, undefined, spec.verbatim);
  return { found: true, ok: !result.timedOut && !result.startError && result.code === 0, output: result.output.toString('utf-8').trim() };
}

const defaultPackages = (python: { file: string; args: string[] }): Promise<boolean> =>
  new Promise((resolve) => {
    try {
      const child = nodeSpawn(python.file, [...python.args, '-c', PYTHON_IMPORTS], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => (child.kill(), resolve(false)), TOOL_TIMEOUT_MS);
      child.on('error', () => (clearTimeout(timer), resolve(false)));
      child.on('close', (code) => (clearTimeout(timer), resolve(code === 0)));
    } catch {
      resolve(false);
    }
  });

const defaultStudioAnswers = async (port: number, host: string): Promise<boolean> => {
  try {
    const response = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    return response.ok && ((await response.json()) as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
};

const defaultPortFree = (port: number, host: string): Promise<boolean> =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });

/** True when a file can be created in the folder, or in the nearest existing folder above it (the folder is created later). */
function defaultWritable(dir: string): boolean {
  let at = dir;
  while (!fs.existsSync(at)) {
    const up = path.dirname(at);
    if (up === at) return false;
    at = up;
  }
  const probe = path.join(at, `.orkest-write-check-${process.pid}`);
  try {
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

const firstLine = (text: string): string => text.split(/\r?\n/).find((l) => l.trim() !== '')?.trim().slice(0, 120) ?? '';
const check = (id: string, label: string, status: DoctorCheck['status'], detail: string, fix: string | null = null): DoctorCheck => ({ id, label, status, detail, fix });

const LEVEL_STATUS: Record<Requirement['level'], DoctorCheck['status']> = { required: 'fail', recommended: 'warn', optional: 'info' };

interface RequirementContext {
  cfg: StudioConfig;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Runs a command; `python` means the Python the tools use. */
  exec: (command: string, args: string[]) => Promise<ToolRun>;
  runTool: (name: string, args: string[]) => Promise<ToolRun>;
  installs: () => CamundaInstall[];
  installs7: () => CamundaInstall[];
  engineVersion: string | null;
}

const versionIn = (text: string): string | null => /\d+(?:\.\d+)*/.exec(text)?.[0] ?? null;

/** One declared requirement as one row: found, missing (shown by its level) or too old. */
async function checkRequirement(r: Requirement, ctx: RequirementContext): Promise<DoctorCheck> {
  const missing = LEVEL_STATUS[r.level];
  const notFound = (detail: string) => check(r.id, r.label, missing, `${detail} ${r.why}`, missing === 'info' ? null : r.fix);
  const d = r.detect;

  if (d.kind === 'command') {
    let run: ToolRun = { found: false, ok: false, output: '' };
    let where = 'on this computer';
    for (const rel of d.repoPaths ?? []) {
      const file = path.join(ctx.cfg.repoRoot, ...rel.split('/')) + (ctx.platform === 'win32' ? '.exe' : '');
      if (!fs.existsSync(file)) continue;
      run = await ctx.runTool(file, d.args);
      where = 'in the bin folder of this repository';
      if (run.ok) break;
    }
    if (!run.ok) {
      run = await ctx.exec((d.pathVariable && ctx.env[d.pathVariable]) || d.command, d.args);
      where = 'on this computer';
    }
    if (!run.ok) return notFound(`${r.label} was ${run.found ? 'found but did not run' : 'not found'}.`);
    const version = versionIn(run.output);
    if (d.minVersion && version && olderThan(version, d.minVersion)) return notFound(`${r.label} ${version} is too old; version ${d.minVersion} or newer is needed.`);
    const detail = firstLine(run.output) || 'Installed.';
    return check(r.id, r.label, 'ok', d.repoPaths ? `${detail} (found ${where})` : detail);
  }

  // The only other kind a requirement declares: a Camunda Run (Camunda 7 Run is judged by its full version, Camunda 8 Run by its minor).
  if (d.family === 'c7') return checkCamunda7Run(r, ctx, notFound);
  const all = ctx.installs();
  const runnable = all.filter((i) => i.runnable);
  const versions = runnable.map((i) => i.version).join(', ');
  const hint = `If it is somewhere unusual, set ${C8RUN_ENV} to its folder and check again.`;
  if (runnable.length === 0) {
    const unusable = all.length > 0 ? ` (${all.map((i) => i.version).join(', ')} found, but the start program is missing)` : '';
    return notFound(`Camunda 8 Run was not found${unusable}. ${hint}`);
  }
  if (ctx.engineVersion) {
    const minor = minorOf(ctx.engineVersion);
    const match = installFor(runnable, minor);
    if (!match) return notFound(`Camunda 8 Run ${versions} found, but this project is built for ${ctx.engineVersion} and no ${minor}.x install exists. ${hint}`);
    return check(r.id, r.label, 'ok', `Camunda 8 Run ${match.version} will run this ${minor} project (found: ${versions}).`);
  }
  return check(r.id, r.label, 'ok', `Found: ${versions}.`);
}

/** Camunda 7 Run: every installed version is listed, and the project's recorded version must be installed exactly (7.23.0 does not run a 7.24.0 project). */
function checkCamunda7Run(r: Requirement, ctx: RequirementContext, notFound: (detail: string) => DoctorCheck): DoctorCheck {
  const all = ctx.installs7();
  const runnable = all.filter((i) => i.runnable);
  const versions = runnable.map((i) => i.version).join(', ');
  const hint = `If it is somewhere unusual, set ${C7RUN_ENV} to its folder and check again.`;
  if (runnable.length === 0) {
    const unusable = all.length > 0 ? ` (${all.map((i) => i.version).join(', ')} found, but the start program is missing)` : '';
    return notFound(`Camunda 7 Run was not found${unusable}. ${hint}`);
  }
  if (ctx.engineVersion) {
    const match = installMatching(runnable, ctx.engineVersion);
    if (!match) return notFound(`${runtimeInstallNote('Camunda 7 Run', runnable, ctx.engineVersion)} ${hint}`);
    return check(r.id, r.label, 'ok', `Camunda 7 Run ${match.version} will run this project (found: ${versions}).`);
  }
  return check(r.id, r.label, 'ok', `Found: ${versions}.`);
}

/**
 * Looks at this computer and says, row by row and in plain words, what works and what to do about what does not.
 * Everything is injectable so tests run without real programs; nothing here writes to the repository or the settings.
 */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const { cfg, settings } = deps;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const engine = deps.engine ?? null;
  const runTool = deps.runTool ?? ((name: string, args: string[]) => defaultRunTool(name, args, { env, platform }));
  const checks: DoctorCheck[] = [];

  // Node
  const minimum = nodeMinimum(cfg.repoRoot);
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  checks.push(olderThan(nodeVersion, minimum)
    ? check('node', 'Node.js', 'fail', `Node ${nodeVersion} is too old. Studio needs ${minimum} or newer.`, `Install Node ${minimum} or newer from nodejs.org, then start Studio again. If you use nvm, run "nvm use" in the project folder.`)
    : check('node', 'Node.js', 'ok', `Version ${nodeVersion}.`));

  // Python, its packages and the .venv folder
  const lookup = (deps.python ?? ((root: string) => findPython(root, env, platform)))(cfg.repoRoot);
  if (lookup.found) {
    checks.push(check('python', 'Python', 'ok', `Python ${lookup.found.version} (from ${lookup.found.label}).`));
    const packages = await (deps.pythonPackages ?? defaultPackages)(lookup.found);
    checks.push(packages
      ? check('packages', 'Python packages', 'ok', 'The packages the document and graph tools need are installed.')
      : check('packages', 'Python packages', 'fail', 'Some packages that the tools need are missing.', 'Run "npm run setup" in the apps/studio folder.'));
  } else {
    checks.push(check('python', 'Python', 'fail', `No Python 3 was found. Looked for: ${lookup.tried.join(', ')}.`, PYTHON_MISSING_TEXT));
    checks.push(check('packages', 'Python packages', 'info', 'Checked once Python is found.'));
  }
  checks.push(fs.existsSync(path.join(cfg.repoRoot, '.venv'))
    ? check('venv', 'Project Python folder', 'ok', 'The .venv folder exists.')
    : check('venv', 'Project Python folder', 'warn', 'There is no .venv folder, so the tools use whichever Python is on this computer and may lack packages.', 'Run "npm run setup" in the apps/studio folder.'));

  // git, Java, Maven
  const git = await runTool('git', ['--version']);
  checks.push(git.ok
    ? check('git', 'Git', 'ok', firstLine(git.output) || 'Installed.')
    : check('git', 'Git', 'warn', 'Git was not found. Each generated project is kept in its own Git repository.', 'Install Git from git-scm.com.'));

  // What the chosen engine needs, as the registry declares it (nothing is hard-coded per engine here)
  const requirements = engine !== null && isEngine(engine) ? requirementsFor(engine) ?? [] : [];
  const exec = (command: string, args: string[]): Promise<ToolRun> =>
    command === 'python' && lookup.found ? runTool(lookup.found.file, [...lookup.found.args, ...args]) : runTool(command, args);
  const context = { cfg, env, platform, exec, runTool, installs: deps.installs ?? (() => detectCamundaInstalls({ env, platform })), installs7: deps.installs7 ?? (() => detectCamunda7Installs({ env, platform })), engineVersion: deps.engineVersion ?? null };
  for (const requirement of requirements) {
    checks.push(await checkRequirement(requirement, context));
  }

  // One row per model provider's key name. Only a warning: the workflow engine reads its own environment, which Studio cannot see.
  const hosted = (deps.providers ?? []).filter((p) => !providerById(p.provider)?.local);
  const states = await keyStates(hosted.map((p) => p.secretName), { env, persistent: deps.persistentKey });
  for (const p of hosted) {
    const id = `model-key-${p.secretName}`;
    const label = `Model key ${p.secretName}`;
    const how = `Save the key for ${p.secretName} in Studio (Settings, model providers). It goes to the secret store, and Studio gives it to Camunda 8 Run as SECRET_${p.secretName} when it starts it. A key in the environment or .env is ignored.`;
    const state = states[p.secretName];
    if (state === 'found') checks.push(check(id, label, 'ok', `${p.secretName} is saved in the secret store (for ${p.provider}).`));
    else checks.push(check(id, label, 'warn', `${p.secretName} is not saved in the secret store (for ${p.provider}). The workflow switches to this provider when the one before runs out, and cannot use it without the key.`, how));
  }

  // Credentials outside the secret store: ignored, named (never valued) so the person can move them.
  const ignored = ignoredCredentialsWarning(ignoredCredentials(cfg.repoRoot, env));
  if (ignored.length > 0) checks.push(check('credentials-ignored', 'Credentials outside the secret store', 'warn', ignored.join(' '), 'In apps/studio run: npm run secrets:move, then npm run secrets:move:apply.'));

  // The address Studio listens on
  if (deps.running) {
    checks.push(check('port', 'Studio address', 'ok', `Studio is running on ${cfg.host}:${cfg.port}.`));
  } else {
    const free = await (deps.portFree ?? defaultPortFree)(cfg.port, cfg.host);
    const studio = !free && (await (deps.studioAnswers ?? defaultStudioAnswers)(cfg.port, cfg.host));
    checks.push(free
      ? check('port', 'Studio address', 'ok', `Port ${cfg.port} is free.`)
      : studio
      ? check('port', 'Studio address', 'ok', `Studio is already running on ${cfg.host}:${cfg.port}.`)
      : check('port', 'Studio address', 'fail', `Another program is already using port ${cfg.port}.`, 'Close that program, or set STUDIO_PORT to a free number (for example 4101) and start Studio again.'));
  }

  // Folders Studio writes to, named by what they hold
  const canWrite = deps.writable ?? defaultWritable;
  const roles: [string, string][] = [['requirements uploads (BRD)', cfg.brdDir], ['generated projects (projects)', cfg.projectsDir], ['project backups (backups)', cfg.backupsDir], ['Studio settings', studioFolder(deps.settingsEnv)]];
  const blocked = roles.filter(([, dir]) => !canWrite(dir)).map(([role]) => role);
  checks.push(blocked.length === 0
    ? check('folders', 'Folders Studio writes to', 'ok', 'All of them can be written.')
    : check('folders', 'Folders Studio writes to', 'fail', `Studio cannot write to: ${blocked.join(', ')}.`, 'Check that the folder is not read-only and that you own it, or point BRD_DIR, PROJECTS_DIR or BACKUPS_DIR at a folder you can write to.'));

  // The settings file
  const problem = settingsProblem(deps.settingsEnv ?? process.env);
  if (problem?.kind === 'corrupt') {
    checks.push(check('settings', 'Settings file', 'warn', `Your Settings file could not be read, so Studio started with nothing chosen.${problem.backup ? ' A copy of the old file was kept next to it, ending in .bak.' : ''}`, 'Choose your coding agent again in Settings.'));
  } else if (problem?.kind === 'newer') {
    checks.push(check('settings', 'Settings file', 'info', 'Your Settings file was saved by a newer Studio. This one reads what it understands and keeps the rest untouched.'));
  } else {
    checks.push(check('settings', 'Settings file', 'ok', 'Readable.'));
  }

  // The coding agent
  if (settings.agentId === null || settings.executablePath === null) {
    checks.push(check('agent', 'Coding agent', 'warn', 'No coding agent is chosen yet.', 'Open Settings, choose your coding agent and press Detect.'));
  } else {
    const probe = await (deps.probe ?? ((s: StudioSettings) => probeExecutable({ agentId: s.agentId as string, executablePath: s.executablePath as string, wsl: s.wsl })))(settings);
    if (!probe.ok) {
      checks.push(check('agent', 'Coding agent', 'fail', probe.reason, 'Open Settings and press Detect, or paste the path again.'));
    } else {
      const changed = settings.cliVersion && probe.version && settings.cliVersion !== probe.version ? ` It was ${settings.cliVersion} when you last saved Settings.` : '';
      checks.push(probe.warning
        ? check('agent', 'Coding agent', 'warn', `${probe.warning}${changed}`, 'Update the program, then check again.')
        : check('agent', 'Coding agent', 'ok', `${probe.version ? `Version ${probe.version}.` : 'It runs.'}${changed}`));
    }
  }

  // The repository
  const hasRepo = fs.existsSync(path.join(cfg.repoRoot, '.claude', 'skills'));
  checks.push(hasRepo
    ? check('repo', 'Orkest-AI folders', 'ok', 'The skills folder (with the tools of each skill) was found.')
    : check('repo', 'Orkest-AI folders', 'fail', 'The skills folder (.claude/skills) was not found where Studio looks.', 'Start Studio from the Orkest-AI repository, or set STUDIO_REPO_ROOT to its folder.'));

  const note = engine === null ? 'Pick what you are building and Studio shows what that needs.' : isEngine(engine) ? undefined : `Studio does not know "${String(engine).slice(0, 40)}", so it shows only what every build needs.`;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
  if (failed > 0) return { checks, note, verdict: 'blocked', headline: `${failed} ${plural(failed, 'thing needs', 'things need')} fixing before Studio can build.` };
  if (warned > 0) return { checks, note, verdict: 'attention', headline: `Studio can run, but ${warned} ${plural(warned, 'thing needs', 'things need')} a look.` };
  return { checks, note, verdict: 'ready', headline: 'This computer is ready.' };
}

const MARK: Record<DoctorCheck['status'], string> = { ok: '[OK]  ', warn: '[WARN]', fail: '[FAIL]', info: '[INFO]' };

/** The same report as plain text for the terminal (`npm run doctor`): the headline, then one block per row. */
export function formatDoctorText(report: DoctorReport): string {
  const rows = report.checks.flatMap((c) => [`${MARK[c.status]} ${c.label}: ${c.detail}`, ...(c.fix ? [`       Fix: ${c.fix}`] : [])]);
  return [report.headline, ...(report.note ? [report.note] : []), '', ...rows].join('\n');
}

/** The report for the real computer, with the real settings unless the caller passes its own. */
export function doctorFor(cfg: StudioConfig, extra: Partial<DoctorDeps> = {}): Promise<DoctorReport> {
  return runDoctor({ cfg, settings: loadSettings(), ...extra });
}
