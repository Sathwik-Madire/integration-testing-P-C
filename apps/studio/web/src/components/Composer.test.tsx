// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPOSER } from '../lib/composerConfig';

const api = vi.hoisted(() => ({ config: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { FAKE_CONFIG } from '../test-engines';
import { Composer } from './Composer';

function setup(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const handlers = { onSend: vi.fn().mockResolvedValue(undefined), onStop: vi.fn(), onClear: vi.fn().mockResolvedValue(undefined), onAddFiles: vi.fn().mockResolvedValue(undefined) };
  render(<Composer engine={null} busy={false} {...handlers} {...props} />);
  return handlers;
}

const CAMUNDA = { id: 'camunda', label: 'Camunda', versions: ['8.6', '8.7', '8.8', '8.9', '8.10'].map((id) => ({ id, label: id })), defaultVersion: '8.9' };
const ENGINES = [CAMUNDA];

beforeEach(() => {
  api.config.mockResolvedValue({ engines: ENGINES, agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  api.checkDocuments.mockImplementation(async (files: File[], org: File[] = []) => ({
    requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })),
    organization: org.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })),
  }));
});

// jsdom has no modal dialog support, so the two methods are given the behaviour the tests rely on.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
});

const box = () => screen.getByLabelText(/^Message to /);

describe('Composer', () => {
  it('a Pega project never asks for a Camunda version or agentic choice: every message is sent straight away', async () => {
    const { onSend } = setup({ pega: true });
    await screen.findByText('Ask about this Pega project');
    for (const text of ['first', 'second']) {
      await userEvent.type(box(), text);
      await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    }
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it('for a project whose Camunda choices were made on New project: no question, the first message just starts the run', async () => {
    api.config.mockResolvedValue(FAKE_CONFIG);
    const { onSend } = setup({ engine: 'camunda' });
    await screen.findByText('Building with Camunda');
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    await userEvent.type(box(), 'Build it');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    expect(onSend).toHaveBeenCalledTimes(1);
    // Only the text and the engine: the version and agentic lines come from what the project stored.
    expect(onSend.mock.calls[0]).toEqual(['Build it', 'camunda']);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.querySelector('dialog[open]')).toBeNull();
  });

  it('shows no engine picker before the first run: Camunda is implied', async () => {
    setup();
    await screen.findByText('Building with Camunda');
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('calls a migration project by what it is, not "building with"', async () => {
    api.config.mockResolvedValue({ engines: [{ id: 'migration', label: 'Migration', versions: [], defaultVersion: null, ownPage: true }], agents: [], selectedAgent: 'claude' });
    setup({ engine: 'migration' });
    expect(await screen.findByText('Migration project')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add requirements' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Building with/)).not.toBeInTheDocument();
  });

  it('never starts a build as a migration, even when the migration is listed', async () => {
    api.config.mockResolvedValue({ engines: [{ id: 'migration', label: 'Migration', versions: [], defaultVersion: null, ownPage: true }, ...ENGINES], agents: [], selectedAgent: 'claude' });
    const { onSend } = setup();
    await screen.findByText('Building with Camunda');
    await userEvent.type(box(), 'Build it');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(onSend.mock.calls[0][1]).toBe('camunda');
  });

  it('says your coding agent when the chosen one is not known', async () => {
    api.config.mockResolvedValue({ engines: ENGINES, agents: [], selectedAgent: 'ghost' });
    setup();
    expect(await screen.findByLabelText('Message to your coding agent')).toBeInTheDocument();
  });

  describe('Camunda, which has versions', () => {
    const typeAndSend = async () => {
      await screen.findByText('Building with Camunda');
      await userEvent.type(box(), 'Build it');
      await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    };

    it('asks which Camunda version before sending, with 8.6 to 8.10 and the default already chosen', async () => {
      const { onSend } = setup();
      await typeAndSend();
      expect(onSend).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog', { name: 'Which Camunda version?' })).toBeInTheDocument();
      expect(screen.getAllByRole('radio', { checked: undefined }).filter((r) => (r as HTMLInputElement).name).map((r) => (r as HTMLInputElement).labels?.[0].textContent)).toEqual(['8.6', '8.7', '8.8', '8.9', '8.10']);
      expect(screen.getByRole('radio', { name: '8.9' })).toBeChecked();
      expect(screen.queryByRole('checkbox', { name: 'Let the agent decide' })).not.toBeInTheDocument();
    });

    it('sends the preselected version, or the one the person picks, with the message', async () => {
      const { onSend } = setup();
      await typeAndSend();
      await userEvent.click(screen.getByRole('radio', { name: '8.7' }));
      await userEvent.click(screen.getByRole('button', { name: 'Start' }));
      expect(onSend).toHaveBeenCalledWith('Build it', 'camunda', { engineVersion: '8.7' });
      expect(box()).toHaveValue('');
    });

    it('starts from the default the server names, such as the one chosen in Settings', async () => {
      api.config.mockResolvedValue({ engines: [{ ...CAMUNDA, defaultVersion: '8.10' }], agents: [], selectedAgent: 'claude' });
      setup();
      await typeAndSend();
      expect(screen.getByRole('radio', { name: '8.10' })).toBeChecked();
    });

    it('returns to the message on Cancel, keeping the message', async () => {
      const { onSend } = setup();
      await typeAndSend();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onSend).not.toHaveBeenCalled();
      expect(box()).toHaveValue('Build it');
    });

    it('does not ask again once the project has its engine', async () => {
      const { onSend } = setup({ engine: 'camunda' });
      await userEvent.type(box(), 'Carry on');
      await userEvent.click(screen.getByRole('button', { name: /Send/ }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(onSend).toHaveBeenCalledWith('Carry on', 'camunda');
    });
  });

  it('blocks sending until a coding agent is chosen, with a link to Settings', async () => {
    api.config.mockResolvedValue({ engines: [], agents: [], selectedAgent: null });
    const { onSend } = setup();
    const link = await screen.findByRole('link', { name: 'Choose your coding agent in Settings' });
    expect(link).toHaveAttribute('href', '#/settings');
    await userEvent.type(box(), 'Build it');
    expect(screen.getByRole('button', { name: /Send/ })).toBeDisabled();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not show the Settings prompt once an agent is chosen', async () => {
    api.config.mockResolvedValue({ engines: [], agents: [], selectedAgent: 'claude' });
    setup();
    await vi.waitFor(() => expect(api.config).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('link', { name: /Choose your coding agent/ })).not.toBeInTheDocument();
  });

  it('sends with Ctrl+Enter', async () => {
    api.config.mockResolvedValue({ engines: [], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
    const { onSend } = setup();
    await userEvent.type(box(), 'Go');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(onSend).toHaveBeenCalledWith('Go', 'auto');
  });

  it('does not send an empty message', async () => {
    const { onSend } = setup();
    expect(screen.getByRole('button', { name: /Send/ })).toBeDisabled();
    await userEvent.type(box(), '   ');
    expect(screen.getByRole('button', { name: /Send/ })).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps the engine fixed once the project has one', async () => {
    setup({ engine: 'camunda' });
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(await screen.findByText('Building with Camunda')).toBeInTheDocument();
  });


  it('keeps what was typed and explains the problem when sending fails', async () => {
    api.config.mockResolvedValue({ engines: [], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
    setup({ onSend: vi.fn().mockRejectedValue(new Error('Studio is not responding. Check that it is still running, then try again.')) });
    await userEvent.type(box(), 'Hello');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio is not responding');
    expect(box()).toHaveValue('Hello');
  });

  it('shows Stop only while a run is going, and stops it', async () => {
    const { onStop } = setup({ busy: true });
    await userEvent.click(screen.getByRole('button', { name: /Stop/ }));
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('has no Stop button when idle', () => {
    setup();
    expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument();
  });

  it('adds files and says so when they are refused', async () => {
    setup({ onAddFiles: vi.fn().mockRejectedValue(new Error('"run.exe" is not a supported type.')) });
    await userEvent.upload(screen.getByLabelText('Add requirement files'), new File(['x'], 'run.exe'));
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Add files' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not a supported type');
  });

  describe('while the agent works', () => {
    const asked = (name: string | RegExp) => screen.queryByRole('button', { name });

    it.each([
      ['no engine yet', null],
      ['camunda', 'camunda'],
      
      
    ])('shrinks to one short row with only Send and Stop (%s)', async (_label, engine) => {
      setup({ engine, busy: true });
      await vi.waitFor(() => expect(api.config).toHaveBeenCalled());
      expect(box()).toHaveAttribute('rows', '1');
      expect(screen.getByRole('button', { name: /Send/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Stop/ })).toBeInTheDocument();
      expect(asked('Add requirements')).not.toBeInTheDocument();
      expect(asked('Chat options')).not.toBeInTheDocument();
      expect(screen.queryByText(/Building with/)).not.toBeInTheDocument();
      expect(screen.queryByText('Build with')).not.toBeInTheDocument();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Stop', 'Send']);
    });

    it('is the full composer when idle, with a tall box and every control', async () => {
      setup({ engine: 'camunda', busy: false });
      expect(box()).toHaveAttribute('rows', '2');
      expect(asked('Add requirements')).toBeInTheDocument();
      expect(asked('Add organization materials')).not.toBeInTheDocument();
      expect(asked('Chat options')).toBeInTheDocument();
      expect(await screen.findByText('Building with Camunda')).toBeInTheDocument();
    });

    it('is the full composer for a fresh project', async () => {
      setup({ engine: null, busy: false });
      expect(await screen.findByText('Building with Camunda')).toBeInTheDocument();
      expect(box()).toHaveAttribute('rows', '2');
    });

    it('keeps the same box, what was typed and the focus when a run starts and ends', async () => {
      const handlers = { onSend: vi.fn(), onStop: vi.fn(), onClear: vi.fn(), onAddFiles: vi.fn() };
      const { rerender } = render(<Composer engine="camunda" busy={false} {...handlers} />);
      await userEvent.type(box(), 'half a thought');
      const before = box();
      rerender(<Composer engine="camunda" busy {...handlers} />);
      expect(box()).toBe(before);
      expect(box()).toHaveValue('half a thought');
      expect(box()).toHaveFocus();
      expect(box()).toHaveAttribute('rows', '1');
      rerender(<Composer engine="camunda" busy={false} {...handlers} />);
      expect(box()).toBe(before);
      expect(box()).toHaveAttribute('rows', '2');
      expect(asked('Chat options')).toBeInTheDocument();
    });

    it('still queues a message sent now, and leaves the focus in the box', async () => {
      const { onSend } = setup({ engine: 'camunda', busy: true });
      await userEvent.type(box(), 'Also add refunds');
      await userEvent.click(screen.getByRole('button', { name: /Send/ }));
      expect(onSend).toHaveBeenCalledWith('Also add refunds', 'camunda');
      expect(box()).toHaveValue('');
      expect(box()).toHaveFocus();
    });

    it('sends with Ctrl+Enter and stops with the Stop button, as when idle', async () => {
      const { onSend, onStop } = setup({ engine: 'camunda', busy: true });
      await userEvent.type(box(), 'Go on');
      await userEvent.keyboard('{Control>}{Enter}{/Control}');
      expect(onSend).toHaveBeenCalledWith('Go on', 'camunda');
      await userEvent.click(screen.getByRole('button', { name: /Stop/ }));
      expect(onStop).toHaveBeenCalledOnce();
    });

    it('keeps its label, its alerts and the shortcut hint', async () => {
      setup({ engine: 'camunda', busy: true, onSend: vi.fn().mockRejectedValue(new Error('Studio is not responding.')) });
      await userEvent.type(box(), 'Hi');
      expect(screen.getByRole('button', { name: /Send/ })).toHaveAttribute('aria-keyshortcuts', 'Enter');
      await userEvent.click(screen.getByRole('button', { name: /Send/ }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Studio is not responding.');
    });

    it('still blocks sending, with the link to Settings, until an agent is chosen', async () => {
      api.config.mockResolvedValue({ engines: [], agents: [], selectedAgent: null });
      setup({ engine: 'camunda', busy: true });
      expect(await screen.findByRole('link', { name: 'Choose your coding agent in Settings' })).toBeInTheDocument();
    });
  });

  describe('adding files', () => {
    it('offers requirements as a plain button, and adds them after their check', async () => {
      const { onAddFiles } = setup({ engine: 'camunda' });
      const brd = new File(['x'], 'more.md');
      expect(screen.queryByLabelText('Add organization files')).not.toBeInTheDocument();
      await userEvent.upload(screen.getByLabelText('Add requirement files'), brd);
      await within(screen.getByRole('group', { name: /Files to add/ })).findByText('Looks fine');
      await userEvent.click(screen.getByRole('button', { name: 'Add files' }));
      expect(onAddFiles).toHaveBeenLastCalledWith([brd], []);
    });

    it('opens the requirements picker from its button, with the keyboard too', async () => {
      setup({ engine: 'camunda' });
      const requirements = screen.getByLabelText('Add requirement files') as HTMLInputElement;
      const requirementsClick = vi.spyOn(requirements, 'click');
      screen.getByRole('button', { name: 'Add requirements' }).focus();
      await userEvent.keyboard('{Enter}');
      expect(requirementsClick).toHaveBeenCalledOnce();
    });

    it('says why files were refused', async () => {
      setup({ onAddFiles: vi.fn().mockRejectedValue(new Error('"run.exe" is not a supported type.')) });
      await userEvent.upload(screen.getByLabelText('Add requirement files'), new File(['x'], 'run.exe'));
      await screen.findByText('Looks fine');
      await userEvent.click(screen.getByRole('button', { name: 'Add files' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('not a supported type');
    });
  });

  describe('clearing the session', () => {
    const open = async () => { await userEvent.click(screen.getByRole('button', { name: 'Chat options' })); await userEvent.click(screen.getByRole('menuitem', { name: 'Clear session' })); };
    const dialog = () => screen.getByRole('dialog', { name: 'Clear this session?' });

    it('asks first, and does nothing when the person keeps the chat', async () => {
      const { onClear } = setup({ engine: 'camunda' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await open();
      expect(dialog()).toHaveTextContent('Your files, plans and progress are kept.');
      await userEvent.click(screen.getByRole('button', { name: 'No, keep it' }));
      expect(onClear).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('clears only after the person says yes, then closes', async () => {
      const { onClear } = setup({ engine: 'camunda' });
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Yes, clear session' }));
      expect(onClear).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('stays open and says why when clearing fails', async () => {
      const { onClear } = setup({ engine: 'camunda' });
      onClear.mockRejectedValue(new Error('Claude is still working.'));
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Yes, clear session' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Claude is still working.');
      expect(dialog()).toBeInTheDocument();
    });

    it('is not offered while Claude is working', () => {
      setup({ engine: 'camunda', busy: true });
      expect(screen.queryByRole('button', { name: 'Chat options' })).not.toBeInTheDocument();
    });
  });
});

describe('Composer message box', () => {
  const ready = () => api.config.mockResolvedValue({ engines: [], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  const fire = (init: KeyboardEventInit) => fireEvent.keyDown(box(), init);

  it('Enter sends', async () => {
    ready();
    const { onSend } = setup({ engine: 'camunda' });
    await userEvent.type(box(), 'Go{Enter}');
    expect(onSend).toHaveBeenCalledWith('Go', 'camunda');
  });

  it('Shift+Enter does not send and keeps the new line', async () => {
    ready();
    const { onSend } = setup({ engine: 'camunda' });
    await userEvent.type(box(), 'a{Shift>}{Enter}{/Shift}b');
    expect(onSend).not.toHaveBeenCalled();
    expect(box()).toHaveValue('a\nb');
  });

  it('Ctrl+Enter and Cmd+Enter send', async () => {
    ready();
    const { onSend } = setup({ engine: 'camunda' });
    await userEvent.type(box(), 'Go');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(onSend).toHaveBeenCalledTimes(1);
    await userEvent.type(box(), 'Again');
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it('Enter while an input method is composing does not send', async () => {
    ready();
    const { onSend } = setup({ engine: 'camunda' });
    await userEvent.type(box(), 'Go');
    fire({ key: 'Enter', isComposing: true });
    fire({ key: 'Process' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('Enter on an empty or blank message sends nothing', async () => {
    ready();
    const { onSend } = setup({ engine: 'camunda' });
    await userEvent.type(box(), '   {Enter}');
    await userEvent.keyboard('{Enter}');
    expect(onSend).not.toHaveBeenCalled();
  });

  describe('height', () => {
    let natural = 0;
    beforeAll(() => {
      Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', { configurable: true, get: () => natural });
    });
    afterAll(() => {
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'scrollHeight');
    });
    beforeEach(() => { natural = 60; ready(); });

    it('grows with the text, stops at the maximum and scrolls inside, then returns after sending', async () => {
      setup({ engine: 'camunda' });
      await userEvent.type(box(), 'x');
      expect(box().style.height).toBe('60px');
      natural = COMPOSER.maxHeightPx + 100;
      await userEvent.type(box(), 'y');
      expect(box().style.height).toBe(`${COMPOSER.maxHeightPx}px`);
      expect(box().style.overflowY).toBe('auto');
      natural = 60;
      await userEvent.keyboard('{Enter}');
      expect(box()).toHaveValue('');
      expect(box().style.height).toBe('60px');
      expect(box().style.overflowY).toBe('hidden');
    });

    it('while a run goes it stops at the smaller maximum', async () => {
      setup({ engine: 'camunda', busy: true });
      natural = 999;
      await userEvent.type(box(), 'x');
      expect(box().style.height).toBe(`${COMPOSER.compactMaxHeightPx}px`);
    });
  });

  it('shows the keys hint when idle, and not while a run goes or when an error shows', async () => {
    ready();
    const view = render(<Composer engine="camunda" busy={false} onSend={vi.fn().mockRejectedValue(new Error('Nope.'))} onStop={vi.fn()} onClear={vi.fn()} onAddFiles={vi.fn()} />);
    expect(screen.getByText(COMPOSER.keysHint)).toBeInTheDocument();
    await userEvent.type(box(), 'Hi{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Nope.');
    expect(screen.queryByText(COMPOSER.keysHint)).not.toBeInTheDocument();
    view.unmount();
    setup({ engine: 'camunda', busy: true });
    expect(screen.queryByText(COMPOSER.keysHint)).not.toBeInTheDocument();
  });

  it('counts the characters left only near the limit', async () => {
    ready();
    setup({ engine: 'camunda' });
    fireEvent.change(box(), { target: { value: 'a'.repeat(COMPOSER.maxLength - COMPOSER.showRemainingAt - 1) } });
    expect(screen.queryByText(/characters? left/)).not.toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'a'.repeat(COMPOSER.maxLength - COMPOSER.showRemainingAt) } });
    expect(screen.getByText(`${COMPOSER.showRemainingAt} characters left`)).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'a'.repeat(COMPOSER.maxLength - 1) } });
    expect(screen.getByText('1 character left')).toBeInTheDocument();
  });

  it('keeps the limit and the starting rows from the one config', () => {
    setup({ engine: 'camunda' });
    expect(box()).toHaveAttribute('maxlength', String(COMPOSER.maxLength));
    expect(box()).toHaveAttribute('rows', String(COMPOSER.minRows));
  });
});

describe('Composer with the agentic option', () => {
  const PROVIDERS = [{ id: 'openai', label: 'OpenAI', secretName: 'OPENAI_API_KEY', local: false }];
  const AGENTIC_CAMUNDA = { ...CAMUNDA, agentic: { minVersion: '8.8', providers: PROVIDERS } };
  const configure = () => api.config.mockResolvedValue({ engines: [AGENTIC_CAMUNDA], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  const pick = async () => {
    await screen.findByText('Building with Camunda');
    await userEvent.type(box(), 'Build it');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
  };

  it('asks the Camunda version and the agent question in one dialog, and sends both answers', async () => {
    configure();
    const { onSend } = setup();
    await pick();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Set up this Camunda build' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: '8.9' }));
    await userEvent.click(screen.getByRole('radio', { name: 'No' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(onSend).toHaveBeenCalledWith('Build it', 'camunda', { engineVersion: '8.9', agentic: { enabled: false } });
    expect(box()).toHaveValue('');
  });

  it('keeps the dialog open and says why when sending fails, then Cancel keeps the message', async () => {
    configure();
    const onSend = vi.fn().mockRejectedValue(new Error('The AI Agent connector needs Camunda 8.8 or newer.'));
    setup({ onSend });
    await pick();
    await userEvent.click(screen.getByRole('radio', { name: 'No' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('needs Camunda 8.8 or newer');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(box()).toHaveValue('Build it');
  });

  it('does not ask again once the project has its engine', async () => {
    configure();
    const { onSend } = setup({ engine: 'camunda' });
    await userEvent.type(box(), 'Carry on');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onSend).toHaveBeenCalledWith('Carry on', 'camunda');
  });
});
