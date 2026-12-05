// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ pegaFacts: vi.fn(), pegaEdge: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@xyflow/react', async () => await import('../test-xyflow'));

import { buildPegaGroups, groupCardId, groupedId, ungroupedId } from '../lib/pegaFlow';
import type { PegaGraph } from '../lib/pegaGraph';
import { GraphCanvas } from './PegaPage';

// Two workflows that both have a step called "a" and "b": the all-workflows canvas must keep them apart.
const graph: PegaGraph = {
  workflows: [
    { id: 'w1', flow_name: 'Request', display_name: 'Customer request', nodes: [{ id: 'a', type: 'start', name: 'Begin' }, { id: 'b', type: 'assignment', name: 'Review the request' }, { id: 'c', type: 'end', name: 'Done' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c', condition: 'Approved' }] },
    { id: 'w2', flow_name: 'Billing', nodes: [{ id: 'a', type: 'start', name: 'Begin' }, { id: 'b', type: 'assignment', name: 'Review the invoice' }], edges: [{ from: 'a', to: 'b' }] },
    { id: 'w3', flow_name: 'Empty', nodes: [], edges: [] },
  ],
};

beforeEach(() => { api.pegaFacts.mockReset(); api.pegaFacts.mockResolvedValue({ steps: [], facts: [] }); });

const group = (name: RegExp) => screen.getByRole('button', { name });
const showAll = async () => userEvent.click(screen.getByRole('button', { name: 'Show all workflows' }));

describe('the all-workflows canvas', () => {
  it('names every workflow as one closed card with its step count, and keeps the workflow selector for one workflow', async () => {
    render(<GraphCanvas graph={graph} />);
    expect(screen.getByLabelText('Workflow')).toBeInTheDocument();
    await showAll();
    expect(screen.queryByLabelText('Workflow')).not.toBeInTheDocument();
    expect(group(/^Customer request, 3 steps, closed/)).toHaveAttribute('aria-expanded', 'false');
    expect(group(/^Billing, 2 steps, closed/)).toBeInTheDocument();
    // A workflow with no steps has nothing to open.
    expect(group(/^Empty, 0 steps/)).toBeDisabled();
    expect(screen.queryByText('Review the request')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('0 of 3 workflows open');
  });

  it('opens a workflow in place on a click and closes it on the next, leaving the others as they are', async () => {
    render(<GraphCanvas graph={graph} />);
    await showAll();
    await userEvent.click(group(/^Customer request, 3 steps/));
    expect(screen.getByText('Review the request')).toBeInTheDocument();
    expect(screen.queryByText('Review the invoice')).not.toBeInTheDocument();
    expect(group(/^Customer request, 3 steps, open/)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Approved' })).toBeInTheDocument();
    await userEvent.click(group(/^Customer request, 3 steps/));
    expect(screen.queryByText('Review the request')).not.toBeInTheDocument();
  });

  it('opens and closes with the keyboard: Tab to the card, then Enter or Space', async () => {
    render(<GraphCanvas graph={graph} />);
    await showAll();
    group(/^Billing, 2 steps/).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByText('Review the invoice')).toBeInTheDocument();
    await userEvent.keyboard(' ');
    expect(screen.queryByText('Review the invoice')).not.toBeInTheDocument();
  });

  it('has Expand all and Collapse all, each off when it would change nothing', async () => {
    render(<GraphCanvas graph={graph} />);
    await showAll();
    expect(screen.getByRole('button', { name: 'Collapse all' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(screen.getByText('Review the request')).toBeInTheDocument();
    expect(screen.getByText('Review the invoice')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2 of 3 workflows open');
    expect(screen.getByRole('button', { name: 'Expand all' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByText('Review the request')).not.toBeInTheDocument();
  });

  it('keeps which workflows are open while the search changes, and counts the matches inside a closed workflow', async () => {
    render(<GraphCanvas graph={graph} />);
    await showAll();
    await userEvent.click(group(/^Customer request, 3 steps/));
    await userEvent.type(screen.getByLabelText('Find a step'), 'invoice');
    expect(group(/^Customer request, 3 steps, open/)).toBeInTheDocument();
    expect(screen.getByText('1 step matches')).toBeInTheDocument(); // the closed Billing card says it holds a match
    expect(screen.getByRole('status')).toHaveTextContent('1 steps match "invoice"');
    await userEvent.clear(screen.getByLabelText('Find a step'));
    expect(group(/^Customer request, 3 steps, open/)).toBeInTheDocument();
    expect(group(/^Billing, 2 steps, closed/)).toBeInTheDocument();
  });

  it('keeps the open workflows when going back to one workflow and then to all again', async () => {
    render(<GraphCanvas graph={graph} />);
    await showAll();
    await userEvent.click(group(/^Billing, 2 steps/));
    await userEvent.click(screen.getByRole('button', { name: 'Show one workflow' }));
    expect(screen.getByLabelText('Workflow')).toBeInTheDocument();
    await showAll();
    expect(group(/^Billing, 2 steps, open/)).toBeInTheDocument();
  });

  it('shows the details of the step that was chosen, from its own workflow, even when two workflows share a step id', async () => {
    render(<GraphCanvas graph={graph} />);
    await showAll();
    await userEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    await userEvent.click(screen.getByText('Review the invoice'));
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(within(details).getByRole('heading', { name: 'Review the invoice' })).toBeInTheDocument();
  });
});

describe('buildPegaGroups', () => {
  const none = () => undefined;
  it('stacks the workflows without overlap and gives every card of an open workflow an id of its own', () => {
    const data = buildPegaGroups(graph.workflows, new Set(['w1', 'w2']), none);
    const ids = data.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(groupedId('w1', 'a'));
    expect(ids).toContain(groupedId('w2', 'a'));
    const heads = data.nodes.filter((n) => n.group);
    expect(heads.map((n) => [n.id, n.group?.steps, n.group?.expanded])).toEqual([[groupCardId('w1'), 3, true], [groupCardId('w2'), 2, true], [groupCardId('w3'), 0, false]]);
    expect(heads[0].position.y).toBeLessThan(heads[1].position.y);
    expect(heads[1].position.y).toBeLessThan(heads[2].position.y);
    // The cards of the first workflow end above the second workflow's header.
    const firstBottom = Math.max(...data.nodes.filter((n) => n.id.startsWith('w1::')).map((n) => n.position.y));
    expect(firstBottom).toBeLessThan(heads[1].position.y);
    expect(data.lanes).toHaveLength(2);
    expect(data.edges.every((e) => ids.includes(e.from) && ids.includes(e.to))).toBe(true);
  });

  it('is one card per workflow when everything is closed', () => {
    const data = buildPegaGroups(graph.workflows, new Set(), none);
    expect(data.nodes).toHaveLength(3);
    expect(data.edges).toHaveLength(0);
  });

  it('reads an id back into its workflow and step', () => {
    expect(ungroupedId(groupedId('w1', 'a'))).toEqual({ workflow: 'w1', id: 'a' });
    expect(ungroupedId(groupCardId('w1'))).toEqual({ workflow: 'w1', id: null });
    expect(ungroupedId('plain')).toBeNull();
  });
});

describe('the list view of a long graph', () => {
  it('shows the first 200 lines and the rest only when asked', () => {
    const nodes = Array.from({ length: 250 }, (_, i) => ({ id: `n${i}`, type: 'assignment', name: `Step number ${i}` }));
    render(<GraphCanvas graph={{ workflows: [{ id: 'big', flow_name: 'Big', nodes, edges: [] }] }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show as a list' }));
    const list = screen.getByRole('list', { name: /as a list/ });
    expect(within(list).getAllByRole('listitem')).toHaveLength(201); // 200 steps and the button
    fireEvent.click(screen.getByRole('button', { name: /^Show 50 more/ }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(250);
    expect(screen.queryByRole('button', { name: /more \(/ })).not.toBeInTheDocument();
  });
});
