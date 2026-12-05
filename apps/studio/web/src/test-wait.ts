import { configure, getConfig } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';

/**
 * Gives every findBy/waitFor in the calling test file a longer wait, for the file only (the default of 1000 ms stays for every other file).
 *
 * Why: the default is a wall-clock bound on work whose length depends on the computer. A test that renders, mocks an answer and clicks through
 * several steps takes a few hundred milliseconds idle but seconds when ~190 test files (or a busy laptop) share the CPU; the wait then ends
 * with "Unable to find ..." although the page is correct. A wait returns the moment its condition holds, so the budget is only the upper
 * bound of a wait that would otherwise fail: no assertion is weakened and a page that never gets there still fails, a little later.
 */
export function useWaitBudget(ms: number): void {
  const normal = getConfig().asyncUtilTimeout;
  beforeEach(() => configure({ asyncUtilTimeout: ms }));
  afterEach(() => configure({ asyncUtilTimeout: normal }));
}
