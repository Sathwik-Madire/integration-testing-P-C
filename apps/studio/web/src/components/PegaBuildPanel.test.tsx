// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const pegaBuild = vi.hoisted(() => vi.fn());
vi.mock('../api/client', () => ({ api: { pegaBuild, models: vi.fn(), providerKeys: vi.fn(), modelProviders: vi.fn() }, ApiError: class ApiError extends Error {} }));
// Made-up engine names on purpose: the panel must show whatever the registry declares, not names it knows.
const TARGETS = vi.hoisted(() => [
  { id: 'alpha', label: 'Alpha 8', startsFrom: 'x', versions: ['8.8', '8.9'].map((id) => ({ id, label: id })), defaultVersion: '8.9', agentic: { minVersion: '8.8', providers: [{ id: 'openai', label: 'OpenAI', secretName: 'OPENAI_API_KEY', local: false }] } },
  { id: 'beta', label: 'Beta 7', startsFrom: 'x', versions: [{ id: '7.24.0', label: '7.24.0' }], defaultVersion: '7.24.0', agentic: null },
]);
vi.mock('../hooks/useConfig', () => ({ useConfig: () => ({ engines: TARGETS, pegaTargets: TARGETS }) }));

import { PegaBuildPanel } from './PegaBuildPanel';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});
afterEach(() => vi.clearAllMocks());

describe('PegaBuildPanel', () => {
  it('asks to approve the plan first and shows no button before that', () => {
    render(<PegaBuildPanel slug="cable" target="alpha" approved={false} onStarted={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /^Build/ })).toBeNull();
    expect(screen.getByText(/Approve the implementation plan first/)).toBeTruthy();
  });

  it('names the chosen target on the button and asks that engine\'s version and the agentic question, then posts the choice', async () => {
    pegaBuild.mockResolvedValue({ slug: 'cable', name: 'Cable', created: true });
    const started = vi.fn();
    render(<PegaBuildPanel slug="cable" target="alpha" approved onStarted={started} />);
    await userEvent.click(screen.getByRole('button', { name: 'Build on Alpha 8' }));
    expect(screen.getByText('Which Alpha 8 version?')).toBeTruthy();
    expect(screen.queryByRole('radio', { name: '7.24.0' })).toBeNull();
    expect(screen.queryByText('What do you want to build on?')).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: '8.8' }));
    await userEvent.click(screen.getByRole('radio', { name: 'No' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(started).toHaveBeenCalled());
    expect(pegaBuild).toHaveBeenCalledWith('cable', { engineVersion: '8.8', agentic: { enabled: false } });
  });

  it('shows only the versions of an engine that has no agentic option, hides the question and sends no agentic choice', async () => {
    pegaBuild.mockResolvedValue({ slug: 'cable', name: 'Cable', created: true });
    const started = vi.fn();
    render(<PegaBuildPanel slug="cable" target="beta" approved onStarted={started} />);
    await userEvent.click(screen.getByRole('button', { name: 'Build on Beta 7' }));
    expect(screen.queryByText('Should the workflow use an AI agent?')).toBeNull();
    expect(screen.queryByRole('radio', { name: '8.8' })).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: '7.24.0' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(started).toHaveBeenCalled());
    expect(pegaBuild).toHaveBeenCalledWith('cable', { engineVersion: '7.24.0' });
  });

  it('asks a project with no target to choose one: nothing is preselected and Start waits for it', async () => {
    pegaBuild.mockResolvedValue({ slug: 'cable', name: 'Cable', created: true });
    render(<PegaBuildPanel slug="cable" target={null} approved onStarted={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Build' }));
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios.map((r) => r.checked)).toEqual([false, false]);
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: 'Beta 7' }));
    await userEvent.click(screen.getByRole('radio', { name: '7.24.0' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(pegaBuild).toHaveBeenCalled());
    expect(pegaBuild).toHaveBeenCalledWith('cable', { target: 'beta', engineVersion: '7.24.0' });
  });

  it('shows a refusal from the server in the dialog and does not reload', async () => {
    const { ApiError } = await import('../api/client');
    pegaBuild.mockRejectedValue(new ApiError('Approve the implementation plan first.'));
    const started = vi.fn();
    render(<PegaBuildPanel slug="cable" target="alpha" approved onStarted={started} />);
    await userEvent.click(screen.getByRole('button', { name: 'Build on Alpha 8' }));
    await userEvent.click(screen.getByRole('radio', { name: 'No' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(screen.getByText('Approve the implementation plan first.')).toBeTruthy());
    expect(started).not.toHaveBeenCalled();
  });
});
