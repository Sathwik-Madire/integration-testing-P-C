// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxStatusLine } from './SandboxStatusLine';

const api = vi.hoisted(() => ({ sandboxStatus: vi.fn(), prepareSandbox: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

beforeEach(() => { api.sandboxStatus.mockReset(); api.prepareSandbox.mockReset(); });
afterEach(() => vi.useRealTimers());

describe('SandboxStatusLine', () => {
  it('asks to save first, and does not ask the server, while the settings are not saved', () => {
    render(<SandboxStatusLine saved={false} />);
    expect(screen.getByText(/Save to create this protected environment automatically/)).toBeInTheDocument();
    expect(api.sandboxStatus).not.toHaveBeenCalled();
  });

  it('shows nothing when the agent does not use a protected environment', async () => {
    api.sandboxStatus.mockResolvedValue({ state: 'off', message: 'off' });
    const { container } = render(<SandboxStatusLine saved />);
    await vi.waitFor(() => expect(api.sandboxStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('shows that it is ready', async () => {
    api.sandboxStatus.mockResolvedValue({ state: 'ready', message: 'The protected environment is ready.' });
    render(<SandboxStatusLine saved />);
    expect(await screen.findByRole('status')).toHaveTextContent('The protected environment is ready.');
  });

  it('shows progress while it is being made, checks again every few seconds, and shows ready when done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.sandboxStatus.mockResolvedValueOnce({ state: 'preparing', message: 'Creating the protected environment.' });
    render(<SandboxStatusLine saved />);
    expect(await screen.findByText('Creating the protected environment.')).toBeInTheDocument();
    api.sandboxStatus.mockResolvedValue({ state: 'ready', message: 'The protected environment is ready.' });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(screen.getByText('The protected environment is ready.')).toBeInTheDocument();
  });

  it('says why it failed and tries again on request', async () => {
    api.sandboxStatus.mockResolvedValue({ state: 'failed', message: 'The protected environment could not be prepared: WSL is not installed' });
    api.prepareSandbox.mockResolvedValue({ state: 'preparing', message: 'Creating the protected environment.' });
    render(<SandboxStatusLine saved />);
    expect(await screen.findByText(/WSL is not installed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(api.prepareSandbox).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Creating the protected environment.')).toBeInTheDocument();
  });

  it('offers to prepare it now when it has not been made yet', async () => {
    api.sandboxStatus.mockResolvedValue({ state: 'idle', message: 'Not prepared yet.' });
    render(<SandboxStatusLine saved />);
    expect(await screen.findByRole('button', { name: 'Prepare now' })).toBeInTheDocument();
  });
});
