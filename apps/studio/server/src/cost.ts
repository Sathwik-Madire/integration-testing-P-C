import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CostPriceSource, CostReport, CostTokens } from '../../shared/types.js';

/**
 * What the coding agent has used on a project and what that costs, estimated. Three parts, each replaceable:
 *
 *   1. An adapter per agent reads that agent's own usage records on this computer (tokens, model, time, and its own cost when it reports one).
 *      Only numbers are read; no message text. An agent with no readable records shows "not available", never a guess.
 *   2. A price for each model, taken in this order: the agent's own reported cost; the person's file `prices.json` in Studio's folder
 *      (so any model, any provider, any date can be priced without a code change); the committed table `.claude/skills/orkest-core/scripts/claude-prices.json`.
 *      A model with none of these shows its tokens and "Price not listed".
 *   3. The totals, by model and (roughly) by stage.
 *
 * Dollars are an estimate for trends, never a bill.
 */
interface Rates { input: number; cacheWrite5m?: number; cacheWrite1h?: number; cacheRead?: number; output: number }
export interface PriceRow extends Rates { name: string; idPrefix: string; longPrompt?: Rates }
export interface PriceTable { sourceUrl: string; readAt: string; longPromptTokens?: number; rows: PriceRow[] }

const PRICES_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '.claude', 'skills', 'orkest-core', 'scripts', 'claude-prices.json');
export const loadClaudePrices = (): PriceTable => JSON.parse(fs.readFileSync(PRICES_FILE, 'utf-8')) as PriceTable;

/** The person's own prices, in Studio's folder: the same shape as the committed table. Missing or damaged means none. */
export function loadCustomPrices(studioDir: string): PriceTable | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(studioDir, 'prices.json'), 'utf-8')) as Partial<PriceTable>;
    if (!Array.isArray(parsed.rows)) return null;
    const rows = parsed.rows.filter((r): r is PriceRow => typeof r?.idPrefix === 'string' && typeof r.input === 'number' && typeof r.output === 'number' && r.input >= 0 && r.output >= 0);
    return { sourceUrl: String(parsed.sourceUrl ?? 'your prices.json'), readAt: String(parsed.readAt ?? ''), longPromptTokens: parsed.longPromptTokens, rows: rows.map((r) => ({ ...r, name: r.name ?? r.idPrefix })) };
  } catch {
    return null;
  }
}

const zero = (): CostTokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const add = (a: CostTokens, b: CostTokens): CostTokens => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** One model call (or one session's total, for an agent that keeps only totals). */
export interface UsageRecord {
  model: string;
  at: number;
  tokens: CostTokens;
  write5m: number;
  write1h: number;
  /** The agent's own cost for this record, when it keeps one (an estimate by the agent; a free model reports 0). */
  reportedUsd?: number;
  /** The effort level this call ran at, when the agent's own record says. Otherwise Studio's record of the run's settings is used. */
  effort?: string;
  /** The coding agent (CLI) that made the call; set by buildCost. */
  agent?: string;
  /** The agent's own id of the call, when it keeps one: a record repeated in a helper's file is counted once. */
  id?: string;
  /** The call was made by a helper (subagent), not by the main conversation. */
  helper?: boolean;
  /** The tokens this one call carried into the model (the conversation's size), for an agent that records every call. */
  context?: number;
  /** The cache of this conversation was lost and written again on this call. */
  rebuild?: boolean;
}

export interface AdapterContext { home: string; cwd: string; env: NodeJS.ProcessEnv }
export type AdapterResult = { records: UsageRecord[]; found: number } | { unavailable: string };
export interface UsageAdapter {
  id: string;
  name: string;
  read: (sessionIds: string[], ctx: AdapterContext) => Promise<AdapterResult> | AdapterResult;
}

// ---------------------------------------------------------------- Claude Code: session transcripts
/** The folder Claude Code uses for a working directory: every character that is not a letter or digit becomes a dash. */
export function transcriptFolders(home: string, cwd: string): string[] {
  const encoded = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
  // The drive letter's case differs between ways of starting Claude Code on Windows, so both are tried.
  return [...new Set([encoded, encoded.charAt(0).toLowerCase() + encoded.slice(1), encoded.charAt(0).toUpperCase() + encoded.slice(1)])].map((d) => path.join(home, '.claude', 'projects', d));
}

/** A call that reads back less than this share of the conversation before it has lost its cache; a conversation that shrank below it was compacted instead. */
const KEPT_SHARE = 0.6;
/** Smaller conversations are not counted: losing their cache costs next to nothing. */
const REBUILD_FROM_TOKENS = 20_000;

/** Marks each call of one conversation (in order) with its size and whether its cache had to be rebuilt. */
function markConversation(records: UsageRecord[]): UsageRecord[] {
  let before = 0;
  return records.map((r) => {
    const context = r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite;
    const rebuild = before > 0 && context > REBUILD_FROM_TOKENS && r.tokens.cacheRead < KEPT_SHARE * before && context >= KEPT_SHARE * before;
    before = context;
    return { ...r, context, ...(rebuild ? { rebuild } : {}) };
  });
}

/** One record per message id (a streamed answer is written several times; the last copy holds the final counts). */
export function readTranscript(file: string): UsageRecord[] {
  const byId = new Map<string, UsageRecord>();
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return [];
  }
  for (const raw of text.split('\n')) {
    if (!raw.includes('"usage"')) continue;
    try {
      const rec = JSON.parse(raw) as { type?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
      const m = rec.message;
      if (rec.type !== 'assistant' || !m?.usage || typeof m.model !== 'string' || m.model.startsWith('<')) continue;
      const u = m.usage;
      const detail = (u.cache_creation ?? {}) as Record<string, unknown>;
      const written = num(u.cache_creation_input_tokens);
      const w1h = num(detail.ephemeral_1h_input_tokens);
      const w5m = detail.ephemeral_5m_input_tokens !== undefined ? num(detail.ephemeral_5m_input_tokens) : Math.max(written - w1h, 0);
      const id = m.id ?? `${file}:${byId.size}`;
      byId.set(id, {
        id, model: m.model, at: Date.parse(rec.timestamp ?? '') || 0,
        tokens: { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: written }, write5m: w5m, write1h: w1h,
      });
    } catch {
      // A line that is not a usage record is skipped.
    }
  }
  return markConversation([...byId.values()]);
}

/** Every transcript under a session's `subagents` folder, however deeply it is nested. */
function helperTranscripts(dir: string, depth = 0): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name)).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return depth < 4 ? helperTranscripts(full, depth + 1) : [];
    return e.name.endsWith('.jsonl') ? [full] : [];
  });
}

/**
 * Claude Code keeps a transcript under the folder of the directory it ran in. A project built while Studio ran from another checkout
 * (or another drive letter or path) has its transcript in that other folder, so when the current folder has none, every folder is searched.
 * A session id is a unique id, so a match anywhere is the right file.
 */
function findTranscript(home: string, folders: string[], id: string): string | undefined {
  const own = folders.map((d) => path.join(d, `${id}.jsonl`)).find((f) => fs.existsSync(f));
  if (own) return own;
  try {
    const root = path.join(home, '.claude', 'projects');
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${id}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {
    // No projects folder: the session cannot be found.
  }
  return undefined;
}

export const claudeAdapter: UsageAdapter = {
  id: 'claude', name: 'Claude Code',
  read: (sessionIds, { home, cwd }) => {
    const folders = transcriptFolders(home, cwd);
    const files = sessionIds.map((id) => findTranscript(home, folders, id)).filter((f): f is string => f !== undefined);
    // The main conversations first: a forked helper's file repeats their records, which then belong to the main conversation and are counted once.
    const main = files.flatMap((file) => readTranscript(file));
    const helpers = files.flatMap((file) => helperTranscripts(path.join(file.replace(/\.jsonl$/, ''), 'subagents')).flatMap((f) => readTranscript(f).map((r) => ({ ...r, helper: true }))));
    const byId = new Map<string, UsageRecord>();
    for (const r of [...main, ...helpers]) if (!byId.has(r.id as string)) byId.set(r.id as string, r);
    return files.length === 0 ? { unavailable: "Claude Code's usage records were not found on this computer." } : { records: [...byId.values()], found: files.length };
  },
};

// ---------------------------------------------------------------- OpenCode: its local database keeps per-session totals and its own cost
export function opencodeDatabase(home: string, env: NodeJS.ProcessEnv): string {
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'opencode.db');
}

export const opencodeAdapter: UsageAdapter = {
  id: 'opencode', name: 'OpenCode',
  read: async (sessionIds, { home, env }) => {
    const file = opencodeDatabase(home, env);
    if (!fs.existsSync(file)) return { unavailable: "OpenCode's usage database was not found on this computer." };
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const select = db.prepare('SELECT model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_updated FROM session_v2 WHERE id = ?');
        const records: UsageRecord[] = [];
        let found = 0;
        for (const id of sessionIds) {
          const row = select.get(id) as Record<string, unknown> | undefined;
          if (!row) continue;
          found++;
          let model = 'unknown';
          try { model = String((JSON.parse(String(row.model)) as { id?: string }).id ?? 'unknown'); } catch { /* keep unknown */ }
          // Reasoning tokens are billed as output by the providers that report them.
          records.push({
            model, at: num(row.time_updated), write5m: num(row.tokens_cache_write), write1h: 0, reportedUsd: typeof row.cost === 'number' ? row.cost : undefined,
            tokens: { input: num(row.tokens_input), output: num(row.tokens_output) + num(row.tokens_reasoning), cacheRead: num(row.tokens_cache_read), cacheWrite: num(row.tokens_cache_write) },
          });
        }
        return found === 0 ? { unavailable: 'OpenCode has no record of this project\'s session.' } : { records, found };
      } finally {
        db.close();
      }
    } catch {
      return { unavailable: "OpenCode's usage database could not be read (it needs a Studio running on Node 22.13 or later)." };
    }
  },
};

// ---------------------------------------------------------------- Codex: each session is a file under its sessions folder, with the tokens of every model call
const codexHome = (home: string, env: NodeJS.ProcessEnv): string => env.CODEX_HOME || path.join(home, '.codex');

/** Every session file of Codex, newest first: `sessions/<year>/<month>/<day>/rollout-<time>-<session id>.jsonl`. */
function codexSessionFiles(home: string, env: NodeJS.ProcessEnv): string[] {
  const walk = (dir: string, depth: number): string[] => {
    let names: fs.Dirent[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    return names.sort((a, b) => b.name.localeCompare(a.name)).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) return [full];
      return e.isDirectory() && depth < 4 ? walk(full, depth + 1) : [];
    });
  };
  return walk(path.join(codexHome(home, env), 'sessions'), 0);
}

/** The file of one Codex session, found by the id at the end of its name. */
export function findCodexSession(home: string, env: NodeJS.ProcessEnv, id: string): string | undefined {
  return codexSessionFiles(home, env).find((f) => f.endsWith(`-${id}.jsonl`));
}

/** The longest first line read to learn whose helper a session is; Codex writes its whole instructions on that line. */
const CODEX_META_BYTES = 1 << 20;

/** What a session file says about itself on its first line: its own id and, for a helper, the session that started it. */
function codexMeta(file: string): { id: string; parents: string[] } | null {
  let handle: number | undefined;
  try {
    handle = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(64 * 1024);
    let line = '';
    for (let at = 0; at < CODEX_META_BYTES;) {
      const read = fs.readSync(handle, chunk, 0, chunk.length, at);
      if (read === 0) break;
      at += read;
      line += chunk.toString('utf-8', 0, read);
      if (line.includes('\n')) break;
    }
    const rec = JSON.parse(line.split('\n')[0]) as { type?: string; payload?: { id?: unknown; session_id?: unknown; parent_thread_id?: unknown } };
    const p = rec.payload;
    if (rec.type !== 'session_meta' || typeof p?.id !== 'string') return null;
    return { id: p.id, parents: [p.parent_thread_id, p.session_id].filter((x): x is string => typeof x === 'string' && x !== p.id) };
  } catch {
    return null;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/**
 * One record per model call of a Codex session, from the running totals it writes after each call. The tokens are the growth since the call before, so
 * they add up to the session's total and each carries its own time (for the split by stage). Codex counts cached tokens inside the input and reasoning
 * inside the output, so the cached part is taken out of the input and nothing is added to the output. Only numbers are read, never message text.
 * For a helper's session, `inherited` holds the totals its parents already reported: history handed to a helper is not counted again. The totals seen
 * here are added to it.
 */
export function readCodexSession(file: string, helper = false, inherited: Set<string> = new Set()): UsageRecord[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch { return []; }
  const records: UsageRecord[] = [];
  let model = 'unknown';
  let effort: string | undefined;
  let prev = { input: 0, cached: 0, output: 0, write: 0, reasoning: 0, total: 0 };
  for (const raw of text.split('\n')) {
    const isContext = raw.includes('"turn_context"');
    if (!isContext && !raw.includes('"token_count"')) continue;
    try {
      const rec = JSON.parse(raw) as { type?: string; timestamp?: string; payload?: Record<string, unknown> };
      const p = rec.payload ?? {};
      if (rec.type === 'turn_context') {
        if (typeof p.model === 'string') model = p.model;
        effort = typeof p.effort === 'string' ? p.effort : undefined;
        continue;
      }
      if (rec.type !== 'event_msg' || p.type !== 'token_count') continue;
      const info = (p.info ?? {}) as { total_token_usage?: Record<string, unknown>; last_token_usage?: Record<string, unknown> };
      const total = info.total_token_usage;
      const last = info.last_token_usage;
      if (!total) continue;
      const now = { input: num(total.input_tokens), cached: num(total.cached_input_tokens), output: num(total.output_tokens), write: num(total.cache_write_input_tokens), reasoning: num(total.reasoning_output_tokens), total: num(total.total_tokens) };
      // The same totals are written again at the end of a turn: only growth counts.
      if (now.total <= prev.total) continue;
      const key = `${now.input}|${now.cached}|${now.output}|${now.total}`;
      if (helper) {
        if (inherited.has(key)) { prev = now; continue; }
        // A helper whose totals start from its parent's: only its own last call is new.
        if (prev.total === 0 && last && num(last.total_tokens) < now.total) prev = { input: now.input - num(last.input_tokens), cached: now.cached - num(last.cached_input_tokens), output: now.output - num(last.output_tokens), write: now.write - num(last.cache_write_input_tokens), reasoning: 0, total: now.total - num(last.total_tokens) };
      }
      inherited.add(key);
      const d = { input: now.input - prev.input, cached: now.cached - prev.cached, output: now.output - prev.output, write: now.write - prev.write };
      prev = now;
      // The size of the conversation this call carried: the last call's input, which counts the cached part.
      const context = num(last?.input_tokens) || Math.max(d.input, 0);
      records.push({
        model, at: Date.parse(rec.timestamp ?? '') || 0, write5m: Math.max(d.write, 0), write1h: 0, context, ...(helper ? { helper } : {}), ...(effort ? { effort } : {}),
        tokens: { input: Math.max(d.input - d.cached, 0), output: Math.max(d.output, 0), cacheRead: Math.max(d.cached, 0), cacheWrite: Math.max(d.write, 0) },
      });
    } catch {
      // A line that is not a usage record is skipped.
    }
  }
  return records;
}

export const codexAdapter: UsageAdapter = {
  id: 'codex', name: 'Codex CLI',
  read: (sessionIds, { home, env }) => {
    const records: UsageRecord[] = [];
    const files = codexSessionFiles(home, env);
    const metas = files.map((file) => ({ file, meta: codexMeta(file) }));
    let found = 0;
    for (const id of sessionIds) {
      const file = files.find((f) => f.endsWith(`-${id}.jsonl`));
      if (!file) continue;
      found++;
      const seen = new Set<string>();
      records.push(...readCodexSession(file, false, seen));
      // A helper is a session of its own that names the session which started it; a helper may start helpers.
      const family = new Set([id]);
      for (let grew = true; grew;) {
        grew = false;
        for (const { file: child, meta } of metas) {
          if (!meta || family.has(meta.id) || sessionIds.includes(meta.id) || !meta.parents.some((p) => family.has(p))) continue;
          family.add(meta.id);
          grew = true;
          records.push(...readCodexSession(child, true, seen));
        }
      }
    }
    return found === 0 ? { unavailable: "Codex's session records were not found on this computer." } : { records, found };
  },
};

const NO_RECORDS = (name: string): UsageAdapter['read'] => () => ({ unavailable: `${name} does not keep usage records Studio can read yet, so nothing is shown rather than a guess.` });
const unreadable = (id: string, name: string): UsageAdapter => ({ id, name, read: NO_RECORDS(name) });

/** Add an agent here once its usage records are known and checked; until then it shows "not available". */
export const ADAPTERS: UsageAdapter[] = [claudeAdapter, opencodeAdapter, codexAdapter, unreadable('cursor', 'Cursor'), unreadable('kiro', 'Kiro'), unreadable('devin', 'Devin'), unreadable('antigravity', 'Antigravity')];

// ---------------------------------------------------------------- price
function match(table: PriceTable | null, model: string): PriceRow | undefined {
  return table ? [...table.rows].filter((r) => model.startsWith(r.idPrefix)).sort((a, b) => b.idPrefix.length - a.idPrefix.length)[0] : undefined;
}

export interface PriceSources { custom: PriceTable | null; table: PriceTable }

/** The price of a million input and a million output tokens for a model, from the person's own prices first and then the committed table; null when neither lists it. Never a guess. */
export function ratesOf(sources: PriceSources, model: string): { input: number; output: number } | null {
  const row = match(sources.custom, model) ?? match(sources.table, model);
  return row ? { input: row.input, output: row.output } : null;
}

/** The estimated dollars of one record and where the price came from; `usd` is null when nothing prices the model. */
export function priceOf(sources: PriceSources, r: UsageRecord): { usd: number | null; source: CostPriceSource | null; name: string } {
  if (r.reportedUsd !== undefined) return { usd: r.reportedUsd, source: 'agent', name: r.model };
  for (const [table, source] of [[sources.custom, 'custom'], [sources.table, 'table']] as const) {
    const row = match(table, r.model);
    if (!row || !table) continue;
    const prompt = r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite;
    const rates: Rates = row.longPrompt && prompt > (table.longPromptTokens ?? 100000) ? row.longPrompt : row;
    // A table without cache rates prices cache reads as plain input and cache writes as plain input: the cautious reading.
    const usd = (r.tokens.input * rates.input + r.tokens.output * rates.output + r.tokens.cacheRead * (rates.cacheRead ?? rates.input) + r.write5m * (rates.cacheWrite5m ?? rates.input) + r.write1h * (rates.cacheWrite1h ?? rates.input)) / 1_000_000;
    return { usd, source, name: row.name };
  }
  return { usd: null, source: null, name: r.model };
}

/** Usage an agent printed in its own output, recorded by Studio while it ran. Used for an agent that has no exact reader of its own records. */
export interface RecordedUsage { agent: string; sessionId: string | null; model: string | null; at: number; tokens: CostTokens; effort?: string }

/** The model and effort a run was started with, from Settings at that moment, kept by Studio for every run. */
export interface RunSetting { at: number; agent: string; model: string | null; effort: string | null }

export interface CostInput {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** The folder the coding agent runs in (the repository). */
  cwd: string;
  /** Every session seen on the project, with the agent that made it. */
  sessions: { id: string; agent: string }[];
  /** Where each stage's work ended, oldest first, for a rough split by stage. */
  stageEnds?: { id: string; label: string; at: number }[];
  /** Named time windows, in the order to show them, for a project whose stages are not the Camunda build's: work inside a window belongs to it, all other work to `otherStage`. Every window is listed, even with no work in it. */
  stageWindows?: { id: string; label: string; from: number; to: number }[];
  otherStage?: { id: string; label: string };
  prices?: PriceTable;
  custom?: PriceTable | null;
  adapters?: UsageAdapter[];
  /** What the agents printed during the runs, from Studio's own record of the project. */
  recorded?: RecordedUsage[];
  /** The settings each run started with, oldest first or not: the latest run that began before a call is the one it belongs to. */
  runs?: RunSetting[];
}

export async function buildCost({ home = os.homedir(), env = process.env, cwd, sessions, stageEnds = [], stageWindows, otherStage = { id: 'other', label: 'Other work' }, prices, custom = null, adapters = ADAPTERS, recorded = [], runs = [] }: CostInput): Promise<CostReport> {
  const table = prices ?? loadClaudePrices();
  const base = { estimated: true as const, pricesReadAt: table.readAt, pricesSource: table.sourceUrl, customPrices: custom !== null && custom.rows.length > 0 };
  const empty = (reason: string, agents: string[] = []): CostReport => ({ ...base, available: false, reason, agents, tokens: zero(), usd: null, byModel: [], byStage: [], sessions: 0, unpricedModels: [] });
  if (sessions.length === 0 && recorded.length === 0) return empty('The coding agent has not worked on this project yet.');

  const records: UsageRecord[] = [];
  const agents: string[] = [];
  const reasons: string[] = [];
  let found = 0;
  // An agent that never reports a session id still counts through what it printed.
  for (const agentId of [...new Set([...sessions.map((s) => s.agent), ...recorded.map((r) => r.agent)])]) {
    const adapter = adapters.find((a) => a.id === agentId);
    const got = adapter ? await adapter.read(sessions.filter((s) => s.agent === agentId).map((s) => s.id), { home, cwd, env }) : { unavailable: `The agent "${agentId}" keeps no usage records Studio can read.` };
    const name = adapter?.name ?? agentId;
    if (!('unavailable' in got)) { agents.push(name); found += got.found; records.push(...got.records.map((r) => ({ ...r, agent: name }))); continue; }
    // No exact records of its own: the numbers the agent printed in its output during the runs are used, when it printed any.
    const printed = recorded.filter((r) => r.agent === agentId);
    if (printed.length > 0) {
      agents.push(name);
      found += new Set(printed.map((r) => r.sessionId ?? `run-${r.at}`)).size;
      records.push(...printed.map((r): UsageRecord => ({ model: r.model ?? 'unknown', at: r.at, tokens: r.tokens, write5m: r.tokens.cacheWrite, write1h: 0, ...(r.effort ? { effort: r.effort } : {}), agent: name })));
      continue;
    }
    reasons.push(`${got.unavailable} Its output carried no usage numbers either, so none are shown rather than a guess.`);
  }
  if (found === 0) return empty(reasons.join(' '), agents);

  const sources: PriceSources = { custom, table };
  const models = new Map<string, { agent: string; model: string; effort?: string; tokens: CostTokens; usd: number; priced: boolean; source: CostPriceSource | null }>();
  // The settings a call ran under: the effort in the agent's own record, else the latest run that began before the call.
  const byStart = [...runs].sort((a, b) => a.at - b.at);
  const settingsAt = (at: number, agent?: string) => [...byStart].reverse().find((x) => x.at <= at && (agent === undefined || x.agent === agent));
  const stages = new Map<string, { label: string; tokens: CostTokens; usd: number; priced: boolean; calls: number; carried: number; largest: number; rebuilds: number }>();
  const newStage = (label: string) => ({ label, tokens: zero(), usd: 0, priced: true, calls: 0, carried: 0, largest: 0, rebuilds: 0 });
  const helpers = { tokens: zero(), usd: 0, priced: true, calls: 0 };
  const boundaries = [...stageEnds].sort((a, b) => a.at - b.at);
  for (const w of stageWindows ?? []) stages.set(w.id, newStage(w.label));
  let total = zero();
  let usd = 0;
  let anyPriced = false;
  for (const r of records) {
    const p = priceOf(sources, r);
    total = add(total, r.tokens);
    const effort = r.effort ?? settingsAt(r.at)?.effort ?? undefined;
    const agent = r.agent ?? '';
    const key = `${agent}|${p.name}|${effort ?? ''}`;
    const bucket = models.get(key) ?? { agent, model: p.name, ...(effort ? { effort } : {}), tokens: zero(), usd: 0, priced: p.usd !== null, source: p.source };
    bucket.tokens = add(bucket.tokens, r.tokens);
    if (p.usd !== null) { bucket.usd += p.usd; usd += p.usd; anyPriced = true; } else bucket.priced = false;
    models.set(key, bucket);
    const stage = stageWindows ? (stageWindows.find((w) => r.at >= w.from && r.at <= w.to) ?? otherStage) : (boundaries.find((b) => r.at <= b.at) ?? { id: 'after', label: 'After the last finished stage', at: 0 });
    const s = stages.get(stage.id) ?? newStage(stage.label);
    s.tokens = add(s.tokens, r.tokens);
    if (p.usd !== null) s.usd += p.usd; else s.priced = false;
    // The size is the main conversation's; a rebuilt cache costs the same wherever it happens.
    if (r.context !== undefined && !r.helper) { s.calls++; s.carried += r.context; s.largest = Math.max(s.largest, r.context); }
    if (r.rebuild) s.rebuilds++;
    if (r.helper) { helpers.calls++; helpers.tokens = add(helpers.tokens, r.tokens); if (p.usd !== null) helpers.usd += p.usd; else helpers.priced = false; }
    stages.set(stage.id, s);
  }
  return {
    ...base, available: true, agents, tokens: total, usd: anyPriced ? usd : null, sessions: found,
    byModel: [...models.values()].map((v) => ({ agent: v.agent, model: v.model, ...(v.effort ? { effort: v.effort } : {}), tokens: v.tokens, usd: v.priced ? v.usd : null, priceSource: v.priced ? v.source : null })).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0)),
    byStage: [...stages].map(([id, v]) => ({ id, label: v.label, tokens: v.tokens, usd: v.priced ? v.usd : null, ...(v.calls > 0 ? { conversation: { average: Math.round(v.carried / v.calls), largest: v.largest, rebuilds: v.rebuilds } } : {}) })),
    ...(helpers.calls > 0 ? { helpers: { tokens: helpers.tokens, usd: helpers.priced ? helpers.usd : null } } : {}),
    unpricedModels: [...new Set([...models.values()].filter((v) => !v.priced).map((v) => v.model))],
  };
}
