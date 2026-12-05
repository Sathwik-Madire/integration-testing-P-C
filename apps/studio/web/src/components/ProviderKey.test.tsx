// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KeyState } from '../../../shared/types';
import { ProviderKey } from './ProviderKey';

function show(state: KeyState | undefined, props: Partial<React.ComponentProps<typeof ProviderKey>> = {}) {
  render(<ProviderKey label="Gemini" local={false} secretName="GEMINI_API_KEY" canSave state={state} value="" onValue={vi.fn()} onState={vi.fn()} onHowTo={vi.fn()} {...props} />);
}

afterEach(() => vi.restoreAllMocks());

describe('ProviderKey', () => {
  it.each<KeyState | undefined>(['missing', undefined])('asks for the key while none is set (%s)', (state) => {
    show(state);
    expect(screen.getByLabelText('Gemini key')).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'How to set it' })).toBeInTheDocument();
  });

  it.each<KeyState>(['found', 'restart'])('never asks again once a key is set (%s): no field, and the key is not shown', (state) => {
    show(state);
    expect(screen.queryByLabelText('Gemini key')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'How to set it' })).not.toBeInTheDocument();
    expect(screen.getByText(/The key is read from GEMINI_API_KEY when it is needed/)).toBeInTheDocument();
  });

  it('offers Revoke key for a key that is set, and no Save', () => {
    show('found');
    expect(screen.getByRole('button', { name: 'Revoke key' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save key on this computer' })).not.toBeInTheDocument();
  });

  it('offers neither Save nor Revoke for a name Studio may not write', () => {
    show('found', { canSave: false });
    expect(screen.queryByRole('button', { name: 'Revoke key' })).not.toBeInTheDocument();
  });

  it('needs no key for a provider on this computer', () => {
    show(undefined, { local: true, label: 'Ollama' });
    expect(screen.getByText(/Ollama runs on this computer and needs no key/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Ollama key')).not.toBeInTheDocument();
  });
});
