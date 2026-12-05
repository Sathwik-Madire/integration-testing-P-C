// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { SecretRow, SecretsView } from '../../../shared/types';
import { SecretsPanel, type SecretsApi } from './SecretsPanel';

const row = (over: Partial<SecretRow> = {}): SecretRow => ({
  name: 'C7_DB_PASSWORD', kind: 'secret', purpose: 'password of the Camunda 7 database', usedBy: ['data migration'], required: true, reference: null, presence: 'unreferenced', ...over,
});
const view = (secrets: SecretRow[]): SecretsView => ({ secrets, waiting: secrets.filter((s) => s.required && s.presence === 'unreferenced').length });
const io = (v: SecretsView, over: Partial<SecretsApi> = {}): SecretsApi => ({
  get: vi.fn().mockResolvedValue(v), set: vi.fn().mockResolvedValue(v), clear: vi.fn().mockResolvedValue(v), useFile: vi.fn().mockResolvedValue(v), ...over,
});

describe('the secrets card', () => {
  it('shows nothing until the migration has worked out which names it needs', async () => {
    const { container } = render(<SecretsPanel slug="demo" io={io(view([]))} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('asks where each one lives, says it never takes a value, and offers no password field', async () => {
    render(<SecretsPanel slug="demo" io={io(view([row(), row({ name: 'C7_JDBC_URL', kind: 'setting', purpose: 'address of the Camunda 7 database' })]))} />);
    expect(await screen.findByText('Where do your secrets and settings live?')).toBeInTheDocument();
    expect(screen.getByText(/never the value/)).toBeInTheDocument();
    expect(screen.getAllByText('Needs your answer')).toHaveLength(2);
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(screen.getByText(/2 of 2 still need an answer/)).toBeInTheDocument();
  });

  it('folds into a short summary when every required name has a place, and opens again to change one', async () => {
    const done = view([row({ presence: 'set', reference: { source: 'env', ref: 'MY_PASS' } })]);
    render(<SecretsPanel slug="demo" io={io(done)} />);
    expect(await screen.findByText('Your secrets and settings are placed')).toBeInTheDocument();
    expect(screen.getByText(/an environment variable my_pass/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Change where they live' }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it('saves an environment variable name, defaulting to the name itself', async () => {
    const api = io(view([row()]));
    render(<SecretsPanel slug="demo" io={api} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.set).toHaveBeenCalledWith('demo', 'C7_DB_PASSWORD', { source: 'env', ref: 'C7_DB_PASSWORD' }));
  });

  it('saves "decide later" without any text', async () => {
    const api = io(view([row()]));
    render(<SecretsPanel slug="demo" io={api} />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'C7_DB_PASSWORD: where it lives' }), 'later');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.set).toHaveBeenCalledWith('demo', 'C7_DB_PASSWORD', { source: 'later' }));
  });

  it('points every name at one file', async () => {
    const api = io(view([row()]));
    render(<SecretsPanel slug="demo" io={api} />);
    await userEvent.type(await screen.findByLabelText('Do you keep them all in one file?'), 'C:\\keep\\camunda.env');
    await userEvent.click(screen.getByRole('button', { name: 'Use this file' }));
    await waitFor(() => expect(api.useFile).toHaveBeenCalledWith('demo', 'C:\\keep\\camunda.env'));
  });

  it('shows what Studio could see, in words, and the refusal of the server', async () => {
    const api = io(view([row({ presence: 'set', reference: { source: 'env', ref: 'MY_PASS' } }), row({ name: 'C7_DB_USER', presence: 'missing', reference: { source: 'env', ref: 'NOPE' } })]), {
      set: vi.fn().mockRejectedValue(new Error('That is not an environment variable NAME (capital letters, digits and underscores). Studio never stores a value.')),
    });
    render(<SecretsPanel slug="demo" io={api} />);
    // Every name already has a place, so the card starts folded; the person opens it to change one.
    await userEvent.click(await screen.findByRole('button', { name: 'Change where they live' }));
    expect(await screen.findByText('Found')).toBeInTheDocument();
    expect(screen.getByText('Not found where you said')).toBeInTheDocument();
    await userEvent.clear(screen.getAllByPlaceholderText(/Variable NAME/)[0]);
    await userEvent.type(screen.getAllByPlaceholderText(/Variable NAME/)[0], 'wrong value');
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio never stores a value');
  });
});
