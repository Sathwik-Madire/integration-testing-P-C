import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { subscribe } from './store';

/**
 * Stale-while-revalidate for what the server tells us: the last answer is shown at once, a fresh one is fetched in the background
 * and replaces it, and a failed refresh keeps the last answer and says so. An answer older than `maxAgeMs` is never shown as current.
 */

interface Entry {
  data: unknown;
  at: number;
  /** Set when the last refresh failed. */
  error: string | null;
  /** True while a refresh the person can see (mount or refresh button) is running. */
  refreshing: boolean;
}

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
const MAX_ENTRIES = 64;

const notify = () => listeners.forEach((l) => l());
const subscribeQuery = (listener: () => void) => {
  listeners.add(listener);
  const base = subscribe(listener);
  return () => {
    listeners.delete(listener);
    base();
  };
};

function put(key: string, entry: Entry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  notify();
}

/** Puts a known answer in the cache, for example the settings the person just saved. */
export function setQueryData<T>(key: string, data: T): void {
  put(key, { data, at: Date.now(), error: null, refreshing: false });
}

/** Forgets an answer, so the next visit asks again and shows nothing meanwhile. */
export function invalidateQuery(key: string): void {
  cache.delete(key);
  notify();
}

/** Empties the cache; for tests. */
export function clearQueries(): void {
  cache.clear();
  inflight.clear();
  notify();
}

export interface QueryOptions {
  /** An answer older than this is not shown. */
  maxAgeMs?: number;
  /** Asks again this often while the page is open; a poll never shows as an update. */
  pollMs?: number;
}

export interface QueryState<T> {
  data: T | undefined;
  /** A refresh of what is on screen is running. */
  refreshing: boolean;
  /** Why the last refresh failed, or null. The data, if any, is the last good answer. */
  error: string | null;
  refresh: () => Promise<void>;
}

const NONE: Entry = { data: undefined, at: 0, error: null, refreshing: false };

function run<T>(key: string, fetcher: () => Promise<T>, visible: boolean): Promise<void> {
  const running = inflight.get(key);
  if (running) return running;
  const before = cache.get(key);
  if (visible && before) put(key, { ...before, refreshing: true });
  const task = fetcher().then(
    (data) => put(key, { data, at: Date.now(), error: null, refreshing: false }),
    (e: unknown) => {
      const message = e instanceof Error ? e.message : 'Could not refresh.';
      const last = cache.get(key);
      put(key, { data: last?.data, at: last?.at ?? 0, error: message, refreshing: false });
    },
  ).finally(() => void inflight.delete(key));
  inflight.set(key, task);
  return task;
}

/** `key` null means nothing to ask for yet. */
export function useCachedQuery<T>(key: string | null, fetcher: () => Promise<T>, options: QueryOptions = {}): QueryState<T> {
  const latest = useRef(fetcher);
  latest.current = fetcher;
  const raw = useSyncExternalStore(subscribeQuery, () => (key ? cache.get(key) : undefined), () => undefined);
  // An answer past its max age is treated as absent until the new one arrives.
  const entry = raw && options.maxAgeMs !== undefined && Date.now() - raw.at > options.maxAgeMs && raw.data !== undefined ? undefined : raw;
  const shown = entry ?? NONE;

  const refresh = useCallback(() => (key ? run(key, () => latest.current(), true) : Promise.resolve()), [key]);

  useEffect(() => {
    if (!key) return;
    void run(key, () => latest.current(), true);
    if (!options.pollMs) return;
    const timer = setInterval(() => void run(key, () => latest.current(), false), options.pollMs);
    return () => clearInterval(timer);
  }, [key, options.pollMs]);

  // Before the first answer there is no entry yet, but a fetch is on its way: that too is "updating".
  const waiting = key !== null && shown.data === undefined && shown.error === null;
  return { data: shown.data as T | undefined, refreshing: shown.refreshing || waiting, error: shown.error, refresh };
}
