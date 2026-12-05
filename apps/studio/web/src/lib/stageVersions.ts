import type { OutputItem } from '../../../shared/types';

export interface StageVersionOption {
  version: number;
  path: string;
}

/**
 * The saved versions of one stage's document, newest first, one entry per version number.
 * Several files can carry the same version (a stray second copy in docs/): the one the project's state records wins,
 * then the pending approval's own file, then the first one listed. A version with a single file is never dropped.
 */
export function stageVersionOptions(
  outputs: OutputItem[],
  stageId: string,
  draft?: { version: number; path: string } | null,
): StageVersionOption[] {
  const chosen = new Map<number, { path: string; rank: number }>();
  const offer = (version: number, path: string, rank: number) => {
    const current = chosen.get(version);
    if (current === undefined || rank > current.rank) chosen.set(version, { path, rank });
  };
  for (const o of outputs) {
    if (o.stageId !== stageId || o.kind !== 'document' || o.version === null) continue;
    offer(o.version, o.path, o.recorded ? 2 : 0);
  }
  if (draft) offer(draft.version, draft.path, 1);
  return [...chosen.entries()]
    .map(([version, { path }]) => ({ version, path }))
    .sort((a, b) => b.version - a.version);
}
