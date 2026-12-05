// @vitest-environment jsdom
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useChatHidden } from '../hooks/useChatHidden';
import { storageKey } from '../state/store';
import { ChatToggle } from './ChatToggle';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function Harness({ count, waiting = false }: { count: number; waiting?: boolean }) {
  const chat = useChatHidden(count, waiting);
  return (
    <>
      <ChatToggle hidden={chat.hidden} onToggle={() => chat.setHidden(!chat.hidden)} unread={chat.unread} needsYou={chat.needsYou} controls="panel" />
      <div id="panel" hidden={chat.hidden}>chat</div>
    </>
  );
}

describe('ChatToggle', () => {
  it('hides and restores the chat, saying which on the button', async () => {
    render(<Harness count={1} />);
    const button = screen.getByRole('button', { name: 'Hide chat' });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(button);
    expect(screen.getByRole('button', { name: 'Show chat' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('chat')).not.toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Show chat' }));
    expect(screen.getByText('chat')).toBeVisible();
  });

  it('remembers the choice for the next visit, and defaults to shown', async () => {
    const first = render(<Harness count={0} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hide chat' }));
    first.unmount();
    render(<Harness count={0} />);
    expect(screen.getByRole('button', { name: 'Show chat' })).toBeInTheDocument();
    expect(localStorage.getItem(storageKey('chat-hidden'))).toBe('1');
  });

  it('works when storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<Harness count={0} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hide chat' }));
    expect(screen.getByRole('button', { name: 'Show chat' })).toBeInTheDocument();
  });

  it('counts new messages while hidden and clears the count when shown', async () => {
    const { rerender } = render(<Harness count={2} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hide chat' }));
    expect(screen.queryByTestId('chat-badge')).not.toBeInTheDocument();
    rerender(<Harness count={4} />);
    expect(screen.getByTestId('chat-badge')).toHaveTextContent('2');
    expect(screen.getByRole('button', { name: 'Show chat, 2 new messages' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Show chat/ }));
    expect(screen.queryByTestId('chat-badge')).not.toBeInTheDocument();
  });

  it('marks a waiting question or approval on the hidden toggle', async () => {
    const { rerender } = render(<Harness count={1} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hide chat' }));
    rerender(<Harness count={1} waiting />);
    expect(screen.getByRole('button', { name: 'Show chat, waiting for you' })).toBeInTheDocument();
    expect(screen.getByTestId('chat-badge')).toHaveTextContent('!');
  });

  it('asks the panels to refit after a toggle', async () => {
    const resized = vi.fn();
    window.addEventListener('resize', resized);
    const { result } = renderHook(() => useChatHidden(0, false));
    act(() => result.current.setHidden(true));
    await vi.waitFor(() => expect(resized).toHaveBeenCalled());
    window.removeEventListener('resize', resized);
  });
});
