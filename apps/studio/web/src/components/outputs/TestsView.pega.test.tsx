// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PegaCoverage, TestsReport } from '../../../../shared/types';
import { withTestResults } from '../../lib/phase';
import { TestsView } from './TestsView';

vi.mock('../../api/client', () => ({ api: { tests: vi.fn(), send: vi.fn(), codeFile: vi.fn() } }));
afterEach(() => vi.clearAllMocks());

const COVERAGE: PegaCoverage = {
  target: 'camunda7', phase: 'tests', checkedAt: '2026-11-15T10:00:00Z',
  counts: { workflows: 1, steps: 4, edges: 3, rows: 8, mapped: 6, deviation: 1, unsupported: 1, failing: 0, withoutTest: 0 },
  unsupported: [{ pegaId: 'w1/n3', reason: 'No equivalent for this assignment type' }], failing: [], withoutTest: [], errors: [], warnings: [],
};
const report = (pegaCoverage: PegaCoverage | undefined, summary = { passed: 3, failed: 0, skipped: 0 }): TestsReport => ({
  updatedAt: '2026-11-15T10:00:00Z', running: false, summary, suites: [], scenarios: [], files: [], sources: [], problems: 0, ...(pegaCoverage && { pegaCoverage }),
});
const view = (r: TestsReport) => render(<TestsView slug="cable" state={{ report: r, error: null } as never} engine="auto" running={false} />);

describe('the Pega migration coverage on the Tests tab', () => {
  it('shows migrated against not supported, and lists each unsupported row with its reason', () => {
    view(report(COVERAGE));
    const section = screen.getByRole('heading', { name: 'Pega migration coverage' }).closest('section')!;
    expect(within(section).getByText('7 of 8 Pega items migrated (1 with a stated difference), 1 not supported.')).toBeInTheDocument();
    const list = within(section).getByRole('list', { name: 'Not supported' });
    expect(within(list).getByText('w1/n3')).toBeInTheDocument();
    expect(within(list).getByText('No equivalent for this assignment type')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Problems found' })).toBeNull();
  });

  it('names what fails when a row is failing', () => {
    view(report({ ...COVERAGE, failing: ['w1/n2'], counts: { ...COVERAGE.counts, failing: 1 } }));
    const problems = screen.getByRole('list', { name: 'Problems found' });
    expect(within(problems).getByText(/w1\/n2/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Pega migration check found 1 problem/);
  });

  it('shows nothing for a project without a Pega coverage report', () => {
    view(report(undefined));
    expect(screen.queryByRole('heading', { name: 'Pega migration coverage' })).toBeNull();
  });
});

describe('the Tests row follows the coverage', () => {
  const stages = [{ id: 'tests', label: 'Tests', status: 'pending', version: null, note: null }] as never;
  it('fails with a failing row and passes with unsupported rows alone', () => {
    expect(withTestResults(stages, report({ ...COVERAGE, failing: ['x'] }))[0]).toMatchObject({ status: 'failed' });
    expect(withTestResults(stages, report(COVERAGE))[0]).toMatchObject({ status: 'done' });
  });
});
