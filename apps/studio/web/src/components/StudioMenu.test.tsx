// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { StudioMenu } from './StudioMenu';

describe('StudioMenu', () => {
  it('is closed at first, opens on click and lists its items', async () => {
    render(<StudioMenu items={[{ id: 'database', label: 'Database', onSelect: vi.fn() }]} />);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Studio requirements' }));
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Database' })).toBeInTheDocument();
  });

  it('adds up what is still needed on the button and beside each item', async () => {
    render(<StudioMenu items={[
      { id: 'connector', label: 'Connectors', waiting: 2, waitingNote: 'connector choices waiting', onSelect: vi.fn() },
      { id: 'settings', label: 'Environment variables', waiting: 1, waitingNote: 'still needed', onSelect: vi.fn() },
    ]} />);
    expect(screen.getByRole('button', { name: 'Studio requirements, 3 still needed' })).toBeInTheDocument();
    expect(screen.getByTestId('studio-badge')).toHaveTextContent('3');
    await userEvent.click(screen.getByRole('button', { name: /^Studio requirements/ }));
    expect(screen.getByLabelText('2 connector choices waiting')).toBeInTheDocument();
    expect(screen.getByLabelText('1 still needed')).toBeInTheDocument();
  });

  it('runs the chosen item and closes', async () => {
    const onSelect = vi.fn();
    render(<StudioMenu items={[{ id: 'database', label: 'Database', onSelect }]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Studio requirements' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Database' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes on Escape and on a click outside', async () => {
    render(<div><span>outside</span><StudioMenu items={[{ id: 'database', label: 'Database', onSelect: vi.fn() }]} /></div>);
    await userEvent.click(screen.getByRole('button', { name: 'Studio requirements' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Studio requirements' }));
    await userEvent.click(screen.getByText('outside'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
