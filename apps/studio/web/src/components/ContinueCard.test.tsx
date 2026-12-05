// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ContinueCard } from './ContinueCard';

describe('ContinueCard', () => {
  it('names the unfinished stage and resumes the agent on a press', async () => {
    const onContinue = vi.fn().mockResolvedValue(undefined);
    render(<ContinueCard stageLabel="Build" agentName="Claude Code" onContinue={onContinue} />);
    expect(screen.getByText(/is not finished and nothing is running/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('shows why it could not continue', async () => {
    render(<ContinueCard stageLabel="Build" agentName="Claude Code" onContinue={() => Promise.reject(new Error('Pick a coding agent first.'))} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Pick a coding agent first.'));
  });
});
