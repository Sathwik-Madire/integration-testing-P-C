import { ACCOUNT_PLUGINS_OFF } from '../src/agents/codex/index.js';
import { describe, expect, it } from 'vitest';
import os from 'node:os';
import { agentIds, agentOptions, getAgent } from '../src/agents/index.js';
import { codexAdapter, codexGrantArgs } from '../src/agents/codex/index.js';
import { cursorAdapter } from '../src/agents/cursor/index.js';
import { kiroAdapter } from '../src/agents/kiro/index.js';
import { devinAdapter } from '../src/agents/devin/index.js';
import { antigravityAdapter } from '../src/agents/antigravity/index.js';
import type { AgentAdapter, AgentRunContext } from '../src/agents/types.js';

// Shapes are built from each CLI's documented events (see src/agents/<id>/NOTES.md); no real run backs them.
const NEW = [codexAdapter, cursorAdapter, kiroAdapter, devinAdapter, antigravityAdapter];
const ctx: AgentRunContext = { prompt: 'say "pong"\nthen \'stop\'', sessionId: null, extraDirs: [], style: 'STYLE', allowedTools: [] };
const PROMPT = 'STYLE\n\nsay "pong"\nthen \'stop\'';
const j = (o: unknown) => JSON.stringify(o);

describe('registry', () => {
  it('lists all eight agents in order (the Custom model agent last), only Claude Code and OpenCode verified', () => {
    expect(agentIds).toEqual(['claude', 'opencode', 'codex', 'cursor', 'kiro', 'devin', 'antigravity', 'custom']);
    expect(agentOptions().filter((o) => o.verified).map((o) => o.id)).toEqual(['claude', 'opencode']);
    // the registry hands out each adapter wrapped by hidingSkills (skill text never reaches the browser), so compare what it is, not its identity
    for (const a of NEW) expect(getAgent(a.id)).toMatchObject({ id: a.id, label: a.label, verified: a.verified });
  });

  it('gives every new agent binaries, a probe and find-it steps for each OS', () => {
    expect(NEW.map((a) => a.binaries)).toEqual([['codex'], ['cursor-agent', 'agent'], ['kiro-cli'], ['devin'], ['agy']]);
    for (const a of NEW) {
      expect(a.probeArgs.length).toBeGreaterThan(0);
      expect(a.slashCommands).toBe(false);
      for (const os of ['windows', 'macos', 'linux'] as const) expect(a.findHelp[os].length).toBeGreaterThan(0);
    }
  });
});

describe('argv', () => {
  it('passes no turn limit to an agent whose documentation names none (only the wall-clock limit applies to them)', () => {
    for (const a of NEW) expect(a.buildArgs({ ...ctx, maxTurns: 5 })).toEqual(a.buildArgs(ctx));
  });

  it('OpenCode: passes the model chosen in Settings (provider/model, so a local vLLM or Ollama model is used), and nothing when none is chosen', async () => {
    const { opencodeAdapter } = await import('../src/agents/opencode/index.js');
    const none = opencodeAdapter.buildArgs(ctx);
    expect(none).not.toContain('-m');
    const chosen = opencodeAdapter.buildArgs({ ...ctx, model: 'ollama/qwen2.5:7b' });
    expect(chosen.slice(0, 5)).toEqual(['run', '--format', 'json', '--auto', '-m']);
    expect(chosen[5]).toBe('ollama/qwen2.5:7b');
    expect(chosen[chosen.length - 1]).toBe(none[none.length - 1]);
  });

  it('Codex: exec in JSON with the workspace-write sandbox, resume by id, nothing opened before the person decides', () => {
    expect(codexAdapter.buildArgs(ctx)).toEqual(['exec', '--json', ...ACCOUNT_PLUGINS_OFF, '--sandbox', 'workspace-write', PROMPT]);
    expect(codexAdapter.buildArgs({ ...ctx, sessionId: 't1' })).toEqual(['exec', '--json', ...ACCOUNT_PLUGINS_OFF, '--sandbox', 'workspace-write', 'resume', 't1', PROMPT]);
    const tool = codexGrantArgs(['install'], process.env, os.homedir(), process.platform);
    expect(codexAdapter.buildArgs({ ...ctx, granted: ['install'] })).toEqual(['exec', '--json', ...ACCOUNT_PLUGINS_OFF, '--sandbox', 'workspace-write', ...tool, PROMPT]);
  });

  it('Claude: every flag that takes a list is followed by at least one rule, so no later flag is read as a rule (all permissions granted)', async () => {
    const { classesOf } = await import('../src/permissions.js');
    const { claudeAdapter } = await import('../src/agents/claude/index.js');
    const everything = classesOf().map((c) => c.id);
    expect(everything.length).toBeGreaterThan(0);
    for (const granted of [[], everything]) {
      const args = claudeAdapter.buildArgs({ ...ctx, granted });
      for (const flag of ['--allowedTools', '--disallowedTools']) {
        const at = args.indexOf(flag);
        if (at >= 0) expect(args[at + 1]?.startsWith('--')).toBe(false);
      }
      expect(args).toContain('--append-system-prompt');
    }
    expect(claudeAdapter.buildArgs({ ...ctx, granted: everything })).not.toContain('--disallowedTools');
    const longPrompt = 'x'.repeat(5000);
    expect(claudeAdapter.buildArgs({ ...ctx, prompt: longPrompt })).not.toContain(longPrompt);
    expect(claudeAdapter.buildInput?.({ ...ctx, prompt: longPrompt })).toBe(longPrompt);
    expect(claudeAdapter.buildInput?.(ctx)).toBeUndefined();
  });

  it('Codex: network and the download folders of npm and Maven only once accepted, from the machine and never danger-full-access', () => {
    expect(codexGrantArgs([], {}, '/home/a', 'linux')).toEqual([]);
    expect(codexGrantArgs(['outside-write'], {}, '/home/a', 'linux')).toEqual([]);
    const win = codexGrantArgs(['install'], { LOCALAPPDATA: String.raw`C:\Users\a\AppData\Local` }, String.raw`C:\Users\a`, 'win32');
    expect(win).toEqual(['-c', 'sandbox_workspace_write.network_access=true', '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify(['C:/Users/a/AppData/Local/npm-cache', 'C:/Users/a/.m2'])]);
    expect(codexGrantArgs(['network'], {}, '/home/a', 'linux')[3]).toContain('/home/a/.npm');
    expect(codexGrantArgs(['install'], { npm_config_cache: '/x/c' }, '/home/a', 'linux')[3]).toBe('sandbox_workspace_write.writable_roots=' + JSON.stringify(['/x/c', '/home/a/.m2']));
    expect(win.join(' ')).not.toContain('danger');
  });

  it('Cursor: print mode, stream-json, sandbox on, resume by chat id', () => {
    const args = cursorAdapter.buildArgs(ctx);
    expect(args).toEqual(['-p', '--output-format', 'stream-json', '--sandbox', 'enabled', '--force', '--trust', PROMPT]);
    expect(cursorAdapter.buildArgs({ ...ctx, sessionId: 'c1' }).slice(-3)).toEqual(['--resume', 'c1', PROMPT]);
  });

  it('Kiro: no-interactive, sandbox required, read tools only, no resume', () => {
    expect(kiroAdapter.buildArgs(ctx)).toEqual(['chat', '--no-interactive', '--output-format', 'stream-json', '--sandbox', '--trust-tools=read_file,grep_search', PROMPT]);
    expect(kiroAdapter.supportsResume).toBe(false);
    expect(kiroAdapter.buildArgs({ ...ctx, sessionId: 'k1' })).toEqual(kiroAdapter.buildArgs(ctx));
  });

  it('Devin: print mode with accept-edits, prompt after --, no resume', () => {
    expect(devinAdapter.buildArgs(ctx)).toEqual(['-p', '--permission-mode', 'accept-edits', '--', PROMPT]);
    expect(devinAdapter.supportsResume).toBe(false);
  });

  it('Antigravity: stream-json with the sandbox, resume by conversation, prompt as the value of -p', () => {
    expect(antigravityAdapter.buildArgs(ctx)).toEqual(['--output-format', 'stream-json', '--sandbox', '-p', PROMPT]);
    expect(antigravityAdapter.buildArgs({ ...ctx, sessionId: 'a1' })).toEqual(['--output-format', 'stream-json', '--sandbox', '--conversation', 'a1', '-p', PROMPT]);
  });

  it('passes the prompt, quotes and newlines intact, as exactly one argument', () => {
    for (const a of NEW) expect(a.buildArgs(ctx).filter((x) => x.includes('pong'))).toEqual([PROMPT]);
  });

  it('never skips permissions unless the same run also has a sandbox or a deny setting', () => {
    const risky = /^(--force|-f|--yolo|--dangerously-skip-permissions|--trust-all-tools|--auto|danger-full-access|dangerous|bypass)$/;
    for (const a of NEW as AgentAdapter[]) {
      const args = a.buildArgs(ctx);
      if (args.some((x) => risky.test(x))) expect(args.includes('--sandbox') || a.launchEnv !== undefined, a.id).toBe(true);
    }
    // Nothing here skips the safety model at all, apart from Cursor's --force, which carries --sandbox enabled.
    expect(NEW.filter((a) => a.buildArgs(ctx).some((x) => risky.test(x))).map((a) => a.id)).toEqual(['cursor']);
    expect(cursorAdapter.buildArgs(ctx).join(' ')).toContain('--sandbox enabled');
  });
});

describe('Codex parser', () => {
  const p = codexAdapter.parseLine;
  it('reads the thread id, messages, commands and file changes', () => {
    expect(p(j({ type: 'thread.started', thread_id: 'T' }))).toEqual([{ kind: 'init', sessionId: 'T' }]);
    expect(p(j({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'pong' } }))).toEqual([{ kind: 'text', text: 'pong' }]);
    expect(p(j({ type: 'item.started', item: { id: 'i', type: 'command_execution', command: 'npm test', status: 'in_progress' } }))).toEqual([{ kind: 'tool', name: 'Bash', input: { command: 'npm test' }, id: 'i' }]);
    expect(p(j({ type: 'item.completed', item: { id: 'i', type: 'file_change', changes: [{ path: 'a.md', kind: 'update' }], status: 'completed' } }))).toEqual([{ kind: 'tool', name: 'Edit', input: { file_path: 'a.md' } }]);
  });
  it('drops reasoning, command output, usage and unknown lines', () => {
    const lines = [
      j({ type: 'item.completed', item: { type: 'reasoning', text: 'SECRET' } }),
      j({ type: 'item.completed', item: { type: 'command_execution', command: 'ls', aggregated_output: 'SECRET' } }),
      j({ type: 'turn.completed', usage: { input_tokens: 1 } }), j({ type: 'error', message: 'Reconnecting... 1/5' }), j({ type: 'item.started', item: { type: 'web_search' } }),
      j({ type: 'mystery' }), '', '{ nope', '[]', 'null',
    ];
    expect(lines.flatMap(p)).toEqual([]);
  });
  it('reports a failed turn', () => {
    expect(p(j({ type: 'turn.failed', error: { message: 'stream ended' } }))).toEqual([{ kind: 'error', message: 'stream ended' }]);
  });
});

describe('Cursor parser', () => {
  const p = cursorAdapter.parseLine;
  it('reads init, assistant text, tool calls and the result', () => {
    expect(p(j({ type: 'system', subtype: 'init', session_id: 'S', cwd: 'C:\\private' }))).toEqual([{ kind: 'init', sessionId: 'S' }]);
    expect(p(j({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'pong' }] }, session_id: 'S' }))).toEqual([{ kind: 'text', text: 'pong' }]);
    expect(p(j({ type: 'tool_call', subtype: 'started', call_id: 'c', tool_call: { writeToolCall: { args: { path: 'a.md', fileText: 'SECRET' } } }, session_id: 'S' }))).toEqual([{ kind: 'tool', name: 'Write', input: { file_path: 'a.md' } }]);
    expect(p(j({ type: 'tool_call', subtype: 'started', tool_call: { function: { name: 'custom', arguments: '{"x":"SECRET"}' } } }))).toEqual([{ kind: 'tool', name: 'custom', input: {} }]);
    expect(p(j({ type: 'result', subtype: 'success', is_error: false, result: 'full text', session_id: 'S' }))).toEqual([{ kind: 'result', isError: false, sessionId: 'S', text: '', deniedTools: [], deniedDetails: [] }]);
  });
  it('flags an error result and drops the user echo, tool results and unknown lines', () => {
    expect(p(j({ type: 'result', subtype: 'error', is_error: true, session_id: 'S' }))[0]).toMatchObject({ kind: 'result', isError: true });
    const lines = [
      j({ type: 'user', message: { content: [{ type: 'text', text: 'SECRET' }] } }),
      j({ type: 'tool_call', subtype: 'completed', tool_call: { readToolCall: { args: {}, result: { success: { content: 'SECRET' } } } } }),
      j({ type: 'thinking', text: 'SECRET' }), j({ type: 'mystery' }), '', '{ nope', '[]',
    ];
    expect(lines.flatMap(p)).toEqual([]);
  });
});

describe('Antigravity parser', () => {
  const p = antigravityAdapter.parseLine;
  const result = (status: string, response = 'pong') => j({ event: 'result', result: { conversation_id: 'A', status, response, usage: { thinking_tokens: 9 } } });
  it('reads init, a tool step, and the reply once from the result', () => {
    expect(p(j({ event: 'init', conversation_id: 'A', init: { cwd: 'C:\\private' } }))).toEqual([{ kind: 'init', sessionId: 'A' }]);
    expect(p(j({ event: 'step_update', step_update: { state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { SECRET: 1 } } }))).toEqual([{ kind: 'tool', name: 'run_command', input: {} }]);
    expect(p(result('SUCCESS'))).toEqual([{ kind: 'text', text: 'pong' }, { kind: 'result', isError: false, sessionId: 'A', text: '', deniedTools: [], deniedDetails: [] }]);
  });
  it('treats a status other than SUCCESS as an error', () => {
    expect(p(result('FAILED', ''))).toEqual([{ kind: 'result', isError: true, sessionId: 'A', text: '', deniedTools: [], deniedDetails: [] }]);
  });
  it('drops text deltas, finished steps and unknown lines', () => {
    const lines = [
      j({ event: 'step_update', step_update: { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'SECRET' } }),
      j({ event: 'step_update', step_update: { state: 'DONE', tool_name: 'x' } }), j({ event: 'mystery' }), j({ type: 'result' }), '', '{ nope', '[]',
    ];
    expect(lines.flatMap(p)).toEqual([]);
  });
});

describe('Kiro and Devin parsers', () => {
  it('read nothing, since their output shapes are not documented', () => {
    for (const a of [kiroAdapter, devinAdapter]) expect(['plain text', j({ type: 'text', text: 'x' }), ''].flatMap(a.parseLine)).toEqual([]);
  });
});

describe('model and effort reach the CLI', () => {
  const base = { prompt: 'hello', sessionId: null, extraDirs: [], style: 'S', allowedTools: [] };

  it('Codex gets the model and the effort before its prompt, and nothing when they are not set', async () => {
    const { codexAdapter } = await import('../src/agents/codex/index.js');
    const set = codexAdapter.buildArgs({ ...base, model: 'any-model', effort: 'any-level' });
    expect(set.slice(0, 2 + ACCOUNT_PLUGINS_OFF.length + 4)).toEqual(['exec', '--json', ...ACCOUNT_PLUGINS_OFF, '--model', 'any-model', '-c', 'model_reasoning_effort=any-level']);
    expect(set.at(-1)).toContain('hello');
    expect(codexAdapter.buildArgs(base).join(' ')).not.toMatch(/--model|model_reasoning_effort/);
  });

  it('Claude Code gets --model and --effort exactly as chosen, and nothing when they are not set', async () => {
    const { claudeAdapter } = await import('../src/agents/claude/index.js');
    const args = claudeAdapter.buildArgs({ ...base, model: 'some-alias', effort: 'some-level' });
    expect(args[args.indexOf('--model') + 1]).toBe('some-alias');
    expect(args[args.indexOf('--effort') + 1]).toBe('some-level');
    expect(claudeAdapter.buildArgs(base)).not.toContain('--effort');
  });
});

describe('what a CLI reports about its models and effort levels', () => {
  const HELP = `
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --model <model>                       Model for the current session. Provide
                                        an alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name.
  -n, --name <name>                     Set a display name`;

  it('reads the aliases and the levels out of Claude Code\'s own help, whatever they are', async () => {
    const { parseClaudeHelp } = await import('../src/agents/claude/index.js');
    expect(parseClaudeHelp(HELP)).toEqual({
      models: [{ id: 'fable', label: 'Fable (latest)' }, { id: 'opus', label: 'Opus (latest)' }, { id: 'sonnet', label: 'Sonnet (latest)' }],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    // A new alias and a new level in a later help appear without any change to Studio.
    const later = HELP.replace("'fable', 'opus', or 'sonnet'", "'zeta', 'opus', or 'sonnet'").replace('(low, medium, high, xhigh, max)', '(low, medium, high, turbo)');
    const got = parseClaudeHelp(later);
    expect(got.models.map((m) => m.id)).toEqual(['zeta', 'opus', 'sonnet']);
    expect(got.efforts).toEqual(['low', 'medium', 'high', 'turbo']);
  });

  it('gives an empty list, never a guess, when the help says nothing about them', async () => {
    const { parseClaudeHelp } = await import('../src/agents/claude/index.js');
    expect(parseClaudeHelp('Usage: tool [options]')).toEqual({ models: [], efforts: [] });
    expect(parseClaudeHelp('')).toEqual({ models: [], efforts: [] });
  });

  it('asks the program for its help through the adapter', async () => {
    const { claudeAdapter } = await import('../src/agents/claude/index.js');
    const asked: string[][] = [];
    const got = await claudeAdapter.catalog!({ home: '/h', env: {}, ask: async (args) => { asked.push(args); return HELP; } });
    expect(asked.map((a) => a[0])).toEqual(['--help', '-p', '-p']);
    // `/model` printed no list here, so the aliases of the help are used.
    expect(got.models).toHaveLength(3);
    expect(await claudeAdapter.catalog!({ home: '/h', env: {}, ask: async () => null })).toEqual({ models: [], efforts: [] });
  });

  const MODEL_OUTPUT = 'Current model: `Sonnet 5.5`\nUsage: /model <name>. Available: sonnet, opus, haiku, fable, best, sonnet[1m], opus[1m], fable[1m], opusplan, default, or a full model ID.\n';

  it('reads the models out of what Claude Code prints for /model, including the one it is using now', async () => {
    const { parseClaudeModelCommand } = await import('../src/agents/claude/index.js');
    const got = parseClaudeModelCommand(MODEL_OUTPUT);
    expect(got.models.map((m) => m.id)).toEqual(['sonnet', 'opus', 'haiku', 'fable', 'best', 'sonnet[1m]', 'opus[1m]', 'fable[1m]', 'opusplan', 'default']);
    expect(got.models.find((m) => m.id === 'sonnet[1m]')?.label).toBe('Sonnet, 1M context');
    expect(got.current).toBe('Sonnet 5.5');
    expect(parseClaudeModelCommand('Something else entirely')).toEqual({ models: [] });
  });

  it('reads the picker list (names, descriptions, effort levels, what an alias stands for) out of the answer to the initialize request', async () => {
    const { parseClaudeInitialize } = await import('../src/agents/claude/index.js');
    const answer = JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', response: { models: [
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
        { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers', supportsEffort: false },
        { displayName: 'no value', description: 'ignored' },
      ] } },
    });
    const got = parseClaudeInitialize(['{"type":"system"}', answer, ''].join(String.fromCharCode(10)));
    expect(got.models).toEqual([
      { id: 'sonnet', label: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', resolved: 'claude-sonnet-5-5', efforts: ['low', 'high'] },
      { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', description: 'Fastest for quick answers', efforts: [] },
    ]);
    expect(got.efforts).toEqual(['low', 'high']);
    // A cut-off or missing answer gives an empty list, never a guess.
    expect(parseClaudeInitialize(answer.slice(0, 80))).toEqual({ models: [], efforts: [] });
    expect(parseClaudeInitialize('')).toEqual({ models: [], efforts: [] });
  });

  it('uses the /model list and the help levels together, and says what the CLI is using now', async () => {
    const { claudeAdapter } = await import('../src/agents/claude/index.js');
    const got = await claudeAdapter.catalog!({ home: '/h', env: {}, ask: async (args) => (args[0] === '--help' ? HELP : MODEL_OUTPUT) });
    expect(got.models.map((m) => m.id)).toContain('haiku');
    expect(got.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(got.current).toBe('Sonnet 5.5');
  });

  it('OpenCode lists provider/model lines only, and Cursor lists id - Name lines only', async () => {
    const { parseOpencodeModels } = await import('../src/agents/opencode/index.js');
    const { parseCursorModels } = await import('../src/agents/cursor/index.js');
    expect(parseOpencodeModels('Loading models...\nanthropic/claude-sonnet-5-5\nopenai/gpt-5\nanthropic/claude-sonnet-5-5\n').models.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-5-5', 'openai/gpt-5']);
    expect(parseOpencodeModels('').models).toEqual([]);
    const mixed = parseOpencodeModels(['anthropic/claude-sonnet-5-5', 'opencode/nemotron-3.5-lightning-free', 'openai/gpt-5', 'opencode/beam-free'].join(String.fromCharCode(10))).models;
    expect(mixed.map((m) => m.id)).toEqual(['opencode/nemotron-3.5-lightning-free', 'opencode/beam-free', 'anthropic/claude-sonnet-5-5', 'openai/gpt-5']);
    expect(mixed.map((m) => m.free === true)).toEqual([true, true, false, false]);
    // Colour codes are removed; a heading and a line without ' - ' are not models.
    expect(parseCursorModels('Available models\n\u001b[1mauto\u001b[0m - Auto\ngpt-5 - GPT-5 (current)\n').models).toEqual([{ id: 'auto', label: 'Auto' }, { id: 'gpt-5', label: 'GPT-5' }]);
    expect(parseCursorModels('').models).toEqual([]);
  });

  it('Codex lists the models and levels from its own catalog file, hides hidden models, and reads it again every time', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { readCodexCatalog } = await import('../src/agents/codex/index.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
    const file = path.join(home, '.codex', 'models_cache.json');
    try {
      fs.mkdirSync(path.join(home, '.codex'));
      fs.writeFileSync(file, JSON.stringify({ models: [
        { slug: 'one', display_name: 'One', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'ultra' }] },
        { slug: 'secret', display_name: 'Secret', visibility: 'hide', supported_reasoning_levels: [{ effort: 'max' }] },
      ] }));
      expect(readCodexCatalog({ home, env: {} })).toEqual({ models: [{ id: 'one', label: 'One', efforts: ['low', 'medium', 'ultra'], defaultEffort: 'medium' }], efforts: ['low', 'medium', 'ultra'] });
      fs.writeFileSync(file, JSON.stringify({ models: [{ slug: 'newer', display_name: 'Newer', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] }] }));
      expect(readCodexCatalog({ home, env: {} }).models.map((m) => m.id)).toEqual(['newer']);
      expect(readCodexCatalog({ home: path.join(home, 'nowhere'), env: {} })).toEqual({ models: [], efforts: [] });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
