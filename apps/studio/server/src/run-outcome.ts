/**
 * How a finished run is described to the person, decided from what the agent said and did. Pure functions, so the wording and the
 * detectors are tested without a process. Nothing here repeats a command, a path or tool output: only the kind of thing that happened.
 */

export { CHOICE_CLOSING, isWaitingForPerson } from '../../shared/choice.js';

export interface UsageLimit {
  /** When the limit lifts, in the agent's own words (a time or "in 3 hours"); null when it did not say. */
  resetsAt: string | null;
}

const LIMIT_PATTERNS = [
  /\b(?:hit|reached|exceeded)\b[^.\n]{0,40}\blimit\b/i,
  /\busage limit\b/i,
  /\brate[- ]limit(?:ed)?\b/i,
  /\btoo many requests\b/i,
  /\b429\b/,
  /\bquota\b[^.\n]{0,30}\b(?:exceeded|exhausted|reached)\b/i,
];
const RESET = /\bresets?\s+(?:at\s+|on\s+)?((?:[A-Za-z]{3,9}\s+\d{1,2},?\s+)?\d{1,2}(?::\d{2})?\s?(?:am|pm)?(?:\s*\([A-Za-z0-9_/+-]{1,40}\))?|in\s+\d+\s*(?:hours?|minutes?|mins?|h|m)\b)/i;

/** Reads a short message from a coding agent as "the usage limit was reached". Long text is ordinary prose, never a limit notice. */
export function usageLimitFromText(text: string): UsageLimit | null {
  const t = text.trim();
  if (t === '' || t.length > 400) return null;
  if (!LIMIT_PATTERNS.some((p) => p.test(t))) return null;
  return { resetsAt: RESET.exec(t)?.[1]?.trim() ?? null };
}

/** The most a reset time may lie ahead before it is not believed (the longest documented window is weekly). */
const MAX_RESET_AHEAD_MS = 8 * 24 * 3600_000;

/**
 * The reset time an agent event reports, as milliseconds since 1970, or null. The unit is not documented, so a value above 1e12 is read as
 * milliseconds and any other as seconds; either way it must lie in the future and within 8 days, or it is dropped (no time is better than a wrong one).
 */
export function plausibleReset(raw: number | null, nowMs: number = Date.now()): number | null {
  if (raw === null || !Number.isFinite(raw)) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  return ms > nowMs && ms <= nowMs + MAX_RESET_AHEAD_MS ? ms : null;
}

export const CREDITS_TEXT = 'Your coding agent account needs credits or a plan upgrade before it can continue. Add credits or upgrade, then send a message to continue; nothing was lost.';
export const BUSY_TEXT = 'The model service is busy right now. Try again in a minute; nothing was lost.';

export interface LimitSignals {
  /** The raw reset number from a rate-limit event, if any. */
  epoch: number | null;
  credits: boolean;
  busy: boolean;
}

/** What to tell the person for a failed run that showed a limit signal: credits, then a usage limit (the time in the agent's own text preferred over the event's), then busy. */
export function limitMessage(signals: LimitSignals, textReset: string | null, nowMs: number = Date.now()): string {
  if (signals.credits) return CREDITS_TEXT;
  if (signals.epoch === null && textReset === null && signals.busy) return BUSY_TEXT;
  const at = plausibleReset(signals.epoch, nowMs);
  const fromEvent = at === null ? null : new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return usageLimitText(textReset ?? fromEvent);
}

export const usageLimitText = (resetsAt: string | null): string =>
  resetsAt
    ? `Your coding agent's usage limit was reached. It resets at ${resetsAt}. Send a message after that to continue; nothing was lost.`
    : "Your coding agent's usage limit was reached. Send a message once it is available again to continue; nothing was lost.";

/** The kind of action a refused tool stands for, in plain words. Never the command line or the file. */
const ACTION_KIND: Record<string, string> = {
  Bash: 'run a command',
  PowerShell: 'run a command',
  Read: 'open a file',
  Glob: 'look through files',
  Grep: 'look through files',
  Write: 'change a file',
  Edit: 'change a file',
  NotebookEdit: 'change a file',
  Monitor: 'watch a background process',
  WebFetch: 'open a web page',
  WebSearch: 'search the web',
};

export function blockedText(tools: string[], finishedAnswer: boolean): string {
  const kinds = [...new Set(tools.map((t) => ACTION_KIND[t] ?? 'use a tool'))];
  const what = kinds.length === 0 ? 'do something' : kinds.join(' and ');
  return [
    `A step was blocked for safety, so I stopped: the agent tried to ${what} in a way Studio does not allow.`,
    'To start or stop Camunda, use the Start and Stop buttons on the Live run page; the agent cannot do it for you.',
    finishedAnswer ? 'The work done before that step is saved.' : '',
    'Send "continue" and the agent will go on from where it stopped, without repeating that step.',
  ].filter(Boolean).join(' ');
}

/**
 * True when the agent's last message announced work and the turn ended before it was done ("Let me check its progress:", "Will report when finished").
 * Nothing resumes an agent after such a turn, so Studio does. Long text is a finished answer, and a question is the person's turn.
 */
export function endedOnPromise(text: string): boolean {
  const t = text.trim();
  if (t === '' || t.length > 600 || t.endsWith('?')) return false;
  if (/(:|…|\.\.\.)$/.test(t)) return true;
  const last = t.split(/(?<=[.!?])\s+/).pop() ?? '';
  return /\b(let me|i'll|i will|i am going to|i'm going to|going to|next,? i|now,? i)\b/i.test(last) || /\b(will|'ll) (report|update|let you know|check back)\b|\bwhen (it|they) finish/i.test(last);
}

export const INTERRUPTED_TEXT =
  'Studio was restarted while this was running, so the run stopped. Studio started in development mode restarts itself whenever its code changes, which ends a run in progress; for a long build, start Studio the steady way (npm start). Send a message to carry on from where the project is.';
