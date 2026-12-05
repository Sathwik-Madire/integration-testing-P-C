import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeAdapter } from '../src/agents/claude/index.js';
import { codexAdapter } from '../src/agents/codex/index.js';
import { parseStreamLine } from '../src/agents/claude/stream.js';
import { allowedToolsFor } from '../src/commands.js';
import { buildEngineIds, engineIds } from '../src/engines.js';
import { SubagentTracker, stepLabel } from '../src/steps.js';
import { REPO_ROOT } from './helpers.js';

/** Reads a project subagent file: `name`, `description`, `model`, `effort` and `tools` from its frontmatter. */
function readAgentFile(name: string) {
  const text = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'agents', `${name}.md`), 'utf-8');
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!front) throw new Error(`${name}.md has no frontmatter`);
  const fields: Record<string, string> = {};
  for (const line of front[1].split(/\r?\n/)) {
    const match = /^([a-zA-Z]+):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2].trim();
  }
  return { fields, tools: (fields.tools ?? '').split(',').map((t) => t.trim()).filter(Boolean), body: front[2] };
}

describe('the brickwright and plumbline subagent files', () => {
  it('brickwright: Sonnet 5.5 at medium effort, may write files and run commands', () => {
    const { fields, tools } = readAgentFile('brickwright');
    expect(fields.name).toBe('brickwright');
    expect(fields.description.length).toBeGreaterThan(40);
    expect(fields.description).toMatch(/delegate|use (this|when|proactively)/i);
    expect(fields.model).toBe('claude-sonnet-5-5');
    expect(fields.effort).toBe('medium');
    expect(tools).toEqual(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']);
  });

  it('plumbline: Haiku 5.5, may read and run commands but not edit', () => {
    const { fields, tools } = readAgentFile('plumbline');
    expect(fields.name).toBe('plumbline');
    expect(fields.description).toMatch(/delegate|use (this|when|proactively)/i);
    expect(fields.model).toBe('claude-haiku-5-5');
    expect(tools).toEqual(['Read', 'Glob', 'Grep', 'Bash']);
  });

  it('neither can start further subagents, and both briefs forbid stage approval', () => {
    for (const name of ['brickwright', 'plumbline']) {
      const { tools, body } = readAgentFile(name);
      expect(tools).not.toContain('Agent');
      expect(tools).not.toContain('Task');
      expect(body).toMatch(/never approve/i);
      expect(body).toMatch(/generation-state\.json/);
    }
  });
});

describe('the Agent tool is allowed for every build engine and for the router', () => {
  for (const choice of [...buildEngineIds, 'auto'] as const) {
    it(`${choice}`, () => expect(allowedToolsFor(REPO_ROOT, choice)).toContain('Agent'));
  }

  it('is not given to the migration pipeline, which does not delegate its stages', () => {
    expect(engineIds).toContain('migration');
    expect(allowedToolsFor(REPO_ROOT, 'migration')).not.toContain('Agent');
  });
});

describe('subagents cannot start subagents (Claude only)', () => {
  const ctx = { prompt: 'p', sessionId: null, extraDirs: [], style: 's', allowedTools: ['Read'] };
  it('sets the depth limit in the Claude run environment', () => {
    expect(claudeAdapter.launchEnv?.(ctx)).toMatchObject({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1' });
  });
  it('lets a background helper finish: Claude Code would otherwise stop it ten minutes after the answer', () => {
    expect(claudeAdapter.launchEnv?.(ctx)).toEqual({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0' });
  });
  it('sets nothing for the other agents', () => {
    expect(codexAdapter.launchEnv).toBeUndefined();
  });
});

const line = (parent: string | null, content: unknown[]) =>
  JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { content } });

function labels(lines: string[], stage: string | null = null): (string | null)[] {
  const tracker = new SubagentTracker();
  return lines.flatMap(parseStreamLine).flatMap((fact) =>
    fact.kind === 'tool' ? [stepLabel(fact.name, fact.input, stage, tracker.observe(fact))] : []);
}

describe('subagent activity in the stream', () => {
  const spawn = line(null, [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { subagent_type: 'brickwright', description: 'x', prompt: 'SECRET-PROMPT' } }]);
  const write = line('toolu_1', [{ type: 'tool_use', id: 'toolu_2', name: 'Write', input: { file_path: 'projects/x/backend/A.java' } }]);

  it('never lets subagent text or reasoning through', () => {
    const facts = parseStreamLine(line('toolu_1', [{ type: 'text', text: 'SUBAGENT-TEXT' }, { type: 'thinking', thinking: 'SUBAGENT-THOUGHT' }]));
    expect(facts).toEqual([]);
  });

  it('keeps main-agent text', () => {
    expect(parseStreamLine(line(null, [{ type: 'text', text: 'hello' }]))).toEqual([{ kind: 'text', text: 'hello' }]);
  });

  it('labels the delegation and the builder\'s own calls', () => {
    expect(labels([spawn, write], 'Backend implementation')).toEqual(['Brickwright is writing the code', 'Brickwright is writing the code']);
  });

  it('labels Plumbline as running the tests, and skips its reads', () => {
    expect(labels([
      line(null, [{ type: 'tool_use', id: 't1', name: 'Agent', input: { subagent_type: 'plumbline' } }]),
      line('t1', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'mvn -q test' } }]),
      line('t1', [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: 'a' } }]),
    ])).toEqual(['Plumbline is running the tests', 'Plumbline is running the tests', null]);
  });

  it('keeps the generic label for an unknown subagent and never echoes its prompt', () => {
    const result = labels([line(null, [{ type: 'tool_use', id: 'u1', name: 'Agent', input: { subagent_type: 'reviewer', prompt: 'SECRET-PROMPT' } }])]);
    expect(result).toEqual(['Getting a second opinion']);
  });

  it('does not attribute main-agent calls to a subagent', () => {
    expect(labels([spawn, write, line(null, [{ type: 'tool_use', id: 'm1', name: 'Write', input: { file_path: 'projects/x/backend/A.java' } }])]).at(-1)).toBe('Writing the application code');
  });
});

describe('helper cards: only names and ids leave the stream', () => {
  const user = (parent: string | null, content: unknown[]) => JSON.stringify({ type: 'user', parent_tool_use_id: parent, message: { content } });
  const spawn = line(null, [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { subagent_type: 'brickwright', description: 'SECRET-DESC', prompt: 'SECRET-PROMPT' } }]);

  it('knows the helper that starts and the one that finishes, by name and role only', () => {
    const tracker = new SubagentTracker();
    const [fact] = parseStreamLine(spawn);
    if (fact.kind !== 'tool') throw new Error('expected a tool fact');
    expect(tracker.started(fact)).toEqual({ id: 'brickwright', name: 'Brickwright', role: 'Writes the code', label: 'Brickwright is writing the code' });
    tracker.observe(fact);
    expect(tracker.finished('toolu_1')?.name).toBe('Brickwright');
    expect(tracker.finished('unknown')).toBeNull();
  });

  it('never names an unknown helper', () => {
    const tracker = new SubagentTracker();
    const [fact] = parseStreamLine(line(null, [{ type: 'tool_use', id: 'u1', name: 'Agent', input: { subagent_type: 'reviewer' } }]));
    if (fact.kind !== 'tool') throw new Error('expected a tool fact');
    expect(tracker.started(fact)).toBeNull();
  });

  it('keeps only the id of a finished call, never what it returned', () => {
    const facts = parseStreamLine(user(null, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'SECRET-OUTPUT C:\\secret\\path npm run x' }]));
    expect(facts).toEqual([{ kind: 'toolDone', id: 'toolu_1' }]);
    expect(JSON.stringify(facts)).not.toMatch(/SECRET|secret|npm/);
  });

  it("drops a helper's own tool results and plain user text", () => {
    expect(parseStreamLine(user('toolu_1', [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'SECRET' }]))).toEqual([]);
    expect(parseStreamLine(user(null, [{ type: 'text', text: 'SECRET' }]))).toEqual([]);
  });

  it('nothing a helper says, runs or touches reaches the facts except the call names', () => {
    const lines = [
      spawn,
      line('toolu_1', [{ type: 'text', text: 'SUBAGENT-TEXT' }, { type: 'thinking', thinking: 'SUBAGENT-THOUGHT' }]),
      user('toolu_1', [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'SECRET-OUTPUT' }]),
    ];
    const facts = lines.flatMap(parseStreamLine);
    expect(facts.filter((f) => f.kind !== 'tool')).toEqual([]);
  });
});
