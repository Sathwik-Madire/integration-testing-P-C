import fs from 'node:fs';
import path from 'node:path';

/** True when `candidate` lies strictly below `root`. Both are absolute and compared as text, so links are not followed. */
export function isBelow(candidate: string, root: string): boolean {
  return candidate.startsWith(root + path.sep);
}

/** The real path of `absolute` (links followed) when it lies strictly below the real path of `root`. Throws otherwise. */
export function realPathBelow(root: string, absolute: string): string {
  const real = fs.realpathSync(absolute);
  if (!isBelow(real, fs.realpathSync(root))) throw new Error('outside');
  return real;
}
