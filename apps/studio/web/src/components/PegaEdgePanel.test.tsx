// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ pegaEdge: vi.fn() }));
vi.mock('../api/client', async (original) => ({ ...(await original<typeof import('../api/client')>()), api }));

import type { PegaEdgeDetail } from '../../../shared/types';
import { PegaEdgePanel } from './PegaEdgePanel';

const DETAIL: PegaEdgeDetail = {
  edge: { id: 'T2', relationship: 'transition', confidence: 0.8, status: 'inferred', evidence: 'decoded_flow_page' },
  workflow: { id: 'w1', name: 'Loan', className: 'ACME-LOAN-WORK', ruleset: 'Acme:01' },
  from: { id: 'a', label: 'Review Loan', type: 'assignment' },
  to: { id: 'b', label: 'Amount Check', type: 'decision' },
  trigger: { kind: 'Action', name: 'ApproveLoan', label: 'Approve' },
  summary: 'When Review Loan is completed with the action "Approve", the process goes to Amount Check.',
  flowAction: { name: 'APPROVELOAN', label: 'Approve', className: 'ACME-LOAN-WORK', ruleset: 'Acme:01', usedAs: 'LOCALANDCONNECTOR', visible: 'ALWAYS', buttons: { submit: 'Done' }, behaviour: { FlowActionValidate: 'ALWAYS' }, updatedBy: 'Some.One', updated: 'U1' },
  screen: { section: 'APPROVELOAN', label: 'Approve screen', fields: [{ property: 'Applicant', label: 'Applicant name', type: 'Text', validation: 'NameCheck' }, { property: 'Rating', label: 'Rating', choices: ['Low', 'High'] }] },
  relatedRules: [{ type: 'uses_flow_action', status: 'resolved', evidence: 'pyCaption Approve' }],
  documentation: [{ file: 'policy.md', text: 'The officer must Approve any loan.' }],
  screenPictures: ['shot.png'],
  notes: ['One more thing was not found.'],
};

beforeEach(() => { vi.resetAllMocks(); });

describe('PegaEdgePanel', () => {
  it('asks for the connection and shows what it does, what fires it, its screen fields, its documentation and what is missing', async () => {
    api.pegaEdge.mockResolvedValue(DETAIL);
    render(<PegaEdgePanel slug="loan" workflow="w1" edge="T2" />);
    expect(await screen.findByText(DETAIL.summary)).toBeInTheDocument();
    expect(api.pegaEdge).toHaveBeenCalledWith('loan', 'w1', 'T2');
    expect(screen.getAllByText('Action: Approve')).toHaveLength(2);
    expect(screen.getByText('Screen: Approve screen (2 fields)')).toBeInTheDocument();
    expect(screen.getByText('Applicant name')).toBeInTheDocument();
    expect(screen.getByText('Checked by the rule NameCheck')).toBeInTheDocument();
    expect(screen.getByText('Choices: Low, High')).toBeInTheDocument();
    expect(screen.getByText(/Submit: Done/)).toBeInTheDocument();
    expect(screen.getByText('The officer must Approve any loan.')).toBeInTheDocument();
    expect(screen.getByText(/1 added \(shot\.png\)/)).toBeInTheDocument();
    expect(screen.getByText('One more thing was not found.')).toBeInTheDocument();
  });

  it('says so, in the same places, when there is no action, no documentation and no pictures', async () => {
    api.pegaEdge.mockResolvedValue({ ...DETAIL, trigger: null, flowAction: undefined, screen: undefined, relatedRules: [], documentation: [], screenPictures: [], notes: [], summary: 'When A finishes, the process goes straight on to B.' });
    render(<PegaEdgePanel slug="loan" workflow="w1" edge="T1" />);
    expect(await screen.findByText('Nothing: it follows on by itself')).toBeInTheDocument();
    expect(screen.getByText('Nothing found that mentions this connection.')).toBeInTheDocument();
    expect(screen.getByText('No screen pictures were added.')).toBeInTheDocument();
  });

  it('offers to ask the agent about the connection, and gives it the detail', async () => {
    api.pegaEdge.mockResolvedValue(DETAIL);
    const onExplain = vi.fn();
    render(<PegaEdgePanel slug="loan" workflow="w1" edge="T2" onExplain={onExplain} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the agent to explain this connection' }));
    expect(onExplain).toHaveBeenCalledWith(DETAIL);
  });

  it('shows a plain message when the detail cannot be read', async () => {
    api.pegaEdge.mockRejectedValue(new Error('x'));
    render(<PegaEdgePanel slug="loan" workflow="w1" edge="x" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be read');
  });
});
