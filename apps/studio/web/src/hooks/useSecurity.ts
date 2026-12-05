import { useCallback, useEffect, useRef, useState } from 'react';
import type { SecurityReport } from '../../../shared/types';
import { api } from '../api/client';

export const SECURITY_POLL_MS = 3000;

export interface SecurityState {
  report: SecurityReport | null;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * The project's security review, read again every few seconds while it is on screen or a run is going (the agent writes it
 * during Stage 7b). A hidden browser tab asks nothing; late answers are ignored and an unchanged answer changes nothing.
 */
export function useSecurity(slug: string, active: boolean, running: boolean): SecurityState {
  const [report, setReport] = useState<SecurityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const last = useRef('');
  const enabled = active || running;

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await api.security(slug);
      if (ticket !== latest.current) return;
      const key = JSON.stringify(next);
      if (key !== last.current) {
        last.current = key;
        setReport(next);
      }
      setError(null);
    } catch (e) {
      if (ticket === latest.current) setError(e instanceof Error ? e.message : 'The security review is not available right now.');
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
    }, SECURITY_POLL_MS);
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

  return { report, error, refresh };
}
