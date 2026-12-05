import type { PegaCoverage } from '../../../shared/types';

/** True when the Pega coverage report records a failure: a row whose test failed or does not prove it, or an error the checker found. Unsupported rows alone are a warning. The same rule as the server's, which fails the Tests row. */
export const coverageFails = (c: PegaCoverage): boolean => c.counts.failing > 0 || c.failing.length > 0 || c.errors.length > 0;

/** Rows carried over (mapped, with or without a stated difference) and rows that cannot be, in the words of the Tests tab. */
export function coverageWords(c: PegaCoverage): string {
  const migrated = c.counts.mapped + c.counts.deviation;
  const deviation = c.counts.deviation > 0 ? ` (${c.counts.deviation} with a stated difference)` : '';
  const unsupported = c.counts.unsupported > 0 ? `, ${c.counts.unsupported} not supported` : '';
  return `${migrated} of ${c.counts.rows} Pega ${c.counts.rows === 1 ? 'item' : 'items'} migrated${deviation}${unsupported}`;
}
