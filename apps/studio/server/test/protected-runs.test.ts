import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runsProtected, UNPROTECTED_RUN_TEXT } from '../src/agents/launch.js';
import type { AgentAdapter } from '../src/agents/types.js';
import { Runner } from '../src/runner.js';
import { EMPTY_SETTINGS, normalizeSettings, type StudioSettings } from '../src/settings.js';
import { claudeSettings, fakeSpawn, makeEnv, settle, type FakeRun, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const fake = (over: Partial<AgentAdapter> = {}): AgentAdapter => ({
  id: 'fake', label: 'Fakecoder', verified: false, supportsResume: true, slashCommands: true, endsWithResultEvent: false, skillsDir: '.fake/skills', supportsWsl: true,
  binaries: ['fakecoder'], probeArgs: ['--version'], findHelp: { windows: [], macos: [], linux: [] },
  buildArgs: (ctx) => ['--prompt', ctx.prompt],
  parseLine: (line) => (line.startsWith('text:') ? [{ kind: 'text', text: line.slice(5) }] : []),
  ...over,
} as AgentAdapter);

function setup(settings: StudioSettings, agent: AgentAdapter = fake(), runs: FakeRun[] = [{ lines: ['text:ok'] }]) {
  env = makeEnv();
  env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
  fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
  const spawned = fakeSpawn(runs);
  // What Settings holds right now: a test changes it between steps of one run.
  const held: { current: StudioSettings; onSpawn?: () => void } = { current: settings };
  const runner = new Runner(env.cfg, env.store, env.hub, ((...a: Parameters<typeof spawned.impl>) => { const child = spawned.impl(...a); held.onSpawn?.(); return child; }) as typeof spawned.impl, () => undefined, () => held.current, (id) => (id === agent.id ? agent : null), () => []);
  runner.sandboxEnsure = async () => null;
  return { runner, spawned, held };
}
const lastText = () => env.hub.read('loan').flatMap((i) => (i.event.type === 'message' ? [i.event] : [])).at(-1)?.text;
const go = async (runner: Runner) => { runner.send('loan', { text: 'go', engine: 'auto' }); await settle(); };

/** The production default: a chosen agent at a real file, nothing allowed outside the protected environment. */
const unprotected = (over: Partial<StudioSettings> = {}): StudioSettings => ({ ...EMPTY_SETTINGS, agentId: 'fake', executablePath: process.execPath, ...over });

describe('a run outside the protected environment', () => {
  it('is refused by default, with one plain message, and nothing is started', async () => {
    const { runner, spawned } = setup(unprotected());
    await go(runner);
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    expect(lastText()).toBe(UNPROTECTED_RUN_TEXT);
    expect(UNPROTECTED_RUN_TEXT).toMatch(/Run through WSL/);
    expect(UNPROTECTED_RUN_TEXT).toMatch(/Approvals are verified only inside the protected environment/);
    expect(UNPROTECTED_RUN_TEXT).toMatch(/Linux and macOS/);
  });

  it('is refused when the switch is explicitly off', async () => {
    const { runner, spawned } = setup(unprotected({ allowUnprotectedRuns: false }));
    await go(runner);
    expect([spawned.calls.length, runner.status('loan')]).toEqual([0, 'failed']);
  });

  it('is refused for an agent that cannot run in WSL unless allowed', async () => {
    const noWsl = fake({ supportsWsl: false });
    const refused = setup(claudeSettings({ agentId: 'fake', allowUnprotectedRuns: false }), noWsl);
    await go(refused.runner);
    expect(refused.spawned.calls).toHaveLength(0);
    expect(lastText()).toBe(UNPROTECTED_RUN_TEXT);
    env.cleanup();
    const allowed = setup(claudeSettings({ agentId: 'fake', allowUnprotectedRuns: true }), noWsl);
    await go(allowed.runner);
    expect(allowed.spawned.calls).toHaveLength(1);
  });

  it('starts when the person allowed it in Settings', async () => {
    const { runner, spawned } = setup(unprotected({ allowUnprotectedRuns: true }));
    await go(runner);
    expect(spawned.calls).toHaveLength(1);
    expect(runner.status('loan')).not.toBe('failed');
  });

  it('does not change the message for a project with no agent chosen', async () => {
    const { runner, spawned } = setup(EMPTY_SETTINGS);
    await go(runner);
    expect(spawned.calls).toHaveLength(0);
    expect(lastText()).toMatch(/No coding agent is chosen yet/);
  });

  it.skipIf(process.platform !== 'win32')('is not applied to a run in the protected environment (WSL chosen, agent supports it)', async () => {
    const { runner, spawned } = setup(unprotected({ executablePath: '/home/me/fake', wsl: { distro: 'Ubuntu' } }));
    await go(runner);
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0]!.bin).toBe('wsl.exe');
  });
});

describe('settings that change while a run is starting', () => {
  it.skipIf(process.platform !== 'win32')('refuse the run when the person turned protection off and the switch is not on, after the environment was made ready', async () => {
    const { runner, spawned, held } = setup(unprotected({ executablePath: '/home/me/fake', wsl: { distro: 'Ubuntu' } }));
    runner.sandboxEnsure = async () => { held.current = unprotected(); return null; };
    await go(runner);
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    expect(lastText()).toBe(UNPROTECTED_RUN_TEXT);
  });

  it('refuse the run that starts again after a conversation could not be reopened', async () => {
    const agent = fake({ resumeFailed: () => true });
    const { runner, spawned, held } = setup(unprotected({ allowUnprotectedRuns: true }), agent, [{ lines: [], exitCode: 1, stderr: 'cannot reopen' }, { lines: ['text:ok'] }]);
    env.store.update('loan', { sessionId: 'old', agentId: 'fake' });
    // The switch is turned off while the first run is going.
    held.onSpawn = () => { held.current = unprotected(); };
    await go(runner);
    expect(spawned.calls).toHaveLength(1);
    expect(runner.status('loan')).toBe('failed');
    expect(lastText()).toBe(UNPROTECTED_RUN_TEXT);
  });
});

describe('the protected environment is checked again after a failed start in it', () => {
  it.skipIf(process.platform !== 'win32')('when wsl.exe cannot be started, so a deleted or recreated distro is found at the next run', async () => {
    const { runner, spawned } = setup(unprotected({ executablePath: '/home/me/fake', wsl: { distro: 'Ubuntu' } }), fake(), [{ lines: [], error: new Error('gone') }, { lines: ['text:ok'] }]);
    let ensured = 0;
    runner.sandboxEnsure = async () => { ensured++; return null; };
    await go(runner);
    expect(runner.status('loan')).toBe('failed');
    await go(runner);
    expect(ensured).toBe(2);
    expect(spawned.calls).toHaveLength(2);
  });

  it.skipIf(process.platform !== 'win32')('but not after a run that went well', async () => {
    const { runner } = setup(unprotected({ executablePath: '/home/me/fake', wsl: { distro: 'Ubuntu' } }), fake(), [{ lines: ['text:ok'] }, { lines: ['text:ok'] }]);
    let ensured = 0;
    runner.sandboxEnsure = async () => { ensured++; return null; };
    await go(runner);
    await go(runner);
    expect(ensured).toBe(1);
  });
});

describe('what counts as the protected environment', () => {
  const wsl = { distro: 'Ubuntu' };
  it('is WSL chosen, an agent that supports it, and Windows', () => {
    expect(runsProtected({ ...EMPTY_SETTINGS, wsl }, { supportsWsl: true }, 'win32')).toBe(true);
    expect(runsProtected({ ...EMPTY_SETTINGS, wsl }, { supportsWsl: false }, 'win32')).toBe(false);
    expect(runsProtected({ ...EMPTY_SETTINGS }, { supportsWsl: true }, 'win32')).toBe(false);
  });
  it('is never true on Linux or macOS, which have no protected environment yet', () => {
    for (const platform of ['linux', 'darwin'] as const) expect(runsProtected({ ...EMPTY_SETTINGS, wsl }, { supportsWsl: true }, platform)).toBe(false);
  });
});

describe('the saved switch', () => {
  it('is kept only when it is exactly true', () => {
    expect(normalizeSettings({ allowUnprotectedRuns: true }).allowUnprotectedRuns).toBe(true);
    for (const value of [false, 'true', 1, null, undefined, {}]) expect(normalizeSettings({ allowUnprotectedRuns: value })).not.toHaveProperty('allowUnprotectedRuns');
  });
});
