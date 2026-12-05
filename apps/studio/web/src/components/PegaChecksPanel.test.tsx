// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PegaChecks } from '../../../shared/types';

const api = vi.hoisted(() => ({ pegaChecks: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));

import { PegaChecksPanel } from './PegaChecksPanel';

const base = { state: 'ok', needsDecision: false };
const checks: PegaChecks = {
  version: { ...base, id: 'version', title: 'Pega version', found: '24.2', supported: ['8.8', '23', '24', '25', '26'], line: '24', evidence: { level: 'not_verified', runs: 0 }, statement: 'Pega Platform 24.2 detected. Orkest reads this version. 4010 of 4015 records were read in this export.' },
  records: { ...base, id: 'records', title: 'Records read', read: 4010, total: 4015, history: 5, real: [], statement: '4010 of 4015 records read. 5 are old change history.' },
  contents: { ...base, id: 'contents', title: 'What the export contains', history: 3, dataRows: 0, total: 14, statement: '14 records.', listCap: 2,
    groups: [{ type: 'RULE-OBJ-CORR', title: 'Email templates', count: 3, countedOnly: false, names: ['A', 'B', 'C'] }, { type: 'DATA-ADMIN-OPERATOR-ID', title: 'People (operators)', count: 3, countedOnly: true, names: [] }] },
  sources: { ...base, id: 'sources', title: 'Do the sources agree?', state: 'differs', needsDecision: true, documents: ['o.md'], screenshots: 0, statement: 'Needs a decision: the export has the stage Maker Rejection but the document does not list it.',
    stages: { both: ['Claim Intake'], onlyExport: ['Maker Rejection'], onlyDocument: [] }, statuses: { both: [], onlyExport: [], onlyDocument: [] } },
  needsDecision: ['sources'],
};

beforeEach(() => { api.pegaChecks.mockReset(); api.pegaChecks.mockResolvedValue(checks); });
afterEach(cleanup);

describe('PegaChecksPanel', () => {
  it('says a listed version is read, with no warning, no decision and no "unsupported" text', async () => {
    render(<PegaChecksPanel slug="loan" files={[]} />);
    const card = within(await screen.findByRole('region', { name: 'Pega version' }));
    expect(card.getByText(/Pega Platform 24.2 detected. Orkest reads this version./)).toBeInTheDocument();
    expect(card.queryByText('Needs your decision')).toBeNull();
    expect(card.queryByText(/unsupported|not supported/i)).toBeNull();
  });

  it('shows how well the line is evidenced, for both levels, and nothing when the service sends none', async () => {
    render(<PegaChecksPanel slug="a" files={[]} />);
    expect(await screen.findByText('Not yet verified on a real export')).toBeInTheDocument();
    cleanup();
    api.pegaChecks.mockResolvedValue({ ...checks, version: { ...checks.version, evidence: { level: 'verified', runs: 2 } } });
    render(<PegaChecksPanel slug="b" files={[]} />);
    expect(await screen.findByText('Verified on 2 real exports')).toBeInTheDocument();
    cleanup();
    api.pegaChecks.mockResolvedValue({ ...checks, version: { ...checks.version, evidence: undefined } });
    render(<PegaChecksPanel slug="c" files={[]} />);
    await screen.findByText(/Orkest reads this version/);
    expect(screen.queryByText(/verified on/i)).toBeNull();
  });

  it('shows the four checks in plain words and marks the ones that need a decision', async () => {
    render(<PegaChecksPanel slug="loan" files={[]} />);
    expect(await screen.findByText(/1 of these need your decision/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Pega version' })).queryByText('Needs your decision')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Do the sources agree?' })).getByText('Needs your decision')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Records read' })).queryByText('Needs your decision')).toBeNull();
    expect(screen.getByText(/4010 of 4015 records read/)).toBeInTheDocument();
    expect(screen.getByText('Stages only in the export: Maker Rejection')).toBeInTheDocument();
  });

  it('shows only kinds and counts in the plain card, with raw names inside scrollable Technical details', async () => {
    render(<PegaChecksPanel slug="loan" files={[]} />);
    const card = within(await screen.findByRole('region', { name: 'What the export contains' }));
    expect(card.getByText('Email templates')).toBeInTheDocument();
    expect(card.getAllByText(/counted, not listed/).length).toBeGreaterThan(0);
    const details = card.getByText('Technical details').closest('details')!;
    expect(details).not.toHaveAttribute('open');
    const names = within(details).getByRole('group', { name: 'Names by kind of record' });
    expect(names).toHaveAttribute('tabindex', '0');
    expect(names).toHaveTextContent('A, B, C');
    expect(details.querySelector('dd')!.className).toContain('overflow-wrap:anywhere');
    // the plain list (outside Technical details) never carries a raw name
    const plain = card.getByText('Email templates').closest('ul')!;
    expect(plain.textContent).not.toMatch(/A, B/);
  });

  it('keeps a very long list of kinds short: first kinds only, then a "Show all" button the keyboard can use', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ type: `RULE-X-${i}`, title: `Kind ${i}`, count: 1, countedOnly: false, names: ['TRUV-HSBCPAYM-DATA-BANKSTATEMENT!RULE-OBJ-PROPERTY!!STATEMENTAMOUNT'] }));
    api.pegaChecks.mockResolvedValue({ ...checks, contents: { ...checks.contents, groups: many } });
    render(<PegaChecksPanel slug="loan" files={[]} />);
    const card = within(await screen.findByRole('region', { name: 'What the export contains' }));
    expect(card.getAllByText(/^Kind \d+$/)).toHaveLength(12);
    const plainList = card.getByText('Kind 0').closest('ul')!;
    expect(plainList.textContent).not.toMatch(/TRUV-HSBCPAYM/);
    const more = card.getByRole('button', { name: /Show all 30 kinds \(18 more\)/ });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    more.focus();
    await userEvent.keyboard('{Enter}');
    expect(card.getAllByText(/^Kind \d+$/)).toHaveLength(30);
    expect(card.getByRole('button', { name: 'Show fewer kinds' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('puts the unread rules under Technical details, not in the plain card, and calls status differences information', async () => {
    api.pegaChecks.mockResolvedValue({ ...checks,
      records: { ...checks.records, real: [{ type: 'RULE-OBJ-CORR', typeTitle: 'Email templates', name: 'APPROVE!EMAIL' }] },
      sources: { ...checks.sources, needsDecision: false, statuses: { both: [], onlyExport: ['Maker-Review'], onlyDocument: [] }, stages: { both: [], onlyExport: [], onlyDocument: [] } } });
    render(<PegaChecksPanel slug="loan" files={[]} />);
    const records = within(await screen.findByRole('region', { name: 'Records read' }));
    expect(records.getByText(/Technical details: the 1 rule not read/).closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('Statuses only in the export (for information): Maker-Review')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Do the sources agree?' })).queryByText('Needs your decision')).toBeNull();
  });

  it('asks again for the checks when the uploaded files change or the person presses the button', async () => {
    const { rerender } = render(<PegaChecksPanel slug="loan" files={[]} />);
    await screen.findByText(/need your decision/);
    rerender(<PegaChecksPanel slug="loan" files={['o.md']} />);
    await vi.waitFor(() => expect(api.pegaChecks).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await vi.waitFor(() => expect(api.pegaChecks).toHaveBeenCalledTimes(3));
  });
});
