// Plain words for the Tests tab: what a group of automatic checks protects, what kind of scenario this is, how long it took.
import type { ScenarioKind } from '../../../shared/types';

/** First matching rule wins. The group name is already in words ("Assign ticket worker"). */
const PROTECTS: { pattern: RegExp; text: string }[] = [
  { pattern: /\baudit\b|\bevents?$|\blogs?$/i, text: 'every action is recorded so it can be reviewed later' },
  { pattern: /\b(worker|job|handler|task)s?$/i, text: 'each background step does its job and reports back correctly' },
  { pattern: /\b(adapter|client|gateway|connector|integration)s?$/i, text: 'the connection to the outside system works as agreed' },
  { pattern: /\b(controller|api|endpoint|resource|route)s?$/i, text: 'requests to the application are answered correctly' },
  { pattern: /\b(repository|store|migration|schema|entity|database)s?$/i, text: 'information is saved and read back correctly' },
  { pattern: /\b(form|page|screen|view|component|app|ui)s?$/i, text: 'the screen shows what it should and accepts what people type' },
  { pattern: /\b(service|manager|processor|engine|policy|rules?)s?$/i, text: 'the business rules give the right result' },
];

/** One sentence saying what a group of automatic checks protects. */
export function protects(groupName: string): string {
  const text = PROTECTS.find((p) => p.pattern.test(groupName.trim()))?.text ?? 'this part of the application keeps working as designed';
  return `What this protects: ${text}.`;
}

const KIND_WORDS: Record<ScenarioKind, string> = {
  'happy-path': 'Normal path',
  'gateway-branch': 'Decision branch',
  'dmn-rule': 'Business rule',
  'error-boundary': 'Error handling',
  negative: 'Rejected case',
  'pega-coverage': 'Pega coverage',
};

/** The kind of scenario in plain words; null when it has none. */
export const kindWords = (kind: ScenarioKind | undefined): string | null => (kind === undefined ? null : (KIND_WORDS[kind] ?? null));

const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "Ran in 1.2 seconds". */
export function took(ms: number): string {
  if (ms < 1000) return 'Ran in under a second';
  if (ms < 10_000) {
    const seconds = Math.round(ms / 100) / 10;
    return `Ran in ${Number.isInteger(seconds) ? unit(seconds, 'second') : `${seconds} seconds`}`;
  }
  const whole = Math.round(ms / 1000);
  if (whole < 60) return `Ran in ${unit(whole, 'second')}`;
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `Ran in ${unit(minutes, 'minute')}${rest > 0 ? ` ${unit(rest, 'second')}` : ''}`;
}

/** Past this many characters a description is shortened to its first sentence in a one-line row. */
const ONE_LINE = 90;

/** A short text whole; a long one cut after its first sentence. */
export function firstSentence(text: string): string {
  const clean = text.trim();
  if (clean.length <= ONE_LINE) return clean;
  return /^.*?[.!?](?=\s|$)/s.exec(clean)?.[0] ?? clean;
}
