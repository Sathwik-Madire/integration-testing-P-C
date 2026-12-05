// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { SecurityReport } from '../../../../shared/types';
import { SecurityView } from './SecurityView';

vi.mock('../../api/client', () => ({ api: { security: vi.fn(), send: vi.fn() } }));

const REPORT: SecurityReport = {
  state: 'passed', verdict: 'Nothing was found that blocks the release, in the parts that were checked.', checkedAt: null, countsText: 'No problems were found.',
  counts: { critical: 0, high: 0, medium: 0, low: 0, harmless: 0, excepted: 0 }, findings: [], acceptedRisks: [],
  notChecked: [{ what: 'Known weaknesses in the libraries the project uses', why: 'It needs internet access.' }],
  details: {
    rules: [], published: [], engines: [], mergeNotes: [], reviewerSummary: '',
    tools: { ran: ['scan_x'], details: [{ id: 'scan_x', what: 'Looks for secrets written in settings files' }], skipped: [{ tool: 'osv', reason: 'needs internet' }], failed: [{ tool: 'scan_y', error: 'boom' }] },
  },
};
const view = (report: SecurityReport) => render(<SecurityView slug="loan" state={{ report, error: null, refresh: async () => {} }} engine="auto" running={false} />);

describe('Checks performed', () => {
  it('lists what each check looked at in plain words, with the id only under Technical details', async () => {
    view(REPORT);
    const section = screen.getByRole('region', { name: 'Checks performed' });
    expect(within(section).getByText('Looks for secrets written in settings files')).toBeInTheDocument();
    expect(section).not.toHaveTextContent('scan_x');
    expect(screen.getByRole('region', { name: 'What was not checked' })).toHaveTextContent('It needs internet access.');
    await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText(/Ran: scan_x/)).toBeInTheDocument();
    expect(screen.getByText(/Stopped with an error: scan_y \(boom\)/)).toBeInTheDocument();
  });

  it('shows no list, and says why, for a review that recorded none', () => {
    view({ ...REPORT, details: { ...REPORT.details, tools: { ran: ['scan_x'], skipped: [] } } });
    expect(screen.queryByRole('region', { name: 'Checks performed' })).toBeNull();
    expect(screen.getByText(/did not record which checks it ran/)).toBeInTheDocument();
  });
});
