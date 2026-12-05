// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OptionDialog } from './OptionDialog';

// jsdom has no modal dialog support, so the two methods are given the behaviour the tests rely on.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
});

const versions = ['8.6', '8.7', '8.8', '8.9', '8.10'].map((id) => ({ id, label: id }));

type Props = React.ComponentProps<typeof OptionDialog>;
const VERSION: Props = { open: true, title: 'Which Camunda version?', intro: 'Camunda builds for one version.', groupLabel: 'Camunda version', options: versions, defaultId: '8.9', onStart: vi.fn(), onCancel: vi.fn() };

function setup(base: Props, props: Partial<Props> = {}) {
  const handlers = { onStart: vi.fn(), onCancel: vi.fn() };
  render(<OptionDialog {...base} {...handlers} {...props} />);
  return handlers;
}

const start = () => screen.getByRole('button', { name: 'Start' });

describe('OptionDialog with a preselected default (the Camunda version)', () => {
  it('is reached and chosen from the keyboard', async () => {
    const { onStart } = setup(VERSION, { defaultId: null });
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    screen.getByRole('radio', { name: '8.6' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('radio', { name: '8.7' })).toBeChecked();
    await userEvent.click(start());
    expect(onStart).toHaveBeenCalledWith('8.7');
  });

  it('lists every version the server gave, with the default chosen', () => {
    setup(VERSION);
    expect(screen.getByRole('dialog', { name: 'Which Camunda version?' })).toBeInTheDocument();
    expect(screen.getAllByRole('radio').map((r) => (r as HTMLInputElement).labels?.[0].textContent)).toEqual(['8.6', '8.7', '8.8', '8.9', '8.10']);
    expect(screen.getByRole('radio', { name: '8.9' })).toBeChecked();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(start()).toBeEnabled();
  });

  it('starts with the default when nothing else is picked, and with another version when picked', async () => {
    const first = setup(VERSION);
    await userEvent.click(start());
    expect(first.onStart).toHaveBeenCalledWith('8.9');
    document.body.innerHTML = '';
    const second = setup(VERSION);
    await userEvent.click(screen.getByRole('radio', { name: '8.10' }));
    await userEvent.click(start());
    expect(second.onStart).toHaveBeenCalledWith('8.10');
  });

  it('cannot start while none is chosen when the server names no default', () => {
    setup(VERSION, { defaultId: null });
    expect(screen.getAllByRole('radio').every((r) => !(r as HTMLInputElement).checked)).toBe(true);
    expect(start()).toBeDisabled();
  });

  it('ignores a default the list does not hold', () => {
    setup(VERSION, { defaultId: '7.1' });
    expect(start()).toBeDisabled();
  });

  it('puts the default back each time it is opened again', () => {
    const props = { ...VERSION, onStart: vi.fn(), onCancel: vi.fn() };
    const { rerender } = render(<OptionDialog {...props} />);
    fireEvent.click(screen.getByRole('radio', { name: '8.7' }));
    rerender(<OptionDialog {...props} open={false} />);
    rerender(<OptionDialog {...props} />);
    expect(screen.getByRole('radio', { name: '8.9' })).toBeChecked();
  });
});

describe('OptionDialog in general', () => {
  it('cancels on Esc and from the Cancel button, without starting', async () => {
    const { onCancel, onStart } = setup(VERSION);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('forgets an earlier choice when it is opened again', () => {
    const props = { ...VERSION, defaultId: null, onStart: vi.fn(), onCancel: vi.fn() };
    const { rerender } = render(<OptionDialog {...props} />);
    fireEvent.click(screen.getByRole('radio', { name: '8.7' }));
    rerender(<OptionDialog {...props} open={false} />);
    rerender(<OptionDialog {...props} />);
    expect(screen.getByRole('radio', { name: '8.7' })).not.toBeChecked();
    expect(start()).toBeDisabled();
  });

  it('shows why a start failed and stays open', () => {
    setup(VERSION, { error: 'Studio is not responding.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Studio is not responding.');
  });
});
