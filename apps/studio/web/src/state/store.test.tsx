// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SLICES, getSlice, resetPrefix, resetSlice, resetStore, setSlice, storageKey, subscribe, useStored } from './store';

beforeEach(() => resetStore());

describe('store', () => {
  it('sets, gets and resets a slice, falling back to the initial value', () => {
    expect(getSlice('a', 1)).toBe(1);
    setSlice('a', 5);
    expect(getSlice('a', 1)).toBe(5);
    setSlice('a', (n: number) => n + 1);
    expect(getSlice('a', 1)).toBe(6);
    resetSlice('a');
    expect(getSlice('a', 1)).toBe(1);
  });

  it('tells subscribers when a slice changes and stops after unsubscribe', () => {
    const seen = vi.fn();
    const stop = subscribe(seen);
    setSlice('a', 1);
    resetSlice('a');
    expect(seen).toHaveBeenCalledTimes(2);
    stop();
    setSlice('a', 2);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('resets every slice under a prefix and leaves the others', () => {
    setSlice('new/files', [1]);
    setSlice('new/name', 'x');
    setSlice('migration/name', 'y');
    resetPrefix('new/');
    expect(getSlice('new/files', [])).toEqual([]);
    expect(getSlice('new/name', '')).toBe('');
    expect(getSlice('migration/name', '')).toBe('y');
  });

  it('keeps memory bounded: the least recently used slice goes first', () => {
    for (let i = 0; i < MAX_SLICES + 5; i += 1) setSlice(`s${i}`, i);
    expect(getSlice('s0', -1)).toBe(-1);
    expect(getSlice(`s${MAX_SLICES + 4}`, -1)).toBe(MAX_SLICES + 4);
  });

  it('mirrors a persisted slice to sessionStorage under a versioned key, and restores it after the memory is lost', () => {
    setSlice('p', { text: 'hello' }, { persist: true });
    expect(storageKey('p')).toMatch(/^studio\.v\d+\./);
    expect(sessionStorage.getItem(storageKey('p'))).toBe('{"text":"hello"}');
    resetStore({ keepStorage: true });
    expect(getSlice('p', { text: '' }, { persist: true })).toEqual({ text: 'hello' });
  });

  it('does not write a slice that is not marked persisted', () => {
    setSlice('m', 'memory only');
    expect(sessionStorage.length).toBe(0);
  });

  it('removes the stored copy on reset', () => {
    setSlice('p', 'x', { persist: true });
    resetSlice('p');
    expect(sessionStorage.getItem(storageKey('p'))).toBeNull();
  });

  it('keeps working when sessionStorage throws', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(() => setSlice('p', 'x', { persist: true })).not.toThrow();
    expect(getSlice('p', '', { persist: true })).toBe('x');
    resetStore({ keepStorage: true });
    expect(getSlice('p', 'fallback', { persist: true })).toBe('fallback');
    set.mockRestore();
    get.mockRestore();
  });

  it('ignores a stored value that is not valid JSON', () => {
    sessionStorage.setItem(storageKey('p'), '{not json');
    expect(getSlice('p', 'fallback', { persist: true })).toBe('fallback');
  });

  it.each([
    ['an API key', { note: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' }],
    ['a bearer token', { header: 'Bearer abcdefghijklmnopqrstuvwxyz012345' }],
    ['a field named like a secret', { apiKey: 'anything' }],
    ['a token field', { access_token: 'anything' }],
  ])('never writes %s to sessionStorage', (_label, value) => {
    setSlice('p', value, { persist: true });
    expect(sessionStorage.length).toBe(0);
    expect(getSlice('p', null)).toEqual(value);
  });

  it('does not write a slice larger than the cap', () => {
    setSlice('p', 'a'.repeat(100_000), { persist: true });
    expect(sessionStorage.length).toBe(0);
  });

  it('gives a component the value, a setter that accepts an updater, and a reset', () => {
    const { result } = renderHook(() => useStored('h', 0));
    act(() => result.current[1]((n) => n + 2));
    expect(result.current[0]).toBe(2);
    act(() => result.current[2]());
    expect(result.current[0]).toBe(0);
  });

  it('restores the value in a component that mounts later', () => {
    const first = renderHook(() => useStored('h', ''));
    act(() => first.result.current[1]('draft'));
    first.unmount();
    const second = renderHook(() => useStored('h', ''));
    expect(second.result.current[0]).toBe('draft');
  });
});
