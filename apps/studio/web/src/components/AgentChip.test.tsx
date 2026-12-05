// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), settings: vi.fn(), agentModels: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { AgentChip } from './AgentChip';

const AGENTS = [{ id: 'claude', label: 'Claude Code', verified: true, supportsWsl: false, findHelp: { windows: [], macos: [], linux: [] } }, { id: 'codex', label: 'Codex CLI', verified: false, supportsWsl: true, findHelp: { windows: [], macos: [], linux: [] } }];
const NOTHING = { agentId: null, executablePath: null, wsl: null, camundaVersion: null };

beforeEach(() => {
  vi.resetAllMocks();
  api.config.mockResolvedValue({ engines: [], agents: AGENTS, selectedAgent: null });
  api.agentModels.mockResolvedValue({ models: [], efforts: [] });
});

describe('AgentChip', () => {
  it('shows the CLI, its model and its effort from Settings, linking to Settings', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'codex', executablePath: 'C:/codex.exe', model: 'gpt-6-luna', effort: 'high' });
    render(<AgentChip />);
    const chip = await screen.findByRole('link', { name: /Coding agent in use: Codex CLI: gpt-6-luna · High effort/ });
    expect(chip).toHaveAttribute('href', '#/settings');
    expect(chip).toHaveTextContent('Codex CLI');
    expect(chip).toHaveTextContent('gpt-6-luna · High effort');
  });

  it('shows the model next to the agent from the large breakpoint up, not only on very wide screens', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'codex', executablePath: 'C:/codex.exe', model: 'gpt-6-luna', effort: 'high' });
    render(<AgentChip />);
    const model = await screen.findByTestId('agent-model');
    expect(model).toHaveTextContent('gpt-6-luna');
    expect(model.className).toContain('lg:inline');
    expect(model.className).not.toContain('1500px');
  });

  it("shows the model the CLI itself reports as current, by the CLI's own name, when Settings chose none", async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:/claude.exe' });
    api.agentModels.mockResolvedValue({ models: [{ id: 'm-1', label: 'Model One', resolved: 'm-1-2026' }], efforts: [], current: 'm-1-2026' });
    render(<AgentChip />);
    expect(await screen.findByRole('link', { name: /Claude Code: Model One\./ })).toBeInTheDocument();
  });

  it('writes no model at all when neither Settings nor the CLI names one, and never invents a placeholder', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:/claude.exe' });
    render(<AgentChip />);
    const chip = await screen.findByRole('link', { name: /Coding agent in use: Claude Code\./ });
    expect(chip).not.toHaveTextContent(/default model/i);
    expect(screen.queryByTestId('agent-model')).not.toBeInTheDocument();
  });

  it('asks the person to choose one when no coding agent is chosen', async () => {
    api.settings.mockResolvedValue(NOTHING);
    render(<AgentChip />);
    expect(await screen.findByRole('link', { name: /No coding agent chosen/ })).toHaveTextContent('No coding agent · choose one');
  });

  it('shows nothing until the settings have loaded', () => {
    api.settings.mockReturnValue(new Promise(() => undefined));
    const { container } = render(<AgentChip />);
    expect(container).toBeEmptyDOMElement();
  });
  it('says plainly, next to the agent, that runs outside the protected environment are allowed, and only then', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'codex', executablePath: 'C:/codex.exe', allowUnprotectedRuns: true });
    const { unmount } = render(<AgentChip />);
    const notice = await screen.findByRole('link', { name: /Unprotected runs allowed/ });
    expect(notice).toHaveAttribute('href', '#/settings');
    unmount();
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'codex', executablePath: 'C:/codex.exe' });
    render(<AgentChip />);
    await screen.findByRole('link', { name: /Coding agent in use/ });
    expect(screen.queryByText(/Unprotected runs allowed/)).not.toBeInTheDocument();
  });
});
