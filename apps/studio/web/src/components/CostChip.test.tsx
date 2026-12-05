// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ project: vi.fn(), cost: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import type { CostReport } from '../../../shared/types';
import { CostChip, providerOf } from './CostChip';
import { CostCard } from './outputs/MigrationReportView';

const tokens = { input: 1500, output: 500, cacheRead: 1000, cacheWrite: 0 };

beforeEach(() => {
  localStorage.clear();
  api.project.mockResolvedValue({ model: { agent: 'Claude Code', id: 'claude-sonnet-5-5' } });
  api.cost.mockResolvedValue({ available: true, tokens, usd: 1.234 });
});

describe('CostChip', () => {
  it('shows provider, model, tokens and cost of the project in the route, linking to its usage', async () => {
    render(<CostChip route={{ name: 'project', slug: 'loan' }} />);
    const chip = await screen.findByRole('link', { name: 'Token and cost monitoring' });
    expect(chip).toHaveAttribute('href', '#/usage/loan');
    expect(await screen.findByText('Anthropic · claude-sonnet-5-5')).toBeInTheDocument();
    expect(await screen.findByText('3.0k tok · $1.23')).toBeInTheDocument();
    expect(api.cost).toHaveBeenCalledWith('loan');
  });

  it('shows nothing on a page that is not about a project, even after a project was opened', async () => {
    const { unmount } = render(<CostChip route={{ name: 'project', slug: 'loan' }} />);
    await screen.findByRole('link', { name: 'Token and cost monitoring' });
    unmount();
    for (const route of [{ name: 'settings' }, { name: 'projects' }] as const) {
      const { container, unmount: done } = render(<CostChip route={route} />);
      expect(container).toBeEmptyDOMElement();
      done();
    }
  });

  it('takes the model from the usage records when the agent does not report one itself (Codex)', async () => {
    api.project.mockResolvedValue({ model: null });
    api.cost.mockResolvedValue({ available: true, agents: ['Codex CLI'], tokens, usd: null, byModel: [{ model: 'gpt-6-luna', tokens, usd: null, priceSource: null }] });
    render(<CostChip route={{ name: 'project', slug: 'loan' }} />);
    expect(await screen.findByText('OpenAI · gpt-6-luna')).toBeInTheDocument();
    expect(await screen.findByText('3.0k tok · price unknown')).toBeInTheDocument();
  });

  it('marks a cost that leaves out a model with no known price', async () => {
    api.cost.mockResolvedValue({ available: true, agents: ['Codex CLI'], tokens, usd: 2, byModel: [{ model: 'a', tokens, usd: 2, priceSource: 'table' }, { model: 'b', tokens, usd: null, priceSource: null }] });
    render(<CostChip route={{ name: 'project', slug: 'loan' }} />);
    expect(await screen.findByText('3.0k tok · $2.00+')).toBeInTheDocument();
  });

  it('names the provider from the model id', () => {
    expect(providerOf('gpt-5', 'Codex')).toBe('OpenAI');
    expect(providerOf('gemini-2.5-pro', 'Antigravity')).toBe('Google');
    expect(providerOf('x-model', 'Cursor')).toBe('Cursor');
  });
});

const used = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 };
const report: CostReport = {
  available: true, estimated: true, tokens: used, usd: 12, agents: ['Claude Code'], customPrices: false, sessions: 1, unpricedModels: [], pricesReadAt: '2026-11-11', pricesSource: 'https://example.test',
  byModel: [], byStage: [{ id: 'a', label: 'Process diagram', tokens: used, usd: 12, conversation: { average: 120_000, largest: 250_000, rebuilds: 2 } }],
  helpers: { tokens: used, usd: 4 },
};

describe('CostCard', () => {
  it('says in plain words that the total includes the helpers', () => {
    render(<CostCard cost={report} />);
    expect(screen.getByText(/includes the helpers the agent started: \$4\.00/i)).toBeInTheDocument();
    expect(screen.getByText(/older totals/i)).toBeInTheDocument();
  });

  it('keeps how much each request carried behind a closed Technical details', () => {
    render(<CostCard cost={report} />);
    const details = screen.getByText('Technical details').closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('Process diagram');
    expect(details).toHaveTextContent('120,000');
    expect(details).toHaveTextContent('250,000');
  });

  it('shows neither when the agent records no such thing', () => {
    render(<CostCard cost={{ ...report, helpers: undefined, byStage: [{ id: 'a', label: 'Process diagram', tokens: used, usd: 12 }] }} />);
    expect(screen.queryByText(/helpers/i)).toBeNull();
    expect(screen.queryByText('Technical details')).toBeNull();
  });
});
