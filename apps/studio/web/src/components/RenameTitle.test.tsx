// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RenameTitle } from './RenameTitle';

const api = vi.hoisted(() => ({ renameProject: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

const setup = (disabled = false) => {
  const onRenamed = vi.fn().mockResolvedValue(undefined);
  render(<RenameTitle slug="loan" name="Loan Approval" disabled={disabled} onRenamed={onRenamed} />);
  return { onRenamed };
};

beforeEach(() => {
  api.renameProject.mockReset().mockResolvedValue({});
});

describe('RenameTitle', () => {
  it('shows the name and saves a new one, then reloads the project', async () => {
    const { onRenamed } = setup();
    expect(screen.getByRole('heading', { name: 'Loan Approval' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rename project' }));
    const input = screen.getByLabelText('Project name');
    await userEvent.clear(input);
    await userEvent.type(input, 'Credit Desk');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(api.renameProject).toHaveBeenCalledWith('loan', 'Credit Desk');
    expect(onRenamed).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('Project name')).not.toBeInTheDocument();
  });

  it('does nothing when the name is unchanged, and Cancel keeps the old name', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Rename project' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(api.renameProject).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Rename project' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel rename' }));
    expect(screen.getByRole('heading', { name: 'Loan Approval' })).toBeInTheDocument();
  });

  it('shows the server message and stays open when the rename is refused', async () => {
    api.renameProject.mockRejectedValue(new Error('Use a name with letters or numbers in it.'));
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Rename project' }));
    await userEvent.type(screen.getByLabelText('Project name'), '!');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('letters or numbers');
  });

  it('is disabled while the agent is working', () => {
    setup(true);
    expect(screen.getByRole('button', { name: 'Rename project' })).toBeDisabled();
  });
});
