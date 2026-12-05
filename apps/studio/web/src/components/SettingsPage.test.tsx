// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  config: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), testAgent: vi.fn(), camunda: vi.fn(), detectAgent: vi.fn(), installedAgents: vi.fn(), agentsWorking: vi.fn(), doctor: vi.fn(), skills: vi.fn(), organization: vi.fn(), limits: vi.fn(), modelProviders: vi.fn(), providerKeys: vi.fn(), templates: vi.fn(), agentModels: vi.fn(), sandboxStatus: vi.fn(), prepareSandbox: vi.fn(),
}));
vi.mock('../api/client', () => ({ api }));
const os = vi.hoisted(() => ({ name: 'windows' as 'windows' | 'macos' | 'linux' }));
vi.mock('../lib/os', async (original) => ({ ...(await original<typeof import('../lib/os')>()), detectOs: () => os.name }));

import { FAKE_ENGINES, TEMPORAL_ONLY } from '../test-engines';
import { SettingsPage } from './SettingsPage';

const help = (name: string) => ({
  windows: [`Open PowerShell and run: where.exe ${name}`, 'Look in %APPDATA%\\npm.'],
  macos: [`Open Terminal and run: command -v ${name}`],
  linux: [`Open a terminal and run: command -v ${name}`],
});
const AGENTS = [
  { id: 'claude', label: 'Claude Code', verified: true, supportsWsl: true, findHelp: help('claude') },
  { id: 'codex', label: 'Codex', verified: false, supportsWsl: true, findHelp: help('codex') },
];
const VERSIONS = ['8.6', '8.7', '8.8', '8.9', '8.10'].map((id) => ({ id, label: id }));
const INSTALLED = { version: '8.9.19', minor: '8.9', dir: 'C:/Camunda/c8run', runnable: true };
const camundaInfo = (installs: unknown[] = [INSTALLED], defaultVersion = '8.9') => ({ versions: VERSIONS, defaultVersion, installs });
const NOTHING = { agentId: null, executablePath: null, wsl: null, camundaVersion: null };

beforeEach(() => {
  vi.resetAllMocks();
  os.name = 'windows';
  api.config.mockResolvedValue({ engines: FAKE_ENGINES, agents: AGENTS, selectedAgent: null });
  api.settings.mockResolvedValue(NOTHING);
  api.skills.mockResolvedValue({ dir: '.claude/skills', count: 54, expected: 54, state: 'ready' });
  api.camunda.mockResolvedValue(camundaInfo());
  api.installedAgents.mockResolvedValue({ installed: ['claude'] });
  api.agentsWorking.mockResolvedValue({ working: [] });
  api.detectAgent.mockResolvedValue({ candidates: [], searched: [] });
  api.doctor.mockResolvedValue({ verdict: 'ready', headline: 'This computer is ready.', checks: [] });
  api.organization.mockResolvedValue({ groups: [] });
  api.modelProviders.mockResolvedValue({ providers: [] });
  api.agentModels.mockResolvedValue({ models: [], efforts: [] });
  api.providerKeys.mockResolvedValue({});
  api.templates.mockResolvedValue([]);
  api.limits.mockResolvedValue({ extensions: [], organizationExtensions: {}, maxFiles: 10, maxLibraryFiles: 100, maxFileMb: 25 });
});

const open = async () => {
  render(<SettingsPage />);
  await screen.findByRole('heading', { name: 'Coding agent' });
};

describe('the connector library follows one Camunda version', () => {
  const held = (id: string, fit: 'fits' | 'other' | 'unknown') => ({ id, name: `Template ${id}`, version: 1, description: null, source: 'local' as const, assetKey: null, updatedAt: '2026-11-06T00:00:00Z', publishedVersion: null, historyCount: 0, fit, engine: null });

  it('is open for 8.9, names the version, lists only what works with it, and follows the picker', async () => {
    api.templates.mockImplementation(async (camunda: string) => [held('older', camunda === '8.9' ? 'fits' : 'other'), held('newer', camunda === '8.10' ? 'fits' : 'other'), held('silent', 'unknown')]);
    await open();
    const section = await screen.findByRole('region', { name: 'Connectors' });
    const picker = await within(section).findByLabelText('Show connectors for Camunda version');
    await waitFor(() => expect(picker).toHaveValue('8.9'));
    expect(within(section).getByText(/Only connectors that work with Camunda 8\.9 are listed/)).toBeInTheDocument();
    await userEvent.click(within(section).getByRole('tab', { name: 'My templates' }));
    expect(await within(section).findByText('Template older')).toBeInTheDocument();
    expect(within(section).queryByText('Template newer')).not.toBeInTheDocument();
    expect(within(section).getByText('1 template is for other Camunda versions and not shown. Choose that version above to see it.')).toBeInTheDocument();
    expect(within(section).getByText('1 template does not say which Camunda version it works with')).toBeInTheDocument();
    expect(api.templates).toHaveBeenLastCalledWith('8.9');
    await userEvent.selectOptions(picker, '8.10');
    expect(await within(section).findByText('Template newer')).toBeInTheDocument();
    expect(within(section).queryByText('Template older')).not.toBeInTheDocument();
    expect(api.templates).toHaveBeenLastCalledWith('8.10');
  });
});

describe('SettingsPage agent chooser', () => {
  const cards = () => within(screen.getByRole('list', { name: 'Coding agents' })).getAllByRole('listitem');

  it('shows one card per registered agent with a Select button, and says plainly which are tested with Studio', async () => {
    await open();
    expect(cards().map((c) => c.textContent)).toEqual([
      'Claude CodeSelect Found on this computerTested with Studio', 'CodexSelect Not found on this computerNot yet tested with Studio',
    ]);
    expect(cards().every((c) => within(c).getByRole('button').getAttribute('aria-pressed') === 'false')).toBe(true);
  });

  it('lists the agents found on this computer first and marks the others as not found', async () => {
    api.installedAgents.mockResolvedValue({ installed: ['codex'] });
    await open();
    await within(screen.getByRole('list', { name: 'Coding agents' })).findByText('Found on this computer');
    expect(cards().map((c) => c.textContent)).toEqual([
      'CodexSelect Found on this computerNot yet tested with Studio', 'Claude CodeSelect Not found on this computerTested with Studio',
    ]);
  });

  it('Select saves a CLI that is on this computer straight away, with the path Studio found', async () => {
    api.detectAgent.mockResolvedValue({ candidates: [{ path: 'C:\bin\claude.exe' }], searched: ['C:\bin'] });
    api.saveSettings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe' });
    api.installedAgents.mockResolvedValue({ installed: ['claude'] });
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'codex', executablePath: 'C:\bin\codex.exe' });
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Select Claude Code' }));
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'claude', executablePath: 'C:\bin\claude.exe' }));
    expect(await screen.findByText('Claude Code is now the coding agent.')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'What was saved' });
    expect(list).toHaveTextContent('Coding agent changed from Codex to Claude Code');
    expect(list).toHaveTextContent('Program path changed from C:\bin\codex.exe to C:\bin\claude.exe');
  });

  it('looks at this computer again by itself when an agent is selected, with no press on Check again', async () => {
    api.detectAgent.mockResolvedValue({ candidates: [{ path: 'C:\bin\claude.exe' }], searched: [] });
    api.saveSettings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe' });
    await open();
    await screen.findByText('This computer is ready.');
    const before = api.doctor.mock.calls.length;
    api.config.mockResolvedValue({ engines: FAKE_ENGINES, agents: AGENTS, selectedAgent: 'claude' });
    await userEvent.click(screen.getByRole('button', { name: 'Select Claude Code' }));
    await waitFor(() => expect(api.doctor.mock.calls.length).toBeGreaterThan(before));
  });

  it('never selects an agent for the person: with Claude Code installed and nothing chosen, nothing is selected or saved', async () => {
    api.installedAgents.mockResolvedValue({ installed: ['claude', 'codex'] });
    await open();
    await within(screen.getByRole('list', { name: 'Coding agents' })).findAllByText('Found on this computer');
    expect(cards().every((c) => within(c).getByRole('button').getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(api.saveSettings).not.toHaveBeenCalled();
    expect(api.detectAgent).not.toHaveBeenCalled();
  });

  it('does not select anything either when nothing is installed', async () => {
    api.installedAgents.mockResolvedValue({ installed: [] });
    await open();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('shows the setup guide of the selected CLI, and says nothing more is needed when it is set up', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'codex', executablePath: 'C:\bin\codex.exe' });
    api.installedAgents.mockResolvedValue({ installed: ['claude', 'codex'] });
    await open();
    expect(await screen.findByRole('heading', { name: 'How to set up and use Codex' })).toBeInTheDocument();
    expect(screen.getByText(/is set up\. Nothing more to do/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Select Claude Code' }));
    expect(await screen.findByRole('heading', { name: 'How to set up and use Claude Code' })).toBeInTheDocument();
  });

  it('shows the saved choice and its path', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    await open();
    expect(screen.getByRole('button', { name: 'Selected Claude Code' })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByLabelText('Path to Claude Code')).toHaveValue('C:\\bin\\claude.exe');
  });

  it('keeps the program path hidden until an agent is chosen, then shows that agent heading', async () => {
    await open();
    expect(screen.queryByLabelText(/^Path to (Claude|Codex)/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Select Codex|Selected Codex/ }));
    expect(screen.getByRole('heading', { name: 'Where Codex is installed' })).toBeInTheDocument();
  });
});

describe('SettingsPage program path', () => {
  async function chooseClaude() {
    // Select looks for the program by itself; these tests press Detect on purpose, so that first look finds nothing.
    const keep = api.detectAgent.getMockImplementation();
    api.detectAgent.mockResolvedValue({ candidates: [], searched: [] });
    await open();
    await userEvent.click(screen.getByRole('button', { name: /Select Claude Code|Selected Claude Code/ }));
    if (keep) api.detectAgent.mockImplementation(keep);
  }

  it('detects installed copies and lets the person pick one', async () => {
    api.detectAgent.mockResolvedValue({ candidates: [{ path: 'C:\\a\\claude.exe' }, { path: '/home/me/.local/bin/claude', wsl: { distro: 'Ubuntu' } }], searched: ['C:\\a'] });
    await chooseClaude();
    await userEvent.click(screen.getByRole('button', { name: 'Detect' }));
    expect(api.detectAgent).toHaveBeenCalledWith('claude');
    expect(await screen.findByText('Studio found 2 copies.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use /home/me/.local/bin/claude' }));
    expect(screen.getByLabelText('Linux path to Claude Code inside WSL')).toHaveValue('/home/me/.local/bin/claude');
    expect(screen.getByRole('switch', { name: 'Run through WSL' })).toBeChecked();
    expect(screen.getByLabelText('WSL distro name')).toHaveValue('Ubuntu');
    expect(screen.getByText(/Sign in once inside this environment.*wsl -d Ubuntu/)).toBeInTheDocument();
  });

  it('shows which copy is in use and tells the person what to do next after picking one', async () => {
    api.detectAgent.mockResolvedValue({ candidates: [{ path: 'C:\\a\\claude.exe' }, { path: 'C:\\b\\claude.exe' }], searched: ['C:\\a'] });
    await chooseClaude();
    await userEvent.click(screen.getByRole('button', { name: 'Detect' }));
    await screen.findByText('Studio found 2 copies.');
    expect(screen.queryByText(/Press Test connection to check it, then Save settings/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use C:\\b\\claude.exe' }));
    expect(screen.getByRole('button', { name: 'Use C:\\b\\claude.exe' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Use C:\\b\\claude.exe' })).toHaveTextContent('In use');
    expect(screen.getByRole('button', { name: 'Use C:\\a\\claude.exe' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/Press Test connection to check it, then Save settings/)).toBeInTheDocument();
  });

  it('does not offer a copy inside WSL to an agent that cannot run there', async () => {
    api.config.mockResolvedValue({ engines: [], agents: [{ ...AGENTS[0], supportsWsl: false }, AGENTS[1]], selectedAgent: null });
    api.detectAgent.mockResolvedValue({ candidates: [{ path: 'C:\\a\\claude.exe' }, { path: '/home/me/.local/bin/claude', wsl: { distro: 'Ubuntu' } }], searched: ['C:\\a'] });
    await chooseClaude();
    await userEvent.click(screen.getByRole('button', { name: 'Detect' }));
    expect(await screen.findByText('Studio found one copy.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use /home/me/.local/bin/claude' })).not.toBeInTheDocument();
  });

  it('says so when nothing is found, and how many folders it looked in', async () => {
    api.detectAgent.mockResolvedValue({ candidates: [], searched: ['C:\\one', 'C:\\two', 'C:\\three'] });
    await chooseClaude();
    await userEvent.click(screen.getByRole('button', { name: 'Detect' }));
    expect(await screen.findByText(/looked in 3 folders and did not find Claude Code/)).toBeInTheDocument();
  });

  it('lists the folders it looked in, closed until asked', async () => {
    api.detectAgent.mockResolvedValue({ candidates: [], searched: ['C:\\Users\\me\\.local\\bin', 'C:\\Users\\me\\AppData\\Roaming\\npm'] });
    await chooseClaude();
    await userEvent.click(screen.getByRole('button', { name: 'Detect' }));
    const summary = await screen.findByText('Folders Studio looked in (2)');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    expect(within(details).getByText('C:\\Users\\me\\AppData\\Roaming\\npm')).toBeInTheDocument();
  });

  it('says in plain words when the look itself failed, instead of showing nothing', async () => {
    api.detectAgent.mockRejectedValue(new Error('network down'));
    await chooseClaude();
    await userEvent.click(screen.getByRole('button', { name: 'Detect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio could not look for Claude Code. Try Detect again, or paste the path yourself.');
    expect(document.body.textContent).not.toContain('network down');
  });

  it('shows the warning when the program works but is older than Studio was checked with, and saves the version with the settings', async () => {
    api.testAgent.mockResolvedValue({ ok: true, version: '1.0.0', warning: 'Claude Code 1.0.0 is older than 2.0.0, the earliest version Studio was checked with.' });
    api.saveSettings.mockImplementation(async (body) => body);
    await chooseClaude();
    await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:\\bin\\claude.exe');
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/older than 2\.0\.0/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ executablePath: 'C:\\bin\\claude.exe', cliVersion: '1.0.0' }));
  });

  it('forgets the tested version when the path is changed', async () => {
    api.testAgent.mockResolvedValue({ ok: true, version: '2.1.302' });
    api.saveSettings.mockImplementation(async (body) => body);
    await chooseClaude();
    const path = screen.getByLabelText('Path to Claude Code');
    await userEvent.type(path, 'C:\\bin\\claude.exe');
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await screen.findByText(/Version 2\.1\.302/);
    await userEvent.type(path, 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(api.saveSettings.mock.calls[0][0]).not.toHaveProperty('cliVersion');
  });

  const NL = String.fromCharCode(10);
  const PASTED = ['C:/Users/me/npm/claude', 'C:/Users/me/npm/claude.cmd', ''].join(NL);

  it('keeps the lines of a pasted command output, so Studio can pick the first usable one', async () => {
    api.testAgent.mockResolvedValue({ ok: true, version: '2.1.302' });
    await chooseClaude();
    const box = screen.getByLabelText('Path to Claude Code') as HTMLTextAreaElement;
    expect(box.tagName).toBe('TEXTAREA');
    await userEvent.click(box);
    await userEvent.paste(PASTED);
    expect(box.value).toContain('claude.cmd');
    expect(box.value.split(NL).length).toBeGreaterThan(1);
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(api.testAgent.mock.calls[0][1]).toBe(PASTED.trim());
  });

  it('opens with the check of this computer above the agent chooser', async () => {
    await open();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings.indexOf('Check this computer')).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf('Check this computer')).toBeLessThan(headings.indexOf('Coding agent'));
    expect(api.doctor).toHaveBeenCalled();
  });

  it('shows the version after a good test and the plain reason after a bad one', async () => {
    await chooseClaude();
    const test = screen.getByRole('button', { name: 'Test connection' });
    expect(test).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:\\bin\\claude.exe');
    api.testAgent.mockResolvedValueOnce({ ok: true, version: '2.1.4' });
    await userEvent.click(test);
    expect(api.testAgent).toHaveBeenCalledWith('claude', 'C:\\bin\\claude.exe', null);
    expect(await screen.findByText('It works. Version 2.1.4.')).toBeInTheDocument();
    api.testAgent.mockResolvedValueOnce({ ok: false, reason: 'That path is a folder, not the program itself.' });
    await userEvent.click(test);
    expect(await screen.findByText('That path is a folder, not the program itself.')).toBeInTheDocument();
    expect(screen.queryByText(/It works/)).not.toBeInTheDocument();
  });

  it('offers the WSL switch on Windows and passes the distro with the test', async () => {
    await chooseClaude();
    await userEvent.click(screen.getByRole('switch', { name: 'Run through WSL' }));
    expect(screen.getByLabelText('WSL distro name')).toHaveValue('orkest-agent');
    await userEvent.clear(screen.getByLabelText('WSL distro name'));
    await userEvent.type(screen.getByLabelText('WSL distro name'), 'Ubuntu');
    await userEvent.type(screen.getByLabelText('Linux path to Claude Code inside WSL'), '/usr/bin/claude');
    api.testAgent.mockResolvedValue({ ok: true, version: '1.0.0' });
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(api.testAgent).toHaveBeenCalledWith('claude', '/usr/bin/claude', { distro: 'Ubuntu' });
  });

  it('has a switch for runs outside the protected environment that is off by default, warns in plain words, and saves when turned on', async () => {
    await chooseClaude();
    const name = 'Allow runs outside the protected environment (local development only)';
    const toggle = screen.getByRole('switch', { name });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText(/Off by default\. Studio only starts a coding agent inside the protected environment/)).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toBeChecked();
    await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:/bin/claude.exe');
    api.saveSettings.mockImplementation(async (info: object) => info);
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'claude', allowUnprotectedRuns: true }));
  });

  it('shows the switch as on when it was saved, and sends nothing for it when it is off', async () => {
    api.settings.mockResolvedValue({ agentId: 'claude', executablePath: 'C:/bin/claude.exe', wsl: null, camundaVersion: null, allowUnprotectedRuns: true });
    await open();
    expect(screen.getByRole('switch', { name: /Allow runs outside the protected environment/ })).toBeChecked();
    await userEvent.click(screen.getByRole('switch', { name: /Allow runs outside the protected environment/ }));
    api.saveSettings.mockImplementation(async (info: object) => info);
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(api.saveSettings.mock.calls.at(-1)?.[0]).not.toHaveProperty('allowUnprotectedRuns');
  });

  it('shows the WSL switch turned off for an agent that has to be the Windows install, and says why', async () => {
    api.config.mockResolvedValue({ engines: [], agents: [{ ...AGENTS[0], supportsWsl: false }, AGENTS[1]], selectedAgent: null });
    api.settings.mockResolvedValue({ agentId: 'claude', executablePath: '/home/me/claude', wsl: { distro: 'Ubuntu' }, camundaVersion: null });
    await open();
    expect(screen.getByRole('switch', { name: 'Run through WSL' })).toBeDisabled();
    expect(screen.getByLabelText('Path to Claude Code')).toBeInTheDocument();
    expect(screen.getByText(/Claude Code has to be the Windows install, so it cannot run inside WSL/)).toBeInTheDocument();
    api.testAgent.mockResolvedValue({ ok: true, version: '1.0.0' });
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(api.testAgent).toHaveBeenCalledWith('claude', '/home/me/claude', null);
  });

  it('does not offer WSL on macOS', async () => {
    os.name = 'macos';
    await chooseClaude();
    expect(screen.queryByRole('switch', { name: 'Run through WSL' })).not.toBeInTheDocument();
  });
});

describe('SettingsPage how to find the path', () => {
  it('opens the steps for this computer first and keeps the other two closed beneath', async () => {
    os.name = 'macos';
    await open();
    await userEvent.click(screen.getByRole('button', { name: /Select Claude Code|Selected Claude Code/ }));
    const panels = screen.getAllByText(/^(Windows|macOS|Linux)/, { selector: 'summary' }).map((s) => s.closest('details')!);
    expect(panels.map((p) => p.querySelector('summary')?.textContent)).toEqual(['macOS (this computer)', 'Windows', 'Linux']);
    expect(panels.map((p) => p.open)).toEqual([true, false, false]);
    expect(within(panels[0]).getByText('command -v claude')).toBeInTheDocument();
  });
});

describe('SettingsPage with a Temporal-only setting', () => {
  it('has no Camunda or Connectors section and no word of Camunda or Hub in its menu', async () => {
    api.config.mockResolvedValue({ engines: TEMPORAL_ONLY, agents: AGENTS, selectedAgent: null });
    await open();
    await screen.findByRole('region', { name: 'Coding agent' });
    expect(screen.queryByRole('region', { name: 'Camunda' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Connectors' })).not.toBeInTheDocument();
    const menu = within(screen.getByRole('navigation', { name: 'Settings sections' }));
    expect(menu.getAllByRole('link').map((l) => l.textContent)).toEqual(['Check this computer', 'Coding agent', 'AI model providers', 'Organization Artifacts', 'Safety rules']);
    expect(screen.queryByText(/camunda/i)).not.toBeInTheDocument();
  });
});

describe('SettingsPage Camunda', () => {
  const camunda = async () => {
    await open();
    return screen.findByRole('region', { name: 'Camunda' });
  };

  it('no longer asks for a Camunda 8 Run path or has a test button for it', async () => {
    await camunda();
    expect(screen.queryByLabelText('Path to the Camunda 8 Run program')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Test Camunda 8 Run' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Camunda 8 Run \(optional\)/)).not.toBeInTheDocument();
  });

  it('offers the versions the server lists, with the default chosen', async () => {
    const section = await camunda();
    const select = within(section).getByLabelText('Camunda version for new projects');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['8.6', '8.7', '8.8', '8.9', '8.10']);
    expect(select).toHaveValue('8.9');
  });

  it('lists what is installed on this computer, and says what was found for the selected version', async () => {
    const section = await camunda();
    expect(await within(section).findByText('Camunda 8 Run 8.9.19 - C:/Camunda/c8run')).toBeInTheDocument();
    expect(within(section).getByText('For Camunda 8.9: Camunda 8 Run 8.9.19 at C:/Camunda/c8run.')).toBeInTheDocument();
  });

  it('writes a Windows folder with forward slashes', async () => {
    api.camunda.mockResolvedValue(camundaInfo([{ ...INSTALLED, dir: 'C:\\camunda\\c8run' }]));
    const section = await camunda();
    expect(await within(section).findByText('Camunda 8 Run 8.9.19 - C:/camunda/c8run')).toBeInTheDocument();
  });

  it('says "Not found" with what to install when the selected version has no install', async () => {
    const section = await camunda();
    await userEvent.selectOptions(within(section).getByLabelText('Camunda version for new projects'), '8.7');
    expect(within(section).getByText('Not found: install Camunda 8 Run 8.7')).toBeInTheDocument();
  });

  it('says nothing is installed when detection finds nothing', async () => {
    api.camunda.mockResolvedValue(camundaInfo([]));
    const section = await camunda();
    expect(await within(section).findByText('No Camunda 8 Run was found on this computer.')).toBeInTheDocument();
    expect(within(section).getByText('Not found: install Camunda 8 Run 8.9')).toBeInTheDocument();
  });

  it('notes an install whose start program is missing', async () => {
    api.camunda.mockResolvedValue(camundaInfo([{ ...INSTALLED, runnable: false }]));
    const section = await camunda();
    expect(await within(section).findByText('Camunda 8 Run 8.9.19 - C:/Camunda/c8run (start program missing)')).toBeInTheDocument();
    expect(within(section).getByText('Not found: install Camunda 8 Run 8.9')).toBeInTheDocument();
  });

  it('looks again when asked, and shows a new install', async () => {
    api.camunda.mockResolvedValueOnce(camundaInfo([])).mockResolvedValue(camundaInfo());
    const section = await camunda();
    await within(section).findByText('No Camunda 8 Run was found on this computer.');
    await userEvent.click(within(section).getByRole('button', { name: 'Check again' }));
    expect(await within(section).findByText('Camunda 8 Run 8.9.19 - C:/Camunda/c8run')).toBeInTheDocument();
    expect(api.camunda).toHaveBeenCalledTimes(2);
  });

  it('starts from the version saved in Settings and saves a changed one', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, camundaVersion: '8.10' });
    api.saveSettings.mockResolvedValue({ ...NOTHING, camundaVersion: '8.7' });
    const section = await camunda();
    const select = within(section).getByLabelText('Camunda version for new projects');
    expect(select).toHaveValue('8.10');
    await userEvent.selectOptions(select, '8.7');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(api.saveSettings).toHaveBeenCalledWith({ ...NOTHING, camundaVersion: '8.7' });
  });

  it('keeps Save off while nothing is unsaved, so a version that was never chosen is never written', async () => {
    await camunda();
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(screen.getByText(/^Everything is saved\./)).toBeInTheDocument();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('puts the save note on its own line on a phone, so it is never squeezed into a narrow column beside the buttons', async () => {
    await camunda();
    const note = screen.getByText(/^Everything is saved\./);
    expect(note.className).toContain('basis-full');
    expect(note.className).toContain('sm:flex-1');
    expect(note.className).toContain('overflow-wrap:anywhere'); // a long folder name in the note never widens the page
  });

  it('shows no logs or command output, only the plain sentences', async () => {
    const section = await camunda();
    await within(section).findByText('Camunda 8 Run 8.9.19 - C:/Camunda/c8run');
    expect(section.querySelector('pre, code')).toBeNull();
  });
});

describe('SettingsPage skills line', () => {
  const choose = async (name: RegExp) => {
    await open();
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`(Select|Selected) ${name instanceof RegExp ? name.source : name}`) }));
  };

  it('shows nothing about skills until an agent is chosen', async () => {
    await open();
    expect(screen.queryByText(/Skills ready/)).not.toBeInTheDocument();
    expect(api.skills).not.toHaveBeenCalled();
  });

  it('says the chosen agent\'s folder and how many skills it holds', async () => {
    api.skills.mockResolvedValue({ dir: '.agents/skills', count: 54, expected: 54, state: 'ready' });
    await choose(/Codex/);
    expect(await screen.findByText('Skills ready: .agents/skills (54 skills)')).toBeInTheDocument();
    expect(api.skills).toHaveBeenCalledWith('codex');
    expect(screen.queryByText(/sync tool/)).not.toBeInTheDocument();
  });

  it('warns plainly when the folder is missing', async () => {
    api.skills.mockResolvedValue({ dir: '.agents/skills', count: 0, expected: 54, state: 'missing' });
    await choose(/Codex/);
    expect(await screen.findByText(/The skills folder \.agents\/skills is missing\. Ask a developer to run the sync tool\./)).toBeInTheDocument();
    expect(screen.queryByText(/Skills ready/)).not.toBeInTheDocument();
  });

  it('warns plainly when the folder is short', async () => {
    api.skills.mockResolvedValue({ dir: '.agents/skills', count: 40, expected: 54, state: 'short' });
    await choose(/Codex/);
    expect(await screen.findByText(/\.agents\/skills has 40 of 54 skills\. Ask a developer to run the sync tool\./)).toBeInTheDocument();
  });

  it('is read-only: no control writes or creates anything', async () => {
    await choose(/Claude Code/);
    await screen.findByText(/Skills ready/);
    expect(api.saveSettings).not.toHaveBeenCalled();
  });
});

describe('SettingsPage safety and saving', () => {
  it('states the safety rules and that sign-in stays inside the agent', async () => {
    await open();
    const rules = screen.getByRole('region', { name: 'Safety rules' });
    expect(rules).toHaveTextContent(/cannot delete files, change your git history, reach other machines, stop processes or publish/);
    expect(rules).toHaveTextContent(/Approving each stage stays with you/);
    expect(rules).toHaveTextContent(/sign-in and any API keys stay inside the coding agent itself/i);
  });

  it('saves what was chosen and reports it in a live region', async () => {
    api.saveSettings.mockResolvedValue({ agentId: 'claude', executablePath: 'C:\\bin\\claude.exe', wsl: null, camundaVersion: null });
    await open();
    await userEvent.click(screen.getByRole('button', { name: /Select Claude Code|Selected Claude Code/ }));
    await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:\\bin\\claude.exe');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(api.saveSettings).toHaveBeenCalledWith({ agentId: 'claude', executablePath: 'C:\\bin\\claude.exe', wsl: null, camundaVersion: null });
    expect(await screen.findByText('Settings saved.')).toBeInTheDocument();
    expect(screen.getByText('Settings saved.').closest('[role="status"]')).not.toBeNull();
  });

  it('shows the result of a save in a message under the navigation bar, and the person can close it', async () => {
    api.saveSettings.mockResolvedValue({ agentId: 'claude', executablePath: 'C:\bin\claude.exe', wsl: null, camundaVersion: null });
    await open();
    await userEvent.click(screen.getByRole('button', { name: /Select Claude Code|Selected Claude Code/ }));
    await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:\bin\claude.exe');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    const toast = (await screen.findByText('Settings saved')).closest('[role="status"]') as HTMLElement;
    expect(toast).toHaveTextContent('Settings saved.');
    await userEvent.click(within(toast).getByRole('button', { name: 'Close this message' }));
    expect(screen.queryByText('Settings saved')).not.toBeInTheDocument();
  });

  describe('the model list of any agent', () => {
    const FREE = { id: 'opencode/beam-free', label: 'opencode/beam-free', free: true };
    const PAID = [{ id: 'anthropic/claude-sonnet-5-5', label: 'anthropic/claude-sonnet-5-5' }, { id: 'openai/gpt-5', label: 'openai/gpt-5' }];

    it('lists free models first under their own heading, searches by any part of a name, and ends with the own-server entry', async () => {
      api.config.mockResolvedValue({ engines: FAKE_ENGINES, agents: [...AGENTS, { id: 'custom', label: 'Custom model', verified: false, supportsWsl: false, ownModelCard: true, findHelp: help('opencode') }], selectedAgent: null });
      api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe' });
      api.agentModels.mockResolvedValue({ models: [FREE, ...PAID], efforts: [] });
      await open();
      const select = await screen.findByRole('combobox', { name: 'Model for Claude Code' });
      const groups = Array.from(select.querySelectorAll('optgroup')).map((g) => g.label);
      expect(groups).toEqual(['Free models', 'All other models', 'Your own server']);
      const labels = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);
      expect(labels.indexOf('opencode/beam-free')).toBeLessThan(labels.indexOf('openai/gpt-5'));
      expect(labels.at(-1)).toMatch(/connect your own server/i);
      const search = screen.getByRole('searchbox', { name: 'Search the models of Claude Code' });
      await userEvent.type(search, 'GPT');
      expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual(expect.arrayContaining(['openai/gpt-5']));
      expect(screen.queryByRole('option', { name: 'opencode/beam-free' })).toBeNull();
      await userEvent.clear(search);
      await userEvent.type(search, 'zzz');
      expect(await screen.findByText(/No model matches/)).toBeInTheDocument();
    });

    it('shows no free heading when the agent reports no free model, and no own-server entry without the Custom model agent', async () => {
      api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe' });
      api.agentModels.mockResolvedValue({ models: PAID, efforts: [] });
      await open();
      const select = await screen.findByRole('combobox', { name: 'Model for Claude Code' });
      expect(select.querySelectorAll('optgroup')).toHaveLength(0);
    });
  });

  it('lists exactly which model and effort were changed, and which were removed', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe', model: 'opus', effort: 'low' });
    api.agentModels.mockResolvedValue({ models: [{ id: 'opus', label: 'Opus (latest)' }, { id: 'sonnet', label: 'Sonnet (latest)' }], efforts: ['low', 'medium', 'high'] });
    api.saveSettings.mockImplementation(async (info: object) => ({ ...NOTHING, ...info }));
    await open();
    const select = await screen.findByRole('combobox', { name: 'Model for Claude Code' });
    await userEvent.selectOptions(select, 'sonnet');
    const changed = await screen.findByRole('list', { name: 'What was saved' });
    expect(changed).toHaveTextContent('Changed');
    expect(changed).toHaveTextContent('Model changed from opus to sonnet');
    await userEvent.selectOptions(select, '');
    expect(await screen.findByText("Model removed (was sonnet): the CLI's own default is used again")).toBeInTheDocument();
  });

  it('gives every change its own message, so changing the model and then the effort leaves both on screen', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe' });
    api.agentModels.mockResolvedValue({ models: [{ id: 'opus', label: 'Opus (latest)' }, { id: 'sonnet', label: 'Sonnet (latest)' }], efforts: ['low', 'high'] });
    api.saveSettings.mockImplementation(async (info: object) => ({ ...NOTHING, ...info }));
    await open();
    const select = await screen.findByRole('combobox', { name: 'Model for Claude Code' });
    await userEvent.selectOptions(select, 'sonnet');
    await userEvent.click(within(await screen.findByRole('radiogroup', { name: 'Effort' })).getByRole('radio', { name: 'High' }));
    const lists = await screen.findAllByRole('list', { name: 'What was saved' });
    expect(lists.map((l) => l.textContent)).toEqual([expect.stringContaining('Model set to sonnet'), expect.stringContaining('Effort set to High')]);
  });

  it('says in the bar what is not saved yet, and enables Save only then', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe' });
    await open();
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    const path = await screen.findByLabelText('Path to Claude Code');
    await userEvent.clear(path);
    await userEvent.type(path, 'D:\other\claude.exe');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled();
    expect(screen.getByRole('note')).toHaveTextContent('Not saved yet: Program path changed from C:\bin\claude.exe to D:\other\claude.exe');
  });

  it('says plainly when the settings could not be saved, in the same place', async () => {
    api.saveSettings.mockRejectedValue(new Error('That program was not found.'));
    await open();
    await userEvent.click(screen.getByRole('button', { name: /Select Claude Code|Selected Claude Code/ }));
    await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:\missing\claude.exe');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    const toast = await screen.findByRole('alert');
    expect(toast).toHaveTextContent('Settings not saved');
    expect(toast).toHaveTextContent('That program was not found.');
    expect(screen.getByRole('list', { name: 'What could not be saved' })).toHaveTextContent('Program path set to C:\missing\claude.exe');
    expect(toast).toHaveTextContent('Nothing was changed. Your earlier settings are still in use.');
  });

  it('closes the message by itself after 10 seconds when it was not closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      api.saveSettings.mockResolvedValue({ agentId: 'claude', executablePath: 'C:\bin\claude.exe', wsl: null, camundaVersion: null });
      await open();
      await userEvent.click(screen.getByRole('button', { name: /Select Claude Code|Selected Claude Code/ }));
      await userEvent.type(screen.getByLabelText('Path to Claude Code'), 'C:\bin\claude.exe');
      await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
      expect(await screen.findByText('Settings saved')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(screen.getByText('Settings saved')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(1_500);
      await waitFor(() => expect(screen.queryByText('Settings saved')).not.toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the models the CLI offers in a dropdown on the page, and saves the one that is picked at once', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    api.agentModels.mockResolvedValue({ models: [{ id: 'opus', label: 'Opus (latest)' }, { id: 'sonnet', label: 'Sonnet (latest)' }], efforts: ['low', 'medium', 'high'] });
    api.saveSettings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe', model: 'sonnet' });
    await open();
    const select = await screen.findByRole('combobox', { name: 'Model for Claude Code' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(["Claude Code's own default", 'Opus (latest) (opus)', 'Sonnet (latest) (sonnet)', 'Another model…']);
    expect(api.agentModels).toHaveBeenCalledWith('claude');
    await userEvent.selectOptions(select, 'sonnet');
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'claude', model: 'sonnet' }));
  });

  it('offers the effort levels the CLI reports, and saves the choice', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    api.agentModels.mockResolvedValue({ models: [{ id: 'opus', label: 'Opus (latest)' }], efforts: ['low', 'medium', 'high'] });
    api.saveSettings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe', effort: 'high' });
    await open();
    const effort = await screen.findByRole('radiogroup', { name: 'Effort' });
    // Exactly the levels the CLI reported, in its order: none are written into Studio.
    expect(within(effort).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Default', 'Low', 'Medium', 'High']);
    await userEvent.click(within(effort).getByRole('radio', { name: 'High' }));
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'claude', effort: 'high' }));
  });

  it('shows other levels when the CLI reports other levels', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    api.agentModels.mockResolvedValue({ models: [], efforts: ['minimal', 'deep'] });
    await open();
    const effort = await screen.findByRole('radiogroup', { name: 'Effort' });
    expect(within(effort).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Default', 'Minimal', 'Deep']);
  });

  it('says there is nothing to choose when the CLI has no effort setting', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    await open();
    expect(await screen.findByText('Claude Code has no effort setting, so there is nothing to choose here.')).toBeInTheDocument();
  });

  it('puts back the saved values when changes are undone', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    await open();
    const path = await screen.findByLabelText('Path to Claude Code');
    await userEvent.type(path, 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Undo changes' }));
    expect(path).toHaveValue('C:\\bin\\claude.exe');
  });

  it('says plainly when the settings cannot be read', async () => {
    api.settings.mockRejectedValue(new Error('Studio is not responding.'));
    render(<SettingsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio is not responding.');
  });
});

describe('SettingsPage model providers section', () => {
  it('has its own section, and saving the coding agent form leaves it alone', async () => {
    await open();
    expect(await screen.findByRole('heading', { name: 'AI model providers' })).toBeInTheDocument();
    expect(api.modelProviders).toHaveBeenCalled();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });
});

describe('SettingsPage while an agent is working', () => {
  const saved = { ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe', effort: 'low' };
  const prepare = (working: string[]) => {
    api.settings.mockResolvedValue(saved);
    api.installedAgents.mockResolvedValue({ installed: ['claude', 'codex'] });
    api.agentModels.mockResolvedValue({ models: [], efforts: ['low', 'medium', 'high'] });
    api.agentsWorking.mockResolvedValue({ working });
  };

  it('locks the other CLIs, the model and the effort, and says which project the agent is working on', async () => {
    prepare(['interview-check']);
    await open();
    expect(await screen.findByRole('status', { name: '' })).toHaveTextContent('locked while the agent is working on interview-check');
    expect(screen.getByRole('button', { name: 'Select Codex' })).toBeDisabled();
    expect(await screen.findByRole('radio', { name: /high/i })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /low/i })).toBeDisabled();
  });

  it('leaves everything changeable when no agent is working', async () => {
    prepare([]);
    await open();
    expect(screen.getByRole('button', { name: 'Select Codex' })).toBeEnabled();
    expect(await screen.findByRole('radio', { name: /high/i })).toBeEnabled();
    expect(screen.queryByText(/locked while the agent is working/)).not.toBeInTheDocument();
  });
});

describe('SettingsPage model name field', () => {
  it('says a model name with a space is not valid and does not save it', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe', model: 'sonnet' });
    api.agentModels.mockResolvedValue({ models: [{ id: 'opus', label: 'Opus' }], efforts: [] });
    await open();
    const input = await screen.findByLabelText('Model name for Claude Code');
    await userEvent.clear(input);
    await userEvent.type(input, 'sonnet 5.5');
    expect(await screen.findByRole('alert')).toHaveTextContent('has no spaces');
    await userEvent.tab();
    expect(api.saveSettings).not.toHaveBeenCalled();
    await userEvent.clear(input);
    await userEvent.type(input, 'claude-sonnet-5-5');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('SettingsPage model dropdown text', () => {
  it('shows each model with its version and description, and a saved full id as the entry it stands for', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\bin\claude.exe', model: 'claude-sonnet-5-5' });
    api.agentModels.mockResolvedValue({ models: [
      { id: 'default', label: 'Default (recommended)', description: 'Sonnet 5.5 · Efficient for routine tasks', resolved: 'claude-sonnet-5-5' },
      { id: 'opus', label: 'Opus 5.5', description: 'For complex work and everyday tasks', resolved: 'claude-opus-5-5' },
      { id: 'sonnet', label: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', resolved: 'claude-sonnet-5-5' },
    ], efforts: ['low', 'high'] });
    await open();
    const select = await screen.findByRole('combobox', { name: 'Model for Claude Code' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
      "Claude Code's own default", 'Default (recommended) — Sonnet 5.5 · Efficient for routine tasks', 'Opus 5.5 — For complex work and everyday tasks', 'Sonnet 5.5 — Most efficient for simpler tasks', 'Another model…',
    ]);
    expect(select).toHaveValue('sonnet');
    expect(screen.queryByLabelText('Model name for Claude Code')).not.toBeInTheDocument();
  });
});
