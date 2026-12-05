import { useCallback, useSyncExternalStore } from 'react';

/**
 * The in-progress state of every page, kept while the Studio tab stays open so leaving a page and coming back finds it as it was.
 * One slice per key. A slice is memory first; one marked `persist` is also mirrored to sessionStorage (text and plain choices only,
 * never a File, never a secret). A new page registers a slice by calling `useStored('page/field', initial)`.
 */

/** Bumping this orphans every older stored copy instead of reading a shape that no longer exists. */
export const STORE_VERSION = 1;
const PREFIX = `studio.v${STORE_VERSION}.`;
/** Memory stays bounded: past this many slices the least recently used one is dropped. */
export const MAX_SLICES = 64;
/** A stored copy larger than this is not written (the slice stays in memory). */
const MAX_PERSISTED_CHARS = 20_000;

/** Values that look like a credential, and field names that say they hold one. Such a slice is never written to storage. */
const SECRET_VALUE = /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./;
const SECRET_FIELD = /"[^"]*(?:api[_-]?key|secret|token|password|passwd|authorization)[^"]*"\s*:/i;

export interface PersistOption {
  persist?: boolean;
}

type Listener = () => void;
const slices = new Map<string, unknown>();
/** Keys already looked up in sessionStorage this session, so a missing copy is not searched for on every render. */
const looked = new Set<string>();
const listeners = new Set<Listener>();

export const storageKey = (key: string) => `${PREFIX}${key}`;

const notify = () => listeners.forEach((l) => l());

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function readStored(key: string): { value: unknown } | null {
  try {
    const raw = sessionStorage.getItem(storageKey(key));
    return raw === null ? null : { value: JSON.parse(raw) };
  } catch {
    return null;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    const raw = JSON.stringify(value);
    if (raw === undefined || raw.length > MAX_PERSISTED_CHARS || SECRET_VALUE.test(raw) || SECRET_FIELD.test(raw)) {
      sessionStorage.removeItem(storageKey(key));
      return;
    }
    sessionStorage.setItem(storageKey(key), raw);
  } catch {
    // Storage is blocked or full: the slice simply lives in memory only.
  }
}

function removeStored(key: string): void {
  try {
    sessionStorage.removeItem(storageKey(key));
  } catch {
    // Nothing stored that could be removed.
  }
}

/** The slice's value; the initial value when there is none. A persisted slice is read back from sessionStorage the first time it is asked for. */
export function getSlice<T>(key: string, initial: T, options: PersistOption = {}): T {
  if (slices.has(key)) return slices.get(key) as T;
  if (options.persist && !looked.has(key)) {
    looked.add(key);
    const stored = readStored(key);
    if (stored) {
      slices.set(key, stored.value);
      return stored.value as T;
    }
  }
  return initial;
}

export function setSlice<T>(key: string, next: T | ((current: T) => T), options: PersistOption = {}, initial?: T): void {
  const current = getSlice(key, initial as T, options);
  const value = typeof next === 'function' ? (next as (c: T) => T)(current) : next;
  // Re-inserting moves the slice to the most recent end.
  slices.delete(key);
  slices.set(key, value);
  looked.add(key);
  while (slices.size > MAX_SLICES) {
    const oldest = slices.keys().next().value as string;
    slices.delete(oldest);
  }
  if (options.persist) writeStored(key, value);
  notify();
}

export function resetSlice(key: string): void {
  slices.delete(key);
  looked.delete(key);
  removeStored(key);
  notify();
}

/** Drops every slice whose key starts with `prefix`: a page's whole draft, or everything kept for one project. */
export function resetPrefix(prefix: string): void {
  for (const key of [...slices.keys()]) if (key.startsWith(prefix)) slices.delete(key);
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const name = sessionStorage.key(i);
      if (name?.startsWith(storageKey(prefix))) sessionStorage.removeItem(name);
    }
  } catch {
    // Storage is blocked: only memory had anything.
  }
  for (const key of [...looked]) if (key.startsWith(prefix)) looked.delete(key);
  notify();
}

/** Empties the memory (and, unless told otherwise, sessionStorage). For tests and for a clean start. */
export function resetStore(options: { keepStorage?: boolean } = {}): void {
  slices.clear();
  looked.clear();
  if (!options.keepStorage) {
    try {
      sessionStorage.clear();
    } catch {
      // Nothing to clear.
    }
  }
  notify();
}

/** Like useState, but the value outlives the component: it is still there when the page is opened again. */
export function useStored<T>(key: string, initial: T, options: PersistOption = {}): [T, (next: T | ((current: T) => T)) => void, () => void] {
  const persist = options.persist === true;
  const value = useSyncExternalStore(subscribe, () => getSlice(key, initial, { persist }), () => initial);
  const set = useCallback((next: T | ((current: T) => T)) => setSlice(key, next, { persist }, initial), [key, persist, initial]);
  const reset = useCallback(() => resetSlice(key), [key]);
  return [value, set, reset];
}
