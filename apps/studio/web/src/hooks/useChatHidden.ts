import { useCallback, useEffect, useRef, useState } from 'react';
import { storageKey } from '../state/store';

/** Where the choice is kept: this browser only, so it follows the person to every project. */
const KEY = storageKey('chat-hidden');

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false; // blocked storage: the chat is shown
  }
}

function write(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // Not kept; the choice still holds until the page is closed.
  }
}

/**
 * Whether the chat panel is hidden, remembered per browser (shown by default), and what happened in it meanwhile:
 * `unread` counts replies that arrived since it was hidden, `needsYou` says a question or approval waits for the person.
 * Nothing here stops or pauses a run.
 */
export function useChatHidden(messageCount: number, waiting: boolean) {
  const [hidden, setHiddenState] = useState(read);
  const seen = useRef(messageCount);
  const [, rerender] = useState(0);

  const setHidden = useCallback((next: boolean) => {
    seen.current = messageCount;
    write(next);
    setHiddenState(next);
    rerender((n) => n + 1);
  }, [messageCount]);

  // Reading the chat counts as seeing it.
  useEffect(() => {
    if (!hidden) seen.current = messageCount;
  }, [hidden, messageCount]);

  // Panels that measure their container (diagrams, tables) refit once the layout has settled.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const frame = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    return () => cancelAnimationFrame(frame);
  }, [hidden]);

  return { hidden, setHidden, unread: hidden ? Math.max(0, messageCount - seen.current) : 0, needsYou: hidden && waiting };
}
