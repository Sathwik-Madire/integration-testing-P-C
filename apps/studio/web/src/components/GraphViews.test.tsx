// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReqGraph } from '../lib/reqGraph';

const api = vi.hoisted(() => ({ requirementsGraph: vi.fn(), pegaEdge: vi.fn(), pegaFacts: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@xyflow/react', async () => await import('../test-xyflow'));

import { ApiError } from '../api/client';
import { act } from 'react';
import { publishAddedFacts } from '../hooks/useAddedFacts';
import { GraphCanvas } from './PegaPage';
import { graphProblem, ReqGraphView } from './ReqGraphView';

const src = (confidence: number, fragment: string) => ({ ref: 'S1', page: 3, fragment, confidence });
const graph: ReqGraph = {
  meta: { projectName: 'Loan', sources: [{ id: 'S1', name: 'brd.md' }] },
  nodes: [
    { id: 'A1', type: 'actor', label: 'Clerk', sources: [src(0.9, 'The clerk')] },
    { id: 'R1', type: 'step', seq: 1, summary: 'Take the request', actors: ['A1'], rules: ['Requests need an ID'], sources: [src(0.95, 'Clerk takes the request')] },
    { id: 'R2', type: 'step', seq: 2, summary: 'Approve it', actors: ['A1'], openItems: [{ text: 'Who approves large loans?', severity: 'blocking' }], sources: [src(0.5, 'Manager approves')], resolutionStatus: 'unresolved' },
    { id: 'D1', type: 'decision', label: 'Is it large?', sources: [src(0.8, 'Large loans')] },
  ],
  edges: [{ from: 'R2', to: 'D1', rel: 'requires-decision' }],
};

beforeEach(() => { api.requirementsGraph.mockReset(); api.pegaFacts.mockReset(); api.pegaFacts.mockResolvedValue({ steps: [], facts: [] }); });

describe('ReqGraphView', () => {
  it('says it is reading, then shows the counts in words and the cards', async () => {
    api.requirementsGraph.mockResolvedValue(graph);
    render(<ReqGraphView slug="loan" />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading the graph…');
    expect(await screen.findByText('2 steps · 1 person or system · 1 decision')).toBeInTheDocument();
    expect(screen.getByText('Take the request')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open in a new page/ })).toHaveAttribute('href', '#/graph/loan');
  });

  it('explains an empty or missing graph in plain words', async () => {
    api.requirementsGraph.mockResolvedValue({ ...graph, nodes: [], edges: [] });
    const first = render(<ReqGraphView slug="loan" />);
    expect(await screen.findByText(/no requirements were found/)).toBeInTheDocument();
    first.unmount();
    expect(graphProblem(new ApiError('The requirements graph is not ready yet.'))).toBe('The requirements graph is not ready yet. It appears here once your documents have been read.');
    expect(graphProblem(new ApiError('This graph is too large to show here.'))).toBe('This graph is too large to show here.');
    expect(graphProblem(new Error('boom'))).toMatch(/could not be shown. Reload the page/);
  });

  it('fades what a filter does not match and says how many are shown', async () => {
    api.requirementsGraph.mockResolvedValue(graph);
    render(<ReqGraphView slug="loan" />);
    await screen.findByText('Take the request');
    await userEvent.click(screen.getByRole('button', { name: 'Decisions' }));
    expect(screen.getByRole('status', { name: '' })).toBeDefined();
    expect(screen.getByText('1 of 4 shown')).toBeInTheDocument();
    expect(document.querySelector('[data-node="D1"]')).toHaveAttribute('data-state', 'normal');
    expect(document.querySelector('[data-node="R1"]')).toHaveAttribute('data-state', 'faded');
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.queryByText(/shown/)).not.toBeInTheDocument();
  });

  it('filters by how sure the sources are, by status and by search', async () => {
    api.requirementsGraph.mockResolvedValue(graph);
    render(<ReqGraphView slug="loan" />);
    await screen.findByText('Take the request');
    await userEvent.selectOptions(screen.getByLabelText('How sure'), 'low');
    expect(screen.getByText('1 of 4 shown')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('How sure'), 'all');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'open');
    expect(screen.getByText('1 of 4 shown')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'all');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search the graph' }), 'clerk takes');
    expect(screen.getByText('1 of 4 shown')).toBeInTheDocument();
    await userEvent.clear(screen.getByRole('searchbox', { name: 'Search the graph' }));
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search the graph' }), 'nothing like this');
    expect(screen.getByText('Nothing matches.')).toBeInTheDocument();
  });

  it('opens the details with evidence and highlights the way to and from the chosen step', async () => {
    api.requirementsGraph.mockResolvedValue(graph);
    render(<ReqGraphView slug="loan" />);
    await userEvent.click(await screen.findByText('Approve it'));
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(within(details).getByText('Not settled yet · 50% sure')).toBeInTheDocument();
    expect(within(details).getByText('Who approves large loans? (must be settled first)')).toBeInTheDocument();
    expect(within(details).getByText('brd.md, page 3')).toBeInTheDocument();
    expect(within(details).getByText('“Manager approves”')).toBeInTheDocument();
    expect(document.querySelector('[data-node="R2"]')).toHaveAttribute('data-state', 'selected');
    expect(document.querySelector('[data-node="R1"]')).toHaveAttribute('data-state', 'on-path');
    expect(document.querySelector('[data-node="D1"]')).toHaveAttribute('data-state', 'on-path');
    expect(document.querySelector('[data-node="A1"]')).toHaveAttribute('data-state', 'faded');
  });

  it('offers the same content as a plain list that can open details too', async () => {
    api.requirementsGraph.mockResolvedValue(graph);
    render(<ReqGraphView slug="loan" />);
    await screen.findByText('Take the request');
    await userEvent.click(screen.getByRole('button', { name: 'Show as a list' }));
    const list = screen.getByRole('list', { name: 'Requirements graph, as a list' });
    expect(within(list).getByText('Then: Approve it')).toBeInTheDocument();
    expect(within(list).getByText('Needs: Is it large?')).toBeInTheDocument();
    await userEvent.click(within(list).getByRole('button', { name: /Take the request/ }));
    expect(screen.getByRole('complementary', { name: 'Details' })).toHaveTextContent('Requests need an ID');
    await userEvent.click(screen.getByRole('button', { name: 'Show the diagram' }));
    expect(screen.queryByRole('list', { name: /as a list/ })).not.toBeInTheDocument();
  });

  it('moves between cards with the arrow keys', async () => {
    api.requirementsGraph.mockResolvedValue(graph);
    render(<ReqGraphView slug="loan" />);
    await userEvent.click(await screen.findByText('Take the request'));
    await userEvent.keyboard('{ArrowRight}');
    expect(document.querySelector('[data-node="R2"]')).toHaveAttribute('data-state', 'selected');
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText(/Choose a card to see what it means/)).toBeInTheDocument();
  });
});

describe('GraphCanvas of a Pega graph', () => {
  const pega = (sla?: object) => ({
    workflows: [{
      id: 'w1', flow_name: 'Request', nodes: [
        { id: 'a', type: 'start', name: 'Begin' },
        { id: 'b', type: 'assignment', name: 'Review', confidence: 0.9, ...(sla ? { sla } : {}) },
        { id: 'c', type: 'end', name: 'Done' },
      ],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c', condition: 'Approved' }],
    }],
  });

  it('shows the deadline facts on the card when the step states them', async () => {
    render(<GraphCanvas graph={pega({ goal: '2 hours', deadline: '1 day' })} />);
    // The card keeps one fact readable and counts the rest; every fact is in the details of the step.
    expect(screen.getByText('Goal: 2 hours')).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Review'));
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(within(details).getByText('Goal: 2 hours')).toBeInTheDocument();
    expect(within(details).getByText('Deadline: 1 day')).toBeInTheDocument();
  });

  it('shows a deadline a person added on the step it belongs to, marked as needing review, and drops it when it is removed', () => {
    const fact = { id: 'F1', word: 'Service level', summary: 'Deadline: 2 days', workflow: 'Request', step: 'Review', where: 'Request › Review', from: 'A screenshot', source: 'screen.png', quote: 'Due in 2 days', needsReview: true, refused: false };
    publishAddedFacts('loan', [fact]);
    render(<GraphCanvas graph={pega()} slug="loan" />);
    expect(screen.getByText('Deadline: 2 days (needs review)')).toBeInTheDocument();
    act(() => publishAddedFacts('loan', []));
    expect(screen.queryByText(/needs review/)).not.toBeInTheDocument();
  });

  it('does not put a fact on a step it is not tied to, or one that was refused', () => {
    const base = { id: 'F1', word: 'Service level', summary: 'Deadline: 2 days', where: '', from: 'You', source: 'Typed in Studio', quote: 'Due', needsReview: true };
    publishAddedFacts('loan2', [{ ...base, workflow: 'Other', step: 'Review', refused: false }, { ...base, workflow: 'Request', step: '', refused: false }, { ...base, workflow: 'Request', step: 'Review', refused: true }]);
    render(<GraphCanvas graph={pega()} slug="loan2" />);
    expect(screen.queryByText(/needs review/)).not.toBeInTheDocument();
  });

  it('shows nothing about deadlines when the step has none', () => {
    render(<GraphCanvas graph={pega()} />);
    expect(screen.queryByText(/Goal:|Deadline:|After the deadline/)).not.toBeInTheDocument();
  });

  it('labels branches with their condition and names kinds in words, with technical fields only behind Technical details', async () => {
    render(<GraphCanvas graph={pega()} />);
    expect(screen.getByRole('button', { name: 'Approved' })).toBeInTheDocument();
    await userEvent.click(screen.getByText('Review'));
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(within(details).getByText('90% sure')).toBeInTheDocument();
    expect(within(details).getByText('Technical details').closest('details')).not.toHaveAttribute('open');
  });

  it('says so when a graph has no workflows', () => {
    render(<GraphCanvas graph={{ workflows: [] }} />);
    expect(screen.getByText('This graph has no workflows yet.')).toBeInTheDocument();
  });
});
