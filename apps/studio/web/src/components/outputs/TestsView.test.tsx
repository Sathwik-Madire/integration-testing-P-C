// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeFile, EngineChoice, TestsReport } from '../../../../shared/types';
import { api } from '../../api/client';
import { TESTS_POLL_MS, useTests } from '../../hooks/useTests';
import { resetStore } from '../../state/store';
import { RUN_TESTS_MESSAGE, TestsView } from './TestsView';

vi.mock('../../api/client', () => ({ api: { tests: vi.fn(), send: vi.fn(), codeFile: vi.fn() } }));

const EMPTY: TestsReport = { updatedAt: null, running: false, summary: { passed: 0, failed: 0, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0 };
const PASSING: TestsReport = {
  updatedAt: '2026-10-22T09:30:00Z', running: false, summary: { passed: 31, failed: 0, skipped: 0 },
  suites: [{ name: 'com.x.TicketTest', passed: 30, failed: 0, skipped: 0 }, { name: 'com.x.AuditTest', passed: 1, failed: 0, skipped: 0 }],
  scenarios: [
    { id: 'valid', name: 'Valid ticket', status: 'passed', description: 'A complete ticket is routed and assigned.', steps: ['Validate ticket', 'Ticket triage'] },
    { id: 'critical', name: 'Critical ticket escalates', status: 'passed', description: 'A critical ticket is escalated at once.' },
  ],
  files: [{ path: 'backend/src/test/java/com/x/TicketTest.java', suite: 'com.x.TicketTest' }, { path: 'frontend/src/App.test.tsx', suite: 'App.test.tsx' }],
  sources: ['backend/target/surefire-reports'], problems: 0,
};
const FAILING: TestsReport = {
  ...PASSING, summary: { passed: 33, failed: 2, skipped: 1 },
  suites: [{ name: 'com.x.TicketTest', passed: 29, failed: 2, skipped: 1 }, { name: 'com.x.AuditTest', passed: 4, failed: 0, skipped: 0 }],
  scenarios: [
    { id: 'valid', name: 'Valid ticket', status: 'passed', description: 'A complete ticket is routed and assigned.', steps: ['Validate ticket'] },
    { id: 'late', name: 'Late ticket', status: 'not-run' },
    { id: 'critical', name: 'Critical ticket escalates', status: 'failed', description: 'A critical ticket is escalated at once.', steps: ['Validate ticket', 'Escalate ticket'] },
  ],
};

/** Words a person reads: no dotted class or file name and no camelCase token. */
const DOTTED = /\b[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+|\b\w+\.(?:java|tsx?|sql|json|md|xml)\b/;
const CAMEL = /\b[a-z]+[A-Z]\w*/;
/** The text a reader sees, with a space between neighbouring elements so words never run together. */
const plainText = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.textContent ?? '');
  return parts.join(' ');
};
const expectPlain = (container: HTMLElement) => {
  const text = plainText(container);
  expect(text).not.toMatch(DOTTED);
  expect(text).not.toMatch(CAMEL);
  expect(text).not.toMatch(/[a-z]Tests?\b/);
};

function Harness({ active = true, running = false, engine = 'camunda' as EngineChoice }) {
  const state = useTests('loan', active, running);
  return <TestsView slug="loan" state={state} engine={engine} running={running} />;
}

beforeEach(() => {
  resetStore();
  vi.mocked(api.tests).mockResolvedValue(PASSING);
  vi.mocked(api.send).mockResolvedValue({ handled: 'run' });
  vi.mocked(api.codeFile).mockImplementation(async (_slug, path): Promise<CodeFile> => ({ path, kind: 'text', language: 'java', size: 20, content: 'class TicketTest {}\n' }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** The one-line text of every scenario row (what is visible before anything is opened), and of every unit group. */
const rowLines = (region: HTMLElement) => within(region).getAllByRole('listitem').flatMap((li) => {
  const summary = li.querySelector(':scope > details > summary');
  return summary === null ? [] : [summary.textContent ?? ''];
});
const scenarioRows = () => rowLines(screen.getByRole('region', { name: 'What the business scenarios prove' }));
const checkRows = () => rowLines(screen.getByRole('list', { name: 'Other checks' }));

const openDetails = async () => userEvent.click(await screen.findByRole('button', { name: 'Technical details' }));

describe('TestsView', () => {
  it('says it is reading while the first answer is on its way', () => {
    vi.mocked(api.tests).mockReturnValue(new Promise(() => undefined));
    render(<Harness />);
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
  });

  it('says the checks have not run yet, and how they run, when there are no results', async () => {
    vi.mocked(api.tests).mockResolvedValue(EMPTY);
    const { container } = render(<Harness />);
    expect(await screen.findByText('The checks have not run yet.')).toBeInTheDocument();
    expect(screen.getByText(/Ask the agent to run them with the button/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run the tests' })).toBeEnabled();
    expect(screen.queryByText('Live')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Technical details' })).not.toBeInTheDocument();
    expectPlain(container);
  });

  it('opens with one verdict sentence, then what the scenarios prove, then what else was checked, when everything passes', async () => {
    const { container } = render(<Harness />);
    expect(await screen.findByText('All 2 business scenarios pass. All 31 automatic checks pass.')).toBeInTheDocument();
    expect(screen.getByText(/^Checked /)).toBeInTheDocument();
    const headings = screen.getAllByRole('heading').map((h) => h.textContent);
    expect(headings).toEqual(['What the business scenarios prove', 'Passed (2)', 'What else was checked']);

    expect(scenarioRows()).toEqual([
      'PassesA complete ticket is routed and assigned.Show details',
      'PassesA critical ticket is escalated at once.Show details',
    ]);
    within(screen.getByRole('region', { name: 'What the business scenarios prove' })).getAllByRole('listitem').forEach((li) => li.querySelectorAll('svg').forEach((svg) => expect(svg).toHaveAttribute('aria-hidden', 'true')));
    expect(screen.getByText('Covers: Validate ticket, Ticket triage')).not.toBeVisible();

    expect(checkRows()).toEqual([
      'Ticket30 checks passWhat this protects: this part of the application keeps working as designed.Show details',
      'Audit1 check passesWhat this protects: every action is recorded so it can be reviewed later.Show details',
    ]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expectPlain(container);
  });

  it('names the scenario by its title when the bindings give no description, and drops the Covers line without steps', async () => {
    vi.mocked(api.tests).mockResolvedValue({ ...PASSING, scenarios: [{ id: 'valid', name: 'Valid ticket', status: 'passed' }] });
    render(<Harness />);
    await screen.findByRole('region', { name: 'What the business scenarios prove' });
    expect(scenarioRows()).toEqual(['PassesValid ticketShow details']);
    expect(screen.queryByText(/^Covers:/)).not.toBeInTheDocument();
  });

  it('shortens a long Covers line', async () => {
    const steps = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'];
    vi.mocked(api.tests).mockResolvedValue({ ...PASSING, scenarios: [{ id: 'v', name: 'V', status: 'passed', description: 'A long path.', steps }] });
    render(<Harness />);
    expect(await screen.findByText('Covers: One, Two, Three, Four, Five, Six and 2 more')).not.toBeVisible();
  });

  it('leads with the failures, in words, and lists failed scenarios first', async () => {
    vi.mocked(api.tests).mockResolvedValue(FAILING);
    const { container } = render(<Harness />);
    expect(await screen.findByText('1 of 3 business scenarios need attention. 2 of 36 automatic checks need attention.')).toBeInTheDocument();
    expect(scenarioRows()).toEqual([
      'FailedA critical ticket is escalated at once.Hide details',
      'Not run yetLate ticketShow details',
      'PassesA complete ticket is routed and assigned.Show details',
    ]);
    expect(checkRows()).toEqual([
      'Ticket2 of 32 checks need attentionWhat this protects: this part of the application keeps working as designed.Hide details',
      'Audit4 checks passWhat this protects: every action is recorded so it can be reviewed later.Show details',
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent('Ticket has 2 failing checks and the scenario "Critical ticket escalates" failed. Ask the agent to explain or fix them.');
    expectPlain(container);
  });

  it('says a failed scenario in words when the checks themselves are clean, and when there are no checks', async () => {
    vi.mocked(api.tests).mockResolvedValue({ ...PASSING, scenarios: [{ id: 'late', name: 'Late ticket', status: 'failed' }] });
    const { unmount } = render(<Harness />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The scenario "Late ticket" failed. Ask the agent to explain or fix it.');
    expect(screen.getByText('The business scenario needs attention. All 31 automatic checks pass.')).toBeInTheDocument();
    unmount();
    vi.mocked(api.tests).mockResolvedValue({ ...FAILING, suites: [], summary: { passed: 1, failed: 1, skipped: 0 }, scenarios: [{ id: 'late', name: 'Late ticket', status: 'failed' }, { id: 'ok', name: 'Fine', status: 'passed' }] });
    render(<Harness />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The scenario "Late ticket" failed. Ask the agent to explain or fix it.');
    expect(screen.getByText('1 of 2 business scenarios need attention.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What else was checked' })).not.toBeInTheDocument();
  });

  it('merges suites that read as the same check, and says skipped checks plainly', async () => {
    vi.mocked(api.tests).mockResolvedValue({
      ...PASSING, summary: { passed: 3, failed: 0, skipped: 1 },
      suites: [{ name: 'a.b.TicketServiceTest', passed: 2, failed: 0, skipped: 0 }, { name: 'c.TicketServiceTests', passed: 1, failed: 0, skipped: 1 }],
    });
    render(<Harness />);
    expect(await screen.findByText('All 2 business scenarios pass. 3 automatic checks pass; 1 was skipped.')).toBeInTheDocument();
    expect(checkRows()).toEqual(['Ticket service3 checks pass, 1 skippedWhat this protects: the business rules give the right result.Show details']);
  });

  it('handles a project with very many suites without a table or a class name', async () => {
    const suites = Array.from({ length: 40 }, (_, i) => ({ name: `com.x.pkg${i}.Thing${i}Service${i}Test`, passed: 2, failed: 0, skipped: 0 }));
    vi.mocked(api.tests).mockResolvedValue({ ...PASSING, summary: { passed: 80, failed: 0, skipped: 0 }, suites });
    const { container } = render(<Harness />);
    expect(await screen.findByText('All 2 business scenarios pass. All 80 automatic checks pass.')).toBeInTheDocument();
    expect(checkRows()).toHaveLength(40);
    expectPlain(container);
  });

  it('keeps every technical name behind one closed control, and reveals them on request', async () => {
    const { container } = render(<Harness />);
    await screen.findByText('All 2 business scenarios pass. All 31 automatic checks pass.');
    const toggle = screen.getByRole('button', { name: 'Technical details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(container.textContent).not.toContain('com.x.TicketTest');
    expect(screen.queryByRole('list', { name: 'Test files' })).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const suites = screen.getByRole('table', { name: 'Test suites' });
    expect(within(suites).getAllByRole('row')).toHaveLength(3);
    expect(within(suites).getByRole('row', { name: /com\.x\.TicketTest/ })).toHaveTextContent('30');
    expect(screen.getByRole('list', { name: 'Test files' })).toBeInTheDocument();
    expect(screen.getByText('backend/target/surefire-reports')).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(container.textContent).not.toContain('com.x.TicketTest');
  });

  it('says how many result files could not be read', async () => {
    vi.mocked(api.tests).mockResolvedValue({ ...PASSING, problems: 2 });
    render(<Harness />);
    expect(await screen.findByText('2 result files could not be read and were left out.')).toBeInTheDocument();
  });

  it('shows Live while a run is going, and not otherwise', async () => {
    const { rerender } = render(<Harness running />);
    expect(await screen.findByText('Live')).toBeInTheDocument();
    rerender(<Harness running={false} />);
    expect(screen.queryByText('Live')).not.toBeInTheDocument();
  });

  it('shows Live when the server says a run is going', async () => {
    vi.mocked(api.tests).mockResolvedValue({ ...PASSING, running: true });
    render(<Harness />);
    expect(await screen.findByText('Live')).toBeInTheDocument();
  });

  it('opens a test file in the code viewer from the technical details, with the theme the Code tab uses', async () => {
    render(<Harness />);
    await openDetails();
    await userEvent.click(await screen.findByRole('button', { name: /TicketTest\.java/ }));
    expect(api.codeFile).toHaveBeenCalledWith('loan', 'backend/src/test/java/com/x/TicketTest.java');
    expect(await screen.findByLabelText('Contents of TicketTest.java')).toHaveTextContent('class TicketTest {}');
    expect(screen.getByLabelText('Contents of TicketTest.java').closest('.code-theme')).not.toBeNull();
    expect(screen.getByRole('button', { name: /TicketTest\.java/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Close file' }));
    expect(screen.queryByLabelText('Contents of TicketTest.java')).not.toBeInTheDocument();
  });

  it("asks the project's agent to run the tests, with the project's engine, and runs nothing itself", async () => {
    render(<Harness engine="camunda" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Run the tests' }));
    expect(api.send).toHaveBeenCalledWith('loan', 'Run the tests and update the test results. Report what failed.', 'camunda');
    expect(RUN_TESTS_MESSAGE).toBe('Run the tests and update the test results. Report what failed.');
    expect(await screen.findByText('Asked the agent to run the tests. Results appear here as they are written.')).toBeInTheDocument();
  });

  it('disables the button while a run is going', async () => {
    render(<Harness running />);
    const button = await screen.findByRole('button', { name: 'Run the tests' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('A run is already going. Results appear here as they are written.');
    await userEvent.click(button);
    expect(api.send).not.toHaveBeenCalled();
  });

  it('shows why the request failed', async () => {
    vi.mocked(api.send).mockRejectedValue(new Error('Studio is not responding.'));
    render(<Harness />);
    await userEvent.click(await screen.findByRole('button', { name: 'Run the tests' }));
    expect(await screen.findByText('Studio is not responding.')).toBeInTheDocument();
  });

  it('shows an error when the results cannot be read', async () => {
    vi.mocked(api.tests).mockRejectedValue(new Error('Studio is not responding.'));
    render(<Harness />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio is not responding.');
  });
});

describe('live updates', () => {
  const polite = () => screen.getByTestId('tests-announcer');

  it('reads again every 3 seconds, announces a change politely, and stays quiet when nothing changed', async () => {
    vi.useFakeTimers();
    vi.mocked(api.tests).mockResolvedValue({ ...EMPTY });
    render(<Harness running />);
    await act(async () => {});
    expect(api.tests).toHaveBeenCalledTimes(1);
    expect(polite()).toHaveAttribute('aria-live', 'polite');
    expect(polite()).toHaveTextContent('');

    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS); });
    expect(api.tests).toHaveBeenCalledTimes(2);
    expect(polite()).toHaveTextContent('');

    vi.mocked(api.tests).mockResolvedValue(PASSING);
    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS); });
    expect(polite()).toHaveTextContent('Checks updated: All 2 business scenarios pass. All 31 automatic checks pass.');
    expect(screen.getByText('All 2 business scenarios pass. All 31 automatic checks pass.')).toBeInTheDocument();

    vi.mocked(api.tests).mockResolvedValue(FAILING);
    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS); });
    expect(polite()).toHaveTextContent('Checks updated: 1 of 3 business scenarios need attention. 2 of 36 automatic checks need attention.');
  });

  it('does not announce what was there when the tab opened', async () => {
    render(<Harness />);
    await screen.findByText('All 2 business scenarios pass. All 31 automatic checks pass.');
    expect(polite()).toHaveTextContent('');
  });

  it('polls only while the tab is open or a run is going, and pauses while the page is hidden', async () => {
    vi.useFakeTimers();
    const { rerender } = render(<Harness active={false} running={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS * 3); });
    expect(api.tests).not.toHaveBeenCalled();

    rerender(<Harness active running={false} />);
    await act(async () => {});
    expect(api.tests).toHaveBeenCalledTimes(1);

    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS * 3); });
    expect(api.tests).toHaveBeenCalledTimes(1);

    hidden.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api.tests).toHaveBeenCalledTimes(2);

    rerender(<Harness active={false} running={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS * 3); });
    expect(api.tests).toHaveBeenCalledTimes(2);
  });

  it('polls while a run is going even when the tab is not open', async () => {
    vi.useFakeTimers();
    render(<Harness active={false} running />);
    await act(async () => { await vi.advanceTimersByTimeAsync(TESTS_POLL_MS); });
    expect(vi.mocked(api.tests).mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
