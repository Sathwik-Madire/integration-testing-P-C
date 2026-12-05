import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UiEvent } from '../../shared/types.js';
import type { StudioConfig } from '../src/config.js';
import type { CamundaInstall } from '../src/camunda-install.js';
import { GUARD_SETTINGS } from '../src/agents/claude/index.js';
import { BUSY_TEXT, CHOICE_CLOSING, CREDITS_TEXT, usageLimitText } from '../src/run-outcome.js';
import { c7RunStyle, RESUME_FAILED_TEXT, Runner, SCOPE_REMINDER, STUDIO_STYLE, studioStyle, VOICE, WINDOWS_SHELL_STATEMENT } from '../src/runner.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, settle, stage, writeState, type FakeRun, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

/** `installs` is what detection finds; empty unless a test says otherwise, so the result never depends on this computer. */
function setup(runs: FakeRun[], overrides: Partial<StudioConfig> = {}, installs: CamundaInstall[] = [], settings = claudeSettings) {
  env = makeEnv(overrides);
  env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
  fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
  const spawned = fakeSpawn(runs);
  const killed: unknown[] = [];
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, (child) => {
    killed.push(child);
    (child as unknown as { finish: (c?: number) => void }).finish(1);
  }, settings, undefined, () => installs);
  return { runner, spawned, killed };
}

const events = (): UiEvent[] => env.hub.read('loan').map((i) => i.event);
const messages = () => events().flatMap((e) => (e.type === 'message' ? [e] : []));
const steps = () => events().flatMap((e) => (e.type === 'step' ? [e.label] : []));
const runStates = () => events().flatMap((e) => (e.type === 'run' ? [e.status] : []));

describe('the agent voice', () => {
  it('is warm and plain, announces both helpers and stays short (it is paid for on every run)', () => {
    expect(STUDIO_STYLE).toContain(VOICE);
    expect(VOICE).toMatch(/warm and plain/);
    expect(VOICE).toMatch(/Brickwright.*Plumbline/);
    expect(VOICE.length).toBeLessThan(400);
  });

  it('does not weaken any approval rule', () => {
    expect(STUDIO_STYLE).toMatch(/wait for the answer/);
    expect(VOICE).not.toMatch(/approv/i);
  });
});

describe('a conversation that cannot be reopened', () => {
  const STDERR = 'Error: --resume requires a valid session ID or session title when used with --print. "stub-session-1" is not a UUID and does not match any session title.\n';
  // What the real CLI prints before it exits 1: an error result event with no turns, then the error line.
  const ZERO_TURN = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, duration_ms: 0, session_id: 'stub-session-1', usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [] });
  const resumeArgs = (calls: { args: string[] }[]) => calls.map((c) => c.args.includes('--resume'));

  it('starts a new conversation with the same message once, forgets the stored session and says so once', async () => {
    const { runner, spawned } = setup([{ lines: [ZERO_TURN], exitCode: 1, stderr: STDERR }, { lines: [ev.init('fresh'), ev.text('Carrying on.'), ev.result({ session: 'fresh' })] }]);
    env.store.update('loan', { sessionId: 'stub-session-1', agentId: 'claude', lastRunSucceeded: true });
    runner.send('loan', { text: 'Where are we?', engine: 'camunda' });
    await settle();
    expect(resumeArgs(spawned.calls)).toEqual([true, false]);
    expect(spawned.calls[1].args[spawned.calls[1].args.indexOf('-p') + 1]).toContain('Where are we?');
    expect(spawned.calls[1].args[spawned.calls[1].args.indexOf('-p') + 1]).toContain('continues earlier work');
    expect(messages().filter((m) => m.role === 'status').map((m) => m.text)).toEqual([RESUME_FAILED_TEXT]);
    expect(messages().filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual(['Carrying on.']);
    expect(env.store.get('loan').sessionId).toBe('fresh');
    expect(runStates().at(-1)).toBe('idle');
    // The failed attempt never ended the run: it stays running until the retry's outcome.
    expect(runStates().filter((x) => x !== 'running')).toEqual(['idle']);
    const log = fs.readFileSync(path.join(env.store.brdPath('loan'), '.studio-chat.jsonl'), 'utf-8');
    expect(log).not.toMatch(/--resume|UUID|stub-session-1/);
  });

  it('also retries when the CLI prints no result event before exiting', async () => {
    const { runner, spawned } = setup([{ lines: [], exitCode: 1, stderr: STDERR }, { lines: [ev.result()] }]);
    env.store.update('loan', { sessionId: 'stub-session-1', agentId: 'claude', lastRunSucceeded: true });
    runner.send('loan', { text: 'hi', engine: 'camunda' });
    await settle();
    expect(resumeArgs(spawned.calls)).toEqual([true, false]);
  });

  it('also recognises a session that no longer exists', async () => {
    const { runner, spawned } = setup([{ lines: [], exitCode: 1, stderr: 'No conversation found with session ID: 1234\n' }, { lines: [ev.result()] }]);
    env.store.update('loan', { sessionId: 'gone', agentId: 'claude', lastRunSucceeded: true });
    runner.send('loan', { text: 'hi', engine: 'camunda' });
    await settle();
    expect(resumeArgs(spawned.calls)).toEqual([true, false]);
  });

  it('does not retry again when the new conversation fails too, and falls back to the usual message', async () => {
    const { runner, spawned } = setup([{ lines: [], exitCode: 1, stderr: STDERR }, { lines: [], exitCode: 1, stderr: STDERR }]);
    env.store.update('loan', { sessionId: 'stub-session-1', agentId: 'claude', lastRunSucceeded: true });
    runner.send('loan', { text: 'hi', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(2);
    expect(runStates().at(-1)).toBe('failed');
    expect(messages().some((m) => /stopped before it finished|could not/i.test(m.text) && m.text !== RESUME_FAILED_TEXT)).toBe(true);
  });

  it('does not retry any other failure of a resumed run', async () => {
    const { runner, spawned } = setup([{ lines: [], exitCode: 1, stderr: 'Error: something else went wrong\n' }]);
    env.store.update('loan', { sessionId: 'sess-ok', agentId: 'claude', lastRunSucceeded: true });
    runner.send('loan', { text: 'hi', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(1);
    expect(env.store.get('loan').sessionId).toBe('sess-ok');
    expect(messages().some((m) => m.text === RESUME_FAILED_TEXT)).toBe(false);
  });

  it('does not retry a run that was not resuming', async () => {
    const { runner, spawned } = setup([{ lines: [], exitCode: 1, stderr: STDERR }]);
    runner.send('loan', { text: 'hi', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(1);
  });
});

describe('a run that was cut off', () => {
  const lastRun = () => events().filter((e) => e.type === 'run').at(-1);
  const logRunning = () => env.hub.append('loan', { type: 'run', status: 'running', at: new Date().toISOString(), detail: null });

  it('is ended after a restart, so pages stop waiting for it', () => {
    const { runner } = setup([]);
    logRunning();
    runner.recoverInterrupted();
    expect(lastRun()).toMatchObject({ status: 'failed' });
    expect(messages().at(-1)?.text).toMatch(/restarted while this was running/);
    expect(runner.status('loan')).toBe('failed');
  });

  it('leaves a finished project alone', () => {
    const { runner } = setup([]);
    env.hub.append('loan', { type: 'run', status: 'idle', at: new Date().toISOString(), detail: null });
    const before = env.hub.read('loan').length;
    runner.recoverInterrupted();
    expect(env.hub.read('loan')).toHaveLength(before);
  });

  it('is ended by Stop, since there is no process left to stop', () => {
    const { runner } = setup([]);
    logRunning();
    expect(runner.cancel('loan')).toBe(true);
    expect(lastRun()).toMatchObject({ status: 'cancelled' });
  });

  it('does not touch a run that is really going', async () => {
    const { runner } = setup([{ lines: [ev.init('s')], hold: true }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    runner.recoverInterrupted();
    expect(runner.status('loan')).toBe('running');
    expect(runStates()).toEqual(['running']);
  });
});

describe('Runner', () => {
  it('starts the pipeline command with the uploaded files and the confirmed title', async () => {
    const { runner, spawned } = setup([{ lines: [ev.init('s1'), ev.text('Hello'), ev.result()] }]);
    runner.send('loan', { text: 'Build a Camunda workflow', engine: 'camunda' });
    await settle();
    const [call] = spawned.calls;
    const prompt = call.args[call.args.indexOf('-p') + 1];
    expect(prompt.startsWith('/build-camunda-e2e "BRD/loan/brd one.md"')).toBe(true);
    expect(prompt).toContain('Project title: "Loan Approval"');
    expect(prompt).toContain('Build a Camunda workflow');
    expect(call.cwd).toBe(env.cfg.repoRoot);
  });

  const promptOf = (call: { args: string[] }) => call.args[call.args.indexOf('-p') + 1];



  it('says nothing about a runtime for a project that has none', async () => {
    const { runner, spawned } = setup([{ lines: [ev.result()] }]);
    runner.send('loan', { text: 'Build it', engine: 'camunda' });
    await settle();
    expect(promptOf(spawned.calls[0])).not.toMatch(/runtime/i);
  });

  it('runs inside the write boundary the spike proved: dontAsk plus the command\'s own allow-list', async () => {
    const { runner, spawned } = setup([{ lines: [ev.result()] }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const { args } = spawned.calls[0];
    expect(args).toEqual(expect.arrayContaining(['--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk']));
    const tools = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--append-system-prompt'));
    expect(tools).toContain('Bash(c8ctl *)');
    expect(tools).toContain('Skill');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain(STUDIO_STYLE);
    expect(studioStyle('C:\\tools\\c8run\\c8run.exe')).toBe(`${STUDIO_STYLE} Camunda 8 Run is installed at C:/tools/c8run/c8run.exe: to start it, first change into its folder with a command of its own, then run that file; do not search for it.`);
    expect(studioStyle(null, 'Camunda 8 Run 8.6 is not installed.')).toMatch(/cannot be used for this project: Camunda 8 Run 8\.6 is not installed\. Do not start another version/);
    expect(studioStyle(null)).toBe(STUDIO_STYLE);
    expect(STUDIO_STYLE).not.toMatch(/c8run/i);
    expect(STUDIO_STYLE).toMatch(/help only with this person's project/);
    expect(STUDIO_STYLE).toMatch(/web address of the running application.*base address.*every screen/);
    expect(STUDIO_STYLE).toMatch(/do not answer it/);
    expect(STUDIO_STYLE).toMatch(/Read or Grep.*never run inline interpreter code such as python -c/);
    expect(STUDIO_STYLE).toMatch(/Read it and Write the copy/);
    expect(args).not.toContain('--dangerously-skip-permissions');
    // every engine's run gets the command guard: the run's settings file holds the guard's hooks and permission rules unchanged
    const guard = JSON.parse(fs.readFileSync(GUARD_SETTINGS, 'utf-8'));
    const given = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf-8'));
    expect([given.hooks, given.permissions]).toEqual([guard.hooks, guard.permissions]);
    expect(guard.hooks.PreToolUse[0].matcher).toBe('Bash');
  });

  describe("Camunda 8 Run for the project's version", () => {
    const install = (version: string, dir: string, runnable = true): CamundaInstall => ({ version, minor: version.split('.').slice(0, 2).join('.'), dir, runnable });
    const folder = path.join(os.tmpdir(), 'c8run-home');
    const launcher = `${folder.replace(/\\/g, '/')}/${process.platform === 'win32' ? 'c8run.exe' : 'c8run'}`;
    const style = (args: string[]) => args[args.indexOf('--append-system-prompt') + 1];
    const tools = (args: string[]) => args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--append-system-prompt'));

    async function run(installs: CamundaInstall[], engineVersion: string | null, engine: 'camunda' = 'camunda', settings = claudeSettings) {
      const s = setup([{ lines: [ev.result()] }], {}, installs, settings);
      if (engineVersion) env.store.update('loan', { engineVersion });
      s.runner.send('loan', { text: 'go', engine });
      await settle();
      return s.spawned.calls[0].args;
    }


    it('lets the run see the folder of the install for the chosen version, and allows only that start program', async () => {
      const args = await run([install('8.9.19', folder), install('8.7.4', path.join(os.tmpdir(), 'other'))], '8.9');
      expect(args[args.indexOf('--add-dir') + 1]).toBe(folder);
      expect(tools(args)).toContain(`Bash(${launcher} *)`);
      expect(style(args)).toContain(`Camunda 8 Run is installed at ${launcher}`);
      expect(style(args)).not.toContain('cannot be used');
    });

    it('never uses another version in its place: it says which Camunda 8 Run is missing and still starts the run', async () => {
      const args = await run([install('8.9.19', folder)], '8.7');
      expect(args).not.toContain('--add-dir');
      expect(tools(args).filter((t) => t.includes('c8run'))).toEqual([]);
      expect(style(args)).toContain('Camunda 8 Run cannot be used for this project: Camunda 8 Run 8.7 is not installed on this computer. Install Camunda 8 Run 8.7 to run this project. Camunda 8 Run 8.9.19 is installed.');
    });

    it('says so when the install has no start program', async () => {
      const args = await run([install('8.9.19', folder, false)], '8.9');
      expect(args).not.toContain('--add-dir');
      expect(style(args)).toContain('its start program is missing');
    });

    it("uses the version recorded in the project's state file when none was chosen", async () => {
      const s = setup([{ lines: [ev.result()] }], {}, [install('8.9.19', folder), install('8.8.1', path.join(os.tmpdir(), 'eight'))]);
      env.store.update('loan', { engineVersion: null });
      writeState(env, 'loan', { engine: 'camunda', engineVersion: '8.8', projectName: 'Loan', stages: {} });
      s.runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(s.spawned.calls[0].args[s.spawned.calls[0].args.indexOf('--add-dir') + 1]).toBe(path.join(os.tmpdir(), 'eight'));
    });

    it('never substitutes the Settings preference or the table default for a project with no version: the run does not start', async () => {
      const s = setup([{ lines: [ev.result()] }], {}, [install('8.9.19', folder)], () => claudeSettings({ camundaVersion: '8.6' }));
      env.store.update('loan', { engineVersion: null });
      s.runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(s.spawned.calls).toHaveLength(0);
      expect(s.runner.status('loan')).toBe('failed');
    });
  });

  it('sends the chosen Camunda version on the slash command and states it in the first prompt', async () => {
    const { runner, spawned } = setup([{ lines: [ev.result()] }]);
    env.store.update('loan', { engine: null, engineVersion: '8.9' });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const args = spawned.calls[0].args;
    const text = args[args.indexOf('-p') + 1];
    expect(text.split('\n')[0]).toMatch(/^\/build-camunda-e2e .* --engine-version 8\.9$/);
    expect(text).toContain('Camunda version: 8.9 (chosen by the user; do not ask)');
  });

  it('does not start a Camunda build for a project that never chose a version, and does not invent one', async () => {
    const { runner, spawned } = setup([{ lines: [ev.result()] }]);
    env.store.update('loan', { engineVersion: null });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(0);
  });

  it.each(['8.9', '8.10'])('passes exactly the saved version %s to --engine-version, never another', async (version) => {
    const { runner, spawned } = setup([{ lines: [ev.result()] }]);
    env.store.update('loan', { engineVersion: version });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const args = spawned.calls[0].args;
    const text = args[args.indexOf('-p') + 1];
    expect(text.split(String.fromCharCode(10))[0].endsWith(` --engine-version ${version}`)).toBe(true);
    expect(text).toContain(`Camunda version: ${version} (chosen by the user; do not ask)`);
  });

  it('resumes the same session for later messages instead of repeating the command', async () => {
    const { runner, spawned } = setup([{ lines: [ev.init('abc'), ev.result({ session: 'abc' })] }, { lines: [ev.result({ session: 'abc' })] }]);
    runner.send('loan', { text: 'start', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'Why was that chosen?', engine: 'auto' });
    await settle();
    const second = spawned.calls[1].args;
    expect(second[second.indexOf('-p') + 1]).toBe(`${SCOPE_REMINDER}\n\nWhy was that chosen?`);
    expect(second.slice(second.indexOf('--resume'), second.indexOf('--resume') + 2)).toEqual(['--resume', 'abc']);
  });

  it('shows assistant text and plain-language steps, and nothing else', async () => {
    const secret = 'SECRET-REASONING';
    const command = 'python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources "BRD/loan/brd one.md" --prepare-extraction';
    const { runner } = setup([{
      lines: [
        ev.init('s1'), ev.hook(), ev.thinkingTokens(), ev.thinking(secret),
        ev.tool('Bash', { command }), ev.toolResult(`output mentioning ${secret} and C:\\private`), ev.tool('Read', { file_path: 'x' }),
        ev.text('I have read your requirements.'), ev.rateLimit(), ev.result(),
      ],
    }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(steps()).toEqual(['Reading your requirements']);
    expect(messages().map((m) => [m.role, m.text])).toEqual([['assistant', 'I have read your requirements.']]);
    const log = fs.readFileSync(path.join(env.store.brdPath('loan'), '.studio-chat.jsonl'), 'utf-8');
    for (const forbidden of [secret, 'C:\\\\private', 'doc_to_graph', '--prepare-extraction', 'brd one.md', 'sess']) expect(log).not.toContain(forbidden);
  });

  it('does not repeat an identical step', async () => {
    const { runner } = setup([{ lines: [ev.tool('Bash', { command: 'npm test' }), ev.tool('Bash', { command: 'npm test' }), ev.result()] }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(steps()).toEqual(['Running the tests']);
  });

  it('shows a card for each helper: who it is, what it does and when it is done, and never what it said or ran', async () => {
    const asst = (parent: string | null, block: unknown) => JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { content: [block] } });
    const { runner } = setup([{
      lines: [
        asst(null, { type: 'tool_use', id: 'a1', name: 'Agent', input: { subagent_type: 'brickwright', prompt: 'SECRET-PROMPT' } }),
        asst('a1', { type: 'text', text: 'SECRET-HELPER-WORDS' }),
        asst('a1', { type: 'tool_use', id: 'w1', name: 'Bash', input: { command: 'mvn -q test SECRET-CMD' } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'SECRET-OUTPUT' }] } }),
        asst(null, { type: 'tool_use', id: 'a2', name: 'Agent', input: { subagent_type: 'reviewer', prompt: 'x' } }),
        ev.result(),
      ],
    }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const cards = events().flatMap((e) => (e.type === 'agent' ? [[e.id, e.name, e.role, e.status, e.activity]] : []));
    expect(cards).toEqual([
      ['a1', 'Brickwright', 'Writes the code', 'working', null],
      ['a1', 'Brickwright', 'Writes the code', 'working', 'Running the tests'],
      ['a1', 'Brickwright', 'Writes the code', 'done', null],
    ]);
    // The card says it, so no progress line repeats it.
    expect(steps().filter((l) => /Brickwright|Plumbline/.test(l))).toEqual([]);
    const log = fs.readFileSync(path.join(env.store.brdPath('loan'), '.studio-chat.jsonl'), 'utf-8');
    for (const forbidden of ['SECRET', 'mvn', 'reviewer', 'brickwright']) expect(log).not.toContain(forbidden);
  });

  it("adds no work line for a helper's own command: its result is never reported, so the line would say still running until the run ends", async () => {
    const asst = (parent: string | null, block: unknown) => JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { content: [block] } });
    const test = (id: string) => asst('a1', { type: 'tool_use', id, name: 'Bash', input: { command: 'mvn -q test' } });
    const { runner } = setup([{ lines: [asst(null, { type: 'tool_use', id: 'a1', name: 'Agent', input: { subagent_type: 'plumbline' } }), test('w1'), test('w2'), test('w3'), ev.result()] }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(events().filter((e) => e.type === 'work')).toEqual([]);
    // The helper's card still says what it is doing.
    expect(events().some((e) => e.type === 'agent' && e.activity === 'Running the tests')).toBe(true);
  });

  it('closes a helper card that was still working when the run ended', async () => {
    const { runner } = setup([{ lines: [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { subagent_type: 'plumbline' } }] } }), ev.result()] }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const statuses = events().flatMap((e) => (e.type === 'agent' ? [e.status] : []));
    expect(statuses).toEqual(['working', 'done']);
  });

  it('ends a run whose agent has answered but whose process stays open (a leftover server), and counts it as finished', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { runner, killed } = setup([{ lines: [ev.text('The model is ready for your review.'), ev.result()], hold: true }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
      expect(runner.status('loan')).toBe('running');
      expect(killed).toHaveLength(0);
      vi.advanceTimersByTime(5_000);
      for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
      expect(killed).toHaveLength(1);
      expect(runner.status('loan')).toBe('idle');
      expect(runStates().at(-1)).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('a helper that works in the background', () => {
    // The shapes Claude Code 2.1.327 prints (captured from a real run): the list is complete each time, and every new turn starts with `init`.
    const HELPER = { task_id: 'adc945820ce7f2def', run_id: '0mwztsj1n-d8a4ce82', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'slow helper' };
    const SERVER = { task_id: 'bforrvtkw', run_id: '0mwztsj16-0fb2a6de', task_type: 'local_bash', description: 'node server.js' };
    const tasks = (...list: object[]) => JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: list, session_id: 'sess-1' });
    const turns = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); };

    async function withClock(lines: string[], run: (s: ReturnType<typeof setup> & { say: (line: string) => Promise<void>; after: (ms: number) => Promise<void> }) => Promise<void>, overrides: Partial<StudioConfig> = {}) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const s = setup([{ lines, hold: true }, { lines: [ev.result()] }], overrides);
        s.runner.send('loan', { text: 'go', engine: 'camunda' });
        await turns();
        await run({
          ...s,
          say: async (line) => { (s.spawned.children[0].stdout as unknown as PassThrough).write(`${line}\n`); await turns(); },
          after: async (ms) => { vi.advanceTimersByTime(ms); await turns(); },
        });
      } finally {
        vi.useRealTimers();
      }
    }

    it('is not cut off when the result comes while it is still working', () => withClock(
      [ev.init('sess-1'), tasks(SERVER), tasks(SERVER, HELPER), ev.text('STARTED'), ev.result()],
      async ({ runner, killed, say, after }) => {
        await after(600_000);
        expect(killed).toHaveLength(0);
        expect(runner.status('loan')).toBe('running');
        // The helper ends: only the server is left, which still may not hold the run.
        await say(tasks(SERVER));
        await after(5_000);
        expect(killed).toHaveLength(1);
        expect(runner.status('loan')).toBe('idle');
      },
    ));

    it('is not cut off in the turn the agent starts after its result', () => withClock(
      [ev.init('sess-1'), tasks(SERVER), ev.result()],
      async ({ killed, say, after }) => {
        // A background command ended, so the agent starts a new turn; while it runs, another background command ending changes nothing.
        await say(ev.init('sess-1'));
        await say(tasks());
        await after(600_000);
        expect(killed).toHaveLength(0);
        await say(ev.result());
        await after(5_000);
        expect(killed).toHaveLength(1);
      },
    ));

    it('does not keep the run open when only a leftover server is running', () => withClock(
      [ev.init('sess-1'), tasks(SERVER), ev.result()],
      async ({ runner, killed, after }) => {
        await after(5_000);
        expect(killed).toHaveLength(1);
        expect(runner.status('loan')).toBe('idle');
      },
    ));

    it('cannot hold the run past the run time limit, and the waiting message then starts', () => withClock(
      [ev.init('sess-1'), tasks(HELPER), ev.result()],
      async ({ runner, spawned, killed, after }) => {
        runner.send('loan', { text: 'second', engine: 'camunda' });
        await after(59_000);
        expect(killed).toHaveLength(0);
        expect(spawned.calls).toHaveLength(1);
        await after(1_000);
        expect(killed).toHaveLength(1);
        expect(messages().some((m) => /time limit/.test(m.text))).toBe(true);
        expect(spawned.calls).toHaveLength(2);
      },
      { agentMaxRunMs: 60_000 },
    ));

    it('can be cancelled while Studio waits for it', () => withClock(
      [ev.init('sess-1'), tasks(HELPER), ev.result()],
      async ({ runner, killed, after }) => {
        expect(runner.cancel('loan')).toBe(true);
        await after(0);
        expect(killed).toHaveLength(1);
        expect(runner.status('loan')).toBe('cancelled');
      },
    ));
  });

  it('keeps the model and effort each run starts with, for the cost by model and effort', async () => {
    const { runner } = setup([{ lines: [ev.init('sess-1'), ev.result()] }], {}, [], (overrides) => claudeSettings({ model: 'some-model', effort: 'high', ...overrides }));
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const { readRuns } = await import('../src/usage-record.js');
    expect(readRuns(env.store.brdPath('loan')).map((r) => [r.agent, r.model, r.effort])).toEqual([['claude', 'some-model', 'high']]);
  });

  it('keeps the usage numbers the agent prints in its closing event, for the cost report, whichever agent it is', async () => {
    const closing = JSON.stringify({ type: 'result', is_error: false, session_id: 'sess-1', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } });
    const { runner } = setup([{ lines: [ev.init('sess-1', 'some-model'), ev.text('Done.'), closing] }]);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    const { readRecordedUsage } = await import('../src/usage-record.js');
    const rows = readRecordedUsage(env.store.brdPath('loan'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agent: 'claude', sessionId: 'sess-1', model: 'some-model', tokens: { input: 600, output: 50, cacheRead: 400, cacheWrite: 0 } });
  });

  it('tells the user when an approval is waiting', async () => {
    const { runner } = setup([{ lines: [ev.text('The plan is ready for review.'), ev.result()] }]);
    writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('pending_approval', 1) } });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(runner.status('loan')).toBe('waiting');
    const stages = events().filter((e) => e.type === 'stages').at(-1);
    expect(stages).toMatchObject({ approval: { stageId: 'implementation-plan', version: 1 } });
  });

  it('tells the user plainly when a run ends while the stage is still in progress, and a later message resumes the saved session', async () => {
    const { runner, spawned } = setup([
      { lines: [ev.init('s1'), ev.text('Camunda 8 Run is starting; I will carry on once it answers.'), ev.result({ session: 's1' })] },
      { lines: [ev.result({ session: 's1' })] },
    ]);
    writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1), 'backend-plan': stage('approved', 1), 'backend-implementation': { kind: 'code', status: 'in_progress', currentVersion: 0, versions: [], revisions: [] } } });
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    expect(runner.status('loan')).toBe('idle');
    expect(messages().at(-1)).toMatchObject({ role: 'status' });
    expect(messages().at(-1)?.text).toContain('Send "continue"');
    runner.send('loan', { text: 'continue', engine: 'camunda' });
    await settle();
    expect(spawned.calls).toHaveLength(2);
    expect(spawned.calls[1].args).toContain('--resume');
  });

  describe('resuming a stage the agent left unfinished', () => {
    const unfinished = () => writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1), 'backend-plan': stage('approved', 1), 'backend-implementation': { kind: 'code', status: 'in_progress', currentVersion: 0, versions: [], revisions: [] } } });
    const ENDED = { lines: [ev.init('s1'), ev.text('The tests are running; I will report when they finish.'), ev.result({ session: 's1' })] };

    it('sends "continue" by itself, at most the configured number of times, then tells the person', async () => {
      const { runner, spawned } = setup([ENDED, ENDED, ENDED, ENDED], { agentAutoContinues: 2 });
      unfinished();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(3);
      expect(spawned.calls[1].args).toContain('--resume');
      expect(spawned.calls[2].args.join(' ')).toContain('continue');
      expect(messages().filter((m) => m.text.startsWith('Picking up'))).toHaveLength(2);
      expect(messages().at(-1)?.text).toContain('Send "continue"');
      expect(runner.status('loan')).toBe('idle');
    });

    it('counts again from zero when the person writes', async () => {
      const { runner, spawned } = setup([ENDED, ENDED, ENDED, ENDED, ENDED], { agentAutoContinues: 1 });
      unfinished();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(2);
      runner.send('loan', { text: 'continue', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(4);
    });

    it('never resumes while the agent waits for the person', async () => {
      const { runner, spawned } = setup([{ lines: [ev.text(`A question.

${CHOICE_CLOSING}`), ev.result()] }, ENDED], { agentAutoContinues: 5 });
      unfinished();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(1);
      expect(runner.status('loan')).toBe('waiting');
    });

    it('is off when the number is 0', async () => {
      const { runner, spawned } = setup([ENDED, ENDED], { agentAutoContinues: 0 });
      unfinished();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(1);
    });
  });

  describe('a stage the engine never started (the agent wrote files but did not register it)', () => {
    // Only the plan is approved; the process design stage has no record at all, as in the real project that kept stopping.
    const neverStarted = () => writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1) } });
    const PROMISE = { lines: [ev.init('s1'), ev.text('Agent resumed. Let me check what files Brickwright may have created:'), ev.result({ session: 's1' })] };
    const ANSWER = { lines: [ev.init('s1'), ev.text('Process design has not been registered yet; the engine shows it as not started.'), ev.result({ session: 's1' })] };

    it('resumes by itself when the agent ended on a promise, though the stage never became active', async () => {
      const { runner, spawned } = setup([PROMISE, ANSWER], { agentAutoContinues: 3 });
      neverStarted();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(2);
      expect(spawned.calls[1].args).toContain('--resume');
      expect(messages().filter((m) => m.text.startsWith('Picking up'))).toHaveLength(1);
    });

    it('does not resume an agent that simply answered a question', async () => {
      const { runner, spawned } = setup([ANSWER, ANSWER], { agentAutoContinues: 3 });
      neverStarted();
      runner.send('loan', { text: 'is it done?', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(1);
    });

    it('stops resuming after the configured number of tries and then says so', async () => {
      const { runner, spawned } = setup([PROMISE, PROMISE, PROMISE, PROMISE], { agentAutoContinues: 2 });
      neverStarted();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(spawned.calls).toHaveLength(3);
      expect(messages().at(-1)?.text).toContain('Send "continue"');
    });

    it('turns a bare "continue" into the facts: the stage, that no helper is running, and that the stage must be registered', async () => {
      const { runner, spawned } = setup([ANSWER], { agentAutoContinues: 0 });
      neverStarted();
      runner.send('loan', { text: 'continue', engine: 'camunda' });
      await settle();
      const prompt = spawned.calls[0].args.join(' ');
      expect(prompt).toContain('What is true now');
      expect(prompt).toContain('No helper agent is running');
      expect(prompt).toContain('generation-state/engine.js');
      expect(messages().filter((m) => m.role === 'user').map((m) => m.text)).not.toContain('What is true now');
    });

    it('sends anything else the person writes exactly as written', async () => {
      const { runner, spawned } = setup([ANSWER], { agentAutoContinues: 0 });
      neverStarted();
      runner.send('loan', { text: 'continue with the screens but make the header red', engine: 'camunda' });
      await settle();
      expect(spawned.calls[0].args.join(' ')).toContain('continue with the screens but make the header red');
      expect(spawned.calls[0].args.join(' ')).not.toContain('What is true now');
    });
  });

  describe('what the person is told when a run ends', () => {
    const activeStage = () => writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: { 'implementation-plan': stage('approved', 1), bpmn: stage('approved', 1), 'backend-plan': stage('approved', 1), 'backend-implementation': { kind: 'code', status: 'in_progress', currentVersion: 0, versions: [], revisions: [] } } });

    it('waits for the person when the agent ends a choice with the closing sentence (full stop, no question mark)', async () => {
      const { runner } = setup([{ lines: [ev.text(`The first question is about retries. I recommend three.

${CHOICE_CLOSING}`), ev.result()] }]);
      activeStage();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(runner.status('loan')).toBe('waiting');
      expect(messages().some((m) => m.role === 'status')).toBe(false);
    });

    it('waits when an interview question is still open, even if the last words are a statement', async () => {
      const { runner } = setup([{ lines: [ev.text('Here is where we are.'), ev.result()] }]);
      activeStage();
      const agents = path.join(env.cfg.projectsDir, 'loan', '.agents');
      fs.writeFileSync(path.join(agents, 'plan-interview-backend-plan.json'), JSON.stringify({ questions: [{ status: 'open' }, { status: 'answered' }] }));
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(runner.status('loan')).toBe('waiting');
    });

    it('still says the run ended when the agent stopped without asking anything', async () => {
      const { runner } = setup([{ lines: [ev.text("I'll check what is running now."), ev.result()] }]);
      activeStage();
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(runner.status('loan')).toBe('idle');
      expect(messages().at(-1)?.text).toContain('The run ended before');
    });

    it('says the usage limit was reached, with the reset time, instead of the generic failure', async () => {
      const { runner } = setup([{ lines: [ev.text("You've hit your session limit · resets 4:30pm (Asia/Kolkata)"), ev.result({ error: true, text: "You've hit your session limit · resets 4:30pm (Asia/Kolkata)" })] }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(runner.status('loan')).toBe('failed');
      expect(messages().at(-1)?.text).toBe(usageLimitText('4:30pm (Asia/Kolkata)'));
    });

    it('says the usage limit was reached when only the rate-limit event reports it', async () => {
      const { runner } = setup([{ lines: [ev.rateLimitRejected(), ev.result({ error: true })] }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(messages().at(-1)?.text).toContain('usage limit was reached');
      expect(messages().at(-1)?.text).not.toContain('internal result text');
    });

    it('says credits are needed when the rejected event says so', async () => {
      const line = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', errorCode: 'credits_required' } });
      const { runner } = setup([{ lines: [line, ev.result({ error: true })] }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(messages().at(-1)?.text).toBe(CREDITS_TEXT);
    });

    it('says the service is busy, not that a limit was reached, for an overload', async () => {
      const line = JSON.stringify({ type: 'assistant', error: 'overloaded', message: { content: [{ type: 'text', text: 'API Error: 529' }] } });
      const { runner } = setup([{ lines: [line, ev.result({ error: true })] }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(messages().at(-1)?.text).toBe(BUSY_TEXT);
    });

    it('reads a 429 result as a usage limit', async () => {
      const { runner } = setup([{ lines: [JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: 'x', session_id: 's' })] }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(messages().at(-1)?.text).toContain('usage limit was reached');
    });

    it('names the kind of blocked action, keeps the outcome, and never shows the command', async () => {
      const { runner } = setup([{ lines: [ev.text('Done.'), JSON.stringify({ type: 'result', is_error: false, session_id: 's', result: 'x', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'taskkill /F /PID 4242' } }] })] }]);
      runner.send('loan', { text: 'go', engine: 'camunda' });
      await settle();
      expect(runner.status('loan')).toBe('failed');
      const text = messages().at(-1)?.text ?? '';
      expect(text).toContain('run a command');
      expect(text).toContain('Live run');
      expect(text).toContain('saved');
      expect(text).not.toContain('taskkill');
    });
  });

  it('brings an old log up to date when a page connects, once, so renamed stages never show stale labels', () => {
    const { runner } = setup([]);
    writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: {} });
    env.hub.append('loan', { type: 'stages', stages: [{ id: 'validation', label: 'Checks', status: 'done' }] as never, approval: null, at: new Date().toISOString() });
    runner.syncStages('loan');
    const stageEvents = () => env.hub.read('loan').map((i) => i.event).filter((e) => e.type === 'stages');
    expect(stageEvents()).toHaveLength(2);
    const latest = stageEvents().at(-1);
    expect(latest?.type === 'stages' && latest.stages.map((x) => x.label)).toContain('Code');
    expect(latest?.type === 'stages' && latest.stages.map((x) => x.label)).not.toContain('Checks');
    // a second connection, and a restarted server, find the log already current and add nothing
    runner.syncStages('loan');
    expect(stageEvents()).toHaveLength(2);
  });

  it('waits for the user when Claude ends on a question', async () => {
    const { runner } = setup([{ lines: [ev.text('Which loan types should it cover?'), ev.result()] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('waiting');
  });

  it('explains a blocked action in plain words and does not claim success', async () => {
    const { runner } = setup([{ lines: [ev.text('Done.'), ev.result({ denied: ['Write'] })] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toContain('blocked for safety');
    expect(env.store.get('loan').lastRunSucceeded).toBe(false);
  });

  it('reports a run that errors without exposing the raw error', async () => {
    const { runner } = setup([{ lines: [ev.result({ error: true })] }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).not.toContain('internal result text');
  });

  it('says so plainly when Claude Code cannot be started', async () => {
    const { runner } = setup([{ lines: [], error: Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }) }]);
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(runner.status('loan')).toBe('failed');
    expect(messages().at(-1)?.text).toContain('could not be started');
    expect(messages().at(-1)?.text).not.toContain('ENOENT');
  });

  it('queues a message sent during a run and starts it afterwards', async () => {
    const { runner, spawned } = setup([{ lines: [ev.init('s1')], hold: true }, { lines: [ev.result()] }]);
    runner.send('loan', { text: 'first', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'second', engine: 'auto' });
    expect(runner.status('loan')).toBe('queued');
    expect(spawned.calls).toHaveLength(1);
    spawned.children[0].finish(0);
    await settle();
    expect(spawned.calls).toHaveLength(2);
    expect(runStates()).toContain('queued');
  });

  it('cancels the whole run and drops anything queued behind it', async () => {
    const { runner, spawned, killed } = setup([{ lines: [ev.init('s1')], hold: true }, { lines: [ev.result()] }]);
    runner.send('loan', { text: 'first', engine: 'auto' });
    await settle();
    runner.send('loan', { text: 'second', engine: 'auto' });
    expect(runner.cancel('loan')).toBe(true);
    await settle();
    expect(killed).toHaveLength(1);
    expect(runner.status('loan')).toBe('cancelled');
    expect(spawned.calls).toHaveLength(1);
    expect(runner.cancel('loan')).toBe(false);
  });

  it('remembers the engine the pipeline chose', async () => {
    const { runner } = setup([{ lines: [ev.text('Done.'), ev.result()] }]);
    writeState(env, 'loan', { engine: 'camunda', projectName: 'Loan', stages: {} });
    runner.send('loan', { text: 'go', engine: 'auto' });
    await vi.waitFor(() => expect(env.store.get('loan')).toMatchObject({ engine: 'camunda', lastRunSucceeded: true }));
  });
});

describe('c7RunStyle: what the agent is told about Camunda 7 Run', () => {
  it('sends it to Studio for start, stop, restart and status, and never to kill or the scripts', () => {
    const text = c7RunStyle('7.24.0', null, 'http://127.0.0.1:4100', 8080)!;
    expect(text).toContain('curl -s -m 400 -X POST http://127.0.0.1:4100/api/agent/runtime/c7/<start|restart|stop|status>');
    // The agent proves its calls with the secret Studio put in its environment: named by variable, never written out.
    expect(text).toContain('-H "x-orkest-agent: $ORKEST_AGENT_SECRET"');
    expect(text).toContain('"version":"7.24.0"');
    expect(text).toMatch(/never use kill, taskkill, its start or shutdown scripts/);
    expect(text).toMatch(/share port 8080 and run one at a time/);
    expect(text).toContain('stoppedOther');
    expect(c7RunStyle('7.24.0', null, 'http://127.0.0.1:4100', 9123)).toMatch(/engine-rest answers.*share port 9123 and run/s);
    expect(c7RunStyle('7.24.0', null, 'http://127.0.0.1:4100', 9123)).not.toContain('8080');
    expect(text).toContain('demo');
  });
  it('says why it cannot be used and tells the agent not to look for another version', () => {
    expect(c7RunStyle(null, 'Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0. Install Camunda 7 Run 7.24.0 to run this project.', 'http://127.0.0.1:4100', 8080)).toMatch(/cannot be used for this project: Camunda 7 Run 7\.23\.0 is installed, but this project needs 7\.24\.0.* Do not start another version/);
  });
  it('says nothing when there is no Camunda 7 Run to talk about, and is appended to the run style', () => {
    expect(c7RunStyle(null, null, 'http://127.0.0.1:4100', 8080)).toBeNull();
    expect(studioStyle(null, null, null, null, 'http://127.0.0.1:4100', null, 'Camunda 7 Run 7.24.0 note.')).toBe(`${STUDIO_STYLE} Camunda 7 Run 7.24.0 note.`);
  });
});

describe('the shell other agents are told to use on Windows', () => {
  it('is PowerShell, never bash or WSL, and says it replaces the Bash-tool sentences', () => {
    expect(WINDOWS_SHELL_STATEMENT).toMatch(/PowerShell syntax/);
    expect(WINDOWS_SHELL_STATEMENT).toMatch(/Never start bash, bash\.exe, sh or WSL/);
    expect(studioStyle(null, null, null, null, null, WINDOWS_SHELL_STATEMENT)).toContain(WINDOWS_SHELL_STATEMENT);
  });
});
