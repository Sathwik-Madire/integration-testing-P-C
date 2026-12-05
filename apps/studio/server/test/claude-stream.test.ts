import { describe, expect, it } from 'vitest';
import { parseStreamLine } from '../src/agents/claude/stream.js';
import { ev } from './helpers.js';

describe('parseStreamLine: the privacy boundary', () => {
  it('never lets model reasoning through, in any form', () => {
    const secret = 'SECRET-REASONING-do-not-show';
    const facts = [ev.thinking(secret), ev.thinkingTokens(), ev.hook(), ev.rateLimit(), ev.toolResult(secret)].flatMap(parseStreamLine);
    expect(facts).toEqual([]);
    expect(JSON.stringify(facts)).not.toContain(secret);
  });

  it('drops a thinking block that sits beside real text in the same message', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'thinking', thinking: 'SECRET' }, { type: 'text', text: 'Here is your plan.' }] },
    });
    expect(parseStreamLine(line)).toEqual([{ kind: 'text', text: 'Here is your plan.' }]);
  });

  it('keeps only the session id from the init event, not the machine details', () => {
    const facts = parseStreamLine(ev.init('abc-123'));
    expect(facts).toEqual([{ kind: 'init', sessionId: 'abc-123' }]);
    expect(JSON.stringify(facts)).not.toContain('secret');
  });

  it('reports the model id from the init event, and only that string', () => {
    const facts = parseStreamLine(ev.init('abc-123', 'claude-sonnet-5-5'));
    expect(facts).toEqual([{ kind: 'init', sessionId: 'abc-123' }, { kind: 'model', id: 'claude-sonnet-5-5' }]);
    expect(JSON.stringify(facts)).not.toContain('secret');
    expect(parseStreamLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: { x: 1 } }))).toEqual([{ kind: 'init', sessionId: 's' }]);
  });

  it('reports tool calls (for labelling) and text', () => {
    expect(parseStreamLine(ev.tool('Bash', { command: 'node x.js' }))).toEqual([{ kind: 'tool', name: 'Bash', input: { command: 'node x.js' } }]);
    expect(parseStreamLine(ev.text('Hello'))).toEqual([{ kind: 'text', text: 'Hello' }]);
  });

  it('ignores empty text, blank lines and malformed JSON', () => {
    expect(parseStreamLine(ev.text('   '))).toEqual([]);
    expect(parseStreamLine('')).toEqual([]);
    expect(parseStreamLine('{ not json')).toEqual([]);
  });

  it('reads the result, including blocked tools, without exposing its raw text to the UI layer by default', () => {
    const [fact] = parseStreamLine(ev.result({ denied: ['Write'], session: 's9' }));
    expect(fact).toMatchObject({ kind: 'result', isError: false, sessionId: 's9', deniedTools: ['Write'] });
  });

  it('records what was refused, for the server log', () => {
    const line = JSON.stringify({
      type: 'result', is_error: false, session_id: 's1', result: 'x',
      permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'bin/c8run.exe start' } }, { tool_name: 'Write', tool_input: { file_path: 'a.txt' } }],
    });
    expect(parseStreamLine(line)[0]).toMatchObject({ deniedDetails: ['Bash: bin/c8run.exe start', 'Write: a.txt'] });
  });

  it('keeps only how many helpers are still working from the list of background tasks', () => {
    // The shape Claude Code 2.1.327 prints (captured from a real run): a shell is not a helper.
    const line = (tasks: unknown) => JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks, session_id: 's' });
    const both = [
      { task_id: 'bforrvtkw', run_id: 'r1', task_type: 'local_bash', description: 'node SECRET.js' },
      { task_id: 'adc945820ce7f2def', run_id: 'r2', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'SECRET helper' },
      { task_id: 'w1', run_id: 'r3', task_type: 'local_workflow', description: 'SECRET workflow' },
    ];
    expect(parseStreamLine(line(both))).toEqual([{ kind: 'helpers', running: 2 }]);
    expect(parseStreamLine(line([]))).toEqual([{ kind: 'helpers', running: 0 }]);
    expect(parseStreamLine(line(undefined))).toEqual([]);
  });

  it('marks an error result', () => {
    expect(parseStreamLine(ev.result({ error: true }))[0]).toMatchObject({ kind: 'result', isError: true });
  });
});

describe('parseStreamLine: usage limits', () => {
  it('reports a rejected rate-limit event as a limit fact with the reset time, and nothing else from it', () => {
    const facts = parseStreamLine(ev.rateLimitRejected(1700000000));
    expect(facts).toEqual([{ kind: 'limit', resetsAt: 1700000000, creditsRequired: false }]);
  });
  it('reports a rejected event without a reset time', () => {
    expect(parseStreamLine(ev.rateLimitRejected())).toEqual([{ kind: 'limit', resetsAt: null, creditsRequired: false }]);
  });
  it('keeps dropping an allowed rate-limit event', () => {
    expect(parseStreamLine(ev.rateLimitAllowed())).toEqual([]);
  });
  it('carries the result text so a limit notice can be recognised', () => {
    const [fact] = parseStreamLine(ev.result({ error: true, text: "You've hit your session limit" }));
    expect(fact).toMatchObject({ kind: 'result', isError: true, text: "You've hit your session limit" });
  });
});

describe('parseStreamLine: the other documented limit signals', () => {
  const assistantError = (error: string) => JSON.stringify({ type: 'assistant', error, message: { content: [{ type: 'text', text: 'API Error: secret detail' }] } });
  it('reads credits_required on a rejected event, wherever the field sits', () => {
    const inner = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', errorCode: 'credits_required' } });
    const outer = JSON.stringify({ type: 'rate_limit_event', errorCode: 'credits_required', rate_limit_info: { status: 'rejected' } });
    expect(parseStreamLine(inner)).toEqual([{ kind: 'limit', resetsAt: null, creditsRequired: true }]);
    expect(parseStreamLine(outer)).toEqual([{ kind: 'limit', resetsAt: null, creditsRequired: true }]);
  });
  it('treats an assistant message with error rate_limit as a limit, and keeps its text', () => {
    expect(parseStreamLine(assistantError('rate_limit'))).toEqual([{ kind: 'text', text: 'API Error: secret detail' }, { kind: 'limit', resetsAt: null, creditsRequired: false }]);
  });
  it('treats overloaded (529) as busy, not as a limit', () => {
    const facts = parseStreamLine(assistantError('overloaded'));
    expect(facts.map((f) => f.kind)).toEqual(['text', 'busy']);
  });
  it('treats a result with api_error_status 429 as a limit and 529 as busy', () => {
    const result = (status: number) => JSON.stringify({ type: 'result', is_error: true, api_error_status: status, result: 'x' });
    expect(parseStreamLine(result(429)).map((f) => f.kind)).toEqual(['limit', 'result']);
    expect(parseStreamLine(result(529)).map((f) => f.kind)).toEqual(['busy', 'result']);
    expect(parseStreamLine(result(500)).map((f) => f.kind)).toEqual(['result']);
  });
});


describe('the claude adapter recognises a conversation that cannot be reopened', async () => {
  const { claudeAdapter } = await import('../src/agents/claude/index.js');
  it.each([
    'Error: --resume requires a valid session ID or session title when used with --print. "x" is not a UUID and does not match any session title.',
    'No conversation found with session ID: abc',
  ])('%s', (text) => expect(claudeAdapter.resumeFailed?.(text)).toBe(true));
  it('does not take any other error for it', () => expect(claudeAdapter.resumeFailed?.('Error: rate limit')).toBe(false));
});
