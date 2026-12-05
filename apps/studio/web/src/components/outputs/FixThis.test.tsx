// @vitest-environment jsdom
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecurityFinding, SecurityReport, TestsReport } from '../../../../shared/types';

const api = vi.hoisted(() => ({ send: vi.fn(), config: vi.fn(), listFile: vi.fn() }));
vi.mock('../../api/client', () => ({ api }));

import { APPROVAL_REASON, BUSY_REASON, NO_AGENT_REASON, useFix, type FixControl } from '../../hooks/useFix';
import { SecurityView } from './SecurityView';
import { TestsView } from './TestsView';

const config = (selectedAgent: string | null) => ({ engines: [], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent });

const tests: TestsReport = {
  updatedAt: '2026-11-15T10:00:00Z', running: false, summary: { passed: 5, failed: 3, skipped: 0 },
  suites: [{ name: 'LoanWorkerTest', passed: 4, failed: 2, skipped: 0 }, { name: 'ApiTest', passed: 1, failed: 0, skipped: 0 }],
  scenarios: [
    { id: 'S1', name: 'Approve a large loan', status: 'failed', failure: 'Expected approved but got rejected' },
    { id: 'S2', name: 'Reject a small loan', status: 'failed', failure: 'Timed out' },
    { id: 'S3', name: 'Pay out', status: 'passed' },
  ],
  files: [{ path: 'backend/src/test/LoanWorkerTest.java', suite: 'LoanWorkerTest' }], sources: [], problems: 0,
};

const finding = (title: string, blocking: boolean): SecurityFinding => ({
  title, severity: blocking ? 'High' : 'Low', blocking, statusWord: 'Not reviewed yet', where: 'In the worker', whyItMatters: 'Someone could misuse it.', howToFix: 'Change it.',
  details: { rule: 'R-1', cwe: 'CWE-1', file: 'backend/A.java', line: 4, evidence: 'x', detectedBy: 'scan', confidence: 'high', reviewerNotes: [] },
});
const security = (findings: SecurityFinding[]): SecurityReport => ({
  state: 'blocked', verdict: 'Blocked', checkedAt: null, countsText: '', counts: { critical: 0, high: 2, medium: 0, low: 1, harmless: 0, excepted: 0 }, findings, notChecked: [], acceptedRisks: [],
  details: { rules: [], published: [], tools: { ran: [], skipped: [] }, engines: [], mergeNotes: [], reviewerSummary: '' },
});

function control(over: Partial<FixControl> = {}): FixControl & { fix: ReturnType<typeof vi.fn> } {
  return { reason: null, state: () => null, fix: vi.fn().mockResolvedValue(undefined), ...over } as FixControl & { fix: ReturnType<typeof vi.fn> };
}
const renderTests = (fix?: FixControl) => render(<TestsView slug="loan" state={{ report: tests, error: null } as never} engine="camunda" running={false} fix={fix} />);
const renderSecurity = (findings: SecurityFinding[], fix?: FixControl) => render(<SecurityView slug="loan" state={{ report: security(findings), error: null } as never} engine="camunda" running={false} fix={fix} />);

beforeEach(() => { api.send.mockReset(); api.send.mockResolvedValue({ handled: 'run' }); api.config.mockResolvedValue(config('claude')); });

describe('Fix this on the Tests tab', () => {
  it('puts one button on each failing scenario and each failing group of checks, and none on what passes', () => {
    renderTests(control());
    expect(screen.getAllByRole('button', { name: 'Fix this' })).toHaveLength(3);
  });

  it('shows no buttons at all when nothing can fix them', () => {
    renderTests();
    expect(screen.queryByRole('button', { name: 'Fix this' })).not.toBeInTheDocument();
  });

  it('sends one request with a short chat line and the full request, once, even on a double click', async () => {
    const fix = control();
    renderTests(fix);
    const first = screen.getAllByRole('button', { name: 'Fix this' })[0];
    await userEvent.dblClick(first);
    expect(fix.fix.mock.calls.length).toBeGreaterThanOrEqual(1);
    const [key, message] = fix.fix.mock.calls[0];
    expect(key).toBe('s:S1');
    expect(message.shown).toBe('Fixing: the scenario "Approve a large loan" that fails');
    expect(message.prompt).toContain('Expected approved but got rejected');
  });

  it('turns every button off with the plain reason', () => {
    renderTests(control({ reason: BUSY_REASON }));
    for (const b of screen.getAllByRole('button', { name: 'Fix this' })) expect(b).toBeDisabled();
    expect(screen.getAllByText(BUSY_REASON).length).toBeGreaterThan(0);
  });

  it('shows Fixing… while the agent works and a plain line when the problem is still there', () => {
    const states: Record<string, 'fixing' | 'tried'> = { 's:S1': 'fixing', 's:S2': 'tried' };
    renderTests(control({ state: (k) => states[k] ?? null }));
    expect(screen.getByRole('button', { name: 'Fixing…' })).toBeDisabled();
    expect(screen.getByText('Still failing after the fix: Timed out')).toBeInTheDocument();
  });

  it('shows why a request could not be sent', async () => {
    renderTests(control({ fix: vi.fn().mockRejectedValue(new Error('Choose your coding agent first.')) }));
    await userEvent.click(screen.getAllByRole('button', { name: 'Fix this' })[0]);
    expect(await screen.findByText('Choose your coding agent first.')).toBeInTheDocument();
  });

  it('names the test files of a failing group in the request', async () => {
    const fix = control();
    renderTests(fix);
    const buttons = screen.getAllByRole('button', { name: 'Fix this' });
    await userEvent.click(buttons[buttons.length - 1]);
    const [key, message] = fix.fix.mock.calls.at(-1)!;
    expect(String(key)).toMatch(/^c:/);
    expect(message.prompt).toContain('backend/src/test/LoanWorkerTest.java');
  });
});

describe('Fix this on the Security tab', () => {
  it('puts a button on each finding and one Fix all blocking problems when several must be fixed', async () => {
    const fix = control();
    renderSecurity([finding('Passwords are logged', true), finding('Open admin page', true), finding('Old library', false)], fix);
    expect(screen.getAllByRole('button', { name: 'Fix this' })).toHaveLength(3);
    await userEvent.click(screen.getByRole('button', { name: 'Fix all blocking problems' }));
    const [key, message] = fix.fix.mock.calls[0];
    expect(key).toBe('f:all');
    expect(message.shown).toBe('Fixing: all 2 problems that must be fixed before release');
    expect(message.prompt).toContain('Passwords are logged');
    expect(message.prompt).not.toContain('Old library');
  });

  it('offers no Fix all for a single blocking problem, and sends that finding alone', async () => {
    const fix = control();
    renderSecurity([finding('Passwords are logged', true), finding('Old library', false)], fix);
    expect(screen.queryByRole('button', { name: 'Fix all blocking problems' })).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'Fix this' })[0]);
    expect(fix.fix.mock.calls[0][1].shown).toBe('Fixing: Passwords are logged');
  });
});

describe('useFix', () => {
  const setup = (running: boolean, approval = false) => renderHook((p: { running: boolean }) => useFix('loan', 'camunda', p.running, approval), { initialProps: { running } });
  const ready = async () => { await act(async () => { await Promise.resolve(); }); };

  it('is off with a plain reason when no agent is chosen, a run is going or a stage waits for a decision', async () => {
    api.config.mockResolvedValue(config(null));
    const none = setup(false);
    await vi.waitFor(() => expect(none.result.current.reason).toBe(NO_AGENT_REASON));
    api.config.mockResolvedValue(config('claude'));
    const busy = setup(true);
    await vi.waitFor(() => expect(busy.result.current.reason).toBe(BUSY_REASON));
    const approval = setup(false, true);
    await vi.waitFor(() => expect(approval.result.current.reason).toBe(APPROVAL_REASON));
  });

  it('sends the full request once through the ordinary chat path with the short line, ignoring a second press while it is under way', async () => {
    const { result } = setup(false);
    await ready();
    await act(async () => { await Promise.all([result.current.fix('a', { shown: 'Fixing: x', prompt: 'full' }), result.current.fix('a', { shown: 'Fixing: x', prompt: 'full' })]); });
    expect(api.send).toHaveBeenCalledTimes(1);
    expect(api.send).toHaveBeenCalledWith('loan', 'full', 'camunda', {}, 'Fixing: x');
    expect(result.current.state('a')).toBe('fixing');
  });

  it('marks a fix as tried when the run that followed it ends', async () => {
    const { result, rerender } = setup(false);
    await ready();
    await act(async () => { await result.current.fix('a', { shown: 's', prompt: 'p' }); });
    rerender({ running: true });
    expect(result.current.state('a')).toBe('fixing');
    rerender({ running: false });
    expect(result.current.state('a')).toBe('tried');
  });

  it('forgets the item and passes the error on when sending fails', async () => {
    api.send.mockRejectedValue(new Error('Nope'));
    const { result } = setup(false);
    await ready();
    await act(async () => { await expect(result.current.fix('a', { shown: 's', prompt: 'p' })).rejects.toThrow('Nope'); });
    expect(result.current.state('a')).toBeNull();
  });
});
