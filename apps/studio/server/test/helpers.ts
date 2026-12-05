import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { sharedPorts, type StudioConfig } from '../src/config.js';
import { EventHub } from '../src/hub.js';
import { findPython } from '../src/python.js';
import { ProjectStore } from '../src/projects.js';
import type { AuthService, Identified, SessionUser } from '../src/auth/service.js';
import { TEST_ADMIN } from './auth-users.js';

/** The ports of the repository's configuration/ports.json: tests name no port of their own. */
export const TEST_PORTS = sharedPorts(path.resolve(import.meta.dirname, '..', '..', '..', '..'));
/** The Host header a request to the test server carries. */
export const TEST_HOST = `127.0.0.1:${TEST_PORTS.studio}`;
export const TEST_ORIGIN = `http://${TEST_HOST}`;
import type { StudioSettings } from '../src/settings.js';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');

/** The Python these tests run helper scripts with: the shared lookup (python3 on Linux and macOS, py -3 or python on Windows). */
export function testPython(): { file: string; args: string[] } {
  const found = findPython(REPO_ROOT).found;
  return found ? { file: found.file, args: found.args } : { file: 'python3', args: [] };
}

export interface TestEnv {
  root: string;
  cfg: StudioConfig;
  store: ProjectStore;
  hub: EventHub;
  cleanup: () => void;
}

// Fake agent processes that may still be emitting when a test ends. Their lines and close events land on the
// next tick, so they must stop before the workspace is removed or they write into a folder that is gone.
const liveFakes = new Set<ChildProcess>();

// Scheduled work of the fake agents that has not happened yet (their lines, their close). `settle` waits for it to reach zero,
// so a test never reads state before a run's own end handler has run, however slow the machine is.
let fakeWork = 0;
const fakeWorkDone = () => { fakeWork = Math.max(0, fakeWork - 1); };

function silenceFakeProcesses(): void {
  for (const child of liveFakes) {
    child.removeAllListeners();
    child.on('error', () => undefined);
    child.stdout?.on('error', () => undefined);
    child.stdout?.destroy();
  }
  liveFakes.clear();
  fakeWork = 0;
}

/** A throwaway Studio workspace. Commands are copied from the real repository so allow-lists are the real ones. */
export function makeEnv(overrides: Partial<StudioConfig> = {}): TestEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, '.claude', 'commands'), path.join(root, '.claude', 'commands'), { recursive: true });
  const cfg: StudioConfig = {
    repoRoot: root,
    brdDir: path.join(root, 'BRD'),
    projectsDir: path.join(root, 'projects'),
    backupsDir: path.join(root, 'backups'),
    host: '127.0.0.1',
    port: TEST_PORTS.studio,
    webPort: TEST_PORTS.studioWeb,
    pegaServicePort: TEST_PORTS.pegaService,
    maxFileBytes: 1024 * 1024,
    maxFiles: 3,
    maxLibraryFiles: 6,
    webDist: path.join(root, 'no-web'),
    agentIdleMs: 60_000,
    agentMaxRunMs: 120 * 60_000,
    agentMaxTurns: 1000,
    ...overrides,
  };
  fs.mkdirSync(cfg.brdDir, { recursive: true });
  const store = new ProjectStore(cfg);
  return {
    root, cfg, store, hub: new EventHub(store),
    cleanup: () => {
      silenceFakeProcesses();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Settings that choose Claude Code at a real file (this test process's own Node), so a run can start without installing anything.
 * They allow runs outside the protected environment (the production default refuses them); a test of that rule passes `allowUnprotectedRuns: false`.
 */
export const claudeSettings = (overrides: Partial<StudioSettings> = {}): StudioSettings =>
  ({ agentId: 'claude', executablePath: process.execPath, wsl: null, camundaVersion: null, allowUnprotectedRuns: true, ...overrides });

/** Writes a pipeline state file for a project, as the state engine would: a current one (`schemaVersion` 1) unless the test says otherwise. */
export function writeState(env: TestEnv, slug: string, state: Record<string, unknown>): void {
  const dir = path.join(env.cfg.projectsDir, slug, '.agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'generation-state.json'), JSON.stringify({ schemaVersion: 1, ...state }));
}

/** Writes a state file as engines wrote it before schema versions existed (no `schemaVersion`): the engine refuses it until `migrate-state`. */
export function writeLegacyState(env: TestEnv, slug: string, state: Record<string, unknown>): void {
  const dir = path.join(env.cfg.projectsDir, slug, '.agents');
  fs.mkdirSync(dir, { recursive: true });
  const { schemaVersion: _dropped, ...legacy } = state;
  fs.writeFileSync(path.join(dir, 'generation-state.json'), JSON.stringify(legacy));
}

export function stage(status: string, version = 0, extra: Record<string, unknown> = {}) {
  return {
    kind: 'document', status, currentVersion: version,
    versions: version > 0 ? [{ version, path: `.agents/artifacts/x/x-v${version}.md`, status: 'pending_approval' }] : [],
    revisions: [], ...extra,
  };
}

// ---- stream-json lines, shaped like the real CLI output recorded in the spike (claude 2.1.302) ----
export const ev = {
  init: (id: string, model?: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id, tools: ['Bash'], cwd: 'C:\\secret\\path', ...(model ? { model } : {}) }),
  hook: () => JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }),
  thinkingTokens: () => JSON.stringify({ type: 'system', subtype: 'thinking_tokens', tokens: 12 }),
  thinking: (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: text }] } }),
  text: (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
  tool: (name: string, input: Record<string, unknown>) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } }),
  toolResult: (content: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content }] } }),
  rateLimit: () => JSON.stringify({ type: 'rate_limit_event' }),
  rateLimitRejected: (resetsAt?: number) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...(resetsAt ? { resetsAt } : {}), rateLimitType: 'five_hour' } }),
  rateLimitAllowed: () => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1700000000 } }),
  result: (opts: { error?: boolean; denied?: string[]; session?: string; text?: string } = {}) =>
    JSON.stringify({
      type: 'result', subtype: opts.error ? 'error' : 'success', is_error: opts.error ?? false, session_id: opts.session ?? 'sess-1',
      result: opts.text ?? 'internal result text', permission_denials: (opts.denied ?? []).map((tool_name) => ({ tool_name, tool_input: {} })),
    }),
};

export interface FakeRun {
  lines: string[];
  exitCode?: number;
  /** Keep the process open until `finish()` is called, to test queueing and cancellation. */
  hold?: boolean;
  error?: Error;
  /** Written to the error channel, as a CLI does when it fails. */
  stderr?: string;
}

export interface SpawnCall {
  bin: string;
  args: string[];
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
}

/** A spawn() that replays scripted runs, one per call, without starting anything. */
export function fakeSpawn(runs: FakeRun[]) {
  const calls: SpawnCall[] = [];
  const children: (ChildProcess & { finish: (code?: number) => void })[] = [];
  const impl = ((bin: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
    calls.push({ bin, args, cwd: options.cwd, env: options.env });
    const run = runs[calls.length - 1] ?? { lines: [] };
    const child = new EventEmitter() as ChildProcess & { finish: (code?: number) => void };
    const stdout = new PassThrough();
    Object.assign(child, { stdout, stderr: new PassThrough(), pid: 0 });
    const finish = (code = run.exitCode ?? 0) => {
      fakeWork++;
      stdout.end();
      setImmediate(() => {
        child.emit('close', code);
        fakeWorkDone();
      });
    };
    child.finish = finish;
    children.push(child);
    liveFakes.add(child);
    setImmediate(() => {
      if (run.error) return void child.emit('error', run.error);
      if (run.stderr) (child.stderr as unknown as PassThrough).write(run.stderr);
      for (const line of run.lines) stdout.write(line + '\n');
      if (!run.hold) finish();
    });
    return child;
  }) as unknown as typeof spawn;
  return { impl, calls, children };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Resolves once every fake agent has delivered what it was scripted to (its lines and its close, including a close
 * caused by a kill) and the code reacting to it has run: three quiet turns of the event loop in a row. It waits on
 * that work, not on the clock, so it is as fast as the code and does not depend on how busy the computer is.
 * A held agent counts as settled once its lines are written. It does not wait for timers (watchdogs, limits).
 */
export async function settle(): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    await nextTurn();
    quiet = fakeWork === 0 ? quiet + 1 : 0;
  }
}

/** A document checker that finds nothing wrong, for tests that are not about the checks: the real one needs the repository's Python. */
export const checkNothing = async (files: { name: string }[]) =>
  files.map((f) => ({ name: f.name, verdict: 'ok' as const, findings: [], looksLikeBrd: null }));

/** The signed-in person route tests act as, unless a test says otherwise. */
export { TEST_ADMIN, TEST_DEVELOPER } from './auth-users.js';

/** A sign-in that needs no identity provider: every request is the given person (an administrator by default). `null` means nobody is signed in. */
export function fakeAuth(user: SessionUser | null = TEST_ADMIN, productionStages: string[] = []): AuthService {
  const refuse = async (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) => void res.status(503).json({ error: 'not available in tests' });
  return {
    callbackPath: null,
    productionStages,
    identify: async (): Promise<Identified> => (user ? { kind: 'user', user, ref: null } : { kind: 'none' }),
    login: refuse as AuthService['login'],
    callback: refuse as AuthService['callback'],
    logout: refuse as AuthService['logout'],
    redeemClaim: () => null,
    watch: () => () => undefined,
    isLive: () => false,
    accessTokenFor: async () => null,
    accessTokenForPerson: async () => null,
    issueTicket: async () => null,
    setupInfo: () => ({ redirectUri: null, clientId: null, issuerHost: null }),
  };
}
