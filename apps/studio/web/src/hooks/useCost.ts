import { useCallback, useEffect, useRef, useState } from 'react';
import type { CostReport } from '../../../shared/types';
import { api } from '../api/client';

export const COST_POLL_MS = 15000;

export interface CostState {
  cost: CostReport | null;
  error: string | null;
}

/** The project's estimated token use and cost, read every few seconds while shown or while the agent works. Same rules as the other live readers. */
export function useCost(slug: string, active: boolean, running: boolean): CostState {
  const [cost, setCost] = useState<CostReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const last = useRef('');
  const enabled = active || running;

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await api.cost(slug);
      if (ticket !== latest.current) return;
      const key = JSON.stringify(next);
      if (key !== last.current) {
        last.current = key;
        setCost(next);
      }
      setError(null);
    } catch (e) {
      if (ticket === latest.current) setError(e instanceof Error ? e.message : 'The cost is not available right now.');
    }
  }, [slug]);

  useEffect(() => {
    latest.current += 1;
    last.current = '';
    setCost(null);
    setError(null);
  }, [slug]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, COST_POLL_MS);
    return () => {
      latest.current += 1;
      clearInterval(timer);
    };
  }, [enabled, refresh]);

  return { cost, error };
}
