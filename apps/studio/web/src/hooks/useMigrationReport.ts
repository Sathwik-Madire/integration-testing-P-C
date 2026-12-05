import { useCallback, useEffect, useRef, useState } from 'react';
import type { MigrationReport } from '../../../shared/types';
import { api } from '../api/client';

export const MIGRATION_POLL_MS = 3000;

export interface MigrationReportState {
  report: MigrationReport | null;
  error: string | null;
}

/**
 * The migration's step-by-step results, read again every few seconds while the report is on screen or the agent is working,
 * so the numbers move as the migration does. A hidden browser tab asks nothing; late answers are ignored and an unchanged
 * answer changes nothing on screen.
 */
export function useMigrationReport(slug: string, active: boolean, running: boolean): MigrationReportState {
  const [report, setReport] = useState<MigrationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const last = useRef('');
  const enabled = active || running;

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await api.migrationReport(slug);
      if (ticket !== latest.current) return;
      const key = JSON.stringify(next);
      if (key !== last.current) {
        last.current = key;
        setReport(next);
      }
      setError(null);
    } catch (e) {
      if (ticket === latest.current) setError(e instanceof Error ? e.message : 'The migration results are not available right now.');
    }
  }, [slug]);

  useEffect(() => {
    latest.current += 1;
    last.current = '';
    setReport(null);
    setError(null);
  }, [slug]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const visible = () => document.visibilityState === 'visible';
    const timer = setInterval(() => {
      if (visible()) void refresh();
    }, MIGRATION_POLL_MS);
    const onVisible = () => {
      if (visible()) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      latest.current += 1;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, refresh]);

  return { report, error };
}
