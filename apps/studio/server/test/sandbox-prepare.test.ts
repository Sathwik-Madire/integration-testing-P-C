import { afterEach, describe, expect, it } from 'vitest';
import type { AgentAdapter } from '../src/agents/types.js';
import { Runner } from '../src/runner.js';
import { EMPTY_SETTINGS, type StudioSettings } from '../src/settings.js';
import { fakeSpawn, makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const agent = { id: 'fake', label: 'Fakecoder', verified: false, supportsResume: true, slashCommands: true, endsWithResultEvent: false, skillsDir: '.fake/skills', supportsWsl: true, binaries: ['fakecoder'], probeArgs: ['--version'], findHelp: { windows: [], macos: [], linux: [] }, buildArgs: () => [], parseLine: () => [] } as unknown as AgentAdapter;
const wslSettings = (distro = 'orkest-agent'): StudioSettings => ({ ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/usr/local/bin/fake', wsl: { distro } });

function setup(settings: StudioSettings) {
  env = makeEnv();
  const held = { current: settings };
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => held.current, (id) => (id === agent.id ? agent : null), () => []);
  return { runner, held };
}
const later = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('preparing the protected environment from Settings', () => {
  it('does nothing and says so when the agent is not set to use WSL', () => {
    const { runner } = setup({ ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/x' });
    let calls = 0;
    runner.sandboxEnsure = async () => { calls++; return null; };
    expect(runner.prepareSandbox().state).toBe('off');
    expect(calls).toBe(0);
  });

  it('starts at once, reports "preparing", then "ready", and asks for the distro named in Settings', async () => {
    const { runner } = setup(wslSettings('my-distro'));
    let release: (v: string | null) => void = () => undefined;
    const seen: string[] = [];
    runner.sandboxEnsure = (request) => { seen.push(`${request.distro}|${request.agent}|${String(request.engine)}`); return new Promise((resolve) => { release = resolve; }); };
    expect(runner.sandboxStatus().state).toBe('idle');
    expect(runner.prepareSandbox().state).toBe('preparing');
    await later();
    expect(runner.sandboxStatus().state).toBe('preparing');
    release(null);
    await later();
    expect(runner.sandboxStatus().state).toBe('ready');
    expect(seen).toEqual(['my-distro|fake|null']);
  });

  it('does not build the same environment twice: asking again while it is being prepared, or once it is ready, starts nothing', async () => {
    const { runner } = setup(wslSettings());
    let calls = 0;
    let release: (v: string | null) => void = () => undefined;
    runner.sandboxEnsure = () => { calls++; return new Promise((resolve) => { release = resolve; }); };
    runner.prepareSandbox();
    runner.prepareSandbox();
    await later();
    expect(calls).toBe(1);
    release(null);
    await later();
    runner.prepareSandbox();
    await later();
    expect(calls).toBe(1);
  });

  it('reports the reason when it fails, and a second try starts it again', async () => {
    const { runner } = setup(wslSettings());
    let calls = 0;
    runner.sandboxEnsure = async () => (++calls === 1 ? 'The protected environment could not be prepared: WSL is not installed' : null);
    runner.prepareSandbox();
    await later();
    expect(runner.sandboxStatus()).toEqual({ state: 'failed', message: 'The protected environment could not be prepared: WSL is not installed' });
    runner.prepareSandbox();
    await later();
    expect(runner.sandboxStatus().state).toBe('ready');
    expect(calls).toBe(2);
  });

  it('runs one preparation at a time, so two requests cannot build one distro together', async () => {
    const { runner, held } = setup(wslSettings('first'));
    const order: string[] = [];
    let releaseFirst: (v: string | null) => void = () => undefined;
    runner.sandboxEnsure = (request) => {
      order.push(`start ${request.distro}`);
      return new Promise((resolve) => { if (request.distro === 'first') releaseFirst = (v) => { order.push('end first'); resolve(v); }; else { order.push('end second'); resolve(null); } });
    };
    runner.prepareSandbox();
    held.current = wslSettings('second');
    runner.prepareSandbox();
    await later();
    expect(order).toEqual(['start first']);
    releaseFirst(null);
    await later();
    await later();
    expect(order).toEqual(['start first', 'end first', 'start second', 'end second']);
  });

  it('turns an unexpected error into a plain failed state, never an unhandled rejection', async () => {
    const { runner } = setup(wslSettings());
    runner.sandboxEnsure = async () => { throw new Error('spawn failed'); };
    runner.prepareSandbox();
    await later();
    expect(runner.sandboxStatus()).toMatchObject({ state: 'failed' });
    expect(runner.sandboxStatus().message).toContain('spawn failed');
  });
});
