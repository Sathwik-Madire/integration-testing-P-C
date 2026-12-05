// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { VerificationReport } from '../../../../shared/types';
import { VerificationView } from './VerificationView';

const base: VerificationReport = {
  available: true,
  generatedAt: '2026-11-11T09:00:00+00:00',
  static: {
    checks: [
      { id: 'S1', name: 'No Camunda 7 leftovers in the models', status: 'pass', detail: '2 model files are clean.', how: 'Looks for camunda: text.', failMeans: 'The model cannot run.' },
      { id: 'S5', name: 'Every job type has a worker', status: 'fail', detail: 'No worker for: fraud-check', how: 'Compares types.', failMeans: 'Jobs are never picked up.' },
      { id: 'S6', name: 'No Camunda 7 code left', status: 'not-run', detail: 'Nothing to check yet.', how: 'Searches code.', failMeans: 'Old engine.' },
    ],
    summary: { pass: 1, warn: 0, fail: 1, 'not-run': 1 },
  },
  dynamic: {
    processes: [{
      processId: 'loan', name: 'Loan Origination', file: 'loan-origination.bpmn',
      cases: [
        { id: '1', kind: 'path', title: 'Path to Loan approved via Manual review needed?: yes', status: 'covered-not-run', coveredBy: ['auto-approved'], precision: 'end-event' },
        { id: '2', kind: 'path', title: 'Path to Loan declined via Manual review needed?: no', status: 'gap', coveredBy: [] },
        { id: '3', kind: 'boundary', title: "Error boundary 'Loan rejected' on Risk assessment", status: 'failed', coveredBy: ['low-score'], precision: 'exact' },
        { id: '4', kind: 'decision-rule', title: "Decision 'Loan Risk': rule 1 of 6 fires", status: 'proposed', coveredBy: [] },
      ],
      coverage: { flowsCovered: 15, flowsTotal: 18, endsCovered: 3, endsTotal: 5 },
      summary: { passed: 0, failed: 1, notRun: 1, gaps: 1, proposed: 1, pathCases: 2 },
    }],
    scenarios: [{ scenarioId: 'auto-approved', processId: 'loan', description: '', cpt: null, runtime: null }],
    summary: { passed: 0, failed: 1, notRun: 1, gaps: 1, proposed: 1, total: 4 },
  },
  testsCreated: [{ file: 'app/src/test/java/LoanTest.java', tests: 5, kind: 'process scenario test (generated from the models)' }],
  reports: [],
};

describe('the static and dynamic testing view', () => {
  it('asks to run the verification when it has not run', () => {
    render(<VerificationView slug="loan" state={{ report: { available: false, reports: [] }, error: null }} />);
    expect(screen.getByText('The testing report appears here.')).toBeInTheDocument();
  });

  it('shows both kinds of testing with every check and case in words, not only colour', () => {
    render(<VerificationView slug="loan" state={{ report: base, error: null }} />);
    expect(screen.getByRole('heading', { name: 'Static testing' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Dynamic testing, for each converted process/ })).toBeInTheDocument();
    expect(screen.getByText('Every job type has a worker')).toBeInTheDocument();
    expect(screen.getByText('No worker for: fraud-check')).toBeInTheDocument();
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(1);
    expect(screen.getByText('Not run yet', { selector: 'span' })).toBeInTheDocument();
  });

  it('lists the cases of each BPMN with its coverage and says when a branch is not confirmed', () => {
    render(<VerificationView slug="loan" state={{ report: base, error: null }} />);
    const process = screen.getByText('Loan Origination').closest('details')!;
    expect(within(process).getByText(/Sequence flows covered 15 of 18; end events reached 3 of 5/)).toBeInTheDocument();
    expect(within(process).getByText('No scenario yet')).toBeInTheDocument();
    expect(within(process).getByText('Covered, not run yet')).toBeInTheDocument();
    expect(within(process).getByText(/matched by its end event only: confirm the branch/)).toBeInTheDocument();
    expect(within(process).getByText('Proposed: to write')).toBeInTheDocument();
  });

  it('shows the tests that exist and tells the developer how to get the missing ones written', () => {
    render(<VerificationView slug="loan" state={{ report: base, error: null }} />);
    expect(screen.getByText('app/src/test/java/LoanTest.java')).toBeInTheDocument();
    expect(screen.getByText(/add a test scenario for every path without one/)).toBeInTheDocument();
  });

  it('offers the written reports', () => {
    render(<VerificationView slug="loan" state={{ report: { ...base, reports: [{ label: 'Verification report, version 2', path: 'docs/loan-verification-report-v2.md' }] }, error: null }} />);
    expect(screen.getByRole('button', { name: 'Show Verification report, version 2' })).toBeInTheDocument();
  });
});
