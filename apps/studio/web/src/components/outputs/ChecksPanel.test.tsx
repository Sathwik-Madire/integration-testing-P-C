// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckProblem, ChecksReport, ChecksSeverity } from '../../../../shared/types';
import { api } from '../../api/client';
import { useChecks } from '../../hooks/useChecks';
import { clearQueries } from '../../state/query';
import { composerKey } from '../../state/pages';
import { getSlice, resetSlice, setSlice } from '../../state/store';
import { ChecksPanel } from './ChecksPanel';

vi.mock('../../api/client', () => ({ api: { checks: vi.fn() } }));

const problem = (severity: ChecksSeverity, title: string, over: Partial<CheckProblem> = {}): CheckProblem => ({
  severity, title, where: 'The step "Assign ticket"', whatIsWrong: `${title} is missing`, howToFix: 'Add the missing setting.',
  details: { check: '9', rule: 'GOV-011', file: 'ticket.bpmn', element: 'Task_AssignTicket', level: 'ERROR', message: `GOV-011 ${title} (High) [ticket.bpmn] Task_AssignTicket: raw words`, detail: 'raw_detail' },
  ...over,
});

const row = (id: string, name: string, outcome: ChecksReport['checks'][number]['outcome'], problems = 0, serious = 0, notes = 0) => ({ id, name, phase: 'code' as const, outcome, problems, serious, notes });

const FAILING: ChecksReport = {
  state: 'problems', checkedAt: '2026-10-25T09:30:00Z', phases: ['code'], problemCount: 9, seriousCount: 7, truncated: false,
  checks: [
    row('1', 'The requirement files have not changed since they were read', 'passed'),
    row('9', 'The process follows the governance rules', 'problems', 8, 7, 1),
    row('10', 'No blocking questions are left open', 'passed', 1, 0, 1),
    row('6', 'The decision tables match the design', 'could-not-run'),
  ],
  groups: [
    { key: '9:GOV-011', checkId: '9', title: 'Job retries backoff', checkName: 'The process follows the governance rules', serious: 7, problems: Array.from({ length: 7 }, (_, i) => problem('serious', 'Job retries backoff', { where: `The step "Step ${i + 1}"` })) },
    { key: '9:GOV-013', checkId: '9', title: 'Variable scoping', checkName: 'The process follows the governance rules', serious: 0, problems: [problem('fix', 'Variable scoping')] },
    { key: 'code:10', checkId: '10', title: 'No blocking questions are left open', checkName: 'No blocking questions are left open', serious: 0, problems: [problem('look', 'Question 1', { where: '', whatIsWrong: 'Question 1', howToFix: '' })] },
  ],
  notChecked: [{ what: 'The decision tables match the design', why: 'A program this check needs could not be run on this computer, so it could not be checked.', technical: 'dmnlint not available' }],
};
const PASSED: ChecksReport = {
  state: 'passed', checkedAt: '2026-10-25T09:30:00Z', phases: ['code'], problemCount: 0, seriousCount: 0, truncated: false,
  checks: [row('1', 'The requirement files have not changed since they were read', 'passed'), row('2', 'Every step from the requirements is in the process', 'passed')],
  groups: [], notChecked: [],
};
const NOT_RUN: ChecksReport = { state: 'not-run', checkedAt: null, phases: [], checks: [], groups: [], problemCount: 0, seriousCount: 0, notChecked: [], truncated: false };

const JARGON = /\bGOV-\d+\b|\b\w+\.(?:java|ya?ml|json|xml|bpmn|dmn|ts|tsx)\b|\b[a-z]+[A-Z]\w*|\b[a-z]+_[a-z_]+\b|\bTask_\w+/;
const plainText = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.textContent ?? '');
  return parts.join(' ');
};

const state = (data: ChecksReport | undefined, over = {}) => ({ data, error: null, refreshing: false, refresh: async () => undefined, ...over });
const draft = () => getSlice<string>(composerKey('loan', 'text'), '');
const panel = () => screen.getByRole('region', { name: 'Automatic checks' });

beforeEach(() => {
  resetSlice(composerKey('loan', 'text'));
  resetSlice('checks/loan/expanded');
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  clearQueries();
});

describe('ChecksPanel verdict', () => {
  it('opens with one sentence, the time and the phase', () => {
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    expect(within(panel()).getByRole('heading', { name: 'Automatic checks' })).toBeInTheDocument();
    expect(screen.getByText('1 of 4 checks found problems: 9 problems in total, 7 serious. 1 check could not run.')).toBeInTheDocument();
    expect(screen.getByText(/Checked .* at .*, code phase/)).toBeInTheDocument();
  });

  it('says all checks passed, and names the test phase once it has run', () => {
    render(<ChecksPanel slug="loan" state={state({ ...PASSED, phases: ['code', 'tests'] })} agentName="Claude Code" />);
    expect(screen.getByText('All 2 checks passed.')).toBeInTheDocument();
    expect(screen.getByText(/code and test phases/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /fix these/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Problems found' })).toBeNull();
  });

  it('says plainly when no check has run', () => {
    render(<ChecksPanel slug="loan" state={state(NOT_RUN)} agentName="Claude Code" />);
    expect(screen.getByText('The automatic checks have not been run yet.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What was checked' })).toBeNull();
  });

  it('shows a skeleton while loading and the error when there is nothing to show', () => {
    const { rerender } = render(<ChecksPanel slug="loan" state={state(undefined)} agentName="Claude Code" />);
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    rerender(<ChecksPanel slug="loan" state={state(undefined, { error: 'Nope.' })} agentName="Claude Code" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Nope.');
  });
});

describe('ChecksPanel what was checked', () => {
  it('lists every check in words with its result, failures first, never by colour alone', () => {
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    const list = screen.getByRole('list', { name: 'Checks' });
    const rows = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(rows).toEqual([
      'The process follows the governance rulesFound 8 problems',
      'The decision tables match the designCould not run',
      'The requirement files have not changed since they were readPassed',
      'No blocking questions are left openPassed, 1 worth a look',
    ]);
  });
});

describe('ChecksPanel problems', () => {
  it('groups by check and rule, serious first, and collapses long groups after five', async () => {
    const user = userEvent.setup();
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    const groups = screen.getAllByRole('region').filter((r) => r !== panel());
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Job retries backoff', 'Variable scoping', 'No blocking questions are left open']);
    const first = within(groups[0]);
    expect(first.getAllByRole('listitem')).toHaveLength(5);
    expect(first.getByText('7 problems, 7 serious')).toBeInTheDocument();
    await user.click(first.getByRole('button', { name: 'Show all 7' }));
    expect(first.getAllByRole('listitem')).toHaveLength(7);
    await user.click(first.getByRole('button', { name: 'Show fewer' }));
    expect(first.getAllByRole('listitem')).toHaveLength(5);
  });

  it('writes each problem as severity, where, what is wrong and how to fix, in words', () => {
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    const group = within(screen.getByRole('region', { name: 'Variable scoping' }));
    expect(group.getByText('Needs fixing')).toBeInTheDocument();
    expect(group.getByText('The step "Assign ticket"')).toBeInTheDocument();
    expect(group.getByText('Variable scoping is missing')).toBeInTheDocument();
    expect(group.getByText('Add the missing setting.')).toBeInTheDocument();
    const look = within(screen.getByRole('region', { name: 'No blocking questions are left open' }));
    expect(look.getByText('Worth a look')).toBeInTheDocument();
    expect(look.queryByText('Where')).toBeNull();
    expect(look.queryByText('How to fix')).toBeNull();
  });

  it('keeps the exact names closed inside Technical details, and shows them when opened', async () => {
    const user = userEvent.setup();
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    expect(plainText(panel())).not.toMatch(JARGON);
    const group = within(screen.getByRole('region', { name: 'Variable scoping' }));
    expect(group.queryByText(/Task_AssignTicket/)).toBeNull();
    await user.click(group.getByRole('button', { name: 'Technical details' }));
    expect(group.getByText('GOV-011')).toBeInTheDocument();
    expect(group.getByText('Task_AssignTicket')).toBeInTheDocument();
    expect(group.getByText('ticket.bpmn')).toBeInTheDocument();
  });

  it('turns code words in a tool message into plain words', () => {
    const data: ChecksReport = { ...FAILING, groups: [{ ...FAILING.groups[1], problems: [problem('fix', 'Variable scoping', { whatIsWrong: 'No retry_policy or retryBackoff is set', howToFix: 'Add <zeebe:property name="x"/> from governance-config.json' })] }] };
    render(<ChecksPanel slug="loan" state={state(data)} agentName="Claude Code" />);
    expect(screen.getByText('No retry policy or retry backoff is set')).toBeInTheDocument();
    expect(screen.getByText('Add the setting from the governance config file')).toBeInTheDocument();
  });

  it('lists what could not run apart from the problems', () => {
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    const section = within(screen.getByRole('heading', { name: 'Could not be checked' }).parentElement!);
    expect(section.getByText(/The decision tables match the design/)).toBeInTheDocument();
    expect(section.getByText(/could not be run on this computer/)).toBeInTheDocument();
    expect(section.queryByText(/dmnlint/)).toBeNull();
  });

  it('says so when the list is cut short', () => {
    render(<ChecksPanel slug="loan" state={state({ ...FAILING, truncated: true })} agentName="Claude Code" />);
    expect(screen.getByText(/more problems than are listed/)).toBeInTheDocument();
  });
});

describe('ChecksPanel actions', () => {
  it('puts a ready sentence in the message box and sends nothing', async () => {
    const user = userEvent.setup();
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    await user.click(screen.getByRole('button', { name: 'Ask Claude Code to fix these' }));
    expect(draft()).toBe('Please fix the problems the automatic checks found (9 problems in total, 7 serious): Job retries backoff (7); Variable scoping (1); No blocking questions are left open (1). Explain each fix briefly, then run the checks again.');
    expect(screen.getByText('Added to your message box. Nothing has been sent.')).toBeInTheDocument();
    expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('Added to your message box. Nothing has been sent.');
  });

  it('adds to what was already typed, and not twice', async () => {
    const user = userEvent.setup();
    act(() => setSlice(composerKey('loan', 'text'), 'Also keep the names short.', { persist: true }, ''));
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    await user.click(screen.getByRole('button', { name: 'Ask Claude Code to fix these' }));
    await user.click(screen.getByRole('button', { name: 'Ask Claude Code to fix these' }));
    expect(draft().startsWith('Also keep the names short.\n\nPlease fix the problems')).toBe(true);
    expect(draft().match(/Please fix the problems/g)).toHaveLength(1);
  });

  it('copies a plain list of the problems', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<ChecksPanel slug="loan" state={state(FAILING)} agentName="Claude Code" />);
    await user.click(screen.getByRole('button', { name: 'Copy problem list' }));
    const list = writeText.mock.calls[0][0] as string;
    expect(list).toContain('1 of 4 checks found problems');
    expect(list).toContain('Job retries backoff (7 problems, 7 serious)');
    expect(list).toContain('- Serious: Job retries backoff (The step "Step 1"). Job retries backoff is missing. To fix: Add the missing setting.');
    expect(list).toContain('Not checked: The decision tables match the design.');
    expect(list).not.toMatch(/GOV-011|Task_AssignTicket/);
  });
});

describe('useChecks', () => {
  it('reads the checks and reads them again when the pipeline reports progress', async () => {
    vi.mocked(api.checks).mockResolvedValue(PASSED);
    const Probe = ({ k }: { k: number }) => {
      const checks = useChecks('loan', { enabled: true, polling: false, refreshKey: k });
      return <p>{checks.data?.state ?? 'none'}</p>;
    };
    const { rerender } = render(<Probe k={1} />);
    expect(await screen.findByText('passed')).toBeInTheDocument();
    expect(api.checks).toHaveBeenCalledTimes(1);
    rerender(<Probe k={2} />);
    await vi.waitFor(() => expect(api.checks).toHaveBeenCalledTimes(2));
  });
});
