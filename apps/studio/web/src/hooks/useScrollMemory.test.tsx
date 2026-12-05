// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { forgetScrollPositions, useScrollMemory } from './useScrollMemory';

beforeEach(() => forgetScrollPositions());

describe('useScrollMemory', () => {
  it('puts a page back where it was scrolled to when it is opened again', () => {
    const el = document.createElement('div');
    const ref = { current: el };
    const { rerender } = renderHook(({ page }) => useScrollMemory(ref, page), { initialProps: { page: 'new' } });
    el.scrollTop = 240;
    el.dispatchEvent(new Event('scroll'));
    rerender({ page: 'settings' });
    expect(el.scrollTop).toBe(0);
    el.scrollTop = 90;
    el.dispatchEvent(new Event('scroll'));
    rerender({ page: 'new' });
    expect(el.scrollTop).toBe(240);
    rerender({ page: 'settings' });
    expect(el.scrollTop).toBe(90);
  });

  it('starts a page that was never visited at the top', () => {
    const el = document.createElement('div');
    el.scrollTop = 500;
    renderHook(() => useScrollMemory({ current: el }, 'fresh'));
    expect(el.scrollTop).toBe(0);
  });
});
