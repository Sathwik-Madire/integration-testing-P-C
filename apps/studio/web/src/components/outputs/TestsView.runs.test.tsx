// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TestsReport } from '../../../../shared/types';
import { TestsView } from './TestsView';

vi.mock('../../api/client', () => ({ api: { tests: vi.fn(), send: vi.fn(), codeFile: vi.fn() } }));

const BASE: TestsReport = {
  updatedAt: '2026-10-22T09:30:00Z', running: false, summary: { passed: 5, failed: 1, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0,
  runs: [
    { layer: 'Process tests', framework: 'LibA', version: '1.2', command: 'run-a --all', passed: 5, failed: 1, skipped: 0 },
    { layer: 'Database check', passed: 0, failed: 0, skipped: 0, notRun: 'This project has no database' },
  ],
};
const view = (report: TestsReport) => render(<TestsView slug="loan" state={{ report, error: null, refresh: async () => {} }} engine="auto" running={false} />);

describe('Tests that ran', () => {
  it('names each layer with its library and version, the counts, and why a layer did not run', () => {
    view(BASE);
    const list = within(screen.getByRole('region', { name: 'Tests that ran' })).getByRole('list', { name: 'Tests that ran' });
    expect(list).toHaveTextContent('Process tests');
    expect(list).toHaveTextContent('run with LibA 1.2');
    expect(list).toHaveTextContent('5 passed, 1 failed');
    expect(list).toHaveTextContent('Database check');
    expect(list).toHaveTextContent('Not run');
    expect(list).toHaveTextContent('Why: This project has no database');
  });

  it('keeps the command behind Technical details', async () => {
    view(BASE);
    expect(screen.queryByText('run-a --all')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('run-a --all')).toBeInTheDocument();
  });

  it('shows no section when nothing names the tests', () => {
    view({ ...BASE, runs: undefined });
    expect(screen.queryByRole('region', { name: 'Tests that ran' })).toBeNull();
  });
});
