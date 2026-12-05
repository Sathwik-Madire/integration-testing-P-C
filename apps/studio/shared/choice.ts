/**
 * How the agent's last message is read as a question to the person. Pure functions shared by the server (does the run wait?) and the page (offer quick replies), so the wording and the detector cannot drift.
 */

/** The closing sentence the agent is told to end a question with (STUDIO_STYLE) and the one the detector looks for. Shared so they cannot drift. */
export const CHOICE_CLOSING = 'You can answer with a choice, or say "recommended".';

/**
 * The one way every engine asks the person something (Camunda 8, Camunda 7, Kogito, Temporal, both Pega builds and the migration):
 * one question per message, its options as lettered lines with the recommended one marked, then the closing sentence. Given to every run
 * in STUDIO_STYLE and written out in `.claude/standards/chat-behavior.md`; `parseChoices` below reads exactly this shape into buttons.
 */
export const CHOICE_FORMAT =
  'Ask one question per message. Write each option on its own line as "A. the option and its trade-off", "B. ..." and mark your own pick with "(recommended)", then give the reason for it in a sentence. ' +
  'A document waiting for approval is approved with the Approve button in Studio, never by typing a word: say which document is ready for review and what you will do next, and do not ask the person to reply "approve".';

const straight = (s: string): string => s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");

/**
 * True when the agent's final message asks the person something, so the run waits for them instead of having ended unfinished.
 * Looks at the last two paragraphs only (a long report may contain a question mark early on): a question mark that ends a sentence
 * (not one inside a web address), the closing choice sentence, a request to reply or answer with a quoted word, or "tell me / let me know".
 */
export function isWaitingForPerson(text: string): boolean {
  const paragraphs = straight(text).trim().split(/\n\s*\n/).filter((p) => p.trim() !== '');
  if (paragraphs.length === 0) return false;
  const tail = paragraphs.slice(-2).join('\n').replace(/[*_`]/g, '');
  if (/\?(?=\s|["')]|$)/.test(tail)) return true;
  if (tail.toLowerCase().includes(straight(CHOICE_CLOSING).replace(/\.$/, '').toLowerCase())) return true;
  if (/\b(?:say|reply|answer|respond|type)\b[^.\n?]{0,60}"/i.test(tail)) return true;
  return /\b(?:tell me|let me know)\b/i.test(tail);
}

/** One answer the agent offered, as a button: `reply` is what is sent in the chat, exactly as if the person typed it. */
export interface QuickChoice {
  label: string;
  reply: string;
  recommended: boolean;
}

/** The most buttons shown: more than this is a list to read, not a choice to click. */
export const MAX_CHOICES = 5;

// "A. text", "A) text", "1. text", "- **B** text", "**2.** text": a short key, then the option.
const OPTION = /^\s*(?:[-*•]\s+)?(?:\*\*)?\(?([A-Za-z]|\d{1,2})[.):](?:\*\*)?\s+(?:\*\*)?(.+?)\s*$/;
const RECOMMENDS = /\b[Rr]ecommend(?:ed|ation|s)?\b[^.\n?]{0,60}?\b(?:option\s+|choice\s+)?\(?([A-Z]|\d{1,2})\)?(?=[\s.,;:)"'—-]|$)/;
const QUOTED_REPLY = /\b(?:say|reply|answer|respond|type)\b[^.\n?"]{0,40}"([^"\n]{1,40})"/gi;
const stripMarks = (s: string): string => s.replace(/[*_`]/g, '').trim();

/**
 * The answers to offer for the agent's question, recommended one first, or null when none were offered in the text (the
 * generic "Use the recommendation" button then remains). Read from the last two paragraphs, like `isWaitingForPerson`, and only
 * when the agent is asking: nothing is offered for a statement. A quoted reply ("yes, restart it") is offered too. The word
 * "recommended" is never a choice here; it has its own button.
 */
export function parseChoices(text: string): QuickChoice[] | null {
  if (!isWaitingForPerson(text)) return null;
  const clean = straight(text);
  const lines = clean.split('\n');
  const options: QuickChoice[] = [];
  for (const line of lines) {
    const m = OPTION.exec(line);
    if (!m) continue;
    const key = m[1];
    const body = stripMarks(m[2]);
    if (body === '') continue;
    options.push({ label: `${key}. ${body.length > 80 ? `${body.slice(0, 77)}…` : body}`, reply: `${key}. ${body.slice(0, 300)}`, recommended: /\(\s*recommended\s*\)|\brecommended\b\s*[:)]|—\s*recommended/i.test(m[2]) });
  }
  const tail = clean.trim().split(/\n\s*\n/).slice(-2).join('\n');
  if (options.length >= 2) {
    const says = RECOMMENDS.exec(clean.replace(/[*_`]/g, ''));
    const pick = says ? says[1].toLowerCase() : null;
    const marked = options.some((o) => o.recommended);
    const ranked = options.slice(0, MAX_CHOICES + 3).map((o) => ({ ...o, recommended: marked ? o.recommended : pick !== null && o.label.toLowerCase().startsWith(`${pick}.`) }));
    const first = ranked.filter((o) => o.recommended);
    return [...first, ...ranked.filter((o) => !o.recommended)].slice(0, MAX_CHOICES);
  }
  const quoted = [...tail.matchAll(QUOTED_REPLY)].map((m) => m[1].trim()).filter((q) => q !== '' && q.toLowerCase() !== 'recommended' && !/accept all/i.test(q));
  const unique = [...new Set(quoted)].slice(0, MAX_CHOICES);
  return unique.length >= 2 ? unique.map((q, i) => ({ label: q, reply: q, recommended: i === 0 && /\byes\b|\bcontinue\b|\bgo\b/i.test(q) })) : null;
}
