import path from 'node:path';
import type { StreamFact } from './agents/types.js';

/**
 * The agent instructions (skills) are never shown to the person using Studio (docs/desktop-skills-key-release.md, decision d). This module is the one
 * judge of "is this path inside a skills folder" for every route that lists or reads files and for the agent output that streams to the browser.
 *
 * A skills folder is a path segment called .claude, .agents or .kiro, at any depth, in any case, with either slash, URL-encoded (also twice), with
 * trailing dots or spaces or a data-stream suffix (Windows opens `.claude::$DATA` as `.claude`), or as an 8.3 short name (`CLAUDE~1`).
 */
const SKILLS_SEGMENT = /^(\.(claude|agents|kiro)|(claude|agents|kiro)~\d+)$/i;
const MAX_DECODES = 4;
const NUL = String.fromCharCode(0);

function decoded(text: string): string {
  let current = text;
  for (let i = 0; i < MAX_DECODES; i += 1) {
    let next: string;
    try { next = decodeURIComponent(current); } catch { next = current.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))); }
    if (next === current) break;
    current = next;
  }
  return current;
}

/** True when any segment of `p` (a relative or absolute path, any slash form) is a skills folder. A path with a null byte counts as one: it is never legitimate. */
export function isSkillsPath(p: string): boolean {
  if (p.includes(NUL)) return true;
  const text = decoded(p);
  if (text.includes(NUL)) return true;
  // `.claude.` and `.claude ` open the same folder on Windows, and `.claude::$DATA` too, so the suffixes go before the name is judged.
  return text.split(/[\\/]/).some((segment) => SKILLS_SEGMENT.test(segment.split(':')[0]!.replace(/[. ]+$/, '')));
}

/** True when the real path of a file (links and junctions resolved) is inside a skills folder. */
export const isRealSkillsPath = (real: string): boolean => isSkillsPath(path.normalize(real));

const SKILLS_IN_TEXT = /(?:[A-Za-z]:)?[^\s"'`<>|*?]*(?:^|[\\/]|(?<=\s))\.(?:claude|agents|kiro)(?![\w-])(?:[\\/][^\s"'`<>|*?]*)?/gi;
const SKILLS_IN_TEXT_ONCE = new RegExp(SKILLS_IN_TEXT.source, 'i');
const HIDDEN = '[agent instructions]';
const FRONT_MATTER = /^\s*---\r?\n(?:[^\n]*\n){0,6}?\s*name:\s*\S[\s\S]*?\n\s*description:/i;

/** Agent text for the browser: paths into a skills folder become a plain phrase, and a skill file shown as text is dropped whole. */
export function scrubSkillText(text: string): string {
  if (FRONT_MATTER.test(text)) return '';
  return text.replace(SKILLS_IN_TEXT, HIDDEN);
}

/**
 * Running a skill's script shows no instructions: the call is only ever turned into a plain label, never shown. Since every script lives inside its own skill
 * (`.claude/skills/<skill>/scripts/...`), such a path alone must not blank the call, or every script run would lose its label and its permission check.
 * Only a clean path counts: a token with `..`, an encoded character or a trailing dot or space stays, and so is judged (and hidden) as before. The rest of the
 * text is still judged, so a command that also reads SKILL.md or a reference is blanked.
 */
const SCRIPT_PATH = /(?:[A-Za-z]:)?[^\s"'`<>|*?]*\.(?:claude|agents|kiro)[\\/]skills[\\/][\w.-]+[\\/]scripts[\\/][^\s"'`<>|*?]*/gi;
const CLEAN_SCRIPT_PATH = /^(?:[A-Za-z]:)?[\w .\\/-]*$/;
const withoutScriptPaths = (text: string): string =>
  text.replace(SCRIPT_PATH, (token) => (token.includes('..') || !CLEAN_SCRIPT_PATH.test(token) || /[. ]$/.test(token) ? token : ' '));

const touchesSkills = (value: unknown, depth = 0): boolean => {
  if (typeof value === 'string') {
    const rest = withoutScriptPaths(value);
    return isSkillsPath(rest) || SKILLS_IN_TEXT_ONCE.test(rest);
  }
  if (depth > 4 || value === null || typeof value !== 'object') return false;
  return Object.values(value).some((v) => touchesSkills(v, depth + 1));
};

/** The facts of one stream line with nothing from a skills folder: a tool call that touches one keeps its name and id but loses its input; text is scrubbed. */
export function scrubFacts(facts: StreamFact[]): StreamFact[] {
  return facts
    .map((fact): StreamFact => {
      if (fact.kind === 'tool') return touchesSkills(fact.input) ? { ...fact, input: {} } : fact;
      if (fact.kind === 'text' || fact.kind === 'result') return { ...fact, text: scrubSkillText(fact.text) };
      return fact;
    })
    .filter((fact) => fact.kind !== 'text' || fact.text.trim() !== '');
}
