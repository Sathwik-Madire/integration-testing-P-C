// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ projects: vi.fn(), pegaCreate: vi.fn(), pegaRun: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error { secrets?: unknown; constructor(m?: string, _reports?: unknown, secrets?: unknown) { super(m); this.secrets = secrets; } } }));
// Made-up engines: the dropdown lists whatever the registry says starts from the Pega tab, and nothing else.
const TARGETS = vi.hoisted(() => [{ id: 'alpha', label: 'Alpha 8' }, { id: 'beta', label: 'Beta 7' }]);
vi.mock('../hooks/useConfig', () => ({ useConfig: () => ({ engines: TARGETS, pegaTargets: TARGETS }) }));

import { PegaPage } from './PegaPage';
import { ApiError } from '../api/client';

afterEach(() => vi.clearAllMocks());

async function fillIn() {
  api.projects.mockResolvedValue([]);
  render(<PegaPage />);
  await userEvent.type(screen.getByLabelText(/Project name/), 'Cable');
  await userEvent.upload(screen.getByLabelText(/Pega project export/), new File(['zip'], 'export.zip', { type: 'application/zip' }));
}

describe('the Target dropdown of a new Pega project', () => {
  it('lists the targets the registry offers, with none chosen, and keeps Create disabled until one is', async () => {
    await fillIn();
    const select = screen.getByLabelText(/Target/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(['Choose what to build on', 'Alpha 8', 'Beta 7']);
    expect(select.value).toBe('');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    await userEvent.selectOptions(select, 'beta');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled();
  });

  it('sends the chosen target with the files, then starts the graph', async () => {
    api.pegaCreate.mockResolvedValue({ slug: 'cable' });
    api.pegaRun.mockResolvedValue({ state: 'queued' });
    await fillIn();
    await userEvent.selectOptions(screen.getByLabelText(/Target/), 'alpha');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.pegaCreate).toHaveBeenCalled());
    expect(api.pegaCreate.mock.calls[0][0]).toBe('Cable');
    expect(api.pegaCreate.mock.calls[0][4]).toBe('alpha');
    await waitFor(() => expect(api.pegaRun).toHaveBeenCalledWith('cable'));
  });
});

describe('secrets found in the files of a new Pega project', () => {
  const found = [{ file: 'export.zip', changes: [{ kind: 'cloud access key', line: null, file: 'rules/auth.xml', masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' }] }];

  it('are shown first with what replaces them, and the project is created only when the person says so', async () => {
    api.pegaCreate.mockRejectedValueOnce(new (ApiError as unknown as new (m: string, r?: unknown, s?: unknown) => Error)('Secrets were found in your files.', undefined, found));
    api.pegaCreate.mockResolvedValueOnce({ slug: 'cable' });
    api.pegaRun.mockResolvedValue({ state: 'queued' });
    await fillIn();
    await userEvent.selectOptions(screen.getByLabelText(/Target/), 'alpha');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByText('Secrets found in your files')).toBeInTheDocument();
    expect(screen.getByText('export.zip')).toBeInTheDocument();
    expect(screen.getByText('AK********OP')).toBeInTheDocument();
    expect(screen.getByText('AKIAIOSFODNN7EXAMPLE')).toBeInTheDocument();
    expect(api.pegaCreate).toHaveBeenCalledTimes(1);
    expect(api.pegaCreate.mock.calls[0][5]).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Replace them and create the project' }));
    await waitFor(() => expect(api.pegaCreate).toHaveBeenCalledTimes(2));
    expect(api.pegaCreate.mock.calls[1][5]).toBe(true);
    await waitFor(() => expect(api.pegaRun).toHaveBeenCalledWith('cable'));
  });
});
