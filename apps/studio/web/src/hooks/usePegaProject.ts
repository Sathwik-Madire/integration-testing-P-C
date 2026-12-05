import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { PegaInterview } from '../../../shared/types';
import type { PegaGraph, PegaStatus } from '../lib/pegaGraph';

/** The plan of a Pega project and, when the plan was asked for with the interview rule, how far the planning interview is. */
export interface PegaPlan { state: 'none' | 'review' | 'approved'; text: string | null; interview?: PegaInterview; interviewRequired?: boolean }

/**
 * What was last read for each project. A panel that is shown again (the person went to another step and came back) starts from this
 * and refreshes in the background, so it never flashes empty while it asks again.
 */
const statusCache = new Map<string, PegaStatus>();
const graphCache = new Map<string, PegaGraph>();
const planCache = new Map<string, PegaPlan>();

const messageOf = (e: unknown, fallback: string): string => (e instanceof ApiError ? e.message : fallback);

/** The build status of one project, kept fresh while a build runs (and retried while it cannot be read). */
export function usePegaStatus(slug: string): { status: PegaStatus | null; error: string; refresh: () => void } {
  const [status, setStatus] = useState<PegaStatus | null>(() => statusCache.get(slug) ?? null);
  const [error, setError] = useState('');
  useEffect(() => { setStatus(statusCache.get(slug) ?? null); setError(''); }, [slug]);
  const refresh = useCallback(() => {
    api.pegaStatus(slug).then(
      (s) => { statusCache.set(slug, s); setStatus(s); setError(''); },
      (e) => setError(messageOf(e, 'The build status could not be read.')),
    );
  }, [slug]);
  const running = status !== null && (status.state === 'queued' || status.state === 'running');
  useEffect(() => {
    refresh();
    // Poll while a build runs, and retry slowly while the status cannot be read; otherwise one read is enough.
    const every = running ? 1500 : status === null ? 4000 : 0;
    if (every === 0) return;
    const t = setInterval(refresh, every);
    return () => clearInterval(t);
  }, [refresh, running, status === null]); // eslint-disable-line react-hooks/exhaustive-deps
  return { status, error, refresh };
}

/** The graph of one project: the last one read is shown at once, and a newly built one replaces it. */
export function usePegaGraph(slug: string, status: PegaStatus | null): { graph: PegaGraph | null; error: string } {
  const [graph, setGraph] = useState<PegaGraph | null>(() => graphCache.get(slug) ?? null);
  const [error, setError] = useState('');
  useEffect(() => { setGraph(graphCache.get(slug) ?? null); setError(''); }, [slug]);
  const building = status !== null && (status.state === 'queued' || status.state === 'running');
  useEffect(() => {
    if (status === null || building) return;
    if (!status.hasGraph) { graphCache.delete(slug); setGraph(null); return; }
    let current = true;
    api.pegaGraph(slug).then(
      (g) => { graphCache.set(slug, g); if (current) { setGraph(g); setError(''); } },
      (e) => { if (current) setError(messageOf(e, 'The graph could not be read.')); },
    );
    return () => { current = false; };
  }, [slug, status?.hasGraph, status?.state, building]); // eslint-disable-line react-hooks/exhaustive-deps
  return { graph, error };
}

/** The implementation plan of one project; looked at again every few seconds while the agent is writing it. */
export function usePegaPlan(slug: string, writing: boolean): { plan: PegaPlan | null; error: string; reload: () => void } {
  const [plan, setPlan] = useState<PegaPlan | null>(() => planCache.get(slug) ?? null);
  const [error, setError] = useState('');
  useEffect(() => { setPlan(planCache.get(slug) ?? null); setError(''); }, [slug]);
  const reload = useCallback(() => {
    api.pegaPlan(slug).then(
      (p) => { planCache.set(slug, p); setPlan(p); setError(''); },
      (e) => setError(messageOf(e, 'The plan could not be read.')),
    );
  }, [slug]);
  useEffect(() => {
    reload();
    if (!writing) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [reload, writing]);
  return { plan, error, reload };
}
