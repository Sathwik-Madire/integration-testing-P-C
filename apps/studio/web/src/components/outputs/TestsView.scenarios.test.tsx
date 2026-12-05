// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestScenario, TestsReport } from '../../../../shared/types';
import { api } from '../../api/client';
import { useTests } from '../../hooks/useTests';
import { resetStore } from '../../state/store';
import { TestsView } from './TestsView';

vi.mock('../../api/client', () => ({ api: { tests: vi.fn(), send: vi.fn(), codeFile: vi.fn() } }));

const BASE: TestsReport = {
  updatedAt: '2026-10-22T09:30:00Z', running: false, summary: { passed: 0, failed: 0, skipped: 0 },
  suites: [], scenarios: [], files: [], sources: [], problems: 0,
};
const unit = (name: string, passed: number, failed = 0) => ({ name, passed, failed, skipped: 0 });
const process = (name: string, passed: number, failed = 0) => ({ name, passed, failed, skipped: 0, process: true as const });
const total = (suites: { passed: number; failed: number; skipped: number }[]) =>
  suites.reduce((t, s) => ({ passed: t.passed + s.passed, failed: t.failed + s.failed, skipped: t.skipped + s.skipped }), { passed: 0, failed: 0, skipped: 0 });
const make = (scenarios: TestScenario[], suites: TestsReport['suites'] = []): TestsReport => ({ ...BASE, scenarios, suites, summary: total(suites) });

const RICH: TestScenario = {
  id: 'incomplete', name: 'Incomplete ticket', status: 'passed', description: 'A ticket with gaps is sent back.',
  purpose: 'Proves that a ticket with missing details is caught before anyone works on it.',
  requirementIds: ['R2'], requirements: [{ id: 'R2', name: 'Validate required fields.', text: 'Tickets missing required fields are returned for clarification.' }],
  kind: 'negative', assertions: ['The requester is asked for more detail', 'No ticket is created'], steps: ['Validate ticket'], durationMs: 1234,
};

/** Words a person reads: no dotted class or file name and no camelCase token. */
const DOTTED = /\b[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+|\b\w+\.(?:java|tsx?|sql|json|md|xml)\b/;
const CAMEL = /\b[a-z]+[A-Z]\w*/;
const plainText = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.textContent ?? '');
  return parts.join(' ');
};
const expectPlain = (container: HTMLElement) => {
  expect(plainText(container)).not.toMatch(DOTTED);
  expect(plainText(container)).not.toMatch(CAMEL);
};

function Harness({ slug = 'loan' }: { slug?: string }) {
  const state = useTests(slug, true, false);
  return <TestsView slug={slug} state={state} engine="camunda" running={false} />;
}
const show = (report: TestsReport, slug = 'loan') => {
  vi.mocked(api.tests).mockResolvedValue(report);
  return render(<Harness slug={slug} />);
};
const section = () => screen.getByRole('region', { name: 'What the business scenarios prove' });
const ready = () => screen.findByRole('region', { name: 'What the business scenarios prove' });
const items = () => within(section()).getAllByRole('listitem').filter((li) => li.querySelector(':scope > details') !== null);
const detailsOf = (li: HTMLElement) => li.querySelector(':scope > details') as HTMLDetailsElement;
const summaryOf = (li: HTMLElement) => detailsOf(li).querySelector(':scope > summary') as HTMLElement;

beforeEach(() => {
  resetStore();
  vi.mocked(api.send).mockResolvedValue({ handled: 'run' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('a business scenario as one compact row', () => {
  it('shows only the status, one line and the kind in the row, and keeps the rest closed', async () => {
    const { container } = show(make([RICH], [unit('com.x.AssignmentServiceTest', 4)]));
    await ready();
    const [li] = items();
    expect(summaryOf(li)).toHaveTextContent('Passes');
    expect(summaryOf(li)).toHaveTextContent('Rejected case');
    expect(summaryOf(li)).toHaveTextContent('A ticket with gaps is sent back.');
    expect(summaryOf(li)).toHaveTextContent('Show details');
    expect(detailsOf(li)).not.toHaveAttribute('open');
    for (const hidden of ['Why this test exists', 'What it proves', 'The requester is asked for more detail', 'Covers: Validate ticket', 'Ran in 1.2 seconds', 'Tickets missing required fields are returned for clarification.']) {
      expect(screen.getByText(hidden)).not.toBeVisible();
    }
    expectPlain(container);
  });

  it('opens with the reason in the BRD words, what it proves, what it covers and how long it took', async () => {
    const { container } = show(make([RICH], [unit('com.x.AssignmentServiceTest', 4)]));
    await ready();
    const [li] = items();
    await userEvent.click(summaryOf(li));
    expect(detailsOf(li)).toHaveAttribute('open');
    expect(summaryOf(li)).toHaveTextContent('Hide details');
    expect(within(li).getByText('Why this test exists')).toBeVisible();
    expect(li).toHaveTextContent('Proves that a ticket with missing details is caught before anyone works on it.');
    expect(within(li).getByText('What it proves')).toBeVisible();
    expect(within(li).getByText('The requester is asked for more detail')).toBeVisible();
    expect(within(li).getByText('Covers: Validate ticket')).toBeVisible();
    expect(within(li).getByText('Ran in 1.2 seconds')).toBeVisible();
    expectPlain(container);
  });

  it('gives each requirement one short line, with its full rule behind Read the requirement', async () => {
    show(make([RICH]));
    await ready();
    const [li] = items();
    await userEvent.click(summaryOf(li));
    const line = within(li).getByText(/Requirement R2/).closest('li') as HTMLElement;
    expect(line).toHaveTextContent('Requirement R2 (Validate required fields)');
    expect(line.querySelector('details')).not.toHaveAttribute('open');
    expect(within(line).getByText('Tickets missing required fields are returned for clarification.')).not.toBeVisible();
    await userEvent.click(within(line).getByText('Read the requirement'));
    expect(within(line).getByText('Tickets missing required fields are returned for clarification.')).toBeVisible();
  });

  it('names a requirement that cannot be found plainly and does not invent words for it', async () => {
    show(make([{ ...RICH, requirementIds: ['R2', 'R99'], assertions: undefined }]));
    await ready();
    expect(items()[0]).toHaveTextContent('Requirement R99: not found in the requirements.');
  });

  it('shows a requirement whose text is only its name with no nested disclosure', async () => {
    show(make([
      { id: 'a', name: 'A', status: 'passed', requirementIds: ['R5'] },
      { id: 'b', name: 'B', status: 'passed', requirementIds: ['R1'], requirements: [{ id: 'R1', name: 'Receive a new ticket.', text: 'Receive a new ticket.' }] },
    ]));
    await ready();
    const [a, b] = items();
    expect(a).toHaveTextContent('Requirement R5: not found in the requirements.');
    expect(b).toHaveTextContent('Requirement R1: Receive a new ticket.');
    expect(b.querySelectorAll('details')).toHaveLength(1);
  });

  it('has nothing to open when the optional fields are absent', async () => {
    show(make([{ id: 'v', name: 'Valid ticket', status: 'passed', description: 'A complete ticket is routed.' }], [unit('com.x.TicketTest', 2)]));
    await ready();
    const [li] = items();
    expect(summaryOf(li)).toHaveTextContent('A complete ticket is routed.');
    expect(screen.queryByText('Why this test exists')).not.toBeInTheDocument();
    expect(screen.queryByText('What it proves')).not.toBeInTheDocument();
  });

  it('keeps only the first sentence of a long description in the row and the whole of it inside', async () => {
    const description = 'A critical ticket is escalated at once. The on-call manager is told and the ticket is marked urgent for everyone on the team.';
    show(make([{ id: 'c', name: 'C', status: 'passed', description }]));
    await ready();
    const [li] = items();
    expect(within(summaryOf(li)).getByText('A critical ticket is escalated at once.')).toBeInTheDocument();
    expect(summaryOf(li)).not.toHaveTextContent('on-call manager');
    expect(within(li).getByText(description)).not.toBeVisible();
    await userEvent.click(summaryOf(li));
    expect(within(li).getByText(description)).toBeVisible();
  });

  it('shows the reason section when the purpose is given without requirements, and the name when there is no description', async () => {
    show(make([{ id: 'v', name: 'Valid ticket', status: 'passed', purpose: 'Shows the normal route works.' }]));
    await ready();
    expect(summaryOf(items()[0])).toHaveTextContent('Valid ticket');
    expect(items()[0]).toHaveTextContent('Why this test exists');
    expect(screen.getByText('Shows the normal route works.')).not.toBeVisible();
  });

  it('says why a failed scenario failed in its row when the results give one, and opens it by default', async () => {
    show(make([{ ...RICH, status: 'failed', failure: 'The ticket was routed to the wrong team.' }]));
    await ready();
    const [li] = items();
    expect(summaryOf(li)).toHaveTextContent('Failed');
    expect(summaryOf(li)).toHaveTextContent('The ticket was routed to the wrong team.');
    expect(detailsOf(li)).toHaveAttribute('open');
    expect(within(li).getByText('What it should prove')).toBeVisible();
  });

  it('does not say a failed or unchecked scenario proves anything', async () => {
    show(make([{ ...RICH, status: 'failed' }, { ...RICH, id: 'y', status: 'not-run' }, { ...RICH, id: 'z' }]));
    await ready();
    const [failed, notRun, passed] = items();
    expect(within(failed).getByText('What it should prove')).toBeInTheDocument();
    expect(within(notRun).getByText('What it should prove')).toBeInTheDocument();
    expect(within(passed).getByText('What it proves')).toBeInTheDocument();
  });

  it('handles many scenarios', async () => {
    const many = Array.from({ length: 60 }, (_, i): TestScenario => ({ ...RICH, id: `s${i}`, name: `Scenario ${i}`, description: `Scenario number ${i} is handled.` }));
    const { container } = show(make(many));
    await ready();
    expect(items()).toHaveLength(60);
    expect(screen.getByText('All 60 business scenarios pass.')).toBeInTheDocument();
    expectPlain(container);
  });
});

describe('order, groups and what stays open', () => {
  const mixed: TestScenario[] = [
    { id: 'p1', name: 'P1', status: 'passed', description: 'Pass one.' },
    { id: 'n1', name: 'N1', status: 'not-run', description: 'Not run one.' },
    { id: 'f1', name: 'F1', status: 'failed', description: 'Fail one.' },
    { id: 'p2', name: 'P2', status: 'passed', description: 'Pass two.' },
    { id: 'f2', name: 'F2', status: 'failed', description: 'Fail two.' },
  ];

  it('lists failed first, then not run, then passed, in the declared order inside each group', async () => {
    show(make(mixed));
    await ready();
    const lines = items().map((li) => summaryOf(li).textContent ?? '');
    expect(['Fail one.', 'Fail two.', 'Not run one.', 'Pass one.', 'Pass two.'].map((t, i) => lines[i].includes(t))).toEqual([true, true, true, true, true]);
    expect(lines).toHaveLength(5);
  });

  it('heads each group with its count', async () => {
    show(make(mixed));
    await ready();
    expect(within(section()).getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Needs attention (2)', 'Not run yet (1)', 'Passed (2)']);
  });

  it('has only the Passed heading when everything passes', async () => {
    show(make([mixed[0]]));
    await ready();
    expect(within(section()).getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Passed (1)']);
  });

  it('opens only the failing scenarios on load, and says Failed and Not run yet in words', async () => {
    show(make(mixed));
    await ready();
    expect(items().map((li) => detailsOf(li).open)).toEqual([true, true, false, false, false]);
    expect(summaryOf(items()[0])).toHaveTextContent('Failed');
    expect(summaryOf(items()[2])).toHaveTextContent('Not run yet');
    expect(screen.queryByText('Fails')).not.toBeInTheDocument();
  });

  it('opens and closes every scenario with one button', async () => {
    show(make(mixed));
    await ready();
    await userEvent.click(screen.getByRole('button', { name: 'Show all details' }));
    expect(items().every((li) => detailsOf(li).open)).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Hide all details' }));
    expect(items().some((li) => detailsOf(li).open)).toBe(false);
    expect(screen.getByRole('button', { name: 'Show all details' })).toBeInTheDocument();
  });

  it('keeps what a person opened for each project while the results stay the same, and forgets it on a new run', async () => {
    const first = show(make(mixed));
    await ready();
    await userEvent.click(summaryOf(items()[3]));
    expect(detailsOf(items()[3]).open).toBe(true);
    first.unmount();

    const again = show(make(mixed));
    await ready();
    expect(items().map((li) => detailsOf(li).open)).toEqual([true, true, false, true, false]);
    again.unmount();

    const other = show(make(mixed), 'other');
    await ready();
    expect(items().map((li) => detailsOf(li).open)).toEqual([true, true, false, false, false]);
    other.unmount();

    show(make(mixed.map((s) => (s.id === 'n1' ? { ...s, status: 'passed' as const } : s))));
    await ready();
    expect(items().map((li) => detailsOf(li).open)).toEqual([true, true, false, false, false]);
  });
});

describe('the headline puts the business scenarios first', () => {
  it('never says all checks pass when only unit checks ran and no scenario did', async () => {
    show(make([{ id: 'a', name: 'A', status: 'not-run' }, { id: 'b', name: 'B', status: 'not-run' }], [unit('com.x.TicketTest', 31)]));
    expect(await screen.findByText('The business scenarios have not run yet. All 31 automatic checks pass.')).toBeInTheDocument();
    expect(screen.queryByText(/^All 31 automatic checks pass\.$/)).not.toBeInTheDocument();
  });

  it('says the business scenarios have not run when nothing else ran either', async () => {
    show(make([{ id: 'a', name: 'A', status: 'not-run' }]));
    expect(await screen.findByText('The business scenario has not run yet.')).toBeInTheDocument();
  });

  it('counts the scenarios that passed when only some ran', async () => {
    show(make([{ id: 'a', name: 'A', status: 'passed' }, { id: 'b', name: 'B', status: 'not-run' }, { id: 'c', name: 'C', status: 'not-run' }], [unit('com.x.TicketTest', 5)]));
    expect(await screen.findByText('1 of 3 business scenarios pass; 2 not checked yet. All 5 automatic checks pass.')).toBeInTheDocument();
  });

  it('leads with the scenarios when all pass', async () => {
    show(make([{ id: 'a', name: 'A', status: 'passed' }], [unit('com.x.TicketTest', 5)]));
    expect(await screen.findByText('The business scenario passes. All 5 automatic checks pass.')).toBeInTheDocument();
  });

  it('still reads as before for a project that declares no scenarios', async () => {
    show(make([], [unit('com.x.TicketTest', 5)]));
    expect(await screen.findByText('All 5 automatic checks pass.')).toBeInTheDocument();
  });

  it('names a failing process run and a failing unit check', async () => {
    show(make([{ id: 'a', name: 'A', status: 'passed' }], [process('x.TicketTriageProcessTest', 7, 1), unit('x.TicketTest', 4, 2)]));
    expect(await screen.findByText('The business scenario passes. 1 of 8 process checks need attention. 2 of 6 automatic checks need attention.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Ticket triage process has 1 failing check');
  });
});

describe('process runs and unit groups', () => {
  const suites = [process('x.TicketTriageProcessTest', 8), unit('x.workers.AssignTicketWorkerTest', 3), unit('x.services.AssignmentServiceTest', 2)];
  const groupRows = () => within(screen.getByRole('list', { name: 'Other checks' })).getAllByRole('listitem').filter((li) => li.querySelector(':scope > details') !== null);

  it('keeps the process run apart from the unit groups', async () => {
    const { container } = show(make([RICH], suites));
    await ready();
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([
      'What the business scenarios prove', 'Passed (1)', 'What ran through the real process', 'What else was checked',
    ]);
    const process = within(screen.getByRole('list', { name: 'Process checks' })).getAllByRole('listitem');
    expect(process).toHaveLength(1);
    expect(process[0]).toHaveTextContent('Ticket triage process');
    expect(process[0]).toHaveTextContent('8 checks pass');
    expect(container.textContent).not.toContain('TicketTriageProcessTest');
    expectPlain(container);
  });

  it('gives each unit group one summary row with what it protects, and the counts inside a closed disclosure', async () => {
    const { container } = show(make([RICH], suites));
    await ready();
    const rows = groupRows();
    expect(rows.map((li) => li.querySelector('summary')?.textContent)).toEqual([
      expect.stringContaining('Assign ticket worker'), expect.stringContaining('Assignment service'),
    ]);
    const first = rows[0].querySelector('summary') as HTMLElement;
    expect(first).toHaveTextContent('3 checks pass');
    expect(first).toHaveTextContent('What this protects: each background step does its job and reports back correctly.');
    expect(first).toHaveTextContent('Show details');
    expect(rows[0].querySelector('details')).not.toHaveAttribute('open');
    expect(within(rows[0]).getByText('3 checks pass', { selector: 'li' })).not.toBeVisible();
    await userEvent.click(first);
    expect(within(rows[0]).getByText('3 checks pass', { selector: 'li' })).toBeVisible();
    expectPlain(container);
  });

  it('lists failing unit groups first, opened, as M of N need attention', async () => {
    show(make([RICH], [unit('x.OkServiceTest', 5), unit('x.workers.BadWorkerTest', 2, 1)]));
    await ready();
    const rows = groupRows();
    expect(rows[0].querySelector('summary')).toHaveTextContent('Bad worker');
    expect(rows[0].querySelector('summary')).toHaveTextContent('1 of 3 checks need attention');
    expect(rows[0].querySelector('details')).toHaveAttribute('open');
    expect(rows[1].querySelector('details')).not.toHaveAttribute('open');
  });

  it('keeps the exact suite names behind Technical details', async () => {
    show(make([RICH], suites));
    await ready();
    expect(screen.getByRole('button', { name: 'Technical details' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('has no process section when no process suite ran', async () => {
    show(make([RICH], [unit('x.AssignmentServiceTest', 2)]));
    await ready();
    expect(screen.queryByRole('heading', { name: 'What ran through the real process' })).not.toBeInTheDocument();
  });
});
