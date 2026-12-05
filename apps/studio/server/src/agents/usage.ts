import type { CostTokens } from '../../../shared/types.js';

/**
 * Usage numbers a coding agent prints in its own output, for any agent. No agent is named here: an agent's final event carries a usage object in one of
 * a few common conventions (Anthropic, OpenAI, Gemini), and the numbers are read from whichever one is there. Only numbers are read, never text.
 * An agent whose output carries none gives nothing, and Studio then says so instead of making up a figure.
 */

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The usage object of an event, wherever the common conventions put it. */
function usageObject(event: Record<string, unknown>): Record<string, unknown> | null {
  const direct = [event.usage, event.token_usage, event.usageMetadata, event.usage_metadata, event.tokens, event.stats];
  const nested = [event.result, event.response, event.info, event.data].map((n) => (obj(n) ? [obj(n)!.usage, obj(n)!.token_usage, obj(n)!.usageMetadata, obj(n)!.total_token_usage] : [])).flat();
  for (const c of [...direct, ...nested]) { const o = obj(c); if (o) return o; }
  return null;
}

/** Maps one usage object onto the four kinds of token Studio prices, by the convention it follows. Null when it holds no token count. */
export function tokensOf(u: Record<string, unknown>): CostTokens | null {
  let t: CostTokens | null = null;
  if ('cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u) {
    // Anthropic: the input does not include the cache.
    t = { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) };
  } else if ('input_tokens' in u || 'output_tokens' in u) {
    // OpenAI Responses and Codex: the cached part is counted inside the input, and reasoning inside the output.
    const cached = num(u.cached_input_tokens) || num(obj(u.input_tokens_details)?.cached_tokens);
    t = { input: Math.max(num(u.input_tokens) - cached, 0), output: num(u.output_tokens), cacheRead: cached, cacheWrite: num(u.cache_write_input_tokens) };
  } else if ('prompt_tokens' in u || 'completion_tokens' in u) {
    // OpenAI chat completions.
    const cached = num(obj(u.prompt_tokens_details)?.cached_tokens);
    t = { input: Math.max(num(u.prompt_tokens) - cached, 0), output: num(u.completion_tokens), cacheRead: cached, cacheWrite: 0 };
  } else if ('promptTokenCount' in u || 'candidatesTokenCount' in u) {
    // Gemini: cached content is counted inside the prompt, and thinking is billed as output.
    const cached = num(u.cachedContentTokenCount);
    t = { input: Math.max(num(u.promptTokenCount) - cached, 0), output: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount), cacheRead: cached, cacheWrite: 0 };
  }
  return t && t.input + t.output + t.cacheRead + t.cacheWrite > 0 ? t : null;
}

/** Events that close a run or a turn. Usage on any other event is partial or repeated, so it is not counted (it would be counted twice). */
const FINAL = /^(result|turn[._]completed|response[._]completed|done|complete|completed|finish|finished|session[._](end|completed)|final)$/i;

/**
 * The usage in one output line, or null when the line is not the closing event of a run or turn, is not JSON, or carries no usage.
 * The model is taken from the event when it names one.
 */
export function usageFromLine(line: string): { tokens: CostTokens; model?: string } | null {
  const text = line.trim();
  if (!text.startsWith('{') || !/token|usage/i.test(text)) return null;
  let event: Record<string, unknown>;
  try { event = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  const kind = typeof event.type === 'string' ? event.type : typeof event.event === 'string' ? event.event : '';
  if (!FINAL.test(kind)) return null;
  const u = usageObject(event);
  const tokens = u ? tokensOf(u) : null;
  if (!tokens) return null;
  const model = typeof event.model === 'string' ? event.model : typeof obj(event.result)?.model === 'string' ? (obj(event.result)!.model as string) : undefined;
  return { tokens, ...(model ? { model } : {}) };
}
