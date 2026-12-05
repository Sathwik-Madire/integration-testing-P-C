import { describe, expect, it } from 'vitest';
import { agentIds, agentOptions, getAgent } from '../src/agents/index.js';
import { claudeAdapter, GUARD_SETTINGS } from '../src/agents/claude/index.js';
import { opencodeAdapter } from '../src/agents/opencode/index.js';
import { bashRules, configContent } from '../src/agents/opencode/policy.js';
import { parseLine } from '../src/agents/opencode/stream.js';
import { ev } from './helpers.js';
import { claudeRules, withheldPrefixes } from '../src/permissions.js';

const SID = 'ses_abc123';
// Shaped like `opencode run --format json` 1.19.3: one JSON object per line, every one with a sessionID.
const oc = {
  stepStart: () => JSON.stringify({ type: 'step_start', timestamp: 1, sessionID: SID, part: { type: 'step-start' } }),
  text: (text: string) => JSON.stringify({ type: 'text', timestamp: 2, sessionID: SID, part: { type: 'text', text } }),
  tool: (tool: string, input: Record<string, unknown>, status = 'completed') =>
    JSON.stringify({ type: 'tool_use', timestamp: 3, sessionID: SID, part: { type: 'tool', tool, state: { status, input, output: 'SECRET-OUTPUT C:\\private' } } }),
  reasoning: (text: string) => JSON.stringify({ type: 'reasoning', timestamp: 4, sessionID: SID, part: { type: 'reasoning', text } }),
  stepFinish: () => JSON.stringify({ type: 'step_finish', timestamp: 5, sessionID: SID, part: { tokens: { input: 1 }, cost: 0 } }),
  error: (message: string) => JSON.stringify({ type: 'error', timestamp: 6, sessionID: SID, error: { name: 'APIError', data: { message } } }),
};

describe('OpenCode stream parser', () => {
  it('takes the session id from any event, since there is no init event', () => {
    expect(parseLine(oc.stepStart())).toEqual([{ kind: 'init', sessionId: SID }]);
  });

  it('reads text, and tool calls under the names the step labels know', () => {
    expect(parseLine(oc.text('pong'))).toEqual([{ kind: 'init', sessionId: SID }, { kind: 'text', text: 'pong' }]);
    expect(parseLine(oc.tool('bash', { command: 'npm test' }))[1]).toEqual({ kind: 'tool', name: 'Bash', input: { command: 'npm test' } });
    expect(parseLine(oc.tool('write', { filePath: 'a/b.md' }))[1]).toMatchObject({ kind: 'tool', name: 'Write', input: { file_path: 'a/b.md' } });
  });

  it('never lets reasoning, tool output or step bookkeeping through', () => {
    const facts = [oc.reasoning('SECRET-REASONING'), oc.tool('bash', { command: 'ls' }), oc.stepFinish()].flatMap(parseLine);
    expect(JSON.stringify(facts)).not.toMatch(/SECRET|private|tokens/);
    expect(parseLine(oc.reasoning('SECRET-REASONING'))).toEqual([{ kind: 'init', sessionId: SID }]);
  });

  it('reports an error event, with its message for the server log', () => {
    expect(parseLine(oc.error('API key expired'))).toEqual([{ kind: 'init', sessionId: SID }, { kind: 'error', message: 'API key expired' }]);
  });

  it('ignores blank lines, malformed JSON and JSON that is not an event', () => {
    for (const line of ['', '   ', '{ nope', '[]', 'null', '42', JSON.stringify({ no: 'type' })]) expect(parseLine(line)).toEqual([]);
  });
});

describe('Claude adapter', () => {
  const ctx = { prompt: '/build-camunda-e2e x', sessionId: null, extraDirs: [], style: 'STYLE', allowedTools: ['Skill', 'Bash(a *)'] };

  it('builds the argv Studio has always used, now with the permission classes refused until the person accepts them', () => {
    const args = claudeAdapter.buildArgs(ctx);
    const refused = claudeRules(withheldPrefixes([]));
    expect(args).toEqual([
      '-p', '/build-camunda-e2e x', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk',
      '--settings', GUARD_SETTINGS, '--allowedTools', 'Skill', 'Bash(a *)', '--disallowedTools', ...refused, '--append-system-prompt', 'STYLE',
    ]);
    expect(refused).toContain('Bash(npm install *)');
  });

  it('passes a turn limit only when one is given, and keeps the folders and session last', () => {
    expect(claudeAdapter.buildArgs(ctx)).not.toContain('--max-turns');
    const args = claudeAdapter.buildArgs({ ...ctx, maxTurns: 40, extraDirs: ['/c8'], sessionId: 's1' });
    expect(args[args.indexOf('--max-turns') + 1]).toBe('40');
    expect(args.slice(-4)).toEqual(['--add-dir', '/c8', '--resume', 's1']);
  });

  it('adds extra folders and the session to resume, last', () => {
    const args = claudeAdapter.buildArgs({ ...ctx, extraDirs: ['/c8'], sessionId: 's1' });
    expect(args.slice(-4)).toEqual(['--add-dir', '/c8', '--resume', 's1']);
  });

  it('parses its stream with the same privacy rules', () => {
    expect(claudeAdapter.parseLine(ev.thinking('SECRET'))).toEqual([]);
    expect(claudeAdapter.parseLine(ev.init('s'))).toEqual([{ kind: 'init', sessionId: 's' }]);
  });
});

describe('OpenCode adapter', () => {
  const ctx = { prompt: 'say pong', sessionId: null, extraDirs: [], style: 'STYLE', allowedTools: [] };

  it('runs in JSON mode with --auto and puts the style ahead of the prompt', () => {
    expect(opencodeAdapter.buildArgs(ctx)).toEqual(['run', '--format', 'json', '--auto', 'STYLE\n\nsay pong']);
    expect(opencodeAdapter.buildArgs(ctx)).not.toContain('--thinking');
  });

  it('continues a session with -s', () => {
    expect(opencodeAdapter.buildArgs({ ...ctx, sessionId: SID }).slice(0, 6)).toEqual(['run', '--format', 'json', '--auto', '-s', SID]);
  });

  it('carries the compiled deny rules in the inline configuration', () => {
    const config = JSON.parse(opencodeAdapter.launchEnv!(ctx).OPENCODE_CONFIG_CONTENT);
    expect(config.permission.bash['rm *']).toBe('deny');
  });

  it('declares what it is not: no slash commands and no result event', () => {
    expect(opencodeAdapter).toMatchObject({ slashCommands: false, endsWithResultEvent: false, verified: true });
  });
});

describe('the agent registry', () => {
  it('registers Claude Code first, then the others', () => {
    expect(agentIds.slice(0, 2)).toEqual(['claude', 'opencode']);
    expect(getAgent('claude')).toMatchObject({ id: claudeAdapter.id, label: claudeAdapter.label, verified: claudeAdapter.verified });
    expect(getAgent('nope')).toBeNull();
    expect(getAgent(null)).toBeNull();
  });

  it('offers labels, the verified flag and plain find-it steps for each OS, and nothing else', () => {
    const options = agentOptions();
    expect(options.slice(0, 2).map((o) => [o.id, o.label, o.verified])).toEqual([['claude', 'Claude Code', true], ['opencode', 'OpenCode', true]]);
    for (const option of options) {
      expect(Object.keys(option).filter((k) => k !== 'setup' && k !== 'efforts' && k !== 'ownModelCard').sort()).toEqual(['findHelp', 'id', 'label', 'supportsWsl', 'verified']);
      if ('setup' in option) expect(Object.keys((option as { setup: object }).setup).sort()).toEqual(['install', 'signIn']);
      for (const os of ['windows', 'macos', 'linux'] as const) expect(option.findHelp[os].length).toBeGreaterThan(0);
    }
  });
});

describe('the neutral policy compiled for OpenCode', () => {
  const rules = bashRules();

  it('starts from allow, so the denials after it win', () => {
    expect(Object.keys(rules)[0]).toBe('*');
    expect(rules['*']).toBe('allow');
  });

  it('refuses deleting, other machines, stopping processes and publishing, and never the shell program an agent runs through', () => {
    for (const glob of ['rm *', '*/rm *', 'rmdir *', 'ssh *', 'scp *', 'kill *', 'taskkill *', 'xargs *', 'wget *', 'curl *', 'npm publish *', 'mvn deploy *', 'mvn * deploy', 'find * -delete', 'find * -exec *', 'python -c *', 'node -e *']) {
      expect(rules[glob], glob).toBe('deny');
    }
    for (const glob of ['powershell *', 'pwsh *', 'cmd *', 'powershell', '*/cmd']) expect(rules[glob], glob).toBeUndefined();
  });

  it('allows only read-only git and container commands', () => {
    expect(rules['git *']).toBe('deny');
    expect(rules['git status *']).toBe('allow');
    expect(rules['git diff']).toBe('allow');
    expect(rules['git push *']).toBeUndefined();
    expect(rules['docker ps']).toBe('allow');
  });

  it('puts every exception after the denial it carves out of', () => {
    const order = Object.keys(rules);
    const before = (earlier: string, later: string) => expect(order.indexOf(earlier), `${earlier} before ${later}`).toBeLessThan(order.indexOf(later));
    before('git *', 'git status *');
    before('curl *', 'curl *://localhost/*');
    before('c8ctl *--profile*', 'c8ctl *--profile local');
  });

  it('keeps requests to this machine, and the local profile', () => {
    expect(rules['curl *://127.0.0.1:*']).toBe('allow');
    expect(rules['c8ctl *--profile=local *']).toBe('allow');
  });

  it('is valid JSON for the inline configuration, one rule per glob', () => {
    expect(JSON.parse(configContent())).toEqual({ permission: { bash: rules } });
  });
});
