import { createRequire } from 'node:module';
import { HttpError } from './errors.js';

const require = createRequire(import.meta.url);
// One definition of the project slug for the whole repository: the state engine's own function.
const engine = require('../../../../.claude/skills/orkest-core/scripts/generation-state/engine.js') as { slugify: (value: string) => string };

export const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_NAME_LENGTH = 120;

/**
 * Characters that can hide or reorder text in a name that is stored and shown back: control characters (tabs and new lines too), soft hyphen, Arabic letter mark,
 * zero-width space, directional marks, bidirectional overrides and isolates, line and paragraph separators, word joiner, byte-order mark and tag characters.
 * The zero-width joiner and non-joiner (U+200D, U+200C) stay allowed: emoji sequences and Persian, Indic and Arabic-script names need them.
 */
const HIDDEN_CHARACTERS = /[\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;

/** Refuses a name a person chooses when it holds a hidden or control character. */
export function assertVisibleText(value: string, field = 'name'): void {
  if (HIDDEN_CHARACTERS.test(value)) throw new HttpError(`The ${field} has a character that is not allowed (a control or invisible character; tabs and new lines are not allowed either). Remove it and try again.`, 400);
}

export function projectSlug(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') throw new HttpError('Enter a project name.', 400);
  if (trimmed.length > MAX_NAME_LENGTH) throw new HttpError(`Keep the project name under ${MAX_NAME_LENGTH} characters.`, 400);
  const slug = engine.slugify(trimmed);
  // slugify() falls back to "project" for names with no letters or digits; that is never a real name.
  if (slug === 'project' && !/project/i.test(trimmed)) throw new HttpError('Use a name with letters or numbers in it.', 400);
  return slug;
}

/** The slug for a name a person is CHOOSING (create, rename): hidden characters are refused. Names already stored go through `projectSlug` alone and keep their old behaviour. */
export function chosenProjectSlug(name: string): string {
  assertVisibleText(name, 'project name');
  return projectSlug(name);
}

/** A suggested project name from the first heading (or first line) of a text or Markdown requirements file. */
export function suggestTitle(fileName: string, bytes: Uint8Array): string | null {
  if (!/\.(md|txt)$/i.test(fileName)) return null;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 4096));
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*#{1,6}\s*/, '').replace(/[*_`]/g, '').trim();
    if (line !== '') return line.length > 80 ? line.slice(0, 80).trim() : line;
  }
  return null;
}
