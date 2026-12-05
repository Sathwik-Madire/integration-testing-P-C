import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokensOf, usageFromLine } from '../src/agents/usage.js';
import { buildCost, type UsageAdapter } from '../src/cost.js';
import { readRecordedUsage, readRuns, recordRun, recordUsage } from '../src/usage-record.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-')); dirs.push(d); return d; };

describe('usage numbers an agent prints, in the common conventions', () => {
  it('Anthropic style: the input does not include the cache', () => {
    expect(tokensOf({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 })).toEqual({ input: 10, output: 5, cacheRead: 100, cacheWrite: 20 });
  });
  it('OpenAI and Codex style: the cached part is inside the input', () => {
    expect(tokensOf({ input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 })).toEqual({ input: 600, output: 50, cacheRead: 400, cacheWrite: 0 });
    expect(tokensOf({ input_tokens: 1000, input_tokens_details: { cached_tokens: 250 }, output_tokens: 50 })).toEqual({ input: 750, output: 50, cacheRead: 250, cacheWrite: 0 });
    expect(tokensOf({ prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } })).toEqual({ input: 60, output: 7, cacheRead: 40, cacheWrite: 0 });
  });
  it('Gemini style: thinking counts as output', () => {
    expect(tokensOf({ promptTokenCount: 300, candidatesTokenCount: 20, thoughtsTokenCount: 5, cachedContentTokenCount: 100 })).toEqual({ input: 200, output: 25, cacheRead: 100, cacheWrite: 0 });
  });
  it('gives nothing for an object with no token count', () => {
    expect(tokensOf({ foo: 1 })).toBeNull();
    expect(tokensOf({ input_tokens: 0, output_tokens: 0 })).toBeNull();
  });
});

describe('reading the closing event of any agent', () => {
  it('reads usage from a closing event wherever it sits, with the model when the event names one', () => {
    const codex = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 45205, cached_input_tokens: 22400, output_tokens: 97 } });
    expect(usageFromLine(codex)).toEqual({ tokens: { input: 22805, output: 97, cacheRead: 22400, cacheWrite: 0 } });
    const nested = JSON.stringify({ type: 'result', model: 'm-1', result: { usage: { promptTokenCount: 10, candidatesTokenCount: 2 } } });
    expect(usageFromLine(nested)).toEqual({ tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }, model: 'm-1' });
    expect(usageFromLine(JSON.stringify({ event: 'done', usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } }))?.tokens.input).toBe(5);
  });
  it('ignores events that are not the end of a run, so nothing is counted twice, and anything that is not JSON', () => {
    expect(usageFromLine(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 5, output_tokens: 1 } }, usage: { input_tokens: 5, output_tokens: 1 } }))).toBeNull();
    expect(usageFromLine('plain text with tokens and usage in it')).toBeNull();
    expect(usageFromLine('{ not json usage')).toBeNull();
    expect(usageFromLine(JSON.stringify({ type: 'result', is_error: false }))).toBeNull();
  });
});

describe('the cost of an agent that has no exact records of its own', () => {
  const none: UsageAdapter = { id: 'x', name: 'Some CLI', read: () => ({ unavailable: 'no records' }) };
  const prices = { sourceUrl: 'u', readAt: '', rows: [] };

  it('uses what the agent printed, even when it never reported a session id', async () => {
    const dir = tmp();
    recordUsage(dir, { agent: 'x', sessionId: null, model: 'some-model', tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } });
    recordUsage(dir, { agent: 'x', sessionId: null, model: 'some-model', tokens: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 } });
    const report = await buildCost({ cwd: '/r', sessions: [], recorded: readRecordedUsage(dir), prices, adapters: [none] });
    expect(report.available).toBe(true);
    expect(report.agents).toEqual(['Some CLI']);
    expect(report.tokens).toEqual({ input: 150, output: 15, cacheRead: 0, cacheWrite: 0 });
    expect(report.byModel.map((m) => m.model)).toEqual(['some-model']);
    expect(report.usd).toBeNull();
  });

  it('says plainly that none are shown when the agent printed nothing and keeps no records', async () => {
    const report = await buildCost({ cwd: '/r', sessions: [{ id: 's', agent: 'x' }], recorded: [], prices, adapters: [none] });
    expect(report.available).toBe(false);
    expect(report.reason).toContain('no records');
    expect(report.reason).toContain('rather than a guess');
  });

  it('prefers the exact records of an agent that has them over what it printed', async () => {
    const exact: UsageAdapter = { id: 'x', name: 'Some CLI', read: () => ({ found: 1, records: [{ model: 'm', at: 1, tokens: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0 }, write5m: 0, write1h: 0 }] }) };
    const report = await buildCost({ cwd: '/r', sessions: [{ id: 's', agent: 'x' }], recorded: [{ agent: 'x', sessionId: 's', model: 'm', at: 1, tokens: { input: 999, output: 9, cacheRead: 0, cacheWrite: 0 } }], prices, adapters: [exact] });
    expect(report.tokens.input).toBe(7);
  });
});

describe('the record of printed usage', () => {
  it('keeps one line per closing event, skips damaged lines, and is empty for a project that has none', () => {
    const dir = tmp();
    expect(readRecordedUsage(dir)).toEqual([]);
    recordUsage(dir, { agent: 'a', sessionId: 's', model: null, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
    fs.appendFileSync(path.join(dir, '.studio-usage.jsonl'), 'not json\n');
    const rows = readRecordedUsage(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agent: 'a', sessionId: 's', tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
  });
});

describe('cost by model and effort', () => {
  const tk = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0 });
  const table = { sourceUrl: 'u', readAt: '', rows: [{ name: 'Model A', idPrefix: 'model-a', input: 2, output: 8 }, { name: 'Model B', idPrefix: 'model-b', input: 1, output: 4 }] };
  const adapter = (records: { model: string; at: number; n: number; effort?: string }[]): UsageAdapter => ({
    id: 'x', name: 'Some CLI',
    read: () => ({ found: 1, records: records.map((r) => ({ model: r.model, at: r.at, tokens: tk(r.n), write5m: 0, write1h: 0, ...(r.effort ? { effort: r.effort } : {}) })) }),
  });

  it('prices each model at its own price and keeps a row for each effort it ran at', async () => {
    const report = await buildCost({
      cwd: '/r', sessions: [{ id: 's', agent: 'x' }], prices: table,
      adapters: [adapter([{ model: 'model-a', at: 1000, n: 1_000_000, effort: 'low' }, { model: 'model-a', at: 2000, n: 1_000_000, effort: 'high' }, { model: 'model-b', at: 3000, n: 1_000_000, effort: 'high' }])],
    });
    expect(report.byModel.map((m) => [m.model, m.effort, m.usd])).toEqual([['Model A', 'low', 2], ['Model A', 'high', 2], ['Model B', 'high', 1]]);
    expect(report.usd).toBe(5);
  });

  it('takes the effort of a call from the settings its run started with when the agent does not record it', async () => {
    const runs = [{ at: 500, agent: 'x', model: 'model-a', effort: 'low' }, { at: 1500, agent: 'x', model: 'model-a', effort: 'high' }];
    const report = await buildCost({ cwd: '/r', sessions: [{ id: 's', agent: 'x' }], prices: table, runs, adapters: [adapter([{ model: 'model-a', at: 1000, n: 10 }, { model: 'model-a', at: 2000, n: 20 }, { model: 'model-a', at: 100, n: 5 }])] });
    expect(report.byModel.map((m) => [m.effort, m.tokens.input]).sort()).toEqual([[undefined, 5], ['high', 20], ['low', 10]].sort());
  });

  it('prefers the effort the agent itself recorded over the run settings', async () => {
    const runs = [{ at: 0, agent: 'x', model: 'model-a', effort: 'low' }];
    const report = await buildCost({ cwd: '/r', sessions: [{ id: 's', agent: 'x' }], prices: table, runs, adapters: [adapter([{ model: 'model-a', at: 10, n: 1, effort: 'max' }])] });
    expect(report.byModel[0].effort).toBe('max');
  });

  it('reads the effort Codex wrote for each turn, from its own session file', async () => {
    const { readCodexSession } = await import('../src/cost.js');
    const dir = tmp();
    const file = path.join(dir, 'rollout.jsonl');
    const call = (at: string, input: number, sum: number) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: sum } } } });
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-x', effort: 'low' } }), call('2026-11-13T10:00:01Z', 100, 100),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-x', effort: 'high' } }), call('2026-11-13T10:05:01Z', 300, 300),
    ].join('\n'));
    expect(readCodexSession(file).map((r) => [r.effort, r.tokens.input])).toEqual([['low', 100], ['high', 200]]);
  });

  it('keeps the settings of each run, and nothing for a project that has none', () => {
    const dir = tmp();
    expect(readRuns(dir)).toEqual([]);
    recordRun(dir, { agent: 'codex', model: 'gpt-x', effort: 'high' });
    recordRun(dir, { agent: 'claude', model: null, effort: null });
    const runs = readRuns(dir);
    expect(runs.map((r) => [r.agent, r.model, r.effort])).toEqual([['codex', 'gpt-x', 'high'], ['claude', null, null]]);
  });
});
