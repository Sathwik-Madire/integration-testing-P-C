// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), modelProviders: vi.fn(), saveModelProviders: vi.fn(), providerKeys: vi.fn(), models: vi.fn(), saveProviderKey: vi.fn(), removeProviderKey: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { resetStore } from '../state/store';
import { KEY_CAVEAT, ModelProviders, NOTHING_TO_SAVE, RESTART_NOTE } from './ModelProviders';

// A made-up value, never a real key.
const KEY = 'sk-test-NOT-A-REAL-KEY-0000';
const NAMES: [string, string, string, boolean, boolean, string | null][] = [
  ['openai', 'OpenAI', 'OPENAI_API_KEY', false, false, null], ['groq', 'Groq', 'GROQ_API_KEY', false, true, 'https://api.groq.com/openai/v1'],
  ['ollama', 'Ollama', 'OLLAMA_API_KEY', true, true, 'http://localhost:11434/v1'], ['anthropic', 'Anthropic', 'ANTHROPIC_API_KEY', false, false, null],
];
const providers = NAMES.map(([id, label, secretName, local, openaiCompatible, baseUrl]) => ({ id, label, secretName, local, openaiCompatible, baseUrl }));
const CAMUNDA = { id: 'camunda', label: 'Camunda', capabilities: ['hub', 'connectors', 'c8run', 'versions'], runtimes: [], versions: [], defaultVersion: null, ownPage: false, agentic: { minVersion: '8.8', providers } };
const OPENAI = { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
const GROQ = { provider: 'groq', model: 'llama-3', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' };

beforeEach(() => {
  resetStore();
  vi.resetAllMocks();
  api.config.mockResolvedValue({ engines: [CAMUNDA], agents: [], selectedAgent: null });
  api.modelProviders.mockResolvedValue({ providers: [OPENAI, GROQ] });
  api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'found', GROQ_API_KEY: 'missing' });
  api.saveModelProviders.mockImplementation(async (list: unknown[]) => ({ providers: list }));
  api.models.mockResolvedValue({ models: [{ id: 'm-1', inputPerMillion: 1, outputPerMillion: 2, priceSource: 'provider', inputTokenLimit: 1048576, outputTokenLimit: 65536 }, { id: 'm-2', inputPerMillion: 3, outputPerMillion: 4, priceSource: 'provider' }], sortedBy: 'Listed from the lowest to the highest cost.', priceDate: null });
});

// Typing a key lists the models by itself after a short pause; no button is pressed.
const LISTED = /models? available/;
const waitListed = (row: HTMLElement) => within(row).findByText(LISTED, {}, { timeout: 5000 });

const open = async () => {
  render(<ModelProviders />);
  await screen.findByRole('heading', { name: 'Main provider' });
};

describe('ModelProviders (Settings)', () => {
  it('lists the saved providers in order with the main one first', async () => {
    await open();
    expect(screen.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual(['Main provider', 'Backup 1']);
    expect(screen.getAllByLabelText('Secret name').map((i) => (i as HTMLInputElement).value)).toEqual(['OPENAI_API_KEY', 'GROQ_API_KEY']);
    expect(screen.getAllByLabelText('Model').map((i) => (i as HTMLInputElement).value)).toEqual(['gpt-x', 'llama-3']);
  });

  it('shows found or not found for each name with the caveat sentence, and asks about names only', async () => {
    await open();
    expect(await screen.findByText('Key found on this computer')).toBeInTheDocument();
    expect(screen.getByText('Key not found on this computer')).toBeInTheDocument();
    expect(screen.getByText(KEY_CAVEAT)).toBeInTheDocument();
    expect(KEY_CAVEAT).toBe('Studio sees it; the workflow engine may not: set it in the window that starts your workflow.');
    expect(api.providerKeys).toHaveBeenCalledWith(['OPENAI_API_KEY', 'GROQ_API_KEY']);
  });

  it('says to restart when a name is set on this computer after Studio started, and Check again reads again', async () => {
    api.providerKeys.mockResolvedValueOnce({ OPENAI_API_KEY: 'restart', GROQ_API_KEY: 'missing' }).mockResolvedValue({ OPENAI_API_KEY: 'found', GROQ_API_KEY: 'missing' });
    await open();
    expect(await screen.findByText('Key set, restart needed')).toBeInTheDocument();
    expect(screen.getByText(RESTART_NOTE)).toBeInTheDocument();
    expect(RESTART_NOTE).toMatch(/started before it was set.*restart Studio.*starts your workflow/);
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Key found on this computer')).toBeInTheDocument();
    expect(api.providerKeys).toHaveBeenCalledTimes(2);
  });

  it('has a How to set it disclosure with copy-ready lines and a placeholder, never a key', async () => {
    await open();
    const first = screen.getAllByRole('listitem')[0];
    await userEvent.click(first.querySelector('summary') as HTMLElement);
    expect(within(first).getAllByText('setx OPENAI_API_KEY "your key here"').length).toBeGreaterThan(0);
    expect(within(first).getAllByText('export SECRET_OPENAI_API_KEY="your key here"').length).toBeGreaterThan(0);
    expect(within(first).getByText(/If you set it yourself instead, Studio never runs these lines/)).toBeInTheDocument();
  });

  it('without Camunda 8 Run, gives one line and no word of Camunda or its connector secret', async () => {
    api.config.mockResolvedValue({ engines: [{ ...CAMUNDA, id: 'temporal', label: 'Temporal', capabilities: [] }], agents: [], selectedAgent: null });
    await open();
    const first = screen.getAllByRole('listitem')[0];
    await userEvent.click(first.querySelector('summary') as HTMLElement);
    expect(await within(first).findByText(/This line is for anything that reads the key by its own name/)).toBeInTheDocument();
    expect(within(first).getAllByText('setx OPENAI_API_KEY "your key here"').length).toBeGreaterThan(0);
    expect(within(first).queryByText(/SECRET_/)).not.toBeInTheDocument();
    expect(within(first).queryByText(/camunda/i)).not.toBeInTheDocument();
  });

  it('opens How to set it from the helper under the key field, which only a provider with no key set shows', async () => {
    await open();
    expect(within(screen.getAllByRole('listitem')[0]).queryByRole('button', { name: 'How to set it' })).not.toBeInTheDocument();
    const first = screen.getAllByRole('listitem')[1];
    const details = first.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    await userEvent.click(within(first).getByRole('button', { name: 'How to set it' }));
    expect(details.open).toBe(true);
  });

  it('says why Save is off: nothing changed, then enabled and gone when only the order changed', async () => {
    await open();
    expect(screen.getByRole('button', { name: 'Save providers' })).toBeDisabled();
    expect(screen.getByText(NOTHING_TO_SAVE)).toBeInTheDocument();
    expect(NOTHING_TO_SAVE).toBe('Nothing to save yet. Studio saves the provider, model and secret name, never the key.');
    await userEvent.click(screen.getByRole('button', { name: 'Move Backup 1 up' }));
    expect(screen.getByRole('button', { name: 'Save providers' })).toBeEnabled();
    expect(screen.queryByText(NOTHING_TO_SAVE)).not.toBeInTheDocument();
  });

  it('typing a key never changes the saved list, and says so', async () => {
    await open();
    await userEvent.type(screen.getByLabelText('Groq key'), KEY);
    expect(screen.getByRole('button', { name: 'Save providers' })).toBeDisabled();
    expect(screen.getByText(NOTHING_TO_SAVE)).toBeInTheDocument();
  });

  it('says to choose a model for the main provider first when its model is empty', async () => {
    await open();
    await userEvent.clear(screen.getAllByLabelText('Model')[0]);
    expect(screen.getByRole('button', { name: 'Save providers' })).toBeDisabled();
    expect(screen.getByText('Choose a model for the main provider first.')).toBeInTheDocument();
  });

  it('names the backup whose model is missing', async () => {
    await open();
    await userEvent.clear(screen.getAllByLabelText('Model')[1]);
    expect(screen.getByText('Choose a model for Backup 1 first.')).toBeInTheDocument();
  });

  it('says why a repeated secret name stops Save', async () => {
    await open();
    const names = screen.getAllByLabelText('Secret name');
    await userEvent.clear(names[1]);
    await userEvent.type(names[1], 'OPENAI_API_KEY');
    expect(screen.getByText(/^Main provider: Another provider already uses this name/)).toBeInTheDocument();
  });

  it.each([
    ['the model', async () => { const m = screen.getAllByLabelText('Model')[0]; await userEvent.type(m, '2'); }, { ...OPENAI, model: 'gpt-x2' }, GROQ],
    ['the secret name', async () => { await userEvent.type(screen.getAllByLabelText('Secret name')[0], '_2'); }, { ...OPENAI, secretName: 'OPENAI_API_KEY_2' }, GROQ],
    ['the address', async () => { await userEvent.type(screen.getByLabelText('API address'), 'x'); }, OPENAI, { ...GROQ, baseUrl: 'https://api.groq.com/openai/v1x' }],
  ])('saves when only %s changed', async (_what, change, first, second) => {
    await open();
    await change();
    await userEvent.click(screen.getByRole('button', { name: 'Save providers' }));
    expect(api.saveModelProviders).toHaveBeenCalledWith([first, second]);
  });

  it('reorders, and saving sends names in the new order', async () => {
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Move Backup 1 up' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save providers' }));
    expect(api.saveModelProviders).toHaveBeenCalledWith([GROQ, OPENAI]);
    expect(await screen.findByText('Model providers saved.')).toBeInTheDocument();
  });

  it('adds a backup with its own default secret name, up to four in all', async () => {
    await open();
    const add = () => screen.getByRole('button', { name: /Add a backup provider/ });
    await userEvent.click(add());
    await userEvent.click(add());
    expect(screen.getAllByRole('heading', { level: 4 })).toHaveLength(4);
    expect(add()).toBeDisabled();
    const names = screen.getAllByLabelText('Secret name').map((i) => (i as HTMLInputElement).value);
    expect(new Set(names).size).toBe(4);
  });

  it('removes a row', async () => {
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Remove Backup 1' }));
    expect(screen.queryByRole('heading', { name: 'Backup 1' })).not.toBeInTheDocument();
  });

  it('will not save a row with a repeated secret name, and says why', async () => {
    await open();
    const names = screen.getAllByLabelText('Secret name');
    await userEvent.clear(names[1]);
    await userEvent.type(names[1], 'OPENAI_API_KEY');
    expect(screen.getAllByRole('note').some((n) => /Another provider already uses this name/.test(n.textContent ?? ''))).toBe(true);
    expect(screen.getByRole('button', { name: 'Save providers' })).toBeDisabled();
  });

  it('shows an API address for an OpenAI-compatible provider only', async () => {
    await open();
    expect(screen.getAllByLabelText('API address')).toHaveLength(1);
  });

  it('has no List models button: a provider with a key set is listed by the name of its variable, and the key field is not shown for it', async () => {
    await open();
    const first = screen.getAllByRole('listitem')[0];
    expect(screen.queryByRole('button', { name: 'List models' })).not.toBeInTheDocument();
    expect(within(first).queryByLabelText('OpenAI key')).not.toBeInTheDocument();
  });

  it('lists the models of a key already set by itself, as a searchable box, and never asks for the key', async () => {
    await open();
    const first = screen.getAllByRole('listitem')[0];
    await waitListed(first);
    expect(api.models).toHaveBeenCalledWith('openai', '', undefined, 'OPENAI_API_KEY');
    const box = within(first).getByRole('combobox', { name: 'Model' });
    await userEvent.click(box);
    const list = within(first).getByRole('listbox', { name: 'Models' });
    expect(within(list).getAllByRole('option').map((o) => o.querySelector('span')?.textContent)).toEqual(['m-1', 'm-2']);
    expect(within(list).getByText('Input tokens: 1,048,576')).toBeInTheDocument();
    expect(within(list).getByText('Output tokens: 65,536')).toBeInTheDocument();
    expect(within(list).getByText('Input tokens: not reported by the provider')).toBeInTheDocument();
    expect(first.textContent).not.toMatch(/[$][0-9]/);
    await userEvent.click(within(list).getByRole('option', { name: /m-2/ }));
    expect(box).toHaveValue('m-2');
    await userEvent.click(screen.getByRole('button', { name: 'Save providers' }));
    expect(api.saveModelProviders.mock.calls[0][0][0].model).toBe('m-2');
    expect(JSON.stringify(api.saveModelProviders.mock.calls)).not.toContain(KEY);
  });

  it('with no key set, lists the models by itself from the typed key, clears nothing it did not use and never saves the key', async () => {
    await open();
    const second = screen.getAllByRole('listitem')[1];
    await userEvent.type(within(second).getByLabelText('Groq key'), KEY);
    await waitListed(second);
    expect(api.models).toHaveBeenCalledTimes(2);
    expect(api.models).toHaveBeenCalledWith('groq', KEY, undefined, undefined);
    await userEvent.click(within(second).getByRole('combobox', { name: 'Model' }));
    await userEvent.click(within(second).getByRole('option', { name: /m-1/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save providers' }));
    expect(JSON.stringify(api.saveModelProviders.mock.calls)).not.toContain(KEY);
    expect(api.saveModelProviders.mock.calls[0][0][1].model).toBe('m-1');
  });

  it('narrows the list as the model is typed, in any case', async () => {
    await open();
    const first = screen.getAllByRole('listitem')[0];
    await waitListed(first);
    const box = within(first).getByRole('combobox', { name: 'Model' });
    await userEvent.clear(box);
    await userEvent.type(box, 'M-2');
    expect(within(within(first).getByRole('listbox', { name: 'Models' })).getAllByRole('option')).toHaveLength(1);
  });

  it('says why the list could not be made, and still takes a typed model', async () => {
    api.models.mockRejectedValue(new Error('OpenAI did not accept that key. Check it and try again.'));
    await open();
    const first = screen.getAllByRole('listitem')[0];
    expect(await within(first).findByRole('alert')).toHaveTextContent('OpenAI did not accept that key.');
    await userEvent.type(within(first).getByRole('combobox', { name: 'Model' }), '2');
    expect(within(first).getByRole('combobox', { name: 'Model' })).toHaveValue('gpt-x2');
  });

  it('says to restart Studio for a key set after it started, and lists nothing', async () => {
    api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'restart', GROQ_API_KEY: 'missing' });
    await open();
    const first = screen.getAllByRole('listitem')[0];
    expect(await within(first).findByText('Restart Studio to list the models. You can still type one.')).toBeInTheDocument();
    expect(api.models).not.toHaveBeenCalledWith('openai', expect.anything(), expect.anything(), expect.anything());
    expect(within(first).queryByLabelText('OpenAI key')).not.toBeInTheDocument();
  });

  it('does not send the workflow API address when listing models of a provider reached at its own address', async () => {
    await open();
    const second = screen.getAllByRole('listitem')[1];
    await userEvent.type(within(second).getByLabelText('Groq key'), KEY);
    await waitListed(second);
    expect(api.models).toHaveBeenCalledWith('groq', KEY, undefined, undefined);
  });

  it('sends the address only for a provider on this computer, and lists it on its own', async () => {
    api.modelProviders.mockResolvedValue({ providers: [{ provider: 'ollama', model: '', secretName: 'OLLAMA_API_KEY', baseUrl: 'http://localhost:11434/v1' }] });
    await open();
    await waitListed(screen.getByRole('listitem'));
    expect(api.models).toHaveBeenCalledWith('ollama', '', 'http://localhost:11434/v1', undefined);
  });

  it('says a provider on this computer needs no key', async () => {
    api.modelProviders.mockResolvedValue({ providers: [{ provider: 'ollama', model: 'llama3', secretName: 'OLLAMA_API_KEY', baseUrl: 'http://localhost:11434/v1' }] });
    await open();
    expect(screen.getByText(/runs on this computer and needs no key/)).toBeInTheDocument();
    expect(screen.queryByText(/Key (not )?found/)).not.toBeInTheDocument();
  });

  it('starts empty with a plain invitation when none are saved', async () => {
    api.modelProviders.mockResolvedValue({ providers: [] });
    render(<ModelProviders />);
    expect(await screen.findByText(/No default providers yet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add the main provider' }));
    expect(screen.getByRole('heading', { name: 'Main provider' })).toBeInTheDocument();
  });

  it('shows the server refusal in words', async () => {
    api.saveModelProviders.mockRejectedValue(new Error('That looks like a key, not a name.'));
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Move Backup 1 up' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save providers' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That looks like a key, not a name.');
  });

  describe('unsaved edits are kept with the app', () => {
    it('finds the edited rows again after leaving Settings and coming back, with Save enabled', async () => {
      const first = render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      await userEvent.type(screen.getAllByLabelText('Model')[0], '2');
      first.unmount();
      render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      expect((screen.getAllByLabelText('Model')[0] as HTMLInputElement).value).toBe('gpt-x2');
      expect(screen.getByRole('button', { name: 'Save providers' })).toBeEnabled();
    });

    it('Undo drops the kept edits, so the next visit shows the saved list', async () => {
      const first = render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      await userEvent.type(screen.getAllByLabelText('Model')[0], '2');
      await userEvent.click(screen.getByRole('button', { name: 'Undo provider changes' }));
      first.unmount();
      render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      expect((screen.getAllByLabelText('Model')[0] as HTMLInputElement).value).toBe('gpt-x');
    });

    it('Save drops the kept edits', async () => {
      const first = render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      await userEvent.type(screen.getAllByLabelText('Model')[0], '2');
      await userEvent.click(screen.getByRole('button', { name: 'Save providers' }));
      await screen.findByText('Model providers saved.');
      first.unmount();
      api.modelProviders.mockResolvedValue({ providers: [{ ...OPENAI, model: 'gpt-x2' }, GROQ] });
      render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      expect(screen.getByRole('button', { name: 'Save providers' })).toBeDisabled();
    });

    it('never keeps a typed key: it is cleared when leaving and is in no stored copy', async () => {
      const first = render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      await userEvent.type(screen.getAllByLabelText('Model')[0], '2');
      await userEvent.type(screen.getByLabelText('Groq key'), KEY);
      first.unmount();
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(KEY);
      render(<ModelProviders />);
      await screen.findByRole('heading', { name: 'Main provider' });
      expect((screen.getByLabelText('Groq key') as HTMLInputElement).value).toBe('');
      expect(document.body.innerHTML).not.toContain(KEY);
    });
  });
});

describe('Save key on this computer in a provider row', () => {
  const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36';
  const asWindows = () => vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(WINDOWS);
  afterEach(() => vi.restoreAllMocks());

  it('saves the typed key, empties the field and turns the badge to restart needed', async () => {
    asWindows();
    api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'missing', GROQ_API_KEY: 'missing' });
    api.saveProviderKey.mockResolvedValue({ name: 'OPENAI_API_KEY', state: 'restart' });
    await open();
    const rows = screen.getAllByRole('listitem');
    const main = rows[0];
    expect(within(main).getByRole('button', { name: 'Save key on this computer' })).toBeDisabled();
    expect(within(main).getByText(/Saves this key in the secret store on this computer as OPENAI_API_KEY and SECRET_OPENAI_API_KEY/)).toBeInTheDocument();
    await userEvent.type(within(main).getByLabelText('OpenAI key'), KEY);
    await userEvent.click(within(main).getByRole('button', { name: 'Save key on this computer' }));
    await userEvent.click(within(main).getByRole('button', { name: 'Yes, save it' }));
    expect(api.saveProviderKey).toHaveBeenCalledWith('OPENAI_API_KEY', KEY);
    expect(await within(main).findByText('Key set, restart needed')).toBeInTheDocument();
    // A key that is set is never asked for again: the field is gone and only Revoke is left.
    expect(within(main).queryByLabelText('OpenAI key')).not.toBeInTheDocument();
    expect(within(main).getByText(RESTART_NOTE)).toBeInTheDocument();
    expect(within(main).getByRole('button', { name: 'Revoke key' })).toBeInTheDocument();
    expect(within(main).queryByRole('button', { name: 'Save key on this computer' })).not.toBeInTheDocument();
    expect(within(rows[1]).queryByText('Key set, restart needed')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(KEY);
  });

  it('revokes a saved key after the question, the badge goes back to not found and the key field comes back', async () => {
    asWindows();
    api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'restart', GROQ_API_KEY: 'missing' });
    api.removeProviderKey.mockResolvedValue({ name: 'OPENAI_API_KEY', state: 'missing' });
    await open();
    const main = screen.getAllByRole('listitem')[0];
    expect(within(main).queryByLabelText('OpenAI key')).not.toBeInTheDocument();
    await userEvent.click(await within(main).findByRole('button', { name: 'Revoke key' }));
    await userEvent.click(within(main).getByRole('button', { name: 'Yes, revoke it' }));
    expect(api.removeProviderKey).toHaveBeenCalledWith('OPENAI_API_KEY');
    expect(await within(main).findByText('Key not found on this computer')).toBeInTheDocument();
    expect(within(main).getByLabelText('OpenAI key')).toBeInTheDocument();
  });

  it('shows a plain failure and keeps the field for another try', async () => {
    asWindows();
    api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'missing', GROQ_API_KEY: 'missing' });
    api.saveProviderKey.mockRejectedValue(new Error('The secret store is locked. Try again.'));
    await open();
    const main = screen.getAllByRole('listitem')[0];
    await userEvent.type(within(main).getByLabelText('OpenAI key'), KEY);
    await userEvent.click(within(main).getByRole('button', { name: 'Save key on this computer' }));
    await userEvent.click(within(main).getByRole('button', { name: 'Yes, save it' }));
    expect(await within(main).findByRole('alert')).toHaveTextContent('The secret store is locked');
    expect((within(main).getByLabelText('OpenAI key') as HTMLInputElement).value).toBe(KEY);
  });
});
