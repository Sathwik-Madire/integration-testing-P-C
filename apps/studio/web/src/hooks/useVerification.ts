import { useCallback, useEffect, useRef, useState } from 'react';
import type { VerificationReport } from '../../../shared/types';
import { api } from '../api/client';

export const VERIFICATION_POLL_MS = 5000;

export interface VerificationState {
  report: VerificationReport | null;
  error: string | null;
}

/** The static and dynamic testing of a migration, read again every few seconds while shown or while the agent works. */
export function useVerification(slug: string, active: boolean, running: boolean): VerificationState {
  const [report, setReport] = useState<VerificationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const last = useRef('');
  const enabled = active || running;

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await api.verification(slug);
      if (ticket !== latest.current) return;
      const key = JSON.stringify(next);
      if (key !== last.current) {
        last.current = key;
        setReport(next);
      }
      setError(null);
    } catch (e) {
      if (ticket === latest.current) setError(e instanceof Error ? e.message : 'The test results are not available right now.');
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
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, VERIFICATION_POLL_MS);
    return () => {
      latest.current += 1;
      clearInterval(timer);
    };
  }, [enabled, refresh]);

  return { report, error };
}
