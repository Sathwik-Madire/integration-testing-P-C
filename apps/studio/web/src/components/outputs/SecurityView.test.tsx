// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineChoice, SecurityReport } from '../../../../shared/types';
import { api } from '../../api/client';
import { SECURITY_POLL_MS, useSecurity } from '../../hooks/useSecurity';
import { RUN_SECURITY_MESSAGE, SecurityView } from './SecurityView';

vi.mock('../../api/client', () => ({ api: { security: vi.fn(), send: vi.fn() } }));

const NOT_RUN: SecurityReport = {
  state: 'not-run', verdict: 'The security review has not been run yet.', checkedAt: null, countsText: '',
  counts: { critical: 0, high: 0, medium: 0, low: 0, harmless: 0, excepted: 0 }, findings: [], notChecked: [], acceptedRisks: [],
  details: { rules: [], published: [], tools: { ran: [], skipped: [] }, engines: [], mergeNotes: [], reviewerSummary: '' },
};
const BLOCKED: SecurityReport = {
  ...NOT_RUN, state: 'blocked', verdict: 'Not ready to release: one problem must be fixed first.', checkedAt: '2026-10-25T09:30:00Z',
  countsText: 'Found two problems: one high and one medium.', counts: { ...NOT_RUN.counts, high: 1, medium: 1 },
  findings: [
    {
      title: 'A password, key or secret is written in the files', severity: 'High', blocking: true, statusWord: 'Confirmed by review', where: 'In a settings file',
      whyItMatters: 'Anyone who can read the files can use that secret.', howToFix: 'Move it to a secret store.',
      details: { rule: 'JW-06', cwe: 'CWE-798', file: 'backend/src/main/resources/application.yaml', line: 3, evidence: 'password: hunt****', detectedBy: 'scan_config', confidence: 'high', reviewerNotes: ['Seen in the live profile'] },
    },
    {
      title: 'Calls have no time limit or retry without a limit', severity: 'Medium', blocking: false, statusWord: 'Not reviewed yet', where: 'In the code that carries out a process step',
      whyItMatters: 'A slow partner can hold the program up.', howToFix: 'Set time limits.',
      details: { rule: 'JW-09', cwe: 'CWE-400', file: 'backend/src/main/java/app/workers/AssignWorker.java', line: 21, evidence: 'RestClient.builder()', detectedBy: 'scan_java', confidence: 'high', reviewerNotes: [] },
    },
  ],
  notChecked: [{ what: 'Known weaknesses in the libraries the project uses', why: 'It needs internet access, so it is switched off unless you turn it on.' }],
  acceptedRisks: [{ what: 'The application has no login, no user roles and no access checks.', why: 'The owner decided generated applications are for developers only.', condition: 'Run the application only on your own computer.' }],
  details: { rules: ['JW-06', 'JW-09'], published: ['security/findings.json'], tools: { ran: ['scan_java'], skipped: [{ tool: 'osv-scanner', reason: 'needs internet access' }] }, engines: ['camunda'], mergeNotes: ['a note'], reviewerSummary: 'ok' },
};
const PASSED: SecurityReport = { ...NOT_RUN, state: 'passed', verdict: 'Nothing was found that blocks the release, in the parts that were checked.', countsText: 'No problems were found.', notChecked: BLOCKED.notChecked };

/** What a person reads with "Technical details" closed: no rule id, dotted file name, camelCase or snake_case token. */
const JARGON = /\b[A-Z]{2}-\d{2}\b|\bCWE\b|\b\w+\.(?:java|ya?ml|json|xml|bpmn|dmn|ts|tsx)\b|\b[a-z]+[A-Z]\w*|\b[a-z]+_[a-z_]+\b/;
/** The text a reader sees, with a space between neighbouring elements so words never run together. */
const plainText = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.textContent ?? '');
  return parts.join(' ');
};

function Harness({ active = true, running = false, engine = 'camunda' as EngineChoice }) {
  const state = useSecurity('loan', active, running);
  return <SecurityView slug="loan" state={state} engine={engine} running={running} />;
}

beforeEach(() => {
  vi.mocked(api.security).mockResolvedValue(BLOCKED);
  vi.mocked(api.send).mockResolvedValue({ handled: 'run' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('SecurityView', () => {
  it('opens with the verdict, the counts in words and when it was checked', async () => {
    render(<Harness />);
    expect(await screen.findByText('Not ready to release: one problem must be fixed first.')).toBeInTheDocument();
    expect(screen.getByText('Found two problems: one high and one medium.')).toBeInTheDocument();
    expect(screen.getByText(/^Checked /)).toBeInTheDocument();
  });

  it('gives each problem as what is wrong, where, why it matters and how to fix it, blockers first', async () => {
    render(<Harness />);
    const list = await screen.findByRole('list', { name: 'Problems' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('High, must be fixed before release');
    for (const term of ['What is wrong', 'Where', 'Why it matters', 'How to fix']) expect(within(items[0]).getByText(term)).toBeInTheDocument();
    expect(items[0]).toHaveTextContent('In a settings file');
    expect(items[0]).toHaveTextContent('Move it to a secret store.');
    expect(items[1]).toHaveTextContent('Medium, worth fixing');
  });

  it('says what was not checked and why, and the risks accepted on purpose, in plain words', async () => {
    render(<Harness />);
    await screen.findByRole('list', { name: 'Problems' });
    const notChecked = screen.getByRole('region', { name: 'What was not checked' });
    expect(notChecked).toHaveTextContent('Known weaknesses in the libraries the project uses');
    expect(notChecked).toHaveTextContent('switched off unless you turn it on');
    const accepted = screen.getByRole('region', { name: 'Accepted risks' });
    expect(accepted).toHaveTextContent('The application has no login');
    expect(accepted).toHaveTextContent('Run the application only on your own computer.');
  });

  it('shows no code words while Technical details is closed, and holds them once it is opened', async () => {
    const { container } = render(<Harness />);
    await screen.findByRole('list', { name: 'Problems' });
    expect(plainText(container).match(JARGON)?.[0]).toBeUndefined();
    expect(screen.queryByText(/JW-06/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByRole('button', { name: 'Technical details' })).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText(/JW-06 CWE-798 at backend\/src\/main\/resources\/application\.yaml:3/)).toBeInTheDocument();
    expect(screen.getByText('Reviewer note: Seen in the live profile')).toBeInTheDocument();
    expect(screen.getByText(/osv-scanner \(needs internet access\)/)).toBeInTheDocument();
  });

  it('says plainly that a clean review is only clean for what was checked', async () => {
    vi.mocked(api.security).mockResolvedValue(PASSED);
    render(<Harness />);
    expect(await screen.findByText('Nothing was found that blocks the release, in the parts that were checked.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Problems' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'What was not checked' })).toBeInTheDocument();
  });

  it('says it has not been run yet, and offers to run it', async () => {
    vi.mocked(api.security).mockResolvedValue(NOT_RUN);
    render(<Harness />);
    expect(await screen.findByText('The security review has not been run yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run the security review' })).toBeEnabled();
  });

  it('asks the project\'s agent to run the review, on the same pipeline, and says so', async () => {
    render(<Harness engine="camunda" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Run the security review' }));
    expect(api.send).toHaveBeenCalledWith('loan', RUN_SECURITY_MESSAGE, 'camunda');
    expect(await screen.findByText(/^Asked\./)).toBeInTheDocument();
  });

  it('keeps the button off while a run is going', async () => {
    render(<Harness running />);
    await screen.findByText('Not ready to release: one problem must be fixed first.');
    expect(screen.getByRole('button', { name: 'Run the security review' })).toBeDisabled();
  });

  it('shows a plain message when the review cannot be read', async () => {
    vi.mocked(api.security).mockRejectedValue(new Error('The server is not answering.'));
    render(<Harness />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The server is not answering.');
  });

  it('reads again while it is open, and announces only a real change', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Harness />);
    await screen.findByText('Not ready to release: one problem must be fixed first.');
    expect(screen.getByTestId('security-announcer')).toHaveTextContent('');
    vi.mocked(api.security).mockResolvedValue(PASSED);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SECURITY_POLL_MS + 50);
    });
    expect(await screen.findByText('Nothing was found that blocks the release, in the parts that were checked.')).toBeInTheDocument();
    expect(screen.getByTestId('security-announcer')).toHaveTextContent('Security review updated: Nothing was found that blocks the release, in the parts that were checked.');
  });

  it('asks nothing while it is not on screen and no run is going', async () => {
    render(<Harness active={false} running={false} />);
    await act(async () => {});
    expect(api.security).not.toHaveBeenCalled();
  });
});
