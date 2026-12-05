// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgenticOptionInfo, ModelList } from '../../../shared/types';
import { BuildOptionsDialog } from './BuildOptionsDialog';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
});

// A made-up value, never a real key.
const KEY = 'sk-test-NOT-A-REAL-KEY-0000';
const versions = ['8.6', '8.7', '8.8', '8.9', '8.10'].map((id) => ({ id, label: id }));
const NAMES: [string, string, string, boolean][] = [
  ['openai', 'OpenAI', 'OPENAI_API_KEY', false], ['gemini', 'Gemini', 'GEMINI_API_KEY', false], ['groq', 'Groq', 'GROQ_API_KEY', false],
  ['openrouter', 'OpenRouter', 'OPENROUTER_API_KEY', false], ['ollama', 'Ollama', 'OLLAMA_API_KEY', true],
  ['opencode-zen', 'OpenCode Zen', 'OPENCODE_ZEN_API_KEY', false], ['anthropic', 'Anthropic', 'ANTHROPIC_API_KEY', false],
];
const agentic: AgenticOptionInfo = { minVersion: '8.8', providers: NAMES.map(([id, label, secretName, local]) => ({ id, label, secretName, local })) };
const LIST: ModelList = {
  models: [
    { id: 'cheap-model', inputPerMillion: 0.1, outputPerMillion: 0.4, priceSource: 'provider', inputTokenLimit: 1048576, outputTokenLimit: 65536 },
    { id: 'table-model', inputPerMillion: 2, outputPerMillion: 12, priceSource: 'table', priceVerified: false, inputTokenLimit: 200000 },
    { id: 'mystery-model', inputPerMillion: null, outputPerMillion: null, priceSource: null },
  ],
  sortedBy: 'Listed from the lowest to the highest cost.',
  priceDate: '2026-10-25',
};

type Props = React.ComponentProps<typeof BuildOptionsDialog>;
function setup(props: Partial<Props> = {}) {
  const handlers = { onStart: vi.fn(), onCancel: vi.fn(), fetchModels: vi.fn().mockResolvedValue(LIST), loadKeys: vi.fn().mockResolvedValue({}) };
  const base: Props = { open: true, engineName: 'Camunda', versions, defaultVersion: '8.9', agentic, ...handlers, ...props } as Props;
  render(<BuildOptionsDialog {...base} />);
  return handlers;
}
const start = () => screen.getByRole('button', { name: 'Start' });
const yes = () => screen.getByRole('radio', { name: 'Yes' });
// Typing a key lists the models by itself after a short pause: no button is pressed.
const LISTED = /models? available/;
const waitListed = () => screen.findByText(LISTED, {}, { timeout: 5000 });
const typeKey = (label: string, key = KEY) => userEvent.type(screen.getByLabelText(label), key);
const modelOptions = () => within(screen.getByRole('listbox', { name: 'Models' })).getAllByRole('option');
const modelBox = () => screen.getByRole('combobox', { name: 'Which model?' });
const pickModel = async (name: RegExp) => {
  await userEvent.click(modelBox());
  await userEvent.click(await screen.findByRole('option', { name }));
};

describe('BuildOptionsDialog keeps the answers when the parent draws again', () => {
  it('keeps the provider questions open after Yes when the same options arrive as a new object', async () => {
    const handlers = { onStart: vi.fn(), onCancel: vi.fn(), fetchModels: vi.fn().mockResolvedValue(LIST), loadKeys: vi.fn().mockResolvedValue({}) };
    const draw = (options: AgenticOptionInfo) => <BuildOptionsDialog open engineName="Camunda" versions={versions} defaultVersion="8.9" agentic={options} {...handlers} />;
    const { rerender } = render(draw(agentic));
    await userEvent.click(yes());
    expect(screen.getByText('Which AI provider?')).toBeInTheDocument();
    // The header's token counter or a refreshed configuration makes the parent draw again with an equal copy of the options.
    rerender(draw({ ...agentic, providers: agentic.providers.map((p) => ({ ...p })) }));
    expect(screen.getByText('Which AI provider?')).toBeInTheDocument();
    expect(yes()).toBeChecked();
  });

  it('still starts afresh when the dialog is closed and opened again', async () => {
    const handlers = { onStart: vi.fn(), onCancel: vi.fn(), fetchModels: vi.fn().mockResolvedValue(LIST), loadKeys: vi.fn().mockResolvedValue({}) };
    const draw = (open: boolean) => <BuildOptionsDialog open={open} engineName="Camunda" versions={versions} defaultVersion="8.9" agentic={agentic} {...handlers} />;
    const { rerender } = render(draw(true));
    await userEvent.click(yes());
    rerender(draw(false));
    rerender(draw(true));
    expect(yes()).not.toBeChecked();
    expect(screen.queryByText('Which AI provider?')).not.toBeInTheDocument();
  });
});

describe('BuildOptionsDialog questions', () => {
  it('asks the version (default chosen) and the agent question, and cannot start until the agent question is answered', async () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Set up this Camunda build' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '8.9' })).toBeChecked();
    expect(screen.getByText('Should the workflow use an AI agent?')).toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  it('starts with the version and agentic No', async () => {
    const { onStart } = setup();
    await userEvent.click(screen.getByRole('radio', { name: '8.10' }));
    await userEvent.click(screen.getByRole('radio', { name: 'No' }));
    await userEvent.click(start());
    expect(onStart).toHaveBeenCalledWith({ engineVersion: '8.10', agentic: { enabled: false } });
  });

  it.each(['8.6', '8.7'])('hides the AI agent question for Camunda %s and starts the normal workflow', async (v) => {
    const { onStart } = setup();
    await userEvent.click(screen.getByRole('radio', { name: v }));
    expect(screen.queryByText('Should the workflow use an AI agent?')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Yes' })).not.toBeInTheDocument();
    await userEvent.click(start());
    expect(onStart).toHaveBeenCalledWith({ engineVersion: v, agentic: { enabled: false } });
  });

  it('moving to 8.7 after choosing Yes drops the Yes and hides the question; 8.8 shows it again', async () => {
    setup();
    await userEvent.click(yes());
    expect(screen.getByLabelText('Which AI provider?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: '8.7' }));
    expect(screen.queryByText('Should the workflow use an AI agent?')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Which AI provider?')).not.toBeInTheDocument();
    expect(start()).toBeEnabled();
    await userEvent.click(screen.getByRole('radio', { name: '8.8' }));
    expect(screen.getByText('Should the workflow use an AI agent?')).toBeInTheDocument();
    expect(yes()).not.toBeChecked();
  });
});

describe('BuildOptionsDialog agentic Yes', () => {
  it('lists the seven providers and the default secret name of each, and no key is shown for Ollama', async () => {
    setup();
    await userEvent.click(yes());
    const select = screen.getByLabelText('Which AI provider?') as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(['OpenAI', 'Gemini', 'Groq', 'OpenRouter', 'Ollama', 'OpenCode Zen', 'Anthropic']);
    for (const [id, label, secret] of NAMES) {
      await userEvent.selectOptions(select, id);
      expect((screen.getByLabelText('Secret name') as HTMLInputElement).value).toBe(secret);
      if (id === 'ollama') expect(screen.queryByLabelText(`${label} key`)).not.toBeInTheDocument();
      else expect(screen.getByLabelText(`${label} key`)).toHaveAttribute('type', 'password');
    }
  });

  it('shows the key field and the model box at the start, with no List models button, and says when the key is cleared', async () => {
    setup();
    await userEvent.click(yes());
    expect(await screen.findByLabelText('OpenAI key')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'List models' })).not.toBeInTheDocument();
    expect(modelBox()).toBeInTheDocument();
    expect(screen.getByText(/Used to list the models, then cleared when you save it/)).toBeInTheDocument();
  });

  it('lists the models on its own once a key is typed, with the sort line, full-word token limits and no price anywhere', async () => {
    const { fetchModels } = setup();
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    await waitListed();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(fetchModels).toHaveBeenCalledWith('openai', KEY, undefined, undefined);
    expect(screen.getByText('Listed from the lowest to the highest cost.', { exact: false })).toBeInTheDocument();
    await userEvent.click(modelBox());
    expect(modelOptions().map((o) => o.querySelector('span')?.textContent)).toEqual(['cheap-model', 'table-model', 'mystery-model']);
    expect(screen.getByText('Input tokens: 1,048,576')).toBeInTheDocument();
    expect(screen.getByText('Output tokens: 65,536')).toBeInTheDocument();
    expect(screen.getByText('Input tokens: 200,000')).toBeInTheDocument();
    expect(screen.getAllByText('Input tokens: not reported by the provider')).toHaveLength(1);
    expect(screen.getAllByText('Output tokens: not reported by the provider')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/[$][0-9]|unconfirmed|Price not listed|Free/);
  });

  it('does not look anything up for a key that is too short', async () => {
    const { fetchModels } = setup();
    await userEvent.click(yes());
    await typeKey('OpenAI key', 'short');
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it('narrows the list as the model is typed and takes any typed model, listed or not', async () => {
    const { onStart } = setup();
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    await waitListed();
    await userEvent.type(modelBox(), 'TABLE');
    expect(modelOptions()).toHaveLength(1);
    expect(modelOptions()[0]).toHaveTextContent('table-model');
    await userEvent.clear(modelBox());
    await userEvent.type(modelBox(), 'my-own-model');
    expect(screen.queryByRole('listbox', { name: 'Models' })).not.toBeInTheDocument();
    await userEvent.click(start());
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ agentic: expect.objectContaining({ model: 'my-own-model' }) }));
  });

  it('chooses with the arrow keys and Enter, and Escape closes the list without closing the dialog', async () => {
    const { onCancel } = setup();
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    await waitListed();
    await userEvent.click(modelBox());
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(modelBox()).toHaveValue('table-model');
    await userEvent.click(modelBox());
    expect(modelBox()).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{Escape}');
    expect(modelBox()).toHaveAttribute('aria-expanded', 'false');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps the typed key for another try and says why when the list failed', async () => {
    const fetchModels = vi.fn().mockRejectedValue(new Error('OpenAI did not accept that key. Check it and try again.'));
    setup({ fetchModels });
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    expect(await screen.findByRole('alert', {}, { timeout: 5000 })).toHaveTextContent('OpenAI did not accept that key. Check it and try again.');
    expect((screen.getByLabelText('OpenAI key') as HTMLInputElement).value).toBe(KEY);
  });

  it('Ollama lists models on its own, without a key and with no price', async () => {
    const fetchModels = vi.fn().mockResolvedValue({ models: [{ id: 'llama3', inputPerMillion: 0, outputPerMillion: 0, priceSource: 'local' }], sortedBy: 's', priceDate: null });
    setup({ fetchModels });
    await userEvent.click(yes());
    await userEvent.selectOptions(screen.getByLabelText('Which AI provider?'), 'ollama');
    expect(await screen.findByText(LISTED)).toBeInTheDocument();
    expect(fetchModels).toHaveBeenCalledWith('ollama', '', undefined, undefined);
    await userEvent.click(modelBox());
    expect(await screen.findByRole('option', { name: /llama3/ })).toBeInTheDocument();
    expect(screen.getByText(/needs no key/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Free/);
  });

  it('starts with provider, model and secret name only, after a model is chosen', async () => {
    const { onStart } = setup();
    await userEvent.click(yes());
    await userEvent.selectOptions(screen.getByLabelText('Which AI provider?'), 'groq');
    await typeKey('Groq key');
    await waitListed();
    expect(start()).toBeDisabled();
    await pickModel(/cheap-model/);
    await userEvent.click(start());
    expect(onStart).toHaveBeenCalledWith({ engineVersion: '8.9', agentic: { enabled: true, provider: 'groq', model: 'cheap-model', secretName: 'GROQ_API_KEY' } });
    expect(JSON.stringify(onStart.mock.calls)).not.toContain(KEY);
  });

  it('lets the secret name be edited and refuses a name that is not an environment variable name', async () => {
    const { onStart } = setup();
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    await waitListed();
    await pickModel(/cheap-model/);
    const secret = screen.getByLabelText('Secret name');
    await userEvent.clear(secret);
    await userEvent.type(secret, 'bad name');
    expect(secret).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Use letters, digits and underscores only, and do not start with a digit.')).toBeInTheDocument();
    expect(start()).toBeDisabled();
    await userEvent.clear(secret);
    await userEvent.type(secret, 'MY_LLM_KEY');
    expect(start()).toBeEnabled();
    await userEvent.click(start());
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ agentic: expect.objectContaining({ secretName: 'MY_LLM_KEY' }) }));
  });

  it('changing the provider drops the old list and the typed key', async () => {
    setup();
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    await waitListed();
    await userEvent.selectOptions(screen.getByLabelText('Which AI provider?'), 'anthropic');
    expect(screen.queryByText(LISTED)).not.toBeInTheDocument();
    expect((screen.getByLabelText('Anthropic key') as HTMLInputElement).value).toBe('');
  });

  describe('a key that is already set', () => {
    it('is never asked for again: no key field, the badge, and the models are listed by the name of its variable', async () => {
      const loadKeys = vi.fn().mockResolvedValue({ OPENAI_API_KEY: 'found' });
      const { fetchModels } = setup({ loadKeys });
      await userEvent.click(yes());
      expect(await screen.findByText('Key found on this computer')).toBeInTheDocument();
      expect(screen.queryByLabelText('OpenAI key')).not.toBeInTheDocument();
      await waitListed();
      expect(fetchModels).toHaveBeenCalledWith('openai', '', undefined, 'OPENAI_API_KEY');
    });

    it('says to restart Studio when the key was set after Studio started, still takes a typed model and lists nothing', async () => {
      const loadKeys = vi.fn().mockResolvedValue({ OPENAI_API_KEY: 'restart' });
      const { fetchModels } = setup({ loadKeys });
      await userEvent.click(yes());
      expect(await screen.findByText('Key set, restart needed')).toBeInTheDocument();
      expect(screen.queryByLabelText('OpenAI key')).not.toBeInTheDocument();
      expect(screen.getByText('Restart Studio to list the models. You can still type one.')).toBeInTheDocument();
      await userEvent.type(modelBox(), 'typed-model');
      expect(modelBox()).toHaveValue('typed-model');
      expect(fetchModels).not.toHaveBeenCalled();
    });

    it('says why the list failed when Studio cannot use the key', async () => {
      const loadKeys = vi.fn().mockResolvedValue({ OPENAI_API_KEY: 'found' });
      const fetchModels = vi.fn().mockRejectedValue(new Error('OpenAI did not accept that key. Check it and try again.'));
      setup({ loadKeys, fetchModels });
      await userEvent.click(yes());
      expect(await screen.findByRole('alert')).toHaveTextContent('OpenAI did not accept that key.');
    });
  });

  it('forgets everything when closed and opened again', async () => {
    const view = render(<BuildOptionsDialog open engineName="Camunda" versions={versions} defaultVersion="8.9" agentic={agentic} fetchModels={vi.fn()} onStart={vi.fn()} onCancel={vi.fn()} />);
    await userEvent.click(yes());
    await userEvent.type(screen.getAllByLabelText('OpenAI key')[0], KEY);
    view.rerender(<BuildOptionsDialog open={false} engineName="Camunda" versions={versions} defaultVersion="8.9" agentic={agentic} fetchModels={vi.fn()} onStart={vi.fn()} onCancel={vi.fn()} />);
    view.rerender(<BuildOptionsDialog open engineName="Camunda" versions={versions} defaultVersion="8.9" agentic={agentic} fetchModels={vi.fn()} onStart={vi.fn()} onCancel={vi.fn()} />);
    expect(yes()).not.toBeChecked();
    expect(document.body.innerHTML).not.toContain(KEY);
  });
});

describe('BuildOptionsDialog backup providers', () => {
  const pickPrimary = async () => {
    await userEvent.click(yes());
    await typeKey('OpenAI key');
    await waitListed();
    await pickModel(/cheap-model/);
  };
  const keys = vi.fn().mockResolvedValue({});

  it('offers backups only once the main provider has a model, and says what they are for', async () => {
    setup({ loadKeys: keys });
    await userEvent.click(yes());
    expect(screen.queryByRole('heading', { name: 'Backup providers (optional)' })).not.toBeInTheDocument();
    await typeKey('OpenAI key');
    await waitListed();
    await pickModel(/cheap-model/);
    expect(screen.getByRole('heading', { name: 'Backup providers (optional)' })).toBeInTheDocument();
    expect(screen.getByText(/switches to the next one when a provider runs out of quota/)).toBeInTheDocument();
  });

  it('starts with the main provider first and the backups in order, names only', async () => {
    const { onStart } = setup({ loadKeys: keys });
    await pickPrimary();
    await userEvent.click(screen.getByRole('button', { name: 'Add a backup provider' }));
    await userEvent.type(screen.getByLabelText('Model'), 'llama-3');
    await userEvent.click(start());
    const choice = onStart.mock.calls[0][0].agentic;
    expect(choice).toMatchObject({ enabled: true, provider: 'openai', model: 'cheap-model', secretName: 'OPENAI_API_KEY' });
    expect(choice.providers.map((p: { provider: string; secretName: string }) => [p.provider, p.secretName])).toEqual([['openai', 'OPENAI_API_KEY'], ['openai', 'OPENAI_API_KEY_2']]);
    expect(choice.providers[1].model).toBe('llama-3');
    expect(JSON.stringify(onStart.mock.calls)).not.toContain(KEY);
  });

  it('does not start while a backup has no model or repeats the main secret name', async () => {
    setup({ loadKeys: keys });
    await pickPrimary();
    await userEvent.click(screen.getByRole('button', { name: 'Add a backup provider' }));
    expect(start()).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Model'), 'm');
    expect(start()).toBeEnabled();
    const name = screen.getAllByLabelText('Secret name').at(-1)!;
    await userEvent.clear(name);
    await userEvent.type(name, 'OPENAI_API_KEY');
    expect(start()).toBeDisabled();
  });

  it('adds at most three backups', async () => {
    setup({ loadKeys: keys });
    await pickPrimary();
    for (let i = 0; i < 3; i++) await userEvent.click(screen.getByRole('button', { name: 'Add a backup provider' }));
    expect(screen.getByRole('button', { name: 'Add a backup provider' })).toBeDisabled();
  });

  it('starts the backups from the default list in Settings, without the main provider', async () => {
    const loadDefaults = vi.fn().mockResolvedValue({ providers: [{ provider: 'openai', model: 'a', secretName: 'OPENAI_API_KEY' }, { provider: 'groq', model: 'llama', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' }] });
    setup({ loadKeys: keys, loadDefaults });
    await pickPrimary();
    expect(await screen.findByRole('heading', { name: 'Backup 1' })).toBeInTheDocument();
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('llama');
  });

  it('a start without backups is the same choice as before', async () => {
    const { onStart } = setup({ loadKeys: keys });
    await pickPrimary();
    await userEvent.click(start());
    expect(onStart.mock.calls[0][0].agentic).toEqual({ enabled: true, provider: 'openai', model: 'cheap-model', secretName: 'OPENAI_API_KEY' });
  });
});

describe('BuildOptionsDialog: Save key on this computer', () => {
  const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36';
  afterEach(() => vi.restoreAllMocks());

  it('is offered under the main provider key and reads the state of its name', async () => {
    const loadKeys = vi.fn().mockResolvedValue({ OPENAI_API_KEY: 'missing' });
    setup({ loadKeys });
    await userEvent.click(yes());
    expect(loadKeys).toHaveBeenCalledWith(['OPENAI_API_KEY']);
    expect(screen.getByText(/as OPENAI_API_KEY and SECRET_OPENAI_API_KEY/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save key on this computer' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('OpenAI key'), KEY);
    expect(screen.getByRole('button', { name: 'Save key on this computer' })).toBeEnabled();
  });

  it('is not offered for a secret name Studio does not know', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(WINDOWS);
    setup({ loadKeys: vi.fn().mockResolvedValue({}) });
    await userEvent.click(yes());
    const name = screen.getByLabelText('Secret name');
    await userEvent.clear(name);
    await userEvent.type(name, 'MY_OWN_KEY');
    expect(screen.queryByRole('button', { name: 'Save key on this computer' })).not.toBeInTheDocument();
  });
});
