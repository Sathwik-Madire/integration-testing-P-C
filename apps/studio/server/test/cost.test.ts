import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCost, claudeAdapter, loadCustomPrices, opencodeAdapter, priceOf, readTranscript, transcriptFolders, type PriceTable, type UsageRecord } from '../src/cost.js';

const scratch: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-'));
  scratch.push(dir);
  return dir;
};
afterEach(() => {
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});

const TABLE: PriceTable = {
  sourceUrl: 'https://example.test/prices', readAt: '2026-11-11', longPromptTokens: 100000,
  rows: [
    { name: 'Test Sonnet', idPrefix: 'claude-sonnet-5-5', input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 },
    { name: 'Test Haiku', idPrefix: 'claude-haiku-5-5', input: 0.1, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01, output: 0.5, longPrompt: { input: 0.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05, output: 2.5 } },
  ],
};
const record = (over: Partial<UsageRecord> = {}): UsageRecord => ({ model: 'claude-sonnet-5-5', at: 1000, tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 }, write5m: 0, write1h: 1_000_000, ...over });

describe('price of one record', () => {
  it('prices all four kinds of token from the table, cache writes by their lifetime', () => {
    const p = priceOf({ custom: null, table: TABLE }, record());
    expect(p).toEqual({ usd: 2 + 10 + 0.1 + 4, source: 'table', name: 'Test Sonnet' });
  });

  it("takes the agent's own cost first, and a reported zero stays zero (a free model)", () => {
    expect(priceOf({ custom: null, table: TABLE }, record({ reportedUsd: 0 }))).toMatchObject({ usd: 0, source: 'agent' });
    expect(priceOf({ custom: null, table: TABLE }, record({ reportedUsd: 1.25 }))).toMatchObject({ usd: 1.25, source: 'agent' });
  });

  it("then the person's own price file, which beats the committed table", () => {
    const custom: PriceTable = { sourceUrl: 'mine', readAt: '', rows: [{ name: 'Mine', idPrefix: 'claude-sonnet', input: 1, output: 1 }] };
    const p = priceOf({ custom, table: TABLE }, record({ write1h: 0, tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }));
    expect(p).toEqual({ usd: 2, source: 'custom', name: 'Mine' });
  });

  it('prices cache tokens as plain input when a price row has no cache rates', () => {
    const custom: PriceTable = { sourceUrl: 'mine', readAt: '', rows: [{ name: 'Mine', idPrefix: 'x-model', input: 3, output: 6 }] };
    const p = priceOf({ custom, table: TABLE }, record({ model: 'x-model', write1h: 0, write5m: 1_000_000, tokens: { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 } }));
    expect(p.usd).toBe(6);
  });

  it('uses the long-prompt rates above the threshold, per record', () => {
    const small = priceOf({ custom: null, table: TABLE }, record({ model: 'claude-haiku-5-5', write1h: 0, tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } }));
    const large = priceOf({ custom: null, table: TABLE }, record({ model: 'claude-haiku-5-5', write1h: 0, tokens: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 } }));
    expect(small.usd).toBeCloseTo(0.0001, 8);
    expect(large.usd).toBeCloseTo(0.1, 8);
  });

  it('never makes up a price: an unknown model has none', () => {
    expect(priceOf({ custom: null, table: TABLE }, record({ model: 'mystery-9' }))).toEqual({ usd: null, source: null, name: 'mystery-9' });
  });

  it('matches the longest model prefix', () => {
    const table: PriceTable = { ...TABLE, rows: [{ name: 'Five', idPrefix: 'm-5', input: 1, output: 1 }, { name: 'Five point five', idPrefix: 'm-5-5', input: 9, output: 9 }] };
    expect(priceOf({ custom: null, table }, record({ model: 'm-5-5-x' })).name).toBe('Five point five');
  });
});

describe("the person's price file", () => {
  it('keeps valid rows and ignores the rest, and a missing or damaged file means none', () => {
    const dir = tmp();
    expect(loadCustomPrices(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'prices.json'), '{ nope');
    expect(loadCustomPrices(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'prices.json'), JSON.stringify({ rows: [{ idPrefix: 'gpt-x', input: 1.5, output: 6 }, { idPrefix: 'bad', input: -1, output: 1 }, { input: 1, output: 1 }, 'x'] }));
    expect(loadCustomPrices(dir)?.rows).toEqual([{ idPrefix: 'gpt-x', input: 1.5, output: 6, name: 'gpt-x' }]);
  });
});

describe('Claude Code transcripts', () => {
  const line = (id: string, out: number, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'assistant', timestamp: '2026-11-11T08:00:00.000Z',
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 2, output_tokens: out, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, ...extra } },
  });

  it('keeps one record per message, the last copy, and splits cache writes by lifetime', () => {
    const dir = tmp();
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, [line('m1', 5), line('m1', 40, { cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 40 } }), line('m2', 7), '{ not json', JSON.stringify({ type: 'user', message: { content: 'secret words' } })].join('\n'));
    const records = readTranscript(file);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ tokens: { output: 40, cacheWrite: 50 }, write5m: 10, write1h: 40 });
    expect(JSON.stringify(records)).not.toContain('secret words');
  });

  it("finds a session's file under the folder named after the working directory, in either drive-letter case", () => {
    const home = tmp();
    const cwd = path.join(home, 'work', 'repo');
    const [primary] = transcriptFolders(home, cwd);
    fs.mkdirSync(primary, { recursive: true });
    fs.writeFileSync(path.join(primary, 'abc.jsonl'), line('m1', 9));
    const got = claudeAdapter.read(['abc', 'missing'], { home, cwd, env: {} });
    expect('records' in got && got.found === 1 && got.records.length === 1).toBe(true);
    expect('unavailable' in claudeAdapter.read(['nope'], { home, cwd, env: {} })).toBe(true);
  });

  it('still finds the session when Studio now runs from another folder than the one the agent ran in', () => {
    const home = tmp();
    const other = path.join(transcriptFolders(home, path.join(home, 'old', 'checkout'))[0]);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'abc.jsonl'), line('m1', 9));
    const got = claudeAdapter.read(['abc'], { home, cwd: path.join(home, 'new', 'checkout'), env: {} });
    expect('records' in got && got.found === 1 && got.records.length === 1).toBe(true);
  });
});

describe('OpenCode database', () => {
  function database(rows: { id: string; model: string; cost: number | null; i: number; o: number; r: number; cr: number; cw: number }[]): { home: string } {
    const home = tmp();
    const dir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'opencode.db'));
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER)');
    const insert = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const x of rows) insert.run(x.id, x.model, x.cost, x.i, x.o, x.r, x.cr, x.cw, 5);
    db.close();
    return { home };
  }

  it("reads a session's totals and the agent's own cost, with reasoning counted as output", async () => {
    const { home } = database([{ id: 'ses_1', model: JSON.stringify({ id: 'free-model', providerID: 'opencode' }), cost: 0, i: 9433, o: 1601, r: 2222, cr: 6528, cw: 0 }]);
    const got = await opencodeAdapter.read(['ses_1', 'ses_other'], { home, cwd: '', env: {} });
    expect('records' in got).toBe(true);
    if ('records' in got) {
      expect(got.found).toBe(1);
      expect(got.records[0]).toMatchObject({ model: 'free-model', reportedUsd: 0, tokens: { input: 9433, output: 3823, cacheRead: 6528, cacheWrite: 0 } });
    }
  });

  it('says so when the database or the session is missing', async () => {
    expect('unavailable' in (await opencodeAdapter.read(['x'], { home: tmp(), cwd: '', env: {} }))).toBe(true);
    const { home } = database([]);
    expect('unavailable' in (await opencodeAdapter.read(['x'], { home, cwd: '', env: {} }))).toBe(true);
  });
});

describe('the cost of a project', () => {
  const claudeLine = JSON.stringify({ type: 'assistant', timestamp: '2026-11-11T08:00:00.000Z', message: { id: 'a', model: 'claude-sonnet-5-5', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });

  it('adds up several agents on one project, each priced its own way', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'c1.jsonl'), claudeLine);
    const oc = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(oc, { recursive: true });
    const db = new DatabaseSync(path.join(oc, 'opencode.db'));
    db.exec('CREATE TABLE session_v2 (id TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER)');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('o1', JSON.stringify({ id: 'some-model' }), 0.5, 10, 20, 0, 0, 0, 5);
    db.close();
    const report = await buildCost({ home, cwd, env: {}, sessions: [{ id: 'c1', agent: 'claude' }, { id: 'o1', agent: 'opencode' }], prices: TABLE });
    expect(report.available).toBe(true);
    expect(report.agents).toEqual(['Claude Code', 'OpenCode']);
    expect(report.usd).toBeCloseTo(2.5, 6);
    expect(report.byModel.map((m) => [m.model, m.priceSource])).toEqual([['Test Sonnet', 'table'], ['some-model', 'agent']]);
  });

  it('counts tokens but shows no dollars for a model nobody can price, and says which', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'c1.jsonl'), claudeLine.replace('claude-sonnet-5-5', 'brand-new-model'));
    const report = await buildCost({ home, cwd, env: {}, sessions: [{ id: 'c1', agent: 'claude' }], prices: TABLE });
    expect(report.usd).toBeNull();
    expect(report.tokens.input).toBe(1_000_000);
    expect(report.unpricedModels).toEqual(['brand-new-model']);
    expect(report.byModel[0]).toMatchObject({ usd: null, priceSource: null });
  });

  it('counts only the sessions Studio recorded for the project: another Claude session in the same folder and time window is never added', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'studio-run.jsonl'), claudeLine);
    // somebody else's session, in the very same folder, with a timestamp inside the project's window
    fs.writeFileSync(path.join(folder, 'someone-elses.jsonl'), claudeLine.replace('"id":"a"', '"id":"z"').replace('1000000', '5000000'));
    const report = await buildCost({ home, cwd, env: {}, sessions: [{ id: 'studio-run', agent: 'claude' }], prices: TABLE,
      stageWindows: [{ id: 'all', label: 'Everything', from: 0, to: Date.now() + 1e9 }] });
    expect(report.sessions).toBe(1);
    expect(report.tokens.input).toBe(1_000_000);
    expect(report.usd).toBeCloseTo(2, 6);
  });

  it('shows nothing for an agent when Studio recorded no session and no printed usage, even if a transcript sits in the folder', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'stray.jsonl'), claudeLine);
    const report = await buildCost({ home, cwd, env: {}, sessions: [{ id: 'recorded-but-unknown', agent: 'claude' }], prices: TABLE });
    expect(report.available).toBe(false);
    expect(report.tokens.input).toBe(0);
  });

  it('counts a run Studio itself recorded (the numbers the agent printed) next to the other agent, and keeps a mixed total marked as partial', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const report = await buildCost({ home, cwd, env: {}, sessions: [], prices: TABLE,
      recorded: [
        { agent: 'claude', sessionId: 'studio-claude', model: 'claude-sonnet-5-5', at: 10, tokens: { input: 6, output: 1985, cacheRead: 0, cacheWrite: 0 } },
        { agent: 'codex', sessionId: 'studio-codex', model: null, at: 20, tokens: { input: 75074, output: 2531, cacheRead: 0, cacheWrite: 0 } },
      ] });
    expect(report.available).toBe(true);
    expect(report.agents).toEqual(['Claude Code', 'Codex CLI']);
    expect(report.byModel.map((m) => [m.agent, m.model, m.usd === null ? 'unknown price' : 'priced'])).toEqual([['Claude Code', 'Test Sonnet', 'priced'], ['Codex CLI', 'unknown', 'unknown price']]);
    expect(report.unpricedModels).toEqual(['unknown']);
    expect(report.usd).not.toBeNull(); // a partial total: the screen marks it with "+" and names what is not priced
  });

  it('applies the price file to a model the table does not know', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'c1.jsonl'), claudeLine.replace('claude-sonnet-5-5', 'brand-new-model'));
    const custom: PriceTable = { sourceUrl: 'mine', readAt: '', rows: [{ name: 'Brand new', idPrefix: 'brand-new', input: 3, output: 6 }] };
    const report = await buildCost({ home, cwd, env: {}, sessions: [{ id: 'c1', agent: 'claude' }], prices: TABLE, custom });
    expect(report.usd).toBe(3);
    expect(report.customPrices).toBe(true);
    expect(report.byModel[0].priceSource).toBe('custom');
  });

  it('is unavailable, with the reason, for an agent that keeps no readable records or has not run', async () => {
    const none = await buildCost({ home: tmp(), cwd: '/x', env: {}, sessions: [], prices: TABLE });
    expect(none).toMatchObject({ available: false, usd: null });
    const cursor = await buildCost({ home: tmp(), cwd: '/x', env: {}, sessions: [{ id: 's', agent: 'cursor' }], prices: TABLE });
    expect(cursor.available).toBe(false);
    expect(cursor.reason).toContain('Cursor does not keep usage records Studio can read yet');
    const unknown = await buildCost({ home: tmp(), cwd: '/x', env: {}, sessions: [{ id: 's', agent: 'made-up' }], prices: TABLE });
    expect(unknown.reason).toContain('made-up');
  });

  it('keeps counting what an available agent has used when another one cannot be read', async () => {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'c1.jsonl'), claudeLine);
    const report = await buildCost({ home, cwd, env: {}, sessions: [{ id: 'c1', agent: 'claude' }, { id: 'x', agent: 'cursor' }], prices: TABLE });
    expect(report.available).toBe(true);
    expect(report.agents).toEqual(['Claude Code']);
  });
});

describe('Codex usage records', () => {
  const event = (at: string, total: { input: number; cached: number; output: number; sum: number }) => JSON.stringify({
    timestamp: at, type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total.input, cached_input_tokens: total.cached, cache_write_input_tokens: 0, output_tokens: total.output, reasoning_output_tokens: 3, total_tokens: total.sum } } },
  });

  function session(lines: string[]) {
    const home = tmp();
    const dir = path.join(home, '.codex', 'sessions', '2026', '11', '13');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rollout-2026-11-13T10-00-00-abc-123.jsonl');
    fs.writeFileSync(file, lines.join('\n'));
    return { home, file };
  }

  it('turns the running totals into one record per call, taking cached tokens out of the input and keeping reasoning inside the output', async () => {
    const { readCodexSession } = await import('../src/cost.js');
    const { file } = session([
      JSON.stringify({ type: 'turn_context', payload: { model: 'some-model' } }),
      event('2026-11-13T10:00:01Z', { input: 1000, cached: 400, output: 50, sum: 1050 }),
      event('2026-11-13T10:00:01Z', { input: 1000, cached: 400, output: 50, sum: 1050 }), // written again at the end of the turn: not counted twice
      event('2026-11-13T10:00:05Z', { input: 3000, cached: 1400, output: 120, sum: 3120 }),
      '{ not json',
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'secret words' } }),
    ]);
    const records = readCodexSession(file);
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.model)).toEqual(['some-model', 'some-model']);
    expect(records[0].tokens).toEqual({ input: 600, output: 50, cacheRead: 400, cacheWrite: 0 });
    expect(records[1].tokens).toEqual({ input: 1000, output: 70, cacheRead: 1000, cacheWrite: 0 });
    // The sum is the session's own total.
    expect(records.reduce((n, r) => n + r.tokens.input + r.tokens.cacheRead, 0)).toBe(3000);
    expect(JSON.stringify(records)).not.toContain('secret words');
  });

  it('finds a session by the id at the end of its file name, wherever the date folders put it', async () => {
    const { findCodexSession } = await import('../src/cost.js');
    const { home, file } = session([event('2026-11-13T10:00:01Z', { input: 10, cached: 0, output: 1, sum: 11 })]);
    expect(findCodexSession(home, {}, 'abc-123')).toBe(file);
    expect(findCodexSession(home, {}, 'other')).toBeUndefined();
  });

  it('shows the tokens and no dollar figure for a model that has no price, instead of a guess', async () => {
    const { codexAdapter } = await import('../src/cost.js');
    const { home } = session([JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-x' } }), event('2026-11-13T10:00:01Z', { input: 1000, cached: 0, output: 100, sum: 1100 })]);
    const report = await buildCost({ home, env: {}, cwd: '/repo', sessions: [{ id: 'abc-123', agent: 'codex' }], prices: TABLE, adapters: [codexAdapter] });
    expect(report.available).toBe(true);
    expect(report.agents).toEqual(['Codex CLI']);
    expect(report.tokens).toEqual({ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 });
    expect(report.usd).toBeNull();
    expect(report.unpricedModels).toEqual(['gpt-x']);
    // With a price of the person's own (prices.json), it is priced like any other model.
    const priced = await buildCost({ home, env: {}, cwd: '/repo', sessions: [{ id: 'abc-123', agent: 'codex' }], prices: TABLE, custom: { sourceUrl: 'mine', readAt: '', rows: [{ name: 'GPT X', idPrefix: 'gpt-x', input: 2, output: 10 }] }, adapters: [codexAdapter] });
    expect(priced.usd).toBeCloseTo((1000 * 2 + 100 * 10) / 1_000_000, 8);
  });

  it('is the adapter the registry uses for Codex sessions', async () => {
    const { ADAPTERS } = await import('../src/cost.js');
    expect(ADAPTERS.find((a) => a.id === 'codex')?.name).toBe('Codex CLI');
  });
});

describe('the work of helpers, and how much each call carried', () => {
  const call = (id: string, over: { at?: string; input?: number; read?: number; write?: number; out?: number } = {}) => JSON.stringify({
    type: 'assistant', timestamp: over.at ?? '2026-11-11T08:00:00.000Z',
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: over.input ?? 0, output_tokens: over.out ?? 10, cache_read_input_tokens: over.read ?? 0, cache_creation_input_tokens: over.write ?? 0 } },
  });
  function claude(main: string[], helpers: Record<string, string[]> = {}) {
    const home = tmp();
    const cwd = path.join(home, 'repo');
    const [folder] = transcriptFolders(home, cwd);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 's1.jsonl'), main.join('\n'));
    for (const [name, lines] of Object.entries(helpers)) {
      const file = path.join(folder, 's1', 'subagents', `${name}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, lines.join('\n'));
    }
    return { home, cwd };
  }
  const report = (at: { home: string; cwd: string }) => buildCost({ ...at, env: {}, sessions: [{ id: 's1', agent: 'claude' }], prices: TABLE });

  it("counts a Claude Code helper's calls once, also when a forked helper repeats the main conversation's records", async () => {
    const at = claude(
      [call('m1', { out: 100 }), call('m2', { out: 200 })],
      { 'agent-a': [call('m1', { out: 100 }), call('h1', { out: 40 })], 'workflows/agent-b': [call('h2', { out: 2 }), call('h1', { out: 40 })] },
    );
    const got = await report(at);
    expect(got.tokens.output).toBe(342);
    expect(got.helpers?.tokens.output).toBe(42);
    expect(got.helpers?.usd).toBeCloseTo((42 * 10) / 1_000_000, 10);
    expect(got.sessions).toBe(1);
  });

  it('says nothing about helpers when there were none', async () => {
    expect((await report(claude([call('m1')]))).helpers).toBeUndefined();
  });

  it('gives each stage the average and largest conversation of the main agent, and counts rebuilt caches', async () => {
    const at = claude(
      [
        call('m1', { write: 40_000 }),
        call('m2', { read: 40_000, write: 20_000 }),
        // The cache was lost: the whole conversation is written again.
        call('m3', { read: 0, write: 80_000 }),
        // The conversation was made shorter (compaction): not a rebuild.
        call('m4', { read: 0, write: 20_000 }),
      ],
      { 'agent-a': [call('h1', { write: 500_000 })] },
    );
    const got = await report(at);
    expect(got.byStage).toHaveLength(1);
    expect(got.byStage[0].conversation).toEqual({ average: (40_000 + 60_000 + 80_000 + 20_000) / 4, largest: 80_000, rebuilds: 1 });
  });

  it("counts a Codex helper's session with its parent, without counting the history it was handed", async () => {
    const home = tmp();
    const dir = path.join(home, '.codex', 'sessions', '2026', '11', '13');
    fs.mkdirSync(dir, { recursive: true });
    const meta = (id: string, parent?: string) => JSON.stringify({ type: 'session_meta', payload: { id, session_id: parent ?? id, ...(parent ? { parent_thread_id: parent, source: { subagent: {} } } : {}) } });
    const event = (input: number, output: number, last: number) => JSON.stringify({ timestamp: '2026-11-13T10:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output }, last_token_usage: { input_tokens: last, output_tokens: 10, total_tokens: last + 10 } } } });
    const put = (id: string, lines: string[]) => fs.writeFileSync(path.join(dir, `rollout-2026-11-13T10-00-00-${id}.jsonl`), lines.join('\n'));
    put('root', [meta('root'), event(1000, 10, 1000), event(2500, 20, 1500)]);
    // A fresh helper, a helper of that helper, a helper handed the parent's history (the parent's totals repeated, then its own), and another session.
    put('kid', [meta('kid', 'root'), event(300, 10, 300)]);
    put('grandkid', [JSON.stringify({ type: 'session_meta', payload: { id: 'grandkid', session_id: 'kid', parent_thread_id: 'kid' } }), event(100, 10, 100)]);
    put('fork', [meta('fork', 'root'), event(1000, 10, 1000), event(2500, 20, 1500), event(2900, 30, 400)]);
    put('continued', [meta('continued', 'root'), event(2700, 30, 200)]);
    put('other', [meta('other'), event(9999, 99, 9999)]);
    const { codexAdapter } = await import('../src/cost.js');
    const got = await buildCost({ home, env: {}, cwd: '/repo', sessions: [{ id: 'root', agent: 'codex' }], prices: TABLE, adapters: [codexAdapter] });
    // main 2500 + kid 300 + grandkid 100 + fork's own 400 + continued's own 200
    expect(got.tokens.input).toBe(2500 + 300 + 100 + 400 + 200);
    expect(got.helpers?.tokens.input).toBe(300 + 100 + 400 + 200);
    expect(got.byStage[0].conversation?.largest).toBe(1500);
  });
});
