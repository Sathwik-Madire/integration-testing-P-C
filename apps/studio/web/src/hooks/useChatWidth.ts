import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { storageKey } from '../state/store';

/** Every number the chat width uses, written once. */
export const CHAT_WIDTH = {
  /** Where this browser remembers the width (the app prefix is added). */
  storageName: 'chat-width',
  /** Width in px until the person changes it. */
  default: 380,
  /** Narrowest the chat may be, in px. */
  min: 320,
  /** Widest the chat may be, as a share of the area it sits in. */
  maxShare: 0.7,
  /** The content beside the chat never gets narrower than this, in px. */
  minContent: 360,
  /** Arrow key step and Shift+arrow step, in px. */
  step: 24,
  bigStep: 96,
} as const;

/** The narrowest and widest the chat may be in an area `container` px wide, of which `reserved` px belong to the steps column. */
export function chatLimits(container: number, reserved = 0): { min: number; max: number } {
  const room = Math.max(0, container - reserved);
  const max = Math.min(Math.round(container * CHAT_WIDTH.maxShare), room - CHAT_WIDTH.minContent);
  return { min: CHAT_WIDTH.min, max: Math.max(CHAT_WIDTH.min, Math.floor(max)) };
}

export function clampChatWidth(width: number, container: number, reserved = 0): number {
  const { min, max } = chatLimits(container, reserved);
  if (!Number.isFinite(width)) return Math.min(Math.max(CHAT_WIDTH.default, min), max);
  return Math.round(Math.min(Math.max(width, min), max));
}

function read(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null; // blocked storage: the default width is used
  }
}

function write(key: string, width: number | null): void {
  try {
    if (width === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(width));
  } catch {
    // Not kept; the width still holds until the page is closed.
  }
}

/**
 * The width of the side chat, resizable and remembered per browser. Put `containerRef` and `containerStyle` on the element that holds the steps column
 * (its first child), the content and the chat: the width is published on it as the CSS variable `--chat-width`, so the content reflows with it.
 * The area and the steps column are measured; where measuring is not possible (no layout) the window width is used and the content keeps its minimum.
 * `active` is true only from the large breakpoint up while the chat is shown.
 */
export function useChatWidth(active: boolean) {
  const key = storageKey(CHAT_WIDTH.storageName);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [saved, setSaved] = useState<number | null>(() => read(key));
  const [area, setArea] = useState({ container: typeof window === 'undefined' ? 0 : window.innerWidth, reserved: 0 });
  const [dragging, setDragging] = useState(false);

  const measure = useCallback(() => {
    const el = containerRef.current;
    const container = el?.getBoundingClientRect().width || window.innerWidth;
    const reserved = el?.firstElementChild?.getBoundingClientRect().width || 0;
    setArea((prev) => (prev.container === container && prev.reserved === reserved ? prev : { container, reserved }));
  }, []);

  useLayoutEffect(measure, [measure, active]);
  useEffect(() => {
    const el = containerRef.current;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  const { container, reserved } = area;
  const limits = chatLimits(container, reserved);
  const width = clampChatWidth(saved ?? CHAT_WIDTH.default, container, reserved);

  const setWidth = useCallback((next: number) => {
    const clamped = clampChatWidth(next, container, reserved);
    const keep = clamped === CHAT_WIDTH.default ? null : clamped;
    write(key, keep);
    setSaved(keep);
  }, [container, reserved, key]);

  const reset = useCallback(() => setWidth(CHAT_WIDTH.default), [setWidth]);

  // Not at the large breakpoint, or hidden: nothing is published, so the stacked layout is untouched.
  const containerStyle = (active ? { '--chat-width': `${width}px` } : {}) as CSSProperties;

  // Dragging: the variable is written straight to the element (no re-render of the page per move); the width is kept when the drag ends.
  const drag = useRef<{ x: number; start: number; last: number; id: number } | null>(null);
  const restore = useRef<(() => void) | null>(null);

  const endDragStyles = useCallback(() => {
    restore.current?.();
    restore.current = null;
  }, []);
  useEffect(() => endDragStyles, [endDragStyles]);

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button > 0) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* not supported: the moves still arrive */ }
    drag.current = { x: e.clientX, start: width, last: width, id: e.pointerId };
    const { userSelect, cursor } = document.body.style;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    restore.current = () => {
      document.body.style.userSelect = userSelect;
      document.body.style.cursor = cursor;
    };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    d.last = clampChatWidth(d.start + (d.x - e.clientX), container, reserved);
    containerRef.current?.style.setProperty('--chat-width', `${d.last}px`);
  };
  const finish = (e: PointerEvent<HTMLElement>, keep: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    try { e.currentTarget.releasePointerCapture?.(d.id); } catch { /* already released */ }
    endDragStyles();
    setDragging(false);
    if (keep) setWidth(d.last);
    else containerRef.current?.style.setProperty('--chat-width', `${width}px`);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const step = e.shiftKey ? CHAT_WIDTH.bigStep : CHAT_WIDTH.step;
    const moves: Record<string, number> = {
      ArrowLeft: width + step, // the chat is on the right: left makes it wider
      ArrowRight: width - step,
      Home: limits.min,
      End: limits.max,
    };
    if (!(e.key in moves)) return;
    e.preventDefault();
    setWidth(moves[e.key]);
  };

  const handleProps = {
    role: 'separator' as const,
    'aria-orientation': 'vertical' as const,
    'aria-label': 'Chat width',
    'aria-valuenow': width,
    'aria-valuemin': limits.min,
    'aria-valuemax': limits.max,
    tabIndex: 0,
    onPointerDown,
    onPointerMove,
    onPointerUp: (e: PointerEvent<HTMLElement>) => finish(e, true),
    onPointerCancel: (e: PointerEvent<HTMLElement>) => finish(e, false),
    onKeyDown,
    onDoubleClick: reset,
  };

  return { containerRef, containerStyle, width, dragging, handleProps };
}
