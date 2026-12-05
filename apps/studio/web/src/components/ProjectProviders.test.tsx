// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), setProjectProviders: vi.fn(), providerKeys: vi.fn(), models: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { ProjectProviders } from './ProjectProviders';

const providers = [
  { id: 'openai', label: 'OpenAI', secretName: 'OPENAI_API_KEY', local: false, openaiCompatible: false, baseUrl: null },
  { id: 'groq', label: 'Groq', secretName: 'GROQ_API_KEY', local: false, openaiCompatible: true, baseUrl: 'https://api.groq.com/openai/v1' },
];
const OPENAI = { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
const GROQ = { provider: 'groq', model: 'llama-3', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' };

beforeEach(() => {
  vi.resetAllMocks();
  api.config.mockResolvedValue({ engines: [{ id: 'camunda', label: 'Camunda', runtimes: [], versions: [], defaultVersion: null, ownPage: false, agentic: { minVersion: '8.8', providers } }], agents: [], selectedAgent: null });
  api.providerKeys.mockResolvedValue({});
  api.setProjectProviders.mockResolvedValue({});
});

describe('ProjectProviders', () => {
  it('shows nothing for a workflow without an AI agent, or before the choice', () => {
    const { container, rerender } = render(<ProjectProviders slug="p" agentic={null} onChanged={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ProjectProviders slug="p" agentic={{ enabled: false }} onChanged={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists the main provider and the backups in order, read only', async () => {
    render(<ProjectProviders slug="p" agentic={{ enabled: true, ...OPENAI, providers: [OPENAI, GROQ] }} onChanged={() => undefined} />);
    await vi.waitFor(() => expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Main: OpenAI, gpt-x', 'Backup 1: Groq, llama-3']));
    expect(screen.queryByLabelText('Model')).not.toBeInTheDocument();
  });

  it('reads a choice made before backups existed as one main provider', async () => {
    render(<ProjectProviders slug="p" agentic={{ enabled: true, ...OPENAI }} onChanged={() => undefined} />);
    await vi.waitFor(() => expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Main: OpenAI, gpt-x']));
  });

  it('changes the order for the next run and says when it takes effect', async () => {
    const onChanged = vi.fn();
    render(<ProjectProviders slug="loan" agentic={{ enabled: true, ...OPENAI, providers: [OPENAI, GROQ] }} onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: 'Change for the next run' }));
    expect(screen.getByText(/Takes effect at your next message/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Move Backup 1 up' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use this order for the next run' }));
    expect(api.setProjectProviders).toHaveBeenCalledWith('loan', [GROQ, OPENAI]);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('keeps the main provider: the last row cannot be removed', async () => {
    render(<ProjectProviders slug="p" agentic={{ enabled: true, ...OPENAI }} onChanged={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Change for the next run' }));
    expect(await screen.findByRole('button', { name: 'Remove Main provider' })).toBeDisabled();
  });

  it('shows the refusal in words and stays open', async () => {
    api.setProjectProviders.mockRejectedValue(new Error('The secret name X is already used by another provider.'));
    render(<ProjectProviders slug="p" agentic={{ enabled: true, ...OPENAI, providers: [OPENAI, GROQ] }} onChanged={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Change for the next run' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Move Backup 1 up' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use this order for the next run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already used');
    expect(screen.getByRole('button', { name: 'Use this order for the next run' })).toBeInTheDocument();
  });

  it('says why the button is off: nothing changed, or a model is missing', async () => {
    render(<ProjectProviders slug="p" agentic={{ enabled: true, ...OPENAI, providers: [OPENAI, GROQ] }} onChanged={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Change for the next run' }));
    expect(screen.getByText(/Nothing to save yet/)).toBeInTheDocument();
    await userEvent.clear((await screen.findAllByLabelText('Model'))[1]);
    expect(screen.getByText('Choose a model for Backup 1 first.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use this order for the next run' })).toBeDisabled();
  });
});
