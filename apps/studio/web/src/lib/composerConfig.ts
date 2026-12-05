/** Every number and line of text the message box uses, written once; the tests read this too. */
export const COMPOSER = {
  /** Longest message the box accepts. */
  maxLength: 8000,
  /** Rows the box starts with, idle and while a run goes. */
  minRows: 2,
  compactRows: 1,
  /** The box grows with the text up to this height in px, then scrolls inside. */
  maxHeightPx: 220,
  /** While a run goes the box may grow only this far, in px. */
  compactMaxHeightPx: 160,
  /** The count of characters left is shown only once this few are left. */
  showRemainingAt: 500,
  /** The one-line hint about keys, shown when the box is not compact. */
  keysHint: 'Enter to send · Shift+Enter for a new line',
} as const;

/** The plain-language count shown near the limit, or null while there is plenty of room. */
export function remainingNotice(length: number): string | null {
  const left = COMPOSER.maxLength - length;
  if (left > COMPOSER.showRemainingAt) return null;
  return `${left} ${left === 1 ? 'character' : 'characters'} left`;
}
