import { useLayoutEffect, type RefObject } from 'react';

const MAX_PAGES = 50;
/** Where each page was scrolled to. In memory only: a reload starts at the top. */
const positions = new Map<string, number>();
/** Content that loads after the page opens may be too short at first to scroll to the old place, so the move is tried for a short while. */
const RETRY_FRAMES = 20;
/** Any of these means the person is scrolling, so the old place is no longer restored. */
const TAKEOVER = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

export function forgetScrollPositions(): void {
  positions.clear();
}

/** A scrolling area returns to where it was left when the same page (`key`) is shown again. */
export function useScrollMemory(ref: RefObject<HTMLElement | null>, key: string): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const target = positions.get(key) ?? 0;
    el.scrollTop = target;
    // While the old place is still being restored, scroll events from the restoring itself must not overwrite it.
    let restoring = target > 0 && el.scrollTop !== target;
    let frames = 0;
    let frame = 0;
    const settle = () => {
      if (!restoring) return;
      el.scrollTop = target;
      if (el.scrollTop === target || frames++ >= RETRY_FRAMES) restoring = false;
      else frame = requestAnimationFrame(settle);
    };
    if (restoring) frame = requestAnimationFrame(settle);
    const takeOver = () => {
      restoring = false;
    };
    const onScroll = () => {
      if (restoring) return;
      positions.delete(key);
      positions.set(key, el.scrollTop);
      while (positions.size > MAX_PAGES) positions.delete(positions.keys().next().value as string);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    TAKEOVER.forEach((type) => el.addEventListener(type, takeOver, { passive: true }));
    return () => {
      el.removeEventListener('scroll', onScroll);
      TAKEOVER.forEach((type) => el.removeEventListener(type, takeOver));
      cancelAnimationFrame(frame);
    };
  }, [ref, key]);
}
