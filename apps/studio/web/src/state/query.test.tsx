// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearQueries, invalidateQuery, setQueryData, useCachedQuery } from './query';
import { resetStore } from './store';

beforeEach(() => {
  resetStore();
  clearQueries();
});

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((a) => { resolve = a; });
  return { promise, resolve };
};

describe('useCachedQuery', () => {
  it('has nothing at first, then the answer', async () => {
    const { result } = renderHook(() => useCachedQuery('k', async () => 'one'));
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.data).toBe('one'));
    expect(result.current.refreshing).toBe(false);
  });

  it('shows the cached value at once on a later mount, says it is updating, then shows the new value', async () => {
    const first = renderHook(() => useCachedQuery('k', async () => 'old'));
    await waitFor(() => expect(first.result.current.data).toBe('old'));
    first.unmount();
    const next = deferred<string>();
    const { result } = renderHook(() => useCachedQuery('k', () => next.promise));
    expect(result.current.data).toBe('old');
    await waitFor(() => expect(result.current.refreshing).toBe(true));
    await act(async () => next.resolve('new'));
    expect(result.current.data).toBe('new');
    expect(result.current.refreshing).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('keeps the cached value and reports a plain error when the refresh fails', async () => {
    setQueryData('k', 'kept');
    const { result } = renderHook(() => useCachedQuery('k', async () => { throw new Error('offline'); }));
    await waitFor(() => expect(result.current.error).toBe('offline'));
    expect(result.current.data).toBe('kept');
    expect(result.current.refreshing).toBe(false);
  });

  it('does not show a value older than the max age as if it were current', async () => {
    vi.useFakeTimers();
    try {
      setQueryData('d', 'ancient');
      vi.advanceTimersByTime(5000);
      const wait = deferred<string>();
      const { result } = renderHook(() => useCachedQuery('d', () => wait.promise, { maxAgeMs: 1000 }));
      expect(result.current.data).toBeUndefined();
      await act(async () => wait.resolve('fresh'));
      expect(result.current.data).toBe('fresh');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes on demand and drops a value that was invalidated', async () => {
    let n = 0;
    const { result } = renderHook(() => useCachedQuery('k', async () => `v${++n}`));
    await waitFor(() => expect(result.current.data).toBe('v1'));
    await act(async () => { await result.current.refresh(); });
    expect(result.current.data).toBe('v2');
    act(() => invalidateQuery('k'));
    expect(result.current.data).toBeUndefined();
  });

  it('asks the server once when two components want the same thing at the same time', async () => {
    const fetcher = vi.fn(async () => 'x');
    renderHook(() => useCachedQuery('k', fetcher));
    renderHook(() => useCachedQuery('k', fetcher));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('polls without calling a poll an update', async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const { result } = renderHook(() => useCachedQuery('k', async () => ++n, { pollMs: 1000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.data).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(result.current.data).toBe(2);
      expect(result.current.refreshing).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
