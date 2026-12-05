// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalCard } from './ApprovalCard';

const approval = { stageId: 'workflow-spec', stageLabel: 'Workflow design', version: 2, documentTitle: 'Workflow design document', documentPath: null,
  versions: [
    { version: 2, path: 'v2.md', createdAt: '2026-10-28T08:00:00Z', status: 'pending_approval' },
    { version: 1, path: 'v1.md', createdAt: '2026-10-28T07:00:00Z', status: 'superseded' },
  ] };

function setup(props: Partial<React.ComponentProps<typeof ApprovalCard>> = {}) {
  const handlers = { onApprove: vi.fn() };
  render(<ApprovalCard approval={approval} nextLabel="Build plan" busy={false} {...handlers} {...props} />);
  return handlers;
}

describe('ApprovalCard', () => {
  it('names the document, the exact version and what happens next', () => {
    setup();
    expect(screen.getByRole('heading')).toHaveTextContent('Workflow design document v2 is ready to review');
    expect(screen.getByText(/moves on to build plan/i)).toBeInTheDocument();
    expect(screen.getByText(/moves on to build plan/i)).toHaveAttribute('title', 'Nothing continues until you decide.');
  });

  it('says so when approving finishes the last stage', () => {
    setup({ nextLabel: null });
    expect(screen.getByText(/finishes this stage/i)).toBeInTheDocument();
  });

  it('approves the version it shows', async () => {
    const { onApprove } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Approve version 2' }));
    expect(onApprove).toHaveBeenCalledWith(2);
  });

  it('lets the person pick an earlier version and approves that one', async () => {
    const { onApprove } = setup();
    await userEvent.selectOptions(screen.getByLabelText('Version to approve'), '1');
    expect(screen.getByText(/later stages built on another version will need re-review/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve version 1' }));
    expect(onApprove).toHaveBeenCalledWith(1);
  });

  it('has no Read it first button: the plan is already shown beside it', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Read it first' })).not.toBeInTheDocument();
  });

  it('has no separate change form: changes are typed in the message box', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Request changes' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('What should change?')).not.toBeInTheDocument();
  });

  it('cannot be decided twice while busy', () => {
    setup({ busy: true });
    expect(screen.getByRole('button', { name: 'Approve version 2' })).toBeDisabled();
  });
});
