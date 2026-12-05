// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioConfigInfo } from '../../../shared/types';

const api = vi.hoisted(() => ({
  config: vi.fn(), limits: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn(), modelProviders: vi.fn(), providerKeys: vi.fn(), models: vi.fn(),
}));
vi.mock('../api/client', () => ({ api }));

import { storageKey } from '../state/store';
import { FAKE_CONFIG } from '../test-engines';
import { NewProject } from './NewProject';

// A made-up value that only exists to prove it is never kept: the key is typed once to list models and then cleared.
const FAKE_KEY = 'sk-test-NOT-A-REAL-KEY-0000000000';
const SAVED = [
  { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' },
  { provider: 'groq', model: 'llama', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' },
];
const LIST = { models: [{ id: 'gpt-a', inputPerMillion: null, outputPerMillion: null, priceSource: null, inputTokenLimit: 128000, outputTokenLimit: 16000 }, { id: 'gpt-b', inputPerMillion: null, outputPerMillion: null, priceSource: null }], sortedBy: 'name', priceDate: null };

const optionsOf = (select: HTMLElement) => within(select).getAllByRole('option').map((o) => o.textContent);
const create = () => screen.getByRole('button', { name: 'Create project' });
const asking = () => screen.queryByLabelText('Should the workflow be agentic?') as HTMLSelectElement | null;
const stored = () => JSON.stringify(Object.fromEntries(Object.keys(sessionStorage).map((k) => [k, sessionStorage.getItem(k)])));

async function fill() {
  await userEvent.upload(screen.getByLabelText('Choose requirements files'), new File(['x'], 'brd.pdf'));
  await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
  await screen.findByText('Looks fine');
}
async function open(config: StudioConfigInfo = FAKE_CONFIG) {
  api.config.mockResolvedValue(config);
  render(<NewProject />);
  await screen.findByLabelText('Camunda version');
}

beforeEach(() => {
  vi.clearAllMocks();
  api.config.mockResolvedValue(FAKE_CONFIG);
  api.limits.mockResolvedValue({ extensions: ['.pdf', '.md'], organizationExtensions: {}, maxFiles: 5, maxFileMb: 25 });
  api.suggestTitle.mockResolvedValue({ title: null });
  api.checkDocuments.mockImplementation(async (files: File[]) => ({ requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })), organization: [] }));
  api.modelProviders.mockResolvedValue({ providers: SAVED });
  api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'found', GROQ_API_KEY: 'missing' });
  api.models.mockResolvedValue(LIST);
  api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
});

describe('New project: no version preselected', () => {
  it('starts the version picker on a placeholder and keeps Create disabled until a version is picked', async () => {
    const none = { ...FAKE_CONFIG, engines: FAKE_CONFIG.engines.map((e) => (e.id === 'camunda' ? { ...e, defaultVersion: null } : e)) };
    await open(none);
    await fill();
    const version = screen.getByLabelText('Camunda version') as HTMLSelectElement;
    expect(version.value).toBe('');
    expect(optionsOf(version)[0]).toBe('Select engine / version');
    expect(create()).toBeDisabled();
    await userEvent.selectOptions(version, none.engines.find((e) => e.id === 'camunda')!.versions[0].id);
    await waitFor(() => expect(create()).toBeEnabled());
  });
});

describe('New project: Camunda build options', () => {
  it('asks for Camunda only, with no engine choice and no migration', async () => {
    render(<NewProject />);
    expect(await screen.findByRole('heading', { name: 'Camunda options' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Engine')).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Migration' })).not.toBeInTheDocument();
    expect(asking()!.value).toBe('no');
  });

  it('keeps Create off until files and a name are given, then turns it on', async () => {
    render(<NewProject />);
    await screen.findByLabelText('Camunda version');
    expect(create()).toBeDisabled();
    await fill();
    expect(create()).toBeEnabled();
  });

  it('shows Camunda its version (8.6 to 8.10, the registry default chosen) and the agentic question', async () => {
    await open();
    const version = screen.getByLabelText('Camunda version') as HTMLSelectElement;
    expect(optionsOf(version)).toEqual(['8.6', '8.7', '8.8', '8.9', '8.10']);
    expect(version.value).toBe('8.9');
    expect(optionsOf(asking()!)).toEqual(['No, a normal workflow', 'Yes, add an AI agent']);
    expect(asking()!.value).toBe('no');
  });

  it('sends the chosen Camunda version with an agentic no', async () => {
    await open();
    await userEvent.selectOptions(screen.getByLabelText('Camunda version'), '8.10');
    await fill();
    await userEvent.click(create());
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', expect.any(Array), [], { engine: 'camunda', engineVersion: '8.10', agentic: { enabled: false } }));
  });

  describe('a Yes', () => {
    it('is not asked for Camunda 8.6 and 8.7, a Yes already chosen goes back to No, and 8.8 asks again', async () => {
      await open();
      await userEvent.selectOptions(asking()!, 'yes');
      expect(asking()!.value).toBe('yes');
      for (const v of ['8.6', '8.7']) {
        await userEvent.selectOptions(screen.getByLabelText('Camunda version'), v);
        await waitFor(() => expect(asking()).toBeNull());
      }
      await userEvent.selectOptions(screen.getByLabelText('Camunda version'), '8.8');
      expect(asking()!.value).toBe('no');
      expect(within(asking()!).getByRole('option', { name: 'Yes, add an AI agent' })).toBeEnabled();
    });

    it('starts from the providers saved in Settings (main and backup), editable, and creates with them', async () => {
      await open();
      await fill();
      await userEvent.selectOptions(asking()!, 'yes');
      await waitFor(() => expect(screen.getAllByLabelText('Model').map((m) => (m as HTMLInputElement).value)).toEqual(['gpt-x', 'llama']));
      expect(await screen.findByRole('heading', { name: 'Main provider' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Backup 1' })).toBeInTheDocument();
      expect(await screen.findByText('Key found on this computer')).toBeInTheDocument();
      expect(await screen.findByText('Key not found on this computer')).toBeInTheDocument();
      expect(create()).toBeEnabled();
      await userEvent.clear(screen.getAllByLabelText('Model')[1]);
      await userEvent.type(screen.getAllByLabelText('Model')[1], 'llama-2');
      await userEvent.click(create());
      const main = { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
      await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', expect.any(Array), [], {
        engine: 'camunda', engineVersion: '8.9',
        agentic: { enabled: true, ...main, providers: [main, { provider: 'groq', model: 'llama-2', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' }] },
      }));
    });

    it('with no defaults saved asks for a model first, then lists the models by itself from the typed key and never keeps the key', async () => {
      api.modelProviders.mockResolvedValue({ providers: [] });
      api.providerKeys.mockResolvedValue({ OPENAI_API_KEY: 'missing' });
      await open();
      await fill();
      await userEvent.selectOptions(asking()!, 'yes');
      const reason = await screen.findByText('Choose a model for the main provider first.', { selector: '#new-project-agent-reason' });
      expect(create()).toBeDisabled();
      expect(create()).toHaveAttribute('aria-describedby', 'new-project-agent-reason');
      expect(reason).toBeInTheDocument();
      const key = screen.getByLabelText('OpenAI key') as HTMLInputElement;
      expect(screen.getByText(/Used to list the models, then cleared when you save it/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'List models' })).not.toBeInTheDocument();
      await userEvent.type(key, FAKE_KEY);
      expect(await screen.findByText(/models? available/, {}, { timeout: 5000 })).toBeInTheDocument();
      expect(api.models).toHaveBeenCalledWith('openai', FAKE_KEY, undefined, undefined);
      await userEvent.click(screen.getByRole('combobox', { name: 'Model' }));
      expect((await screen.findAllByText(/Input tokens/)).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Output tokens/).length).toBeGreaterThan(0);
      await userEvent.click(screen.getByRole('option', { name: /gpt-b/ }));
      expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('gpt-b');
      expect(create()).toBeEnabled();
      expect(stored()).not.toContain(FAKE_KEY);
      await userEvent.click(create());
      await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', expect.any(Array), [], { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, provider: 'openai', model: 'gpt-b', secretName: 'OPENAI_API_KEY' } }));
    });

    it('lists the providers of the registry, and up to three backups', async () => {
      api.modelProviders.mockResolvedValue({ providers: [] });
      await open();
      await userEvent.selectOptions(asking()!, 'yes');
      await screen.findByRole('heading', { name: 'Main provider' });
      expect(optionsOf(screen.getByLabelText('Provider'))).toEqual(['OpenAI', 'Groq', 'Ollama']);
      const add = screen.getByRole('button', { name: 'Add a backup provider' });
      for (let i = 0; i < 3; i += 1) await userEvent.click(screen.getByRole('button', { name: 'Add a backup provider' }));
      expect(screen.getAllByRole('heading', { name: /^(Main provider|Backup \d)$/ })).toHaveLength(4);
      expect(add).toBeDisabled();
    });
  });

  describe('the page state', () => {
    it('keeps the choices in memory for the tab only: nothing of them, and never a key, reaches the browser storage, so a page reload starts empty', async () => {
      await open();
      await userEvent.selectOptions(screen.getByLabelText('Camunda version'), '8.10');
      await userEvent.selectOptions(asking()!, 'yes');
      await waitFor(() => expect(screen.getAllByLabelText('Model')).toHaveLength(2));
      await userEvent.type(screen.getByLabelText('Groq key'), FAKE_KEY);
      const saved = stored();
      expect(saved).not.toContain('8.10');
      expect(saved).not.toContain('gpt-x');
      expect(saved).not.toContain('OPENAI_API_KEY');
      expect(saved).not.toContain(FAKE_KEY);
      expect(Object.keys(sessionStorage).some((k) => k === storageKey('new/build'))).toBe(false);
    });

    it('is found again when the page is opened again, and forgotten by Create and by Cancel', async () => {
      await open();
      await userEvent.selectOptions(screen.getByLabelText('Camunda version'), '8.10');
      const first = render(<div />);
      first.unmount();
      document.body.innerHTML = '';
      render(<NewProject />);
      expect(((await screen.findByLabelText('Camunda version')) as HTMLSelectElement).value).toBe('8.10');
      await userEvent.click(screen.getByRole('link', { name: 'Cancel' }));
      expect(sessionStorage.getItem(storageKey('new/build'))).toBeNull();
    });

    it('is forgotten after Create', async () => {
      await open();
      await fill();
      await userEvent.click(create());
      await waitFor(() => expect(api.createProject).toHaveBeenCalled());
      await waitFor(() => expect(sessionStorage.getItem(storageKey('new/build'))).toBeNull());
    });
  });
});
