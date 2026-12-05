// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSplitter } from '../components/ChatToggle';
import { storageKey } from '../state/store';
import { CHAT_WIDTH, chatLimits, clampChatWidth, useChatWidth } from './useChatWidth';

// jsdom has no PointerEvent: a mouse event that also carries the pointer id.
class FakePointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}
Object.defineProperty(window, 'PointerEvent', { configurable: true, value: FakePointerEvent });

const KEY = storageKey(CHAT_WIDTH.storageName);
const { default: DEFAULT, step, bigStep } = CHAT_WIDTH;
/** Screens of different sizes: no expectation spells a limit out, each is derived from these and the config. */
const SCREENS = [1000, 1400, 1920];

function Harness({ wide = true, hidden = false }: { wide?: boolean; hidden?: boolean }) {
  const w = useChatWidth(wide && !hidden);
  return (
    <div ref={w.containerRef} style={w.containerStyle} data-testid="box">
      <nav data-testid="steps">steps</nav>
      <div>content</div>
      {wide && !hidden && <ChatSplitter handleProps={w.handleProps} dragging={w.dragging} />}
    </div>
  );
}

const setScreen = (w: number) => { Object.defineProperty(window, 'innerWidth', { configurable: true, value: w }); };
const variable = () => screen.getByTestId('box').style.getPropertyValue('--chat-width');
const px = (n: number) => `${n}px`;
const handle = () => screen.getByRole('separator');

beforeEach(() => { setScreen(SCREENS[1]); localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); document.body.removeAttribute('style'); });

describe.each(SCREENS)('with a %ipx area', (screenWidth) => {
  const { min, max } = chatLimits(screenWidth);
  beforeEach(() => setScreen(screenWidth));

  it('has limits that follow the config', () => {
    expect(min).toBe(CHAT_WIDTH.min);
    expect(max).toBeLessThanOrEqual(Math.round(screenWidth * CHAT_WIDTH.maxShare));
    expect(screenWidth - max).toBeGreaterThanOrEqual(CHAT_WIDTH.minContent);
    expect(max).toBeGreaterThanOrEqual(min);
  });

  it('clamps a width into the limits, and a bad one to the default', () => {
    expect(clampChatWidth(min - 1, screenWidth)).toBe(min);
    expect(clampChatWidth(max + 1, screenWidth)).toBe(max);
    expect(clampChatWidth(min + 1, screenWidth)).toBe(min + 1);
    expect(clampChatWidth(Number.NaN, screenWidth)).toBe(DEFAULT);
  });

  it('is a focusable vertical separator showing its limits and the width', () => {
    render(<Harness />);
    expect(handle()).toHaveAttribute('aria-orientation', 'vertical');
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT));
    expect(handle()).toHaveAttribute('aria-valuemin', String(min));
    expect(handle()).toHaveAttribute('aria-valuemax', String(max));
    expect(handle()).toHaveAttribute('tabindex', '0');
    expect(handle()).toHaveAttribute('title', 'Drag to resize the chat');
    expect(handle()).toHaveAccessibleName('Chat width');
    expect(variable()).toBe(px(DEFAULT));
  });

  it('resizes with the arrow keys (left is wider), Shift for big steps, Home and End for the limits, and keeps it', () => {
    render(<Harness />);
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    expect(variable()).toBe(px(DEFAULT + step));
    fireEvent.keyDown(handle(), { key: 'ArrowLeft', shiftKey: true });
    expect(variable()).toBe(px(DEFAULT + step + bigStep));
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(variable()).toBe(px(DEFAULT + bigStep));
    fireEvent.keyDown(handle(), { key: 'ArrowRight', shiftKey: true });
    expect(variable()).toBe(px(DEFAULT));
    fireEvent.keyDown(handle(), { key: 'End' });
    expect(variable()).toBe(px(max));
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    expect(variable()).toBe(px(max));
    expect(localStorage.getItem(KEY)).toBe(String(max));
    fireEvent.keyDown(handle(), { key: 'Home' });
    expect(variable()).toBe(px(min));
    fireEvent.keyDown(handle(), { key: 'ArrowRight' });
    expect(variable()).toBe(px(min));
  });

  it('goes back to the default on a double-click', () => {
    render(<Harness />);
    fireEvent.keyDown(handle(), { key: 'End' });
    fireEvent.doubleClick(handle());
    expect(variable()).toBe(px(DEFAULT));
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('clamps a kept width that is too wide or too narrow for this area', () => {
    localStorage.setItem(KEY, String(screenWidth * 2));
    const first = render(<Harness />);
    expect(variable()).toBe(px(max));
    first.unmount();
    localStorage.setItem(KEY, '1');
    render(<Harness />);
    expect(variable()).toBe(px(min));
  });

  it('drags with the pointer: live width, capture taken and released, no text selection meanwhile', () => {
    render(<Harness />);
    const el = handle();
    const setCapture = vi.fn();
    const release = vi.fn();
    Object.assign(el, { setPointerCapture: setCapture, releasePointerCapture: release });
    const x = screenWidth;
    const pull = Math.min(step, max - DEFAULT);
    document.body.style.cursor = 'wait';
    fireEvent.pointerDown(el, { pointerId: 7, clientX: x, button: 0 });
    expect(setCapture).toHaveBeenCalledWith(7);
    expect(document.body.style.userSelect).toBe('none');
    expect(document.body.style.cursor).toBe('col-resize');
    fireEvent.pointerMove(el, { pointerId: 7, clientX: x - pull });
    expect(variable()).toBe(px(DEFAULT + pull));
    fireEvent.pointerMove(el, { pointerId: 7, clientX: x + screenWidth });
    expect(variable()).toBe(px(min));
    fireEvent.pointerMove(el, { pointerId: 7, clientX: x - screenWidth });
    expect(variable()).toBe(px(max));
    fireEvent.pointerMove(el, { pointerId: 7, clientX: x - pull });
    fireEvent.pointerUp(el, { pointerId: 7, clientX: x - pull });
    expect(release).toHaveBeenCalledWith(7);
    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.cursor).toBe('wait');
    expect(handle()).toHaveAttribute('aria-valuenow', String(DEFAULT + pull));
    expect(localStorage.getItem(KEY)).toBe(String(DEFAULT + pull));
  });

  it('puts the old width back when a drag is cancelled, and restores the page when it goes away mid-drag', () => {
    const { unmount } = render(<Harness />);
    fireEvent.pointerDown(handle(), { pointerId: 1, clientX: screenWidth, button: 0 });
    fireEvent.pointerMove(handle(), { pointerId: 1, clientX: screenWidth - step });
    expect(variable()).toBe(px(DEFAULT + step));
    fireEvent.pointerCancel(handle(), { pointerId: 1 });
    expect(variable()).toBe(px(DEFAULT));
    expect(document.body.style.userSelect).toBe('');
    fireEvent.pointerDown(handle(), { pointerId: 2, clientX: screenWidth, button: 0 });
    expect(document.body.style.cursor).toBe('col-resize');
    unmount();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });
});

describe('the chat splitter, beyond one screen size', () => {
  it('clamps again when the window shrinks and widens again', () => {
    const [small, , big] = SCREENS;
    const wanted = chatLimits(big).max;
    localStorage.setItem(KEY, String(wanted));
    setScreen(small);
    render(<Harness />);
    expect(variable()).toBe(px(chatLimits(small).max));
    setScreen(big);
    fireEvent(window, new Event('resize'));
    expect(variable()).toBe(px(wanted));
  });

  it('uses the measured size of the area and of the steps column, not a guess', () => {
    const area = SCREENS[1];
    const steps = Math.round(area / 5);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const id = this.getAttribute('data-testid');
      const width = id === 'box' ? area : id === 'steps' ? steps : 0;
      return { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    setScreen(SCREENS[0]);
    render(<Harness />);
    const { max } = chatLimits(area, steps);
    expect(max).toBeLessThan(chatLimits(area).max);
    expect(area - steps - max).toBeGreaterThanOrEqual(CHAT_WIDTH.minContent);
    expect(handle()).toHaveAttribute('aria-valuemax', String(max));
    fireEvent.keyDown(handle(), { key: 'End' });
    expect(variable()).toBe(px(max));
  });

  it('ignores a kept value that is not a number', () => {
    localStorage.setItem(KEY, 'wide');
    render(<Harness />);
    expect(variable()).toBe(px(DEFAULT));
  });

  it('still works when the browser refuses storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<Harness />);
    expect(variable()).toBe(px(DEFAULT));
    fireEvent.keyDown(handle(), { key: 'ArrowLeft' });
    expect(variable()).toBe(px(DEFAULT + step));
  });

  it('is absent when the chat is hidden or the screen is narrow, and publishes no width then', () => {
    const { rerender } = render(<Harness hidden />);
    expect(screen.queryByRole('separator')).toBeNull();
    expect(variable()).toBe('');
    rerender(<Harness wide={false} />);
    expect(screen.queryByRole('separator')).toBeNull();
    expect(variable()).toBe('');
    rerender(<Harness />);
    expect(handle()).toBeInTheDocument();
  });
});
