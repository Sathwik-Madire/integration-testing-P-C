// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PegaMigrationReport } from '../../../../shared/pega-migration-report';
import { api } from '../../api/client';
import { PegaMigrationReportView, runChecksMessage } from './PegaMigrationReportView';
import { COUNT_WORDS, RESULT_MEANING } from './pegaMigrationPlain';

vi.mock('../../api/client', () => ({ api: { pegaMigrationReport: vi.fn(), send: vi.fn() } }));

const counts = (found: number, migrated: number, difference = 0, not_migrated = 0, decision = 0, yet_to_migrate = 0) => ({ found, migrated, difference, yet_to_migrate, not_migrated, decision });
const camunda = { id: 'Task_Review', type: 'User task', name: 'Review order', file: 'order.bpmn', detail: '', plain: "A user task for the group 'clerks'" };
const OLD_PHRASES = ['Migrated with a difference', 'migrated with a difference', 'Carried over, but changed'];

const READY: PegaMigrationReport = {
  schemaVersion: 1, slug: 'shop', state: 'ready', target: 'camunda7', title: 'Migration to Camunda 7', camundaVersionSelected: '7.24.0',
  verdict: '2 of 4 Pega steps are migrated; 1 differ; 1 yet to migrate. The business scenarios have not been run on Camunda 7 yet.',
  summary: { workflows: counts(2, 1, 0, 1), steps: counts(4, 2, 1, 0, 0, 1), decisions: counts(1, 1), connectors: counts(0, 0), conditions: counts(1, 0, 1), dataTables: { found: 0, tracked: false } },
  workflows: [{
    pegaId: 'w:0', name: 'Order', isSystemFlow: false, status: 'migrated', statusWord: 'Same as Pega', reason: '', camunda: { ...camunda, type: 'Process', name: 'Order process' },
    steps: [
      { pegaId: 'w:0/A1', name: 'Review', pegaType: 'assignment', status: 'migrated', statusWord: 'Same as Pega', reason: '', camunda, how: 'userTask', evidence: 'type "assignment"', scenario: { id: 'sc-1', status: 'not_run' } },
      { pegaId: 'w:0/D1', name: 'Big?', pegaType: 'decision', status: 'difference', statusWord: 'Changed', reason: 'Only when every box is ticked. [plan decision Q2]', reasonOriginal: 'Only when every box is ticked. [plan decision Q2]', camunda: null },
      { pegaId: 'w:0/E', name: '[Utility]', pegaType: 'assignment', status: 'yet_to_migrate', statusWord: 'Not done yet', reason: 'The mapping has no row for this Pega element yet.', camunda: null },
    ],
    connections: [{ pegaId: 'w:0/T1', from: 'A1', to: 'D1', when: 'Submit', status: 'difference', statusWord: 'Changed', reason: 'Taken only when ticked.', camunda: null }],
  }],
  operational: {
    statement: 'No service level is configured in this export.', counts: {}, suppliedFacts: 0,
    items: [{ workflow: 'Order', pegaId: 'w:0/A1', step: 'Review', statusKey: 'decision', status: 'Needs your decision', sla: { status: 'not_in_export', text: 'Not stated in the Pega export.', values: {} },
      routing: { status: 'not_stated', text: 'Not stated in the Pega export.' }, timer: { status: 'not_stated', text: 'Not stated in the Pega export.' },
      camundaElement: 'Task_Review', camundaCarries: 'In Camunda this step has no deadline, priority or timer.', camundaAssignedTo: "the group 'clerks'", supplied: [] }],
    serviceLevelRules: [{ name: 'Fast', source: 'export', goal: '1 hour', deadline: '2 hours', lateAfter: null, urgency: 'Urgency starts at 10, then 20 at the deadline', plain: 'Goal 1 hour, deadline 2 hours. Urgency starts at 10, then 20 at the deadline.', usedBy: [], appliesToCase: false, usage: 'No step we could read points to this rule. The case type may still apply it by default; please confirm.', needsReview: false }],
    serviceLevelRulesStatement: 'The export holds 1 service-level rule.',
  },
  performance: {
    runtime: { family: 'Camunda 7', selectedVersion: '7.24.0', ranOnVersion: null },
    scenarios: { state: 'not_run', reason: 'The business scenarios have not been run on Camunda 7 yet.', ranAt: null, counts: { passed: 0, failed: 0, not_run: 1, total: 1 },
      items: [{ id: 'sc-1', description: 'Happy path', kind: 'happy-path', status: 'not_run', seconds: null, expectedCount: 3, executedCount: null, problems: [], incidents: [], why: 'The business scenarios have not been run on Camunda 7 yet.' }] },
    unitTests: { state: 'not_run', reason: '', passed: 0, failed: 0, skipped: 0, total: 0, source: '' },
  },
  needs: [{ kind: 'run-checks', text: 'Run the business scenarios on Camunda 7: not run yet.' }],
  inputs: { pegaGraph: { path: 'BRD/shop/pega-graph.json', sha256: 'abc123' } }, inputsDigest: 'd',
  technical: { generator: '.claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py', engine: 'pega-camunda7', camundaVersion: '7.24.0', files: {}, processes: ['order'], modelFiles: ['order.bpmn'], notes: [] },
};
const RAN: PegaMigrationReport = {
  ...READY, title: 'Migration to Camunda 8', camundaVersionSelected: '8.9', verdict: '2 of 4 Pega steps are migrated. 1 of 2 business scenarios pass on Camunda 8 (Run 8.9.0).',
  performance: {
    runtime: { family: 'Camunda 8', selectedVersion: '8.9', ranOnVersion: '8.9.0' },
    scenarios: { state: 'ran', reason: '', ranAt: '2026-11-01T10:00:00Z', counts: { passed: 1, failed: 1, not_run: 0, total: 2 }, items: [
      { id: 'sc-1', description: 'Happy path', kind: null, status: 'passed', seconds: 1.5, expectedCount: 3, executedCount: 3, problems: [], incidents: [], why: '' },
      { id: 'sc-2', description: 'Refusal', kind: null, status: 'failed', seconds: 2, expectedCount: 3, executedCount: 1, problems: ['declared but not executed: Task_Review'], incidents: [], why: '' }] },
    unitTests: { state: 'ran', reason: '', passed: 7, failed: 9, skipped: 0, total: 16, source: 'Camunda Process Test' },
  },
};

beforeEach(() => {
  vi.mocked(api.pegaMigrationReport).mockResolvedValue(READY);
  vi.mocked(api.send).mockResolvedValue({ handled: 'run' });
});
afterEach(() => vi.clearAllMocks());

describe('Pega rule names in the report read as the workflow’s own name', () => {
  const NAMED: PegaMigrationReport = {
    ...READY,
    workflows: [{
      ...READY.workflows[0], name: 'Claim Intake (Paymentapplication)', status: 'difference', reason: 'Joined with CLAIMINTAKE here.',
      steps: [{ ...READY.workflows[0].steps[1], reason: 'Merged with CLAIMINTAKE into one path.' }],
      connections: [{ ...READY.workflows[0].connections[0], when: 'The CLAIMINTAKE check passed', reason: 'Starts CLAIMINTAKE again.' }],
    }],
    operational: { ...READY.operational, statement: 'No deadline is set for CLAIMINTAKE.' },
  };

  it('in every line that shows a reason, a condition or the summary', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue(NAMED);
    const { container } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    await screen.findByRole('heading', { level: 2 });
    for (const button of screen.getAllByRole('button', { expanded: false })) if (button.textContent !== 'Technical details') await userEvent.click(button);
    const text = container.textContent ?? '';
    for (const words of ['Joined with Claim Intake here.', 'Merged with Claim Intake into one path.', 'when The Claim Intake check passed', 'Starts Claim Intake again.', 'No deadline is set for Claim Intake.']) expect(text).toContain(words);
    expect(text).not.toMatch(/claimintake/i);
  });
});

describe('every service level found, in plain words', () => {
  const PRECEDENCE = 'Pega runs them independently; a person must confirm which applies';
  const STAGE_PLAN = 'a timer on the stageâ€™s subprocess or on its user tasks (and an escalation when it passes)';
  type Ops = PegaMigrationReport['operational'];
  const withLevels = (serviceLevels: NonNullable<Ops['serviceLevels']>, caseLevel?: Ops['caseLevel']): PegaMigrationReport => ({ ...READY, operational: { ...READY.operational, caseLevel, serviceLevels } });
  const CASE_ONLY = { ruleName: 'SLA', plain: 'Deadline for the whole case: deadline 2 hours.', goal: null, deadline: '2 hours', lateAfter: null, urgency: null, stagesNever: false, followText: '',
    camunda: { state: 'not_built' as const, text: 'Not built yet. In Camunda this becomes: a due date and a timer on the whole process.' }, confirmed: null, needsReview: true };
  const stage = (plain: string, status: string | null = null) => ({ level: 'stage' as const, levelName: 'Stage', name: 'Review', plain, status, camundaPlan: STAGE_PLAN, needsReview: true });
  const show = async (r: PegaMigrationReport) => { vi.mocked(api.pegaMigrationReport).mockResolvedValue(r); render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />); await screen.findByRole('heading', { level: 2 }); };

  it('shows the whole case once and no precedence when it is the only level', async () => {
    await show(withLevels({ levels: [], levelsFound: ['case'], precedence: '' }, [CASE_ONLY]));
    expect(screen.getAllByTestId('case-level').length).toBe(1);
    expect(screen.queryByTestId('service-levels')).toBeNull();
    expect(screen.queryByTestId('service-level-precedence')).toBeNull();
  });
  it('shows case and stage together, once each, with the precedence text exactly as written', async () => {
    await show(withLevels({ levels: [{ level: 'case', levelName: 'Whole case', name: 'Order', plain: 'dup', status: null, camundaPlan: 'x', needsReview: true }, stage('Stage â€œReviewâ€: deadline 1 day (service level â€œDayâ€).')], levelsFound: ['case', 'stage'], precedence: PRECEDENCE }, [CASE_ONLY]));
    expect(screen.getAllByTestId('case-level').length).toBe(1);
    expect(screen.queryByText('dup')).toBeNull();
    const block = within(screen.getByTestId('service-levels'));
    expect(block.getByText('Stages')).toBeTruthy();
    expect(block.getByText('Stage â€œReviewâ€: deadline 1 day (service level â€œDayâ€).')).toBeTruthy();
    expect(block.getByText(`In Camunda this becomes: ${STAGE_PLAN}.`)).toBeTruthy();
    expect(screen.getByTestId('service-level-precedence').textContent).toBe(PRECEDENCE);
  });
  it('lists the candidates of an ambiguous same-name rule and asks a person to confirm', async () => {
    await show(withLevels({ levels: [stage('Stage â€œReviewâ€: it names the service level â€œDayâ€ and the export holds more than one rule of that name (Work-Order, Work-Shop); a person must confirm which applies.', 'ambiguous')], levelsFound: ['stage'], precedence: '' }));
    expect(screen.getByText(/Work-Order, Work-Shop/)).toBeTruthy();
    expect(screen.getByText(/a person must confirm which applies/)).toBeTruthy();
  });
  it('says a property-based time is known only when a case runs', async () => {
    await show(withLevels({ levels: [{ level: 'process', levelName: 'Process', name: 'Pay', plain: 'Process â€œPayâ€: the export states no fixed times; deadline comes from the property .Due (known only when a case runs).', status: null, camundaPlan: 'a timer on the subprocess that replaces this flow (and an escalation when it passes)', needsReview: true }], levelsFound: ['process'], precedence: '' }));
    expect(screen.getByRole('list', { name: 'Process' })).toBeTruthy();
    expect(screen.getByText(/known only when a case runs/)).toBeTruthy();
  });
  it('says a rule that is referenced but not in the export is unknown, not none, and groups steps', async () => {
    await show(withLevels({ levels: [stage('Stage â€œReviewâ€: it names the service level â€œDayâ€, which is referenced but not in the export, so its times are unknown, not none.', 'referenced_not_in_export'),
      { level: 'assignment', levelName: 'Assignment steps', name: 'Review', plain: 'Assignment steps: 2 state a service level.', status: null, camundaPlan: 'a due date or a timer on that user task', needsReview: true }], levelsFound: ['stage', 'assignment'], precedence: PRECEDENCE }));
    expect(screen.getByText(/referenced but not in the export, so its times are unknown, not none/)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Individual steps' })).toBeTruthy();
  });
  it('shows nothing extra when no levels were found', async () => {
    await show(withLevels({ levels: [], levelsFound: [], precedence: '' }));
    expect(screen.queryByTestId('service-levels')).toBeNull();
    expect(screen.queryByTestId('case-level')).toBeNull();
  });
  it('keeps working for an older report with no serviceLevels', async () => {
    await show(READY);
    expect(screen.queryByTestId('service-levels')).toBeNull();
  });
});

describe('the Pega migration report', () => {
  it('says the verdict in one plain sentence and shows the bar and counts', async () => {
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    expect(await screen.findByRole('heading', { level: 2, name: 'What was moved from Pega to Camunda 7.24.0' })).toBeTruthy();
    expect(screen.getByTestId('verdict').textContent).toBe(READY.verdict);
    const bar = screen.getByRole('img');
    expect(bar.getAttribute('aria-label')).toBe(`2 ${COUNT_WORDS.migrated}, 1 ${COUNT_WORDS.difference}, 1 ${COUNT_WORDS.yet_to_migrate}, 0 ${COUNT_WORDS.not_migrated}, 0 ${COUNT_WORDS.decision}, out of 4 Pega steps`);
    expect(bar.getAttribute('aria-label')).not.toMatch(/with a difference/i);
    expect(bar.querySelectorAll('[data-segment]').length).toBe(3);
    expect(screen.getByText('Steps: 4 in Pega. 3 of 4 are planned in Camunda; 1 is changed (each says what is different). 1 is not carried over or still to do.')).toBeTruthy();
  });

  it('titles the tab content with Camunda 8 for a Camunda 8 build', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue(RAN);
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    expect(await screen.findByRole('heading', { level: 2, name: 'What was moved from Pega to Camunda 8.9' })).toBeTruthy();
    expect(screen.getByText(/How it performs on Camunda 8/)).toBeTruthy();
  });

  it('puts each Pega step beside its Camunda element; a difference shows only the exact difference, never a generic label', async () => {
    const { container } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const steps = within(await screen.findByRole('list', { name: 'Steps of Order' }));
    expect(steps.getAllByText('Carried over as is').length).toBe(1);
    expect(steps.getByText('Not done yet')).toBeTruthy();
    expect(steps.getByText('What is different: Only when every box is ticked.')).toBeTruthy();
    for (const phrase of OLD_PHRASES) expect(container.textContent).not.toContain(phrase);
    expect(steps.getByText("A user task for the group 'clerks'")).toBeTruthy();
    expect(steps.getAllByText('Planned but missing in the process').length).toBe(2);
    expect(steps.queryByText(/No matching Camunda element/)).toBeNull();
    expect(steps.getByText('Automatic step (no name in Pega)')).toBeTruthy();
    expect(steps.queryByText(/\[Utility\]/)).toBeNull();
    expect(screen.queryByText(/plan decision/)).toBeNull();
  });

  it('shows deadlines honestly: "Not stated in the Pega export", never an invented value', async () => {
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const section = within(await screen.findByRole('region', { name: /Deadlines, urgency/ }));
    expect(section.getAllByText('Not stated in the Pega export.').length).toBe(3);
    expect(section.getByText(/has no deadline, priority or timer/)).toBeTruthy();
    expect(section.getByText(/It is for the group 'clerks'/)).toBeTruthy();
    expect(section.getByText('Deadline in Pega')).toBeTruthy();
  });

  it('lists the service-level rules with their times and says when no step uses them', async () => {
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const rules = within(await screen.findByRole('list', { name: 'Service-level rules' }));
    expect(rules.getByText('Fast')).toBeTruthy();
    expect(rules.getByText('Goal 1 hour, deadline 2 hours. Urgency starts at 10, then 20 at the deadline.')).toBeTruthy();
    expect(rules.getByText(/No step we could read points to this rule/)).toBeTruthy();
  });

  it('never shows the confusing "Nothing to migrate" chip for a step that says Never', async () => {
    const base = READY.operational.items[0];
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...READY, operational: { ...READY.operational, items: [{ ...base, statusKey: 'migrated', status: 'No deadline on this step in Pega', sla: { status: 'none_configured', text: 'No deadline is set on this step in Pega (its own setting is \u201cNever\u201d).', values: {} } }] } });
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const section = within(await screen.findByRole('region', { name: /Deadlines, urgency/ }));
    expect(section.getAllByText('No deadline on this step in Pega').length).toBe(1);
    expect(section.queryByText(/Nothing to migrate/)).toBeNull();
    expect(section.getByText(/No deadline is set on this step in Pega/)).toBeTruthy();
  });

  it('keeps no email address and no "will become" preview wording in the page', async () => {
    const { container } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    await screen.findByRole('heading', { level: 2 });
    expect(container.textContent).not.toMatch(/@/);
    expect(container.textContent).not.toMatch(/Will become|Migration preview/);
  });

  it('explains the five results near the top and lists what is carried over in three groups', async () => {
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const legend = within(await screen.findByRole('region', { name: 'What the results mean' }));
    expect(legend.getAllByRole('listitem').length).toBe(5);
    expect(legend.getByText(RESULT_MEANING.difference)).toBeTruthy();
    expect(legend.queryByText(/with a difference/i)).toBeNull();
    const brief = within(screen.getByRole('region', { name: 'In short' }));
    expect(brief.getByText('Carried over unchanged')).toBeTruthy();
    expect(brief.getByText('Carried over with changes')).toBeTruthy();
    expect(brief.getByText('Not carried over, or still to do')).toBeTruthy();
    expect(brief.getAllByText('What is different: Only when every box is ticked.').length).toBe(1);
  });

  it('makes "change in some way" clickable and says what Decisions are, also when there are none', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const tile = within((await screen.findByText(/^Conditions between steps: 1 in Pega/)).parentElement as HTMLElement);
    await user.click(tile.getByRole('button', { name: /1 changed: show what is different/ }));
    expect(tile.getByText('What is different: Taken only when ticked.')).toBeTruthy();
    expect(screen.getByText('Decisions: 1 in Pega. All 1 is planned in Camunda; none change.')).toBeTruthy();
    unmount();
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...READY, summary: { ...READY.summary, decisions: counts(0, 0) } });
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    expect(await screen.findByText('Decisions: Pega steps that choose a path using a rule. This project has none.')).toBeTruthy();
    expect(screen.queryByText('None found')).toBeNull();
  });

  it('says nothing has run, offers one button, and asks the project agent', async () => {
    const user = userEvent.setup();
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const perf = within(await screen.findByRole('region', { name: 'How it performs on Camunda 7' }));
    expect(perf.getByText(/Nothing is shown here until they have run/)).toBeTruthy();
    expect(perf.getByText('The automatic tests have not been run yet.')).toBeTruthy();
    await user.click(perf.getByRole('button', { name: 'Run the checks' }));
    expect(api.send).toHaveBeenCalledWith('shop', runChecksMessage('Camunda 7'), 'pega-camunda7');
    expect(await screen.findByText(/Asked\. The results appear here/)).toBeTruthy();
  });

  it('shows real results when they ran, with no run button', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue(RAN);
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda8" />);
    const perf = within(await screen.findByRole('region', { name: 'How it performs on Camunda 8' }));
    expect(perf.getByText(/1 of 2 business scenarios pass\. 1 fail\./)).toBeTruthy();
    expect(perf.getByText(/Ran on the local Camunda 8 Run 8.9.0/)).toBeTruthy();
    expect(perf.getByText('Followed 1 of 3 expected steps.')).toBeTruthy();
    expect(perf.getByText(/declared but not executed/)).toBeTruthy();
    expect(perf.getByText('Automatic tests: 7 passed, 9 failed of 16.')).toBeTruthy();
    expect(perf.queryByRole('button', { name: 'Run the checks' })).toBeNull();
  });

  it('keeps ids, hashes and file names behind a closed Technical details', async () => {
    const user = userEvent.setup();
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    await screen.findByRole('heading', { level: 2 });
    expect(screen.queryByText(/abc123/)).toBeNull();
    expect(screen.queryByText(/order\.bpmn/)).toBeNull();
    expect(screen.queryByText(/Task_Review/)).toBeNull();
    expect(screen.queryByText(/plan decision/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText(/Only when every box is ticked\. \[plan decision Q2\]/)).toBeTruthy();
    expect(screen.getByText(/abc123/)).toBeTruthy();
    expect(screen.getAllByText(/Task_Review/).length).toBeGreaterThan(0);
  });

  it('lists what is still needed, and says so when nothing is', async () => {
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    expect(await screen.findByText('Run the business scenarios on Camunda 7: not run yet.')).toBeTruthy();
  });

  it('degrades when the Pega project is missing, and shows a plain error when the report cannot be loaded', async () => {
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...READY, state: 'no-graph', verdict: 'The Pega project is not available, so there is nothing to compare the Camunda workflow with yet.', workflows: [], needs: [{ kind: 'graph', text: 'The Pega project file is missing.' }] });
    const { unmount } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    expect(await screen.findByText(/nothing to compare the Camunda workflow with yet/)).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    unmount();
    vi.mocked(api.pegaMigrationReport).mockRejectedValue(new Error('The Camunda build of this Pega project has not started yet, so there is no migration to report. Build it first.'));
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/has not started yet/);
  });
});

describe('every row reads plainly, whatever internal wording the mapping used', () => {
  const REFS = ['(plan decision Q5)', '(assumption A4)', '(conflict C2)', '[plan decision Q4]'];
  const IDS = ['Flow_Checker_Reject', 'ServiceTask_SendRejectionNotice', 'EndEvent_RejectedByChecker', 'Gateway_0x9k2'];
  const JARGON = ['the incoming flow', 'a listener', 'a delegate', 'a gateway'];
  const generated = REFS.flatMap((ref, i) => IDS.map((id, j) => `Entering the task uses ${JARGON[(i + j) % JARGON.length]} through ${id} ${ref} and the rule body is not in the export.`));
  const ID_LIKE = /\b[A-Za-z]+_[A-Za-z0-9_]+|\b[QAC]\d+\b|plan decision|assumption|conflict|listener|delegate|gateway|incoming flow/;

  it.each(generated)('shows %s without ids, plan references or jargon, and the original only under Technical details', async (reason) => {
    const user = userEvent.setup();
    const base = READY.workflows[0];
    const rows = (status: 'difference' | 'not_migrated' | 'decision') => ({ status, statusWord: 'x', reason, reasonOriginal: reason });
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({
      ...READY,
      workflows: [{ ...base, ...rows('difference'), steps: base.steps.map((st) => ({ ...st, ...rows('difference'), camunda: null })), connections: base.connections.map((c) => ({ ...c, ...rows('not_migrated') })) }],
    });
    const { container } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    await screen.findByRole('heading', { level: 2 });
    const text = container.textContent ?? '';
    expect(text).not.toMatch(ID_LIKE);
    for (const phrase of OLD_PHRASES) expect(text).not.toContain(phrase);
    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect((container.textContent ?? '').includes(reason)).toBe(true);
  });

  it('writes the difference from the kinds involved when the reason is empty, and says what a Start becomes in plain words', async () => {
    const base = READY.workflows[0];
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...READY, workflows: [{ ...base, steps: [{ ...base.steps[0], name: 'Start', pegaType: 'start', status: 'difference', reason: '', reasonOriginal: undefined, camunda: { ...camunda, plain: 'Starts the process' } }], connections: [] }] });
    render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    const steps = within(await screen.findByRole('list', { name: 'Steps of Order' }));
    expect(steps.getByText(/^What is different: Pega's stage start has no matching shape in Camunda; the task starts from the previous step instead\./)).toBeTruthy();
    expect(steps.getByText('Starts the process')).toBeTruthy();
    expect(steps.queryByText(/connection between two steps/i)).toBeNull();
  });
});

describe('the plan and the process model name different ways of carrying a step out', () => {
  it('shows one extra plain line, and none when they agree', async () => {
    const base = READY.workflows[0];
    const note = 'The plan says: an external task worker (separate code that picks the job up); the process model uses: code that runs inside the application.';
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...READY, workflows: [{ ...base, steps: [{ ...base.steps[0], status: 'difference', reason: 'Switched off until a provider is supplied.', implementationNote: note }, base.steps[1]] }] });
    const { container } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    await screen.findByRole('list', { name: 'Steps of Order' });
    expect((container.textContent ?? '').split(note).length - 1).toBe(1);
  });

  it('names a condition by display names and plain kinds in the rendered list', async () => {
    const base = READY.workflows[0];
    vi.mocked(api.pegaMigrationReport).mockResolvedValue({ ...READY, workflows: [{ ...base, steps: [{ ...base.steps[1], pegaId: 'w:0/Decision1', name: 'Decision1', pegaType: 'decision' }], connections: [{ ...base.connections[0], pegaId: 'w:0/T', from: 'Decision1', to: '__END__', when: 'MakerReview' }] }] });
    const { container } = render(<PegaMigrationReportView slug="shop" engine="pega-camunda7" />);
    await screen.findByRole('heading', { level: 2 });
    expect(screen.getAllByText('From the decision to the end of the flow').length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(/Decision1|__END__|MakerReview/);
  });
});
