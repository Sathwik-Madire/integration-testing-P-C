// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaseLevelDeadline, PegaMigrationReport } from '../../../../shared/pega-migration-report';
import { api } from '../../api/client';
import { PegaMigrationReportView } from './PegaMigrationReportView';
import { catalogueNames, catalogueSentence } from './pegaMigrationPlain';

vi.mock('../../api/client', () => ({ api: { pegaMigrationReport: vi.fn(), send: vi.fn() } }));

const counts = (found: number, yet = 0, migrated = 0) => ({ found, migrated, difference: 0, yet_to_migrate: yet, not_migrated: 0, decision: 0 });
const CASE: CaseLevelDeadline = {
  ruleName: 'SLA', plain: 'Deadline for the whole case: goal 1 hour, deadline 2 hours (late after 2 hours; urgency starts at 10, then 20 at the goal and 10 at the deadline). Set once on the case type, not on stages or steps.',
  goal: '1 hour', deadline: '2 hours', lateAfter: '2 hours', urgency: 'Urgency starts at 10', stagesNever: true, followText: '2 stages say “no separate deadline” and 1 step sets none of its own: they follow the case’s.',
  camunda: { state: 'not_built', text: 'Not built yet. In Camunda this becomes: a due date and a timer on the whole process (and an escalation when it passes), not on each step.' },
  confirmed: null, needsReview: true,
};
const GROUPS = [
  { key: 'rest', title: 'Calls to other systems over REST', count: 1, names: ['CheckAddress'], namesMore: 0, status: 'found' as const, becomes: 'A REST connector, or code that calls the same service. The real endpoint must be supplied.' },
  { key: 'workbaskets', title: 'Work queues (workbaskets)', count: 2, names: ['Checkers', 'Makers'], namesMore: 3, status: 'found' as const, becomes: 'A Camunda group or queue that tasks are given to.' },
  { key: 'jobs', title: 'Background jobs and agents', count: 0, names: [], namesMore: 0, status: 'none_found' as const, becomes: 'A timer start event, or a scheduled job.' },
];

const BASE: PegaMigrationReport = {
  schemaVersion: 1, slug: 'shop', state: 'no-matrix', phase: 'preview', target: 'camunda8', title: 'Migration to Camunda 8', camundaVersionSelected: '8.9',
  verdict: 'Preview: 3 steps in 2 Pega workflows were found. Nothing is built in Camunda 8 yet, so this shows what each item will become.',
  summary: { workflows: counts(2, 2), steps: counts(3, 3), decisions: counts(0), connectors: counts(0), conditions: counts(0), dataTables: { found: 0, tracked: false } },
  workflows: [
    { pegaId: 'w:0', name: 'Order', isSystemFlow: false, status: 'yet_to_migrate', statusWord: 'Not done yet', reason: 'The mapping has not been written yet.', camunda: null, willBecome: { text: 'A Camunda process', source: 'general', moves: true },
      steps: [
        { pegaId: 'w:0/S', name: 'Start', pegaType: 'start', status: 'yet_to_migrate', statusWord: 'Not done yet', reason: 'x', camunda: null, willBecome: { text: 'A start event', source: 'general', moves: true } },
        { pegaId: 'w:0/A1', name: 'Review', pegaType: 'assignment', status: 'yet_to_migrate', statusWord: 'Not done yet', reason: 'x', camunda: null, willBecome: { text: 'A user task for the group “checker” (the Pega work queue it goes to)', source: 'general', moves: true } },
        { pegaId: 'w:0/U', name: '[Utility]', pegaType: 'utility', status: 'yet_to_migrate', statusWord: 'Not done yet', reason: 'x', camunda: null, willBecome: { text: 'An automatic step done by code (service task)', source: 'general', moves: true } },
      ], connections: [] },
    { pegaId: 'w:1', name: 'Startup', isSystemFlow: true, status: 'yet_to_migrate', statusWord: 'Not done yet', reason: '', camunda: null, willBecome: { text: 'Not moved automatically: Platform start-up flow', source: 'mapping', moves: false }, steps: [], connections: [] },
  ],
  operational: { caseLevel: [CASE], statement: 'Of 1 step checked: 1 follow the deadline of the whole case.', counts: {}, suppliedFacts: 0,
    items: [{ workflow: 'Order', pegaId: 'w:0/A1', step: 'Review', statusKey: 'yet_to_migrate', status: 'Follows the case deadline', sla: { status: 'follows_case', text: 'Follows the case deadline: this step sets no deadline of its own, so the deadline for the whole case applies.', values: {} },
      routing: { status: 'not_stated', text: 'Not stated in the Pega export.' }, timer: { status: 'not_stated', text: 'Not stated in the Pega export.' }, camundaElement: null,
      camundaCarries: 'Not built yet. The deadline for the whole case is built on the whole process, not on this step.', camundaAssignedTo: null, supplied: [] }] },
  performance: {
    runtime: { family: 'Camunda 8', selectedVersion: '8.9', ranOnVersion: null },
    scenarios: { state: 'not_run', reason: 'The business scenarios have not been run on Camunda 8 yet.', ranAt: null, counts: { passed: 0, failed: 0, not_run: 0, total: 0 }, items: [] },
    unitTests: { state: 'not_run', reason: '', passed: 0, failed: 0, skipped: 0, total: 0, source: '' },
  },
  exportCatalogue: { available: true, groups: GROUPS }, notMoved: [{ text: 'Startup: the whole workflow. Not moved automatically: Platform start-up flow' }],
  needs: [{ kind: 'catalogue-jobs', text: 'Confirm that there are no background jobs.' }],
  inputs: {}, inputsDigest: 'd',
  technical: { generator: '.claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py', engine: 'pega-camunda8', camundaVersion: '8.9', files: {}, processes: [], modelFiles: [], notes: [] },
};
const RESULTS: PegaMigrationReport = {
  ...BASE, state: 'ready', phase: 'results', verdict: '3 of 3 Pega steps are migrated.', summary: { ...BASE.summary, steps: counts(3, 0, 3), workflows: counts(2, 0, 2) },
  technical: { ...BASE.technical, modelFiles: ['order.bpmn'] },
};

beforeEach(() => { vi.mocked(api.pegaMigrationReport).mockResolvedValue(RESULTS); });
afterEach(() => vi.clearAllMocks());

describe('what the export holds but does not carry over', () => {
  it('lists each group with what it becomes in Camunda', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue(RESULTS);
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    expect(await screen.findByRole('heading', { name: 'Found in the export, needs a person' })).toBeTruthy();
    const rest = within(screen.getByRole('list', { name: 'Found in the export' }).querySelector('[data-group="rest"]') as HTMLElement);
    expect(rest.getByText('1 found in the export.')).toBeTruthy();
    expect(rest.getByText('CheckAddress')).toBeTruthy();
    expect(rest.getByText(/In Camunda: A REST connector/)).toBeTruthy();
    expect(screen.getByText('Checkers, Makers and 3 more')).toBeTruthy();
    expect(screen.getByText('None found in the export.')).toBeTruthy();
  });
  it('has no preview mode: no "will become" list, no "not available until built" notice', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue(RESULTS);
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    await screen.findByRole('heading', { level: 2 });
    expect(screen.queryByText(/Will become/)).toBeNull();
    expect(screen.queryByText('Not available until the process is built.')).toBeNull();
    expect(screen.getByText('What the results mean')).toBeTruthy();
  });
});

describe('the deadline for the whole case', () => {
  it('leads the deadlines section, says what the Camunda side is, and asks for confirmation', async () => {
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    const block = within(await screen.findByTestId('case-level'));
    expect(block.getByText(CASE.plain)).toBeTruthy();
    expect(block.getByText(CASE.followText)).toBeTruthy();
    expect(block.getByText(CASE.camunda.text)).toBeTruthy();
    expect(block.getByText('Read from the export. Please confirm that this applies to the whole case.')).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Deadlines per step' });
    expect(within(list).getAllByText('Follows the case deadline').length).toBeGreaterThan(0);
    expect(screen.queryByText('No deadline on this step in Pega')).toBeNull();
  });

  it('shows "Confirmed by you" when the person supplied the confirmation, and flags a difference', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...RESULTS, operational: { ...RESULTS.operational, caseLevel: [{ ...CASE, confirmed: { by: 'you', source: 'chat', quote: 'the deadline is 2 hours', differs: [] }, needsReview: false }] } });
    const { unmount } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    const block = within(await screen.findByTestId('case-level'));
    expect(block.getByText('Confirmed by you')).toBeTruthy();
    expect(block.getByText(/the deadline is 2 hours/)).toBeTruthy();
    expect(block.queryByText(/Please confirm that this applies/)).toBeNull();
    unmount();
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...RESULTS, operational: { ...RESULTS.operational, caseLevel: [{ ...CASE, confirmed: { by: 'you', source: 'chat', quote: 'four hours', differs: ['deadline'] }, needsReview: true }] } });
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    expect(await screen.findByText(/differs from the export, so please say which is right/)).toBeTruthy();
  });
});

describe('service levels', () => {
  it('shows every level found, grouped, with the Camunda plan and the precedence text', async () => {
    const precedence = 'Pega runs them independently; a person must confirm which applies';
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...RESULTS, operational: { ...RESULTS.operational, serviceLevels: {
      levels: [{ level: 'stage', levelName: 'Stage', name: 'Review', plain: 'Stage “Review”: deadline 1 day.', status: null, camundaPlan: 'a timer on the stage', needsReview: true }],
      levelsFound: ['case', 'stage'], precedence } } });
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    const block = within(await screen.findByTestId('service-levels'));
    expect(block.getByText('Stages')).toBeTruthy();
    expect(block.getByText('In Camunda this becomes: a timer on the stage.')).toBeTruthy();
    expect(block.getByTestId('service-level-precedence').textContent).toBe(precedence);
    expect(screen.getAllByTestId('case-level').length).toBe(1);
  });
});

describe('plain helpers', () => {
  it('never calls an unread list "none"', () => {
    expect(catalogueSentence({ count: 0, status: 'unknown' })).toMatch(/unknown, not none/);
    expect(catalogueSentence({ count: 0, status: 'none_found' })).toBe('None found in the export.');
    expect(catalogueNames({ names: ['A', 'B'], namesMore: 2 })).toBe('A, B and 2 more');
  });
});
