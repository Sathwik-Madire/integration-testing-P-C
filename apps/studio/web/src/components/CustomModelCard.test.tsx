// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ customModel: vi.fn(), saveCustomModel: vi.fn(), saveCustomModelKey: vi.fn(), removeCustomModelKey: vi.fn(), checkCustomModel: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { CustomModelCard } from './CustomModelCard';

const ENTRY = { baseUrl: 'https://gw.example/v1', modelId: 'alpha', keyEnvName: 'MY_MODEL_API_KEY' };
const EMPTY = { customModel: null, keySource: null, keyNeeded: false };
const SAVED = { customModel: ENTRY, keySource: null, keyNeeded: true };
const TYPED_VALUE = 'typed-in-the-box-123';

beforeEach(() => {
  vi.resetAllMocks();
  api.customModel.mockResolvedValue(EMPTY);
});

describe('Custom model card', () => {
  it('has an (i) help button for every field, and each opens a plain explanation', async () => {
    const user = userEvent.setup();
    render(<CustomModelCard />);
    for (const label of ['Server address', 'Model name', 'Name of the key setting']) {
      await user.click(await screen.findByRole('button', { name: `About ${label}` }));
    }
    expect(screen.getByText(/ends in \/v1/)).toBeTruthy();
    expect(screen.getByText(/exactly as it lists it/)).toBeTruthy();
    expect(screen.getByText(/Never type the key here/)).toBeTruthy();
  });

  it('saves the three details, names only (no key)', async () => {
    const user = userEvent.setup();
    api.saveCustomModel.mockResolvedValue(SAVED);
    render(<CustomModelCard />);
    await user.type(await screen.findByLabelText('Server address'), 'https://gw.example/v1');
    await user.type(screen.getByLabelText('Model name'), 'alpha');
    await user.type(screen.getByLabelText('Name of the key setting'), 'MY_MODEL_API_KEY');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(api.saveCustomModel).toHaveBeenCalledWith(ENTRY));
    expect(await screen.findByText(/Details saved/)).toBeTruthy();
  });

  it('keeps the key box masked and disabled until the details are saved, then sends the key once and clears the box', async () => {
    const user = userEvent.setup();
    api.customModel.mockResolvedValue(SAVED);
    api.saveCustomModelKey.mockResolvedValue({ ...SAVED, keySource: 'studio' });
    render(<CustomModelCard />);
    const box = (await screen.findByLabelText('The key')) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.type).toBe('password');
    await user.type(box, TYPED_VALUE);
    await user.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(api.saveCustomModelKey).toHaveBeenCalledWith(TYPED_VALUE));
    expect(box.value).toBe('');
    expect(document.body.textContent).not.toContain(TYPED_VALUE);
    expect(await screen.findByRole('button', { name: 'Remove key' })).toBeTruthy();
  });

  it('checks the connection, shows the plain result and offers the models the server lists', async () => {
    const user = userEvent.setup();
    api.customModel.mockResolvedValue(SAVED);
    api.checkCustomModel.mockResolvedValue({ ok: true, reachable: true, models: ['alpha', 'beta'], modelListed: true, tools: 'yes', message: 'Connected. The server accepted a request that uses tools, so this model can do the build work.' });
    render(<CustomModelCard />);
    await screen.findByDisplayValue('alpha');
    await user.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect(await screen.findByText(/can do the build work/)).toBeTruthy();
    expect(api.checkCustomModel).toHaveBeenCalledWith(ENTRY);
    const list = screen.getByLabelText('Models your server lists') as HTMLSelectElement;
    await user.selectOptions(list, 'beta');
    expect((screen.getByLabelText('Model name') as HTMLInputElement).value).toBe('beta');
  });

  it('tells the person plainly when the model cannot use tools', async () => {
    const user = userEvent.setup();
    api.customModel.mockResolvedValue(SAVED);
    api.checkCustomModel.mockResolvedValue({ ok: false, reachable: true, models: ['alpha'], modelListed: true, tools: 'no', message: 'Connected, but this model cannot use tools, and the build needs a model that can.' });
    render(<CustomModelCard />);
    await screen.findByDisplayValue('alpha');
    await user.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot use tools/);
  });

  it('shows a server refusal as words, and is locked while the agent works', async () => {
    const user = userEvent.setup();
    api.customModel.mockResolvedValue(SAVED);
    api.checkCustomModel.mockRejectedValue(new Error('Write the address of your model server.'));
    const { rerender } = render(<CustomModelCard />);
    await screen.findByDisplayValue('alpha');
    await user.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Write the address/);
    rerender(<CustomModelCard disabled />);
    expect((screen.getByLabelText('Server address') as HTMLInputElement).disabled).toBe(true);
  });
});
