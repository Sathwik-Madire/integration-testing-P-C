// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HubCredentials } from './HubCredentials';

const io = (status: Record<string, 'found' | 'restart' | 'missing'>) => ({
  status: vi.fn().mockResolvedValue(status),
  save: vi.fn().mockImplementation(async (name: string) => ({ name, state: 'restart' })),
  remove: vi.fn().mockImplementation(async (name: string) => ({ name, state: 'missing' })),
});

describe('HubCredentials', () => {
  it('shows only a field and Save for a credential that is not set, and no Revoke', async () => {
    render(<HubCredentials io={io({ ORKEST_HUB_CLIENT_ID: 'missing', ORKEST_HUB_CLIENT_SECRET: 'missing' })} />);
    expect(await screen.findByLabelText(/Client ID \(ORKEST_HUB_CLIENT_ID\)/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Save' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
  });

  it('sends the value once, then shows only the name and Revoke, never the value', async () => {
    const fake = io({ ORKEST_HUB_CLIENT_ID: 'missing', ORKEST_HUB_CLIENT_SECRET: 'found' });
    render(<HubCredentials io={fake} />);
    await userEvent.type(await screen.findByLabelText(/Client ID/), 'a-made-up-client-id');
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(fake.save).toHaveBeenCalledWith('ORKEST_HUB_CLIENT_ID', 'a-made-up-client-id'));
    expect(await screen.findAllByRole('button', { name: 'Revoke' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(document.body.textContent).not.toContain('a-made-up-client-id');
  });

  it('asks before revoking, and a revoked credential asks for the value again', async () => {
    const fake = io({ ORKEST_HUB_CLIENT_ID: 'found', ORKEST_HUB_CLIENT_SECRET: 'found' });
    render(<HubCredentials io={fake} />);
    await userEvent.click((await screen.findAllByRole('button', { name: 'Revoke' }))[0]);
    expect(fake.remove).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
    await waitFor(() => expect(fake.remove).toHaveBeenCalledWith('ORKEST_HUB_CLIENT_ID'));
    expect(await screen.findByLabelText(/Client ID/)).toBeInTheDocument();
  });
});
