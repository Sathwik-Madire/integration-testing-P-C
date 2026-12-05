// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PegaChecks, PegaUnreadRecord } from '../../../shared/types';
import { RecordsNotRead, RecordsRead } from './PegaRecordLists';

type Records = PegaChecks['records'];
type Contents = PegaChecks['contents'];

const unread = (over: Partial<PegaUnreadRecord> = {}): PegaUnreadRecord => ({
  kind: 'rule', type: 'RULE-OBJ-CORR', typeTitle: 'Email templates', name: 'Welcome', reason: 'The export lists this record, but its content could not be found in the file.',
  technicalReason: 'record not found inside its binary file', effect: 'What this rule does is unknown, so it becomes an open question for you in the planning interview.', ...over,
});
const records = (over: Partial<Records> = {}): Records => ({ id: 'records', title: 'Records read', state: 'warning', needsDecision: true, statement: 'x', read: 4010, total: 4015, history: 4, real: [], unread: [], unreadTotal: 0, unreadTruncated: false, ...over });
const contents = (over: Partial<Contents> = {}): Contents => ({
  id: 'contents', title: 'What the export contains', state: 'ok', needsDecision: false, statement: 'x', history: 4, dataRows: 2, total: 20, listCap: 8,
  groups: [
    { type: 'RULE-OBJ-CORR', title: 'Email templates', count: 3, readCount: 2, countedOnly: false, names: ['Reminder', 'Rejected', 'Welcome'], unreadNames: ['Welcome'] },
    { type: 'RULE-OBJ-FLOW', title: 'Workflows (flows)', count: 2, readCount: 2, countedOnly: false, names: ['Approve', 'Pay'], unreadNames: [] },
    { type: 'DATA-ADMIN-OPERATOR-ID', title: 'People (operators)', count: 5, readCount: 5, countedOnly: true, names: [], unreadNames: [] },
  ], ...over,
});

describe('RecordsNotRead', () => {
  it('says plainly when everything was read', () => {
    render(<RecordsNotRead records={records({ state: 'ok', needsDecision: false })} />);
    expect(within(screen.getByRole('region', { name: 'Records that were not read' })).getByText('Every record in the export was read.')).toBeInTheDocument();
  });

  it('lists each rule that could not be read with what it is, why, and what that means, in the words of the service, never the raw key', () => {
    render(<RecordsNotRead records={records({ unread: [unread()], unreadTotal: 1 })} />);
    const list = screen.getByRole('list', { name: 'Rules that could not be read' });
    expect(within(list).getByText('Email templates')).toBeInTheDocument();
    expect(list).toHaveTextContent('Email templates: Welcome');
    expect(list).toHaveTextContent('its content could not be found in the file');
    expect(list).toHaveTextContent('becomes an open question for you in the planning interview');
    expect(screen.getByRole('heading', { name: 'Records not read (1)' })).toBeInTheDocument();
  });

  it('keeps the reader\'s own technical reason out of sight until asked for', async () => {
    render(<RecordsNotRead records={records({ unread: [unread()], unreadTotal: 1 })} />);
    const details = screen.getByText('Technical details').closest('details')!;
    expect(details).not.toHaveAttribute('open');
    await userEvent.click(screen.getByText('Technical details'));
    expect(details).toHaveTextContent('Reason recorded by the reader: record not found inside its binary file');
  });

  it('folds old change history, says nothing is lost, and opens it when there is no rule to look at', () => {
    const history = unread({ kind: 'history', typeTitle: 'History of: Application', name: 'SHOP', effect: 'Old change history, not a rule: nothing about how the application works is lost.' });
    const { rerender } = render(<RecordsNotRead records={records({ unread: [unread(), history], unreadTotal: 2 })} />);
    const folded = screen.getByText(/Old change history that could not be read \(1\): nothing is lost/).closest('details')!;
    expect(folded).not.toHaveAttribute('open');
    expect(screen.getByRole('list', { name: 'Rules that could not be read' })).not.toHaveTextContent('SHOP');
    rerender(<RecordsNotRead records={records({ unread: [history], unreadTotal: 1 })} />);
    expect(screen.getByText(/Old change history that could not be read/).closest('details')).toHaveAttribute('open');
    expect(screen.queryByRole('list', { name: 'Rules that could not be read' })).not.toBeInTheDocument();
  });

  it('says how many are shown when the list was cut', () => {
    render(<RecordsNotRead records={records({ unread: [unread()], unreadTotal: 1200, unreadTruncated: true })} />);
    expect(screen.getByText('Showing the first 1 of 1,200 records that were not read.')).toBeInTheDocument();
  });

  it('shows nothing for a service that does not send the list yet', () => {
    const { container } = render(<RecordsNotRead records={records({ unread: undefined })} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('RecordsRead', () => {
  const open = async () => { await userEvent.click(screen.getByText('See the records that were read, by kind')); };

  it('shows how many were read, and keeps the list one click away', () => {
    render(<RecordsRead records={records()} contents={contents()} />);
    expect(screen.getByRole('heading', { name: 'Records read (4,010 of 4,015)' })).toBeInTheDocument();
    expect(screen.getByText('See the records that were read, by kind').closest('details')).not.toHaveAttribute('open');
  });

  it('lists each kind with how many of it were read, and the names of the ones that were, leaving out the unread ones', async () => {
    render(<RecordsRead records={records()} contents={contents()} />);
    await open();
    const list = screen.getByRole('group', { name: 'Records that were read, by kind' });
    expect(list).toHaveTextContent('Email templates · 2 of 3 read');
    expect(list).toHaveTextContent('Workflows (flows) · 2 of 2 read');
    expect(within(list).getByText('Reminder')).toBeInTheDocument();
    expect(within(list).queryByText('Welcome')).not.toBeInTheDocument();
    expect(list).toHaveTextContent('Counted, not listed');
    expect(list).toHaveTextContent('4 history records (old change history, not rules) and 2 data rows saved with the export (counted, never listed).');
  });

  it('filters by kind or by name, so a long list can be searched', async () => {
    render(<RecordsRead records={records()} contents={contents()} />);
    await open();
    await userEvent.type(screen.getByLabelText('Filter by kind or name'), 'pay');
    const list = screen.getByRole('group', { name: 'Records that were read, by kind' });
    expect(within(list).getByText('Pay')).toBeInTheDocument();
    expect(within(list).queryByText('Reminder')).not.toBeInTheDocument();
    expect(list).not.toHaveTextContent('Email templates');
  });

  it('shows only the first names of a very long kind and points to the filter for the rest', async () => {
    const names = Array.from({ length: 250 }, (_, i) => `Rule ${String(i).padStart(3, '0')}`);
    render(<RecordsRead records={records()} contents={contents({ groups: [{ type: 'RULE-OBJ-X', title: 'Many rules', count: 250, readCount: 250, countedOnly: false, names, unreadNames: [] }] })} />);
    await open();
    expect(screen.getAllByText(/^Rule \d{3}$/)).toHaveLength(200);
    expect(screen.getByText(/…and 50 more\. Type in the filter to find one\./)).toBeInTheDocument();
  });

  it('shows nothing when the numbers are not known', () => {
    const { container } = render(<RecordsRead records={records({ read: null, total: null })} contents={contents()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is a keyboard-scrollable region', async () => {
    render(<RecordsRead records={records()} contents={contents()} />);
    await open();
    expect(screen.getByRole('group', { name: 'Records that were read, by kind' })).toHaveAttribute('tabindex', '0');
  });
});
