import { useEffect, useRef } from 'react';
import type { ChecksReport } from '../../../shared/types';
import { api } from '../api/client';
import { useCachedQuery, type QueryState } from '../state/query';

export const CHECKS_POLL_MS = 4000;

export const checksKey = (slug: string) => `checks/${slug}`;

/**
 * The project's automatic checks: the last answer is shown at once and a fresh one replaces it. They are read again whenever the
 * pipeline reports progress (`refreshKey` changes), and every few seconds while a run is going and the Code stage is open.
 */
export function useChecks(slug: string, { enabled, polling, refreshKey }: { enabled: boolean; polling: boolean; refreshKey?: unknown }): QueryState<ChecksReport> {
  const query = useCachedQuery(enabled ? checksKey(slug) : null, async () => api.checks(slug), { pollMs: polling ? CHECKS_POLL_MS : undefined });
  const first = useRef(true);
  const { refresh } = query;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void refresh();
  }, [refreshKey, refresh]);
  return query;
}
