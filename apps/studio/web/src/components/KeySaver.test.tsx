// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { KeyState } from '../../../shared/types';
import { ALSO_SET, KeySaver } from './KeySaver';

// A made-up value, never a real key.
const KEY = 'made-up-key-NOT-REAL-0123456789';
const CONSENT = 'Saves this key in the secret store on this computer as GEMINI_API_KEY and SECRET_GEMINI_API_KEY so the workflow can use it. It is never shown again.';

type Saved = { name: string; state: KeyState };
interface HarnessProps {
  initial?: KeyState;
  save?: (name: string, value: string) => Promise<Saved>;
  remove?: (name: string) => Promise<Saved>;
  onState?: (state: KeyState) => void;
}

/** A key field and the saver around it, the way ProviderKey holds them. */
function Harness({ initial = 'missing', save, remove, onState }: HarnessProps) {
  const [value, setValue] = useState('');
  const [state, setState] = useState<KeyState>(initial);
  return (
    <div>
      <label htmlFor="k">Gemini key</label>
      <input id="k" type="password" value={value} onChange={(e) => setValue(e.target.value)} />
      <KeySaver name="GEMINI_API_KEY" value={value} state={state} save={save} remove={remove} onSaved={() => setValue('')} onState={(s) => { setState(s); onState?.(s); }} />
      <span data-testid="state">{state}</span>
    </div>
  );
}

const type = () => userEvent.type(screen.getByLabelText('Gemini key'), KEY);
const saved = (state: KeyState = 'restart') => vi.fn().mockResolvedValue({ name: 'GEMINI_API_KEY', state });
const saveButton = () => screen.getByRole('button', { name: 'Save key on this computer' });

describe('KeySaver', () => {
  it('says what it does in one sentence, and the button is off until the key field has a value', async () => {
    render(<Harness save={saved()} />);
    expect(screen.getByText(CONSENT)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    await type();
    expect(saveButton()).toBeEnabled();
  });

  it('asks first, and Cancel changes nothing', async () => {
    const save = saved();
    render(<Harness save={save} />);
    await type();
    await userEvent.click(saveButton());
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Yes, save it' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Yes, save it' })).not.toBeInTheDocument();
    expect(saveButton()).toHaveFocus();
    expect((screen.getByLabelText('Gemini key') as HTMLInputElement).value).toBe(KEY);
  });

  it('saves once after Yes, clears the key field and reports the new state', async () => {
    const save = saved('restart');
    const onState = vi.fn();
    render(<Harness save={save} onState={onState} />);
    await type();
    await userEvent.click(saveButton());
    await userEvent.click(screen.getByRole('button', { name: 'Yes, save it' }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('GEMINI_API_KEY', KEY);
    expect((screen.getByLabelText('Gemini key') as HTMLInputElement).value).toBe('');
    expect(onState).toHaveBeenCalledWith('restart');
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Saved in the secret store on this computer.');
    expect(document.body.textContent).not.toContain(KEY);
  });

  it('trims what was pasted around the key', async () => {
    const save = saved();
    render(<Harness save={save} />);
    await userEvent.type(screen.getByLabelText('Gemini key'), `  ${KEY}  `);
    await userEvent.click(saveButton());
    await userEvent.click(screen.getByRole('button', { name: 'Yes, save it' }));
    expect(save).toHaveBeenCalledWith('GEMINI_API_KEY', KEY);
  });

  it('on a plain failure keeps the key for another try and never echoes it', async () => {
    const save = vi.fn().mockRejectedValue(new Error('The secret store is locked. Try again.'));
    render(<Harness save={save} />);
    await type();
    await userEvent.click(saveButton());
    await userEvent.click(screen.getByRole('button', { name: 'Yes, save it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The secret store is locked. Try again.');
    expect((screen.getByLabelText('Gemini key') as HTMLInputElement).value).toBe(KEY);
    expect(screen.getByTestId('state')).toHaveTextContent('missing');
    expect(screen.getByRole('alert').textContent).not.toContain(KEY);
  });

  it('offers Save while no key is set and Revoke once one is, never both, and asks first before revoking', async () => {
    const remove = vi.fn().mockResolvedValue({ name: 'GEMINI_API_KEY', state: 'missing' });
    const { unmount } = render(<Harness initial="missing" save={saved()} remove={remove} />);
    expect(saveButton()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke key' })).not.toBeInTheDocument();
    unmount();

    render(<Harness initial="restart" save={saved()} remove={remove} />);
    expect(screen.queryByRole('button', { name: 'Save key on this computer' })).not.toBeInTheDocument();
    expect(screen.queryByText(CONSENT)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByText(/Revoke GEMINI_API_KEY and SECRET_GEMINI_API_KEY from the secret store/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
    expect(remove).toHaveBeenCalledWith('GEMINI_API_KEY');
    expect(await screen.findByRole('status')).toHaveTextContent(/Revoked/);
    expect(screen.getByTestId('state')).toHaveTextContent('missing');
    expect(screen.queryByRole('button', { name: 'Revoke key' })).not.toBeInTheDocument();
    expect(saveButton()).toBeInTheDocument();
  });

  it('after revoking a key that is also set on this computer, says Studio does not change that one', async () => {
    const remove = vi.fn().mockResolvedValue({ name: 'GEMINI_API_KEY', state: 'found' });
    render(<Harness initial="found" save={saved()} remove={remove} />);
    await userEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, revoke it' }));
    expect(await screen.findByRole('status')).toHaveTextContent(ALSO_SET);
    expect(screen.getByTestId('state')).toHaveTextContent('missing');
  });

  it('Cancel on the revoke question calls nothing', async () => {
    const remove = vi.fn();
    render(<Harness initial="restart" save={saved()} remove={remove} />);
    await userEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Revoke key' })).toBeInTheDocument();
  });

  it('does not keep the key in browser storage', async () => {
    render(<Harness save={saved()} />);
    await type();
    await userEvent.click(saveButton());
    await userEvent.click(screen.getByRole('button', { name: 'Yes, save it' }));
    await screen.findByRole('status');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(KEY);
    expect(JSON.stringify({ ...localStorage })).not.toContain(KEY);
  });
});
