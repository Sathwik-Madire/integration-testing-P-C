// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCopy } from './useCopy';

const setClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { value, configurable: true });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  setClipboard(undefined);
});

describe('useCopy', () => {
  it('writes the text, reports copied, and goes back after a moment', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const { result } = renderHook(() => useCopy('hello'));
    expect(result.current[0]).toBe(false);
    await act(async () => result.current[1]());
    expect(writeText).toHaveBeenCalledWith('hello');
    expect(result.current[0]).toBe(true);
    act(() => void vi.advanceTimersByTime(1499));
    expect(result.current[0]).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(result.current[0]).toBe(false);
  });

  it('copies the text it holds when the button is pressed, not the text it had when it first rendered', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const { result, rerender } = renderHook(({ text }) => useCopy(text), { initialProps: { text: 'one' } });
    rerender({ text: 'two' });
    await act(async () => result.current[1]());
    expect(writeText).toHaveBeenCalledWith('two');
  });

  it('stays quiet and not copied when the browser refuses or has no clipboard', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
    const refused = renderHook(() => useCopy('x'));
    await act(async () => refused.result.current[1]());
    expect(refused.result.current[0]).toBe(false);

    setClipboard(undefined);
    const none = renderHook(() => useCopy('x'));
    await act(async () => none.result.current[1]());
    expect(none.result.current[0]).toBe(false);
  });
});
