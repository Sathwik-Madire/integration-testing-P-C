import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveInfo } from '../../../shared/types';
import { api } from '../api/client';

export const LIVE_RECHECK_MS = 10_000;

/**
 * The running application's addresses and whether each answers, checked again every few seconds while the tab is in
 * view. A tab nobody is looking at asks nothing; coming back to it checks at once. Late answers are ignored.
 */
export function useLive(slug: string, intervalMs = LIVE_RECHECK_MS) {
  const [live, setLive] = useState<LiveInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  const check = useCallback(async () => {
    const mine = ++latest.current;
    setChecking(true);
    try {
      const next = await api.live(slug);
      if (mine !== latest.current) return;
      setLive(next);
      setFailed(false);
    } catch {
      if (mine === latest.current) setFailed(true);
    } finally {
      if (mine === latest.current) setChecking(false);
    }
  }, [slug]);

  useEffect(() => {
    setLive(null);
    void check();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void check();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      latest.current++;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [slug, check, intervalMs]);

  return { live, checking, failed, check };
}
