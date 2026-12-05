// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QuickReplies } from './QuickReplies';

const choices = [
  { label: 'B. Three retries', reply: 'B. Three retries', recommended: true },
  { label: 'A. One retry', reply: 'A. One retry', recommended: false },
];

describe('QuickReplies', () => {
  it('shows the recommended option first and sends its words as the persons own reply', async () => {
    const onReply = vi.fn().mockResolvedValue(undefined);
    render(<QuickReplies agentName="Claude Code" choices={choices} onReply={onReply} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('B. Three retries (recommended)');
    await userEvent.click(buttons[0]);
    expect(onReply).toHaveBeenCalledWith('B. Three retries');
    expect(screen.queryByRole('button', { name: 'Use the recommendation' })).not.toBeInTheDocument();
  });

  it('falls back to the generic recommendation when no option is marked', async () => {
    const onReply = vi.fn().mockResolvedValue(undefined);
    render(<QuickReplies agentName="Claude Code" choices={[]} onReply={onReply} />);
    await userEvent.click(screen.getByRole('button', { name: 'Use the recommendation' }));
    expect(onReply).toHaveBeenCalledWith('recommended');
  });

  it('accepts all recommendations for an interview', async () => {
    const onReply = vi.fn().mockResolvedValue(undefined);
    render(<QuickReplies agentName="Claude Code" choices={[]} all onReply={onReply} />);
    await userEvent.click(screen.getByRole('button', { name: 'Accept all recommendations' }));
    expect(onReply).toHaveBeenCalledWith('accept all recommendations');
  });

  it('shows why a reply could not be sent', async () => {
    render(<QuickReplies agentName="Claude Code" choices={choices} onReply={() => Promise.reject(new Error('Choose your coding agent first.'))} />);
    await userEvent.click(screen.getAllByRole('button')[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose your coding agent first.');
  });

  it('lets the person type their own option when none of the offered ones fits, and sends it as their own words', async () => {
    const onReply = vi.fn().mockResolvedValue(undefined);
    render(<QuickReplies agentName="Claude Code" choices={choices} onReply={onReply} />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Other: type your own option' }));
    const send = screen.getByRole('button', { name: 'Send my answer' });
    expect(send).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Your own answer' }), '  Use two retries, then stop  ');
    await userEvent.click(send);
    expect(onReply).toHaveBeenCalledWith('Use two retries, then stop');
    await vi.waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
  });

  it('sends the typed answer with Enter and keeps what was typed when the send fails', async () => {
    render(<QuickReplies agentName="Claude Code" choices={choices} onReply={() => Promise.reject(new Error('Choose your coding agent first.'))} />);
    await userEvent.click(screen.getByRole('button', { name: 'Other: type your own option' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Your own answer' }), 'My answer{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose your coding agent first.');
    expect(screen.getByRole('textbox', { name: 'Your own answer' })).toHaveValue('My answer');
  });

  it('tells the person plainly to type their own answer when the question has no ready-made options', () => {
    render(<QuickReplies agentName="Claude Code" choices={[]} onReply={vi.fn()} />);
    expect(screen.getByText(/no ready-made options for this question/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Other: type your own option' })).toBeInTheDocument();
  });
});
