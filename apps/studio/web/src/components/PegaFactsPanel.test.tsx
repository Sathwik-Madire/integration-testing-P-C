// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ pegaFacts: vi.fn(), addPegaFact: vi.fn(), deletePegaFact: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));

import { ApiError } from '../api/client';
import { PegaFactsPanel, type FactsData, type LevelItem, type ServiceLevelsData } from './PegaFactsPanel';

const steps = [
  { workflow: 'Request', step: 'Review', id: 'a', says: 'The Pega export does not state a deadline for this step.', known: false },
  { workflow: 'Request', step: 'Approve', id: 'b', says: 'Goal: 2 hours · Deadline: 1 day', known: true },
];
const fact = { id: 'F1', word: 'Service level', summary: 'Deadline: 2 days', workflow: 'Request', step: 'Review', where: 'Request › Review', from: 'A document', source: 'policy.pdf, page 4', quote: 'Close within 2 days', needsReview: true, refused: false };
const empty: FactsData = { steps, facts: [] };

beforeEach(() => { Object.values(api).forEach((m) => m.mockReset()); api.pegaFacts.mockResolvedValue(empty); });

describe('PegaFactsPanel', () => {
  it('says in plain words what the export states and what it does not', async () => {
    render(<PegaFactsPanel slug="loan" files={[]} />);
    expect(await screen.findByText(/states a deadline for 1 of 2 steps/)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'What the Pega export states for each step' });
    expect(within(list).getByText('The Pega export does not state a deadline for this step.')).toBeInTheDocument();
    expect(within(list).getByText('Goal: 2 hours · Deadline: 1 day')).toBeInTheDocument();
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument();
  });

  it('shows nothing for a project without a Pega graph', async () => {
    api.pegaFacts.mockRejectedValue(new ApiError('This project has no Pega graph to add facts to.'));
    const { container } = render(<PegaFactsPanel slug="loan" files={[]} />);
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('saves a fact from a document with its file, its words and its step, and shows it as needing review', async () => {
    api.addPegaFact.mockResolvedValue({ steps, facts: [fact] });
    render(<PegaFactsPanel slug="loan" files={['policy.pdf', 'screen.png']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add what you know' }));
    await userEvent.selectOptions(screen.getByLabelText('What is it'), 'deadline');
    await userEvent.selectOptions(screen.getByLabelText('Which flow'), 'Request');
    await userEvent.selectOptions(screen.getByLabelText('Which step'), 'Review');
    await userEvent.type(screen.getByLabelText(/The value, for example/), '2 days');
    await userEvent.type(screen.getByLabelText('Which file, and where in it'), 'policy.pdf, page 4');
    await userEvent.type(screen.getByLabelText('The exact words, or a short note'), 'Close within 2 days');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.addPegaFact).toHaveBeenCalledWith('loan', { choice: 'deadline', provenance: 'document', source: 'policy.pdf, page 4', quote: 'Close within 2 days', value: '2 days', workflow: 'Request', step: 'Review' });
    const added = await screen.findByRole('list', { name: 'Facts you added' });
    expect(within(added).getByText('Service level: Deadline: 2 days')).toBeInTheDocument();
    expect(within(added).getByText('Needs review')).toBeInTheDocument();
    expect(within(added).getByText('“Close within 2 days”')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('marked "Needs review"');
  });

  it('asks for no file when the person says it comes from them, and records that it was typed in Studio', async () => {
    api.addPegaFact.mockResolvedValue({ steps, facts: [fact] });
    render(<PegaFactsPanel slug="loan" files={[]} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add what you know' }));
    await userEvent.selectOptions(screen.getByLabelText('Where it comes from'), 'person');
    expect(screen.queryByLabelText('Which file, and where in it')).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/The value, for example/), 'High');
    await userEvent.type(screen.getByLabelText('The exact words, or a short note'), 'The manager told me urgent cases go first');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.addPegaFact.mock.calls[0][1]).toMatchObject({ provenance: 'person', source: 'Typed in Studio', value: 'High' });
  });

  it('says why a fact was not saved and keeps what was typed', async () => {
    api.addPegaFact.mockRejectedValue(new ApiError('Say where it comes from and give the exact words (at least a few letters each).'));
    render(<PegaFactsPanel slug="loan" files={[]} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add what you know' }));
    await userEvent.type(screen.getByLabelText(/The value, for example/), '2 days');
    await userEvent.type(screen.getByLabelText('Which file, and where in it'), 'ab');
    await userEvent.type(screen.getByLabelText('The exact words, or a short note'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Say where it comes from');
    expect(screen.getByLabelText(/The value, for example/)).toHaveValue('2 days');
  });

  it('removes a saved fact', async () => {
    api.pegaFacts.mockResolvedValue({ steps, facts: [fact] });
    api.deletePegaFact.mockResolvedValue(empty);
    render(<PegaFactsPanel slug="loan" files={[]} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Service level: Deadline: 2 days' }));
    expect(api.deletePegaFact).toHaveBeenCalledWith('loan', 'F1');
    expect(await screen.findByText('Nothing yet.')).toBeInTheDocument();
  });

  describe('service levels', () => {
    // Everything below is generated from parameters; the expected words come from the helpers, not from typed sentences.
    const hours = (n: number) => `${n} hour${n === 1 ? '' : 's'}`;
    let seq = 0;
    const nextName = (prefix: string) => `${prefix}-${++seq}`;
    const SETS = [{ goal: 3, deadline: 5, late: 7, steps: 4 }, { goal: 1, deadline: 9, late: 2, steps: 1 }];
    type P = (typeof SETS)[number];
    const timesOf = (p: P) => `goal ${hours(p.goal)}, deadline ${hours(p.deadline)}`;
    const follow = (p: P) => Array.from({ length: p.steps }, (_, i): FactsData['steps'][number] => ({ workflow: nextName('flow'), step: nextName('step'), id: `s${i}`, says: `No separate deadline on this step: it follows the case deadline (${timesOf(p)}).`, known: true, follows: true }));
    const level = (kind: LevelItem['kind'], over: Partial<LevelItem> = {}): LevelItem => ({ kind, kindWord: nextName('kind'), name: nextName('name'), plain: nextName('sentence'), times: '', urgency: null, status: 'linked', candidates: [], needsReview: true, confirmed: null, ...over });
    const caseOf = (p: P, over: Partial<LevelItem> = {}) => level('case', { times: timesOf(p), plain: `Deadline for the whole case: ${timesOf(p)} (late after ${hours(p.late)}). ${nextName('where')}`, ...over });
    const data = (levels: ServiceLevelsData['items'], extra: Partial<ServiceLevelsData> = {}, steps: FactsData['steps'] = []): FactsData => ({ steps, facts: [], levels: { items: levels, precedence: '', rebuild: false, ...extra } });
    const show = async (d: FactsData) => { api.pegaFacts.mockResolvedValue(d); render(<PegaFactsPanel slug={nextName('project')} files={[]} />); await screen.findByText('Service levels and deadlines'); };
    const group = () => within(screen.getByRole('group', { name: 'Service levels the Pega export states' }));

    it.each(SETS)('leads with the deadline for the whole case and says the steps follow it (%j)', async (p) => {
      const caseLevel = caseOf(p);
      await show(data([caseLevel], {}, follow(p)));
      expect(screen.getByText(`Pega sets a deadline for the whole case: ${timesOf(p)}. ${p.steps} of ${p.steps} steps follow it.`)).toBeInTheDocument();
      expect(group().getByText('Deadline for the whole case')).toBeInTheDocument();
      expect(group().getByText(caseLevel.plain.replace(/^Deadline for the whole case: /, ''))).toBeInTheDocument();
      expect(screen.queryByText(/does not state a deadline for this step/)).not.toBeInTheDocument();
      expect(screen.queryByText('Confirmed by you')).not.toBeInTheDocument();
      expect(screen.getAllByText(/it follows the case deadline/)).toHaveLength(p.steps);
    });

    it('writes its sentence only from the data: two responses give two different sentences', async () => {
      await show(data([caseOf(SETS[0])], {}, follow(SETS[0])));
      const first = screen.getByText(/^Pega sets a deadline for the whole case/).textContent;
      cleanup();
      await show(data([caseOf(SETS[1])], {}, follow(SETS[1])));
      expect(screen.getByText(/^Pega sets a deadline for the whole case/).textContent).not.toBe(first);
    });

    it('shows the stage next to the case, and the graph’s own sentence about which applies', async () => {
      const stage = level('stage');
      const precedence = nextName('precedence');
      await show(data([caseOf(SETS[0]), stage], { precedence }, follow(SETS[1])));
      expect(group().getByText('Deadline for a stage')).toBeInTheDocument();
      expect(group().getByText(stage.plain)).toBeInTheDocument();
      expect(group().getByText(precedence)).toBeInTheDocument();
    });

    it('says an ambiguous case level has no times yet, without a made-up deadline', async () => {
      const candidates = [nextName('class'), nextName('class')];
      const ambiguous = level('case', { status: 'ambiguous', candidates, plain: `candidates ${candidates.join(', ')}` });
      await show(data([ambiguous], {}, []));
      expect(screen.getByText('Pega names a service level for the whole case, but the export does not give its times (see below).')).toBeInTheDocument();
      expect(screen.getByText(ambiguous.plain)).toBeInTheDocument();
    });

    it('shows a time that comes from a property and a rule missing from the export, as the server worded them', async () => {
      const byProperty = level('case');
      const missing = level('stage', { status: 'referenced_not_in_export' });
      await show(data([byProperty, missing]));
      expect(screen.getByText(byProperty.plain)).toBeInTheDocument();
      expect(screen.getByText(missing.plain)).toBeInTheDocument();
    });

    it('shows no rebuild notice when the case level was read', async () => {
      await show(data([caseOf(SETS[0])], { rebuild: false }, follow(SETS[0])));
      expect(screen.queryByText('Build the graph again to read service levels.')).not.toBeInTheDocument();
    });

    it('asks for the graph to be built again when it carries no service-level fields, and keeps the step count', async () => {
      await show(data([], { rebuild: true }, steps));
      expect(screen.getByText('Build the graph again to read service levels.')).toBeInTheDocument();
      expect(screen.getByText(/states a deadline for 1 of 2 steps/)).toBeInTheDocument();
    });

    it('asks for the rebuild too when an older server sent no levels at all', async () => {
      await show({ steps, facts: [] });
      expect(screen.getByText('Build the graph again to read service levels.')).toBeInTheDocument();
    });

    it('keeps the old wording when the graph was read and no level was found anywhere', async () => {
      await show(data([], {}, steps));
      expect(screen.getByText(/The Pega export states a deadline for 1 of 2 steps\. For the rest, add what you know/)).toBeInTheDocument();
      expect(screen.queryByText('Build the graph again to read service levels.')).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Service levels the Pega export states' })).not.toBeInTheDocument();
    });

    it.each(SETS)('shows Confirmed by you only when the server reports a fact about the whole case (%j)', async (p) => {
      const quote = nextName('quote');
      await show(data([caseOf(p, { needsReview: false, confirmed: { source: nextName('source'), quote, differs: [] } })], {}, follow(p)));
      expect(screen.getByText('Confirmed by you')).toBeInTheDocument();
      expect(screen.getByText(new RegExp(quote))).toBeInTheDocument();
      expect(screen.queryByText('Needs review')).not.toBeInTheDocument();
    });

    it('says where a confirmation differs from the export', async () => {
      const field = nextName('field');
      await show(data([caseOf(SETS[0], { confirmed: { source: nextName('source'), quote: nextName('quote'), differs: [field] } })]));
      expect(screen.getByText(new RegExp(`This differs from the export for: ${field}`))).toBeInTheDocument();
    });

    it('still lets the person add what they know', async () => {
      await show(data([caseOf(SETS[0])], {}, follow(SETS[0])));
      expect(screen.getByRole('button', { name: 'Add what you know' })).toBeInTheDocument();
    });
  });

  it('shows an entry the tool refused as not accepted, without its content', async () => {
    api.pegaFacts.mockResolvedValue({ steps, facts: [{ ...fact, refused: true, quote: 'hidden' }] });
    render(<PegaFactsPanel slug="loan" files={[]} />);
    expect(await screen.findByText('This entry was not accepted')).toBeInTheDocument();
    expect(screen.queryByText('Needs review')).not.toBeInTheDocument();
    expect(screen.queryByText(/hidden/)).not.toBeInTheDocument();
  });
});
