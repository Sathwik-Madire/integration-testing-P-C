// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PermissionCard } from './PermissionCard';

const base = { title: 'Install or download software', explanation: 'The agent wants to download packages. Nothing is installed until you say yes.', command: 'npm install', note: null };

describe('PermissionCard', () => {
  it('asks in plain words with two buttons, and keeps the command behind Technical details', () => {
    render(<PermissionCard {...base} status="pending" onDecide={vi.fn()} />);
    expect(screen.getByRole('heading', { name: /Install or download software/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
    const details = screen.getByText('Technical details').closest('details')!;
    expect(details.open).toBe(false);
    expect(details).toHaveTextContent('npm install');
    expect(screen.queryByText(/sandbox|writable_roots/)).not.toBeInTheDocument();
  });

  it('sends Accept and Decline', async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    render(<PermissionCard {...base} status="pending" onDecide={onDecide} />);
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(onDecide).toHaveBeenLastCalledWith('allow');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onDecide).toHaveBeenLastCalledWith('decline');
  });

  it('shows why it could not record the answer', async () => {
    render(<PermissionCard {...base} status="pending" onDecide={() => Promise.reject(new Error('That question was already answered.'))} />);
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('That question was already answered.'));
  });

  it.each([['allowed', /You accepted/], ['declined', /You declined/]] as const)('once %s it shows the answer and no buttons', (status, text) => {
    render(<PermissionCard {...base} status={status} onDecide={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent(text);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says honestly what an agent that cannot take the permission can do', () => {
    render(<PermissionCard {...base} status="pending" note="Cursor keeps its own list of blocked commands that Studio cannot change from here." onDecide={vi.fn()} />);
    expect(screen.getByText(/keeps its own list of blocked commands/)).toBeInTheDocument();
  });
});
