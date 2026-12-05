// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectDetail } from '../../../shared/types';
import { PEGA_MATRIX_TITLE } from '../../../shared/pega-rows';
import { stageVersionOptions } from '../lib/stageVersions';
import { tabsFor } from '../lib/phase';

const files: Record<string, string> = {
  'docs/loan-pega-mapping-matrix.md': 'THE MATRIX',
  'docs/loan-backend-plan-v3.md': 'THE BUILD PLAN',
};
vi.mock('../hooks/useText', () => ({ useText: (_slug: string, path: string) => ({ state: 'ready', text: files[path] ?? '' }) }));
vi.mock('./outputs/DiagramView', () => ({ DiagramView: () => <div /> }));

import { OutputsPlate } from './OutputsPlate';

// A Pega to Camunda 8 project: the process design stage holds the diagram and the matrix; a later stage has a versioned plan.
const detail = {
  summary: { engine: 'pega-camunda8' }, files: [], stages: [], approval: null, app: null,
  outputs: [
    { id: 'docs/loan-backend-plan-v3.md', kind: 'document', title: 'Build plan', stageId: 'backend-plan', path: 'docs/loan-backend-plan-v3.md', version: 3 },
    { id: 'resources/loan.bpmn', kind: 'diagram', title: 'Process diagram: Loan', stageId: 'bpmn', path: 'resources/loan.bpmn', version: null },
    { id: 'docs/loan-pega-mapping-matrix.md', kind: 'document', title: PEGA_MATRIX_TITLE, stageId: 'bpmn', path: 'docs/loan-pega-mapping-matrix.md', version: null },
  ],
} as unknown as ProjectDetail;

describe('the mapping matrix of a Pega to Camunda 8 project', () => {
  it('is a Plans and specs tab of the process design stage, next to the diagram', () => {
    expect(tabsFor(detail, null, 'bpmn')).toEqual(['documents', 'diagram']);
  });

  it('opens on the matrix, not on the newest plan of another stage, and is named in plain words', () => {
    render(<OutputsPlate slug="loan" detail={detail} tab="documents" onTab={() => undefined} selected="resources/loan.bpmn" phaseId="bpmn" tabs={['documents', 'diagram']} />);
    expect(screen.getByText('THE MATRIX')).toBeInTheDocument();
    expect(screen.queryByText('THE BUILD PLAN')).not.toBeInTheDocument();
    expect(PEGA_MATRIX_TITLE).toBe('Mapping matrix (Pega to Camunda)');
  });

  it('never appears in the version picker, which has no unversioned entry', () => {
    expect(stageVersionOptions(detail.outputs, 'bpmn')).toEqual([]);
  });
});
