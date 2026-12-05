import { linuxPathOf } from '../src/agents/launch.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attestationValid, ensureApprovalKey } from '../src/approval-key.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentIds, getAgent } from '../src/agents/index.js';
import type { AgentAdapter } from '../src/agents/types.js';
import type { CamundaInstall } from '../src/camunda-install.js';
import type { StudioConfig } from '../src/config.js';
import { Runner, SCOPE_REMINDER } from '../src/runner.js';
import { EMPTY_SETTINGS, type StudioSettings } from '../src/settings.js';
import { allowedToolsFor } from '../src/commands.js';
import { claudeSettings, fakeSpawn, makeEnv, settle, writeState, type FakeRun, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

// An agent whose lines are `text:<t>`, `session:<id>`, `error:<m>` and `result`.
const fake = (over: Partial<AgentAdapter> = {}): AgentAdapter => ({
  id: 'fake', label: 'Fakecoder', verified: false, supportsResume: true, slashCommands: true, endsWithResultEvent: false, skillsDir: '.fake/skills', supportsWsl: true,
  binaries: ['fakecoder'], probeArgs: ['--version'], findHelp: { windows: [], macos: [], linux: [] },
  buildArgs: (ctx) => ['--prompt', ctx.prompt, ...(ctx.sessionId ? ['--session', ctx.sessionId] : [])],
  parseLine: (line) => {
    const [kind, ...rest] = line.split(':');
    const value = rest.join(':');
    if (kind === 'text') return [{ kind: 'text', text: value }];
    if (kind === 'session') return [{ kind: 'init', sessionId: value }];
    if (kind === 'error') return [{ kind: 'error', message: value }];
    if (kind === 'result') return [{ kind: 'result', isError: false, sessionId: null, text: '', deniedTools: [], deniedDetails: [] }];
    return [];
  },
  ...over,
});

function setup(runs: FakeRun[], opts: { settings?: StudioSettings; agent?: AgentAdapter; agents?: AgentAdapter[]; cfg?: Partial<StudioConfig>; installs?: CamundaInstall[] } = {}) {
  env = makeEnv(opts.cfg);
  env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
  fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
  const spawned = fakeSpawn(runs);
  const killed: unknown[] = [];
  const settings = { current: opts.settings ?? claudeSettings({ agentId: 'fake' }) };
  const agent = opts.agent ?? fake();
  const known = opts.agents ?? [agent];
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, (child) => {
    killed.push(child);
    (child as unknown as { finish: (c?: number) => void }).finish(1);
  }, () => settings.current, (id) => known.find((a) => a.id === id) ?? null, () => opts.installs ?? []);
  // A run in WSL makes the protected environment first; no test creates a real one.
  runner.sandboxEnsure = async () => null;
  return { runner, spawned, killed, settings };
}

const messages = () => env.hub.read('loan').flatMap((i) => (i.event.type === 'message' ? [i.event] : []));
const prompt = (args: string[]) => args[args.indexOf('--prompt') + 1];

describe('a run with no usable agent', () => {
  it.each([
    ['nothing chosen', EMPTY_SETTINGS],
    ['an agent id nobody registered', claudeSettings({ agentId: 'nope' })],
  ])('fails plainly and never starts anything: %s', async (_name, settings) => {
    const { runner, spawned } = setup([], { settings });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toBe('No coding agent is chosen yet. Choose your coding agent in Settings, then try again.');
  });

  it.each([
    ['a missing file', claudeSettings({ agentId: 'fake', executablePath: path.join('no', 'such', 'agent') })],
    ['a folder', claudeSettings({ agentId: 'fake', executablePath: path.dirname(process.execPath) })],
  ])('says the chosen agent was not found, without a path: %s', async (_name, settings) => {
    const { runner, spawned } = setup([], { settings });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    const text = messages().at(-1)!.text;
    expect(text).toMatch(/Choose it again in Settings/);
    expect(text).not.toContain('agent' + path.sep);
  });

  it('reads Settings at every run, so a change applies without a restart', async () => {
    const { runner, spawned, settings } = setup([{ lines: ['text:hello'] }], { settings: EMPTY_SETTINGS });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    settings.current = claudeSettings({ agentId: 'fake' });
    runner.send('loan', { text: 'again', engine: 'auto' });
    await settle();
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0].bin).toBe(process.execPath);
  });
});

describe('the model on an assistant reply', () => {
  const withModel = fake({
    parseLine: (line) => (line.startsWith('model:') ? [{ kind: 'model', id: line.slice(6) }] : fake().parseLine(line)),
  });
  const replies = () => messages().filter((m) => m.role === 'assistant');

  it('is the model the stream reported', async () => {
    const { runner } = setup([{ lines: ['model:fake-big-1', 'text:Hello'] }], { agent: withModel, settings: claudeSettings({ agentId: 'fake', model: 'chosen' }) });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(replies().map((m) => m.model)).toEqual(['fake-big-1']);
  });

  it('is the model chosen in Settings when the agent prints none', async () => {
    const { runner } = setup([{ lines: ['text:Hello'] }], { settings: claudeSettings({ agentId: 'fake', model: 'chosen' }) });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(replies().map((m) => m.model)).toEqual(['chosen']);
  });

  it('is absent when nothing is known, and never on a status note', async () => {
    const { runner } = setup([{ lines: ['text:Hello'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(replies()[0]).not.toHaveProperty('model');
    expect(messages().filter((m) => m.role !== 'assistant').every((m) => m.model === undefined)).toBe(true);
  });
});

describe('an agent with no result event', () => {
  it('succeeds on exit 0 with no error fact', async () => {
    const { runner } = setup([{ lines: ['session:s1', 'text:All done.'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await vi.waitFor(() => expect(runner.status('loan')).toBe('idle'));
    expect(env.store.get('loan')).toMatchObject({ lastRunSucceeded: true, sessionId: 's1' });
  });

  it('fails on an error fact even when it exits 0, and does not show the raw error', async () => {
    const { runner } = setup([{ lines: ['session:s1', 'error:API key expired for C:\\secret'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).not.toMatch(/expired|secret/);
    expect(env.store.get('loan').lastRunSucceeded).toBe(false);
  });

  it('fails on a non-zero exit', async () => {
    const { runner } = setup([{ lines: ['text:hm'], exitCode: 2 }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('failed');
  });

  it('still requires a result event from an agent that ends with one', async () => {
    const { runner } = setup([{ lines: ['text:hm'] }], { agent: fake({ endsWithResultEvent: true }) });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('failed');
  });

  it('saves the session id once per run, not once per line', async () => {
    const { runner } = setup([{ lines: ['session:s1', 'session:s1', 'session:s1', 'text:ok'] }]);
    const original = env.store.update.bind(env.store);
    let writes = 0;
    env.store.update = ((slug: string, patch: object) => ((('sessionId' in patch) && writes++), original(slug, patch))) as typeof env.store.update;
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(writes).toBe(1);
  });
});

describe('resuming', () => {
  it('passes the session to an agent that can resume, with just the reminder and the message', async () => {
    const { runner, spawned } = setup([{ lines: ['session:s1', 'text:one'] }, { lines: ['text:two'] }]);
    runner.send('loan', { text: 'start', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'next', engine: 'auto' });
    await settle();
    expect(spawned.calls[1].args).toEqual(['--prompt', `${SCOPE_REMINDER}\n\nnext`, '--session', 's1']);
  });

  it('re-sends the command plus a progress summary to an agent that cannot', async () => {
    const { runner, spawned } = setup([{ lines: ['session:s1', 'text:one'] }, { lines: ['text:two'] }], { agent: fake({ supportsResume: false }) });
    runner.send('loan', { text: 'start', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'next', engine: 'auto' });
    await settle();
    const [first, second] = spawned.calls.map((c) => prompt(c.args));
    expect(first.startsWith('/build-e2e "BRD/loan/brd one.md"')).toBe(true);
    expect(first).not.toContain('Where the project stands');
    expect(second.startsWith('/build-e2e "BRD/loan/brd one.md"')).toBe(true);
    expect(second).toContain(SCOPE_REMINDER);
    expect(second).toMatch(/Where the project stands: Plan: pending/);
    expect(second.endsWith('next')).toBe(true);
    expect(spawned.calls[1].args).not.toContain('--session');
  });
});

describe('an agent that does not expand slash commands', () => {
  it('is pointed at its own copy of the pipeline skill, with the same project facts', async () => {
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent: fake({ slashCommands: false }) });
    runner.send('loan', { text: 'Build it', engine: 'camunda' });
    await settle();
    const text = prompt(spawned.calls[0].args);
    expect(text).toContain('Follow the `camunda-e2e-pipeline` skill in `.fake/skills/camunda-e2e-pipeline/SKILL.md` (read it first)');
    expect(text).not.toContain('.claude');
    expect(text).toContain('"BRD/loan/brd one.md"');
    expect(text).toContain('Project title: "Loan Approval"');
    expect(text.startsWith('/')).toBe(false);
  });

  it('uses the router skill of its own folder for the automatic choice', async () => {
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent: fake({ slashCommands: false }) });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(prompt(spawned.calls[0].args)).toContain('Follow the `build-e2e` skill in `.fake/skills/build-e2e/SKILL.md` (read it first)');
  });
});

describe('choosing an agent only triggers its own skills', () => {
  const others = ['.claude/skills', '.codex/skills', '.kiro/skills', '.cursor/skills', '.devin/skills', '.agents/skills', '.opencode/skills'];

  it.each(agentIds.filter((id) => id !== 'claude'))('%s: the first prompt names its own folder and no other agent folder', async (id) => {
    const adapter = getAgent(id)!;
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { settings: claudeSettings({ agentId: adapter.id }), agent: { ...adapter, buildArgs: (ctx) => ['--prompt', ctx.prompt] } });
    runner.send('loan', { text: 'Build it', engine: 'camunda' });
    await settle();
    const text = prompt(spawned.calls[0].args);
    expect(text).toContain(`Follow the \`camunda-e2e-pipeline\` skill in \`${adapter.skillsDir}/camunda-e2e-pipeline/SKILL.md\` (read it first)`);
    for (const dir of others.filter((d) => d !== adapter.skillsDir)) expect(text, `${id} must not mention ${dir}`).not.toContain(dir);
  });

  it('keeps the slash command for Claude Code and names no skills folder', async () => {
    const adapter = getAgent('claude')!;
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { settings: claudeSettings({ agentId: adapter.id }), agent: { ...adapter, buildArgs: (ctx) => ['--prompt', ctx.prompt] } });
    runner.send('loan', { text: 'Build it', engine: 'camunda' });
    await settle();
    const text = prompt(spawned.calls[0].args);
    expect(text.startsWith('/build-camunda-e2e ')).toBe(true);
    expect(text).not.toContain('skills/');
  });
});

describe('launching', () => {
  it('goes through wsl.exe for an agent in WSL, naming the extra variables in WSLENV', async () => {
    const agent = fake({ launchEnv: () => ({ FAKE_CONFIG: '{"a":1}' }) });
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent, settings: { ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/home/me/fake', wsl: { distro: 'Ubuntu' } } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    const [call] = spawned.calls;
    expect(call.bin).toBe('wsl.exe');
    expect(call.args.slice(0, 6)).toEqual(['-d', 'Ubuntu', '--cd', linuxPathOf(env.cfg.repoRoot), '-e', '/home/me/fake']);
    expect(call.args[6]).toBe('--prompt');
    expect(call.env?.FAKE_CONFIG).toBe('{"a":1}');
    expect(call.env?.WSLENV?.split(':')).toContain('FAKE_CONFIG');
  });

  it('makes the protected environment ready first, once, and then starts the agent in it', async () => {
    const agent = fake();
    const { runner, spawned } = setup([{ lines: ['text:ok'] }, { lines: ['text:ok'] }], { agent, settings: { ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/home/agent/fake', wsl: { distro: 'orkest-agent' } } });
    const asked: string[] = [];
    runner.sandboxEnsure = async (r) => { asked.push(`${r.distro}/${r.engine}/${r.agent}`); return null; };
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'again', engine: 'camunda' });
    await settle();
    expect(asked).toEqual(['orkest-agent/null/fake']);
    expect(spawned.calls[0].bin).toBe('wsl.exe');
  });

  it("hands Studio's public key to the protected environment only when Studio has made its key", async () => {
    const studio = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-key-'));
    vi.stubEnv('STUDIO_SETTINGS_FILE', path.join(studio, 'settings.json'));
    try {
      const asked: (string | undefined)[] = [];
      const { runner } = setup([{ lines: ['text:ok'] }, { lines: ['text:ok'] }], { agent: fake(), settings: { ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/home/agent/fake', wsl: { distro: 'orkest-agent' } } });
      runner.sandboxEnsure = async (r) => { asked.push(r.publicKey); return null; };
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(asked).toEqual([undefined]);
      ensureApprovalKey(studio);
      runner.send('loan', { text: 'again', engine: 'camunda' });
      await settle();
      expect(asked[0]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(studio, { recursive: true, force: true });
    }
    // A fresh runner (a new session) with the key present passes the public half, never the private one.
    const studio2 = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-key-'));
    ensureApprovalKey(studio2);
    vi.stubEnv('STUDIO_SETTINGS_FILE', path.join(studio2, 'settings.json'));
    try {
      env.cleanup();
      const asked: (string | undefined)[] = [];
      const { runner } = setup([{ lines: ['text:ok'] }], { agent: fake(), settings: { ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/home/agent/fake', wsl: { distro: 'orkest-agent' } } });
      runner.sandboxEnsure = async (r) => { asked.push(r.publicKey); return null; };
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(asked).toEqual([path.join(studio2, 'approval-key.pub.pem')]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(studio2, { recursive: true, force: true });
    }
  });

  it('attests a project that has a generation state but no valid attestation before the agent starts', async () => {
    const studio = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-attest-'));
    ensureApprovalKey(studio);
    vi.stubEnv('STUDIO_SETTINGS_FILE', path.join(studio, 'settings.json'));
    try {
      const { runner } = setup([{ lines: ['text:ok'] }], { agent: fake() });
      writeState(env, 'loan', { engine: 'camunda', projectSlug: 'loan', stages: {} });
      const file = path.join(env.cfg.projectsDir, 'loan', '.agents', 'studio-attestation.json');
      expect(fs.existsSync(file)).toBe(false);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(attestationValid(studio, path.join(env.cfg.projectsDir, 'loan'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(studio, { recursive: true, force: true });
    }
  });

  it('starts nothing, and says why in plain words, when the protected environment cannot be made ready', async () => {
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent: fake(), settings: { ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/home/agent/fake', wsl: { distro: 'orkest-agent' } } });
    runner.sandboxEnsure = async () => 'The protected environment could not be prepared: no internet.';
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    expect(messages().map((m) => (m as { text?: string }).text).join(' ')).toContain('could not be prepared: no internet');
  });

  it('lets the agent see the Camunda 8 Run folder detected for the version the project was given', async () => {
    const agent = fake({ buildArgs: (ctx) => ['--dirs', ...ctx.extraDirs] });
    const dir = path.join('detected', 'c8run');
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent, installs: [{ version: '8.9.19', minor: '8.9', dir, runnable: true }] });
    env.store.update('loan', { engineVersion: '8.9' });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(spawned.calls[0].args).toEqual(['--dirs', dir]);
  });

  it('adds no folder when nothing is detected', async () => {
    const agent = fake({ buildArgs: (ctx) => ['--dirs', ...ctx.extraDirs] });
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(spawned.calls[0].args).toEqual(['--dirs']);
  });
});

// The run's ceiling and its start-up silence watchdog are timers. Their tests use a fake clock for timers only (settle() waits on the fake
// processes' own work, not on the clock), so they do not depend on how fast the computer is: with real waits, a busy computer could run the
// test's own wait out in the same turn as the timer, before the kill had been processed, or let the timer fire before the first line was read.
const withFakeClock = async (body: () => Promise<void>) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await body();
  } finally {
    vi.useRealTimers();
  }
};

describe('the start-up silence watchdog', () => {
  it('stops a run that prints nothing and says so in plain words', () => withFakeClock(async () => {
    const { runner, killed } = setup([{ lines: [], hold: true }], { cfg: { agentIdleMs: 40 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    vi.advanceTimersByTime(100);
    await settle();
    expect(killed).toHaveLength(1);
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toBe('Fakecoder stopped responding, so the run was stopped. You can send a message to try again.');
  }));

  it('is cleared by the first line, so a run that later goes quiet (a long build) is left alone', () => withFakeClock(async () => {
    const { runner, spawned, killed } = setup([{ lines: [], hold: true }], { cfg: { agentIdleMs: 60 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    (spawned.children[0].stdout as unknown as { write: (s: string) => void }).write('text:starting the build\n');
    await settle();
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(killed).toHaveLength(0);
    expect(runner.status('loan')).toBe('running');
    spawned.children[0].finish(0);
    await settle();
    expect(runner.status('loan')).toBe('idle');
  }));

  it('does not turn a Stop into a stall', () => withFakeClock(async () => {
    const { runner } = setup([{ lines: [], hold: true }], { cfg: { agentIdleMs: 60 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    runner.cancel('loan');
    await settle();
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(runner.status('loan')).toBe('cancelled');
  }));
});

describe('the ceiling on one run', () => {
  const LIMIT_TEXT = 'The run reached the time limit and was stopped. You can send a message to continue.';

  it('stops a run that keeps printing past the time limit and says so plainly', () => withFakeClock(async () => {
    const { runner, spawned, killed } = setup([{ lines: [], hold: true }], { cfg: { agentMaxRunMs: 80, agentIdleMs: 60_000 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    const out = spawned.children[0].stdout as unknown as { write: (s: string) => void };
    for (let i = 0; i < 3; i++) {
      out.write('text:still working\n');
      await settle();
      vi.advanceTimersByTime(20);
    }
    vi.advanceTimersByTime(40); // 100 ms in all: past the 80 ms ceiling, though the agent never went quiet
    await settle();
    expect(killed).toHaveLength(1);
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toBe(LIMIT_TEXT);
  }));

  it('applies to an agent that stays silent until it exits too', () => withFakeClock(async () => {
    const { runner, killed } = setup([{ lines: [], hold: true }], { agent: fake({ silentUntilExit: true }), cfg: { agentMaxRunMs: 60 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    vi.advanceTimersByTime(100);
    await settle();
    expect(killed).toHaveLength(1);
    expect(messages().at(-1)?.text).toBe(LIMIT_TEXT);
  }));

  it('leaves a run that finishes in time alone and does not turn a Stop into a time limit', async () => {
    // Fake clock: the 80 ms ceiling is a timer, and on a loaded computer real time can pass 80 ms before the first run has even finished.
    // Only the timers are faked (settle() waits on the fake processes' own work), so how long the run takes no longer matters:
    // the ceiling can only fire when the clock is advanced past it, after the run has ended.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { runner, killed } = setup([{ lines: ['text:done'] }, { lines: [], hold: true }], { cfg: { agentMaxRunMs: 80 } });
      runner.send('loan', { text: 'go', engine: 'auto' });
      await settle();
      vi.advanceTimersByTime(1_000);
      expect(killed).toHaveLength(0);
      expect(runner.status('loan')).toBe('idle');
      runner.send('loan', { text: 'again', engine: 'auto' });
      await settle();
      runner.cancel('loan');
      await settle();
      vi.advanceTimersByTime(1_000);
      expect(runner.status('loan')).toBe('cancelled');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands the turn limit from configuration to the agent', async () => {
    let seen: number | undefined;
    const agent = fake({ buildArgs: (ctx) => { seen = ctx.maxTurns; return ['--prompt', ctx.prompt]; } });
    const { runner } = setup([{ lines: ['text:hi'] }], { agent, cfg: { agentMaxTurns: 77 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(seen).toBe(77);
  });
});

describe('wording', () => {
  it('names the agent in use when it cannot be started', async () => {
    const { runner } = setup([{ lines: [], error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(messages().at(-1)?.text).toBe('Fakecoder could not be started. That program was not found. Check the path, or use Detect.');
  });

  it('keeps the general sentence when the start error has no code', async () => {
    const { runner } = setup([{ lines: [], error: new Error('something odd') }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(messages().at(-1)?.text).toBe('Fakecoder could not be started on this computer. Check that it is installed and signed in, then try again.');
  });
});

describe('what Studio says in the name of the agent', () => {
  it('names the chosen agent when it is still working, and a generic phrase when none is chosen', async () => {
    const { runner, settings } = setup([{ lines: ['session:s'], hold: true }]);
    runner.send('loan', { text: 'Build it', engine: 'camunda' });
    await settle();
    expect(() => runner.clearSession('loan')).toThrow(/^Fakecoder is still working/);
    settings.current = { ...settings.current, agentId: null };
    expect(() => runner.clearSession('loan')).toThrow(/^Your coding agent is still working/);
  });
});

describe('a session belongs to the agent that made it', () => {
  const agentB = fake({ id: 'fake2', label: 'Otherbot' });

  it('does not hand one agent the session id of another, and starts fresh', async () => {
    const { runner, spawned, settings } = setup([{ lines: ['session:sA', 'text:one'] }, { lines: ['text:two'] }, { lines: ['text:three'] }], { agents: [fake(), agentB] });
    runner.send('loan', { text: 'start', engine: 'auto' });
    await settle();
    expect(env.store.get('loan')).toMatchObject({ sessionId: 'sA', agentId: 'fake' });
    settings.current = claudeSettings({ agentId: 'fake2' });
    runner.send('loan', { text: 'next', engine: 'auto' });
    await settle();
    expect(spawned.calls[1].args).not.toContain('sA');
    expect(spawned.calls[1].args).not.toContain('--session');
    expect(prompt(spawned.calls[1].args)).toContain('/build-e2e');
    expect(env.store.get('loan').sessionId).toBeNull();
  });

  it('resumes again once the new agent has a session of its own', async () => {
    const { runner, spawned, settings } = setup([{ lines: ['session:sA'] }, { lines: ['session:sB'] }, { lines: ['text:three'] }], { agents: [fake(), agentB] });
    runner.send('loan', { text: 'start', engine: 'auto' });
    await settle();
    settings.current = claudeSettings({ agentId: 'fake2' });
    runner.send('loan', { text: 'next', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'again', engine: 'auto' });
    await settle();
    expect(spawned.calls[2].args).toEqual(['--prompt', `${SCOPE_REMINDER}\n\nagain`, '--session', 'sB']);
  });

  it('reads a project record written before sessions named their agent as having none, so its session is not reused', async () => {
    const { runner, spawned } = setup([{ lines: ['text:one'] }]);
    const file = path.join(env.store.brdPath('loan'), '.studio.json');
    const old = { ...JSON.parse(fs.readFileSync(file, 'utf-8')), sessionId: 'old-session' };
    delete old.agentId;
    fs.writeFileSync(file, JSON.stringify(old));
    expect(env.store.get('loan').agentId).toBeNull();
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(spawned.calls[0].args).not.toContain('old-session');
  });
});

describe('an agent that never reports a session id', () => {
  const quiet = () => fake({ supportsResume: false, buildArgs: (ctx) => ['--prompt', ctx.prompt, '--tools', ...ctx.allowedTools] });

  it('still continues: the second message carries the progress summary and the project engine tools', async () => {
    const { runner, spawned } = setup([{ lines: ['text:one'] }, { lines: ['text:two'] }], { agent: quiet() });
    writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: {} });
    runner.send('loan', { text: 'start', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'next', engine: 'auto' });
    await settle();
    expect(prompt(spawned.calls[0].args)).not.toContain('Where the project stands');
    expect(prompt(spawned.calls[1].args)).toContain('Where the project stands');
    expect(spawned.calls[1].args.slice(3)).toEqual(allowedToolsFor(env.root, 'camunda', null));
  });
});

describe('an agent that has to be the Windows install', () => {
  it('is not started through WSL, and the person is told why in plain words', async () => {
    const { runner, spawned } = setup([{ lines: ['text:ok'] }], { agent: fake({ supportsWsl: false }), settings: { ...EMPTY_SETTINGS, agentId: 'fake', executablePath: '/home/me/fake', wsl: { distro: 'Ubuntu' } } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toBe('Fakecoder has to be the Windows install; WSL is not supported for it.');
  });
});

describe('an engine or command Studio does not know', () => {
  it('does not store an engine from a state file that Studio does not know, and the run still ends normally', async () => {
    const { runner } = setup([{ lines: ['text:ok'] }, { lines: ['text:ok'] }]);
    writeState(env, 'loan', { engine: 'martian', projectName: 'Loan', stages: {} });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('idle');
    expect(env.store.get('loan').engine).toBeNull();
    runner.send('loan', { text: 'again', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('idle');
  });

  it('fails the run plainly, instead of throwing, when the pipeline command file is missing', async () => {
    const { runner, spawned } = setup([{ lines: ['text:ok'] }]);
    fs.rmSync(path.join(env.root, '.claude', 'commands', 'build-camunda-e2e.md'));
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toMatch(/instructions .* could not be found/);
  });

  it('does not let a missing command file crash a queued run that starts inside the close handler', async () => {
    const { runner, spawned } = setup([{ lines: ['text:ok'], hold: true }]);
    runner.send('loan', { text: 'one', engine: 'auto' });
    await settle();
    fs.rmSync(path.join(env.root, '.claude', 'commands', 'build-camunda-e2e.md'));
    runner.send('loan', { text: 'two', engine: 'camunda' });
    expect(() => spawned.children[0].finish(0)).not.toThrow();
    await settle();
    expect(runner.status('loan')).toBe('failed');
  });
});

describe('a start error after Stop', () => {
  it('does not leave the Stop behind to cancel the next run', async () => {
    const { runner, spawned } = setup([{ lines: [], hold: true }, { lines: ['text:ok'] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    runner.cancel('loan');
    spawned.children[0].emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    await settle();
    runner.send('loan', { text: 'again', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('idle');
  });
});

describe('an agent that prints nothing until it exits', () => {
  it('is not stopped by the start-up silence watchdog', () => withFakeClock(async () => {
    const { runner, spawned, killed } = setup([{ lines: [], hold: true }], { agent: fake({ silentUntilExit: true }), cfg: { agentIdleMs: 40 } });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(killed).toHaveLength(0);
    expect(runner.status('loan')).toBe('running');
    spawned.children[0].finish(0);
    await settle();
    expect(runner.status('loan')).toBe('idle');
  }));
});
