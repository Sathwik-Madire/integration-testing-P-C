import { useCallback, useEffect, useRef, useState } from 'react';
import type { TestsReport } from '../../../shared/types';
import { api } from '../api/client';

export const TESTS_POLL_MS = 3000;

export interface TestsState {
  report: TestsReport | null;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * The project's test results, read again every few seconds while they are on screen or a run is going. A browser tab
 * nobody is looking at asks nothing; coming back to it reads at once. Late answers are ignored, and an answer that
 * equals the last one changes nothing, so the screen only reacts to real changes.
 */
export function useTests(slug: string, active: boolean, running: boolean): TestsState {
  const [report, setReport] = useState<TestsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const last = useRef('');
  const enabled = active || running;

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await api.tests(slug);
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
    const visible = () => document.visibilityState === 'visible';
    const timer = setInterval(() => {
      if (visible()) void refresh();
    }, TESTS_POLL_MS);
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
