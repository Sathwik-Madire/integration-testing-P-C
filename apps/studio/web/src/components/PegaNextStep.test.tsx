// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ pegaPlan: vi.fn(), pegaPlanApprove: vi.fn(), config: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));

import { PegaNextStep } from './PegaNextStep';

beforeEach(() => {
  api.config.mockResolvedValue({ engines: [], agents: [], selectedAgent: 'claude' });
});

describe('PegaNextStep', () => {
  it('offers to approve a written plan, in the chat, and reloads after approving', async () => {
    api.pegaPlan.mockResolvedValue({ state: 'review', text: 'x', interview: null, interviewRequired: false });
    api.pegaPlanApprove.mockResolvedValue({ state: 'approved' });
    render(<PegaNextStep slug="cable-1" target={null} busy={false} onStarted={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve plan' }));
    expect(api.pegaPlanApprove).toHaveBeenCalledWith('cable-1');
    await waitFor(() => expect(api.pegaPlan.mock.calls.length).toBeGreaterThan(1));
  });

  it('shows the server reason when the plan cannot be approved yet', async () => {
    api.pegaPlan.mockResolvedValue({ state: 'review', text: 'x', interview: null, interviewRequired: true });
    const { ApiError } = await import('../api/client');
    api.pegaPlanApprove.mockRejectedValue(new ApiError('Answer every question first.'));
    render(<PegaNextStep slug="cable-2" target={null} busy={false} onStarted={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve plan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Answer every question first.');
  });

  it('shows nothing before a plan exists', async () => {
    api.pegaPlan.mockResolvedValue({ state: 'none', text: null, interview: null, interviewRequired: false });
    const { container } = render(<PegaNextStep slug="cable-3" target={null} busy={false} onStarted={vi.fn()} />);
    await waitFor(() => expect(api.pegaPlan).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
