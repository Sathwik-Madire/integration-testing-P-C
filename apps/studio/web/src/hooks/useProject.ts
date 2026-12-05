import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { ProjectDetail, Sequenced } from '../../../shared/types';
import { api, eventsUrl } from '../api/client';
import { withTicket } from '../api/ticket';
import { applyEvent, emptyTimeline } from '../lib/timeline';

const REFETCH_DELAY_MS = 250;
/** Wait before the live stream is opened again after it ended (each opening needs a new single-use ticket, so the browser's own reconnect is not used). */
const RECONNECT_DELAY_MS = 2000;

/**
 * One project, live: its details from the API plus the event stream. The stream is opened with a single-use ticket (the browser cannot send a header
 * with it), so when it ends it is opened again with a new ticket, from the last event seen: history is never lost or repeated.
 */
export function useProject(slug: string) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);
  const [timeline, dispatch] = useReducer(applyEvent, emptyTimeline);
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reload = useCallback(async () => {
    try {
      setDetail(await api.project(slug));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this project.');
    }
  }, [slug]);

  useEffect(() => {
    void reload();
    let closed = false;
    let source: EventSource | null = null;
    let lastSeen = 0;
    let reopen: ReturnType<typeof setTimeout> | undefined;
    const open = async () => {
      try {
        const url = await withTicket(`${eventsUrl(slug)}?after=${lastSeen}`);
        if (closed) return;
        const next = new EventSource(url);
        source = next;
        next.onopen = () => setConnected(true);
        next.onerror = () => {
          setConnected(false);
          next.close();
          if (!closed) reopen = setTimeout(() => void open(), RECONNECT_DELAY_MS);
        };
        next.onmessage = (message) => {
          const item: Sequenced = { seq: Number(message.lastEventId), event: JSON.parse(message.data) };
          lastSeen = Math.max(lastSeen, item.seq);
          dispatch(item);
          if (item.event.type === 'stages' || item.event.type === 'run') {
            clearTimeout(refetchTimer.current);
            refetchTimer.current = setTimeout(() => void reload(), REFETCH_DELAY_MS);
          }
        };
      } catch {
        setConnected(false);
        if (!closed) reopen = setTimeout(() => void open(), RECONNECT_DELAY_MS);
      }
    };
    void open();
    return () => {
      closed = true;
      source?.close();
      clearTimeout(reopen);
      clearTimeout(refetchTimer.current);
    };
  }, [slug, reload]);

  return { detail, timeline, error, connected, reload };
}
