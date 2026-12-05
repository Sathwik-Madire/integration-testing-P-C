// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  config: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), testAgent: vi.fn(), camunda: vi.fn(), detectAgent: vi.fn(), installedAgents: vi.fn().mockResolvedValue({ installed: [] }), agentsWorking: vi.fn().mockResolvedValue({ working: [] }), agentModels: vi.fn().mockResolvedValue({ models: [], efforts: [] }), doctor: vi.fn(), skills: vi.fn(),
  organization: vi.fn(), limits: vi.fn(), modelProviders: vi.fn(), providerKeys: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn(),
  checkMigrationSource: vi.fn(), checkMigrationName: vi.fn(), checkMigrationFiles: vi.fn(), startMigration: vi.fn(), projects: vi.fn(), deleteProject: vi.fn(),
}));
vi.mock('../api/client', () => ({ api }));

import { Composer } from '../components/Composer';
import { MigrationPage } from '../components/MigrationPage';
import { NewProject } from '../components/NewProject';
import { ProjectsPage } from '../components/ProjectsPage';
import { SettingsPage } from '../components/SettingsPage';
import { forgetProject } from './pages';
import { getSlice, setSlice } from './store';

const AGENTS = [
  { id: 'claude', label: 'Claude Code', verified: true, supportsWsl: true, findHelp: { windows: ['x'], macos: ['x'], linux: ['x'] } },
  { id: 'codex', label: 'Codex', verified: false, supportsWsl: true, findHelp: { windows: ['x'], macos: ['x'], linux: ['x'] } },
];
const NOTHING = { agentId: null, executablePath: null, wsl: null, camundaVersion: null };
const ok = (name: string) => ({ name, verdict: 'ok', findings: [], looksLikeBrd: null });
const check = async (files: File[]) => ({ requirements: files.map((f) => ok(f.name)), organization: [] });

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  URL.createObjectURL = vi.fn(() => 'blob:test/1');
  URL.revokeObjectURL = vi.fn();
});

beforeEach(() => {
  vi.resetAllMocks();
  URL.createObjectURL = vi.fn(() => 'blob:test/1');
  URL.revokeObjectURL = vi.fn();
  window.location.hash = '';
  api.limits.mockResolvedValue({ extensions: ['.pdf', '.md', '.png'], organizationExtensions: {}, migrationExtensions: ['.bpmn'], maxFiles: 5, maxLibraryFiles: 100, maxFileMb: 25, bundle: { extension: '.zip', maxMb: 100, maxEntries: 500, maxTotalMb: 200, maxEntryMb: 25, maxRatio: 100, maxDepth: 6 } });
  api.suggestTitle.mockResolvedValue({ title: null });
  api.checkDocuments.mockImplementation(check);
  api.checkMigrationFiles.mockImplementation(check);
  api.config.mockResolvedValue({
    engines: [
      { id: 'camunda', label: 'Camunda', versions: ['8.8', '8.9', '8.10'].map((id) => ({ id, label: id })), defaultVersion: '8.9', ownPage: false, agentic: null },
      { id: 'migration', label: 'Migration', versions: ['8.8', '8.9', '8.10'].map((id) => ({ id, label: id })), defaultVersion: '8.9', ownPage: true },
    ],
    agents: AGENTS, selectedAgent: 'claude',
  });
  api.settings.mockResolvedValue(NOTHING);
  api.skills.mockResolvedValue({ dir: '.claude/skills', count: 1, expected: 1, state: 'ready' });
  api.installedAgents.mockResolvedValue({ installed: [] });
  api.agentsWorking.mockResolvedValue({ working: [] });
  api.agentModels.mockResolvedValue({ models: [], efforts: [] });
  api.camunda.mockResolvedValue({ versions: [{ id: '8.9', label: '8.9' }], defaultVersion: '8.9', installs: [] });
  api.doctor.mockResolvedValue({ verdict: 'ready', headline: 'This computer is ready.', checks: [] });
  api.organization.mockResolvedValue({ groups: [] });
  api.modelProviders.mockResolvedValue({ providers: [] });
  api.providerKeys.mockResolvedValue({});
  api.checkMigrationSource.mockResolvedValue({ ok: true, kind: 'folder', processes: 1, decisions: 0, forms: 0, projectFiles: 0, truncated: false, title: null, message: 'Found.' });
  api.checkMigrationName.mockResolvedValue({ slug: 'x', available: true, message: '' });
});

const png = () => new File([new Uint8Array([1, 2, 3])], 'flow.png', { type: 'image/png' });

describe('New project keeps its place', () => {
  it('restores the chosen file with its check, the name and the open preview after leaving and coming back', async () => {
    const first = render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), png());
    await screen.findByText('Looks fine');
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan approval');
    await userEvent.click(screen.getByRole('button', { name: 'Preview flow.png' }));
    expect(screen.getByRole('region', { name: 'Preview of flow.png' })).toBeInTheDocument();
    first.unmount();
    api.checkDocuments.mockClear();

    render(<NewProject />);
    const list = screen.getByRole('list', { name: 'Selected files' });
    expect(within(list).getByText('flow.png')).toBeInTheDocument();
    expect(screen.getByText('Looks fine')).toBeInTheDocument();
    expect(screen.getByLabelText('Project name')).toHaveValue('Loan approval');
    expect(screen.getByRole('region', { name: 'Preview of flow.png' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled();
    // The file is not sent for checking a second time.
    await new Promise((r) => setTimeout(r, 250));
    expect(api.checkDocuments).not.toHaveBeenCalled();
  });

  it('keeps a typed name as typed: it is not replaced by a later suggestion', async () => {
    api.suggestTitle.mockResolvedValue({ title: 'From the file' });
    const first = render(<NewProject />);
    await userEvent.type(screen.getByLabelText('Project name'), 'Mine');
    first.unmount();
    render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), new File(['# T'], 'brd.md'));
    await screen.findByText('Looks fine');
    expect(api.suggestTitle).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Project name')).toHaveValue('Mine');
  });

  it('forgets everything once the project is created', async () => {
    api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
    const first = render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), new File(['x'], 'brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalled());
    first.unmount();
    render(<NewProject />);
    expect(screen.queryByRole('list', { name: 'Selected files' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Project name')).toHaveValue('');
  });

  it('forgets everything on Cancel', async () => {
    const first = render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), new File(['x'], 'brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await userEvent.click(screen.getByRole('link', { name: 'Cancel' }));
    first.unmount();
    render(<NewProject />);
    expect(screen.queryByRole('list', { name: 'Selected files' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Project name')).toHaveValue('');
  });

  it('drops a removed file from the kept state', async () => {
    const first = render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), new File(['x'], 'brd.pdf'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove brd.pdf' }));
    first.unmount();
    render(<NewProject />);
    expect(screen.queryByRole('list', { name: 'Selected files' })).not.toBeInTheDocument();
  });

  it('writes the name to session storage but never the file', async () => {
    render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), new File(['secret body'], 'brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    const stored = Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '').join('\n');
    expect(stored).toContain('Loan');
    expect(stored).not.toContain('secret body');
  });
});

describe('Migration keeps its place', () => {
  it('restores the source choice, uploaded files, version, name and flags', async () => {
    const first = render(<MigrationPage />);
    await userEvent.click(screen.getByRole('radio', { name: 'Upload files' }));
    await userEvent.upload(screen.getByLabelText('Choose Camunda 7 files'), new File(['<x/>'], 'order.bpmn'));
    await screen.findByText('Looks fine');
    await userEvent.click(await screen.findByRole('radio', { name: '8.10' }));
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Orders');
    await userEvent.click(screen.getByLabelText('Approve each stage myself'));
    await userEvent.click(screen.getByLabelText('Also propose improvements'));
    first.unmount();

    render(<MigrationPage />);
    expect(screen.getByRole('radio', { name: 'Upload files' })).toBeChecked();
    expect(within(screen.getByRole('list', { name: 'Selected files' })).getByText('order.bpmn')).toBeInTheDocument();
    expect(await screen.findByRole('radio', { name: '8.10' })).toBeChecked();
    expect(screen.getByLabelText('Name of the new solution')).toHaveValue('Orders');
    expect(screen.getByLabelText('Approve each stage myself')).not.toBeChecked();
    expect(screen.getByLabelText('Also propose improvements')).toBeChecked();
  });

  it('restores a typed folder path and forgets it once the migration starts', async () => {
    api.startMigration.mockResolvedValue({ slug: 'orders' });
    const first = render(<MigrationPage />);
    await userEvent.type(screen.getByLabelText('Folder or file path'), 'C:\\old');
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Orders');
    first.unmount();
    const second = render(<MigrationPage />);
    expect(screen.getByLabelText('Folder or file path')).toHaveValue('C:\\old');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start migration' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Start migration' }));
    await waitFor(() => expect(api.startMigration).toHaveBeenCalled());
    second.unmount();
    render(<MigrationPage />);
    expect(screen.getByLabelText('Folder or file path')).toHaveValue('');
  });
});

describe('Composer keeps its place per project', () => {
  const handlers = () => ({ onSend: vi.fn().mockResolvedValue(undefined), onStop: vi.fn(), onClear: vi.fn().mockResolvedValue(undefined), onAddFiles: vi.fn().mockResolvedValue(undefined) });
  const box = () => screen.getByLabelText(/^Message to /);

  it('restores the unsent text and the files waiting to be added, separately for each project', async () => {
    const a = render(<Composer engine="camunda" busy={false} draftKey="loan" {...handlers()} />);
    await userEvent.type(box(), 'Add a refund step');
    await userEvent.upload(screen.getByLabelText('Add requirement files'), new File(['x'], 'extra.md'));
    await screen.findByText('Looks fine');
    a.unmount();
    const other = render(<Composer engine="camunda" busy={false} draftKey="orders" {...handlers()} />);
    expect(box()).toHaveValue('');
    expect(screen.queryByRole('group', { name: 'Files to add' })).not.toBeInTheDocument();
    other.unmount();
    render(<Composer engine="camunda" busy={false} draftKey="loan" {...handlers()} />);
    expect(box()).toHaveValue('Add a refund step');
    expect(within(screen.getByRole('group', { name: 'Files to add' })).getByText('extra.md')).toBeInTheDocument();
  });

  it('forgets the text once it is sent', async () => {
    const a = render(<Composer engine="camunda" busy={false} draftKey="loan" {...handlers()} />);
    await userEvent.type(box(), 'Go');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    await waitFor(() => expect(box()).toHaveValue(''));
    a.unmount();
    render(<Composer engine="camunda" busy={false} draftKey="loan" {...handlers()} />);
    expect(box()).toHaveValue('');
  });

  it('forgets the drafts of a project that was deleted', async () => {
    const a = render(<Composer engine="camunda" busy={false} draftKey="loan" {...handlers()} />);
    await userEvent.type(box(), 'Hello');
    a.unmount();
    forgetProject('loan');
    render(<Composer engine="camunda" busy={false} draftKey="loan" {...handlers()} />);
    expect(box()).toHaveValue('');
  });
});

describe('Settings keeps unsaved edits', () => {
  it('restores an edited path and a chosen agent as unsaved, and Undo still returns to the saved ones', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    const first = render(<SettingsPage />);
    const path = await screen.findByLabelText('Path to Claude Code');
    await userEvent.clear(path);
    await userEvent.type(path, 'D:\\other\\claude.exe');
    first.unmount();

    render(<SettingsPage />);
    expect(await screen.findByLabelText('Path to Claude Code')).toHaveValue('D:\\other\\claude.exe');
    const undo = screen.getByRole('button', { name: 'Undo changes' });
    expect(undo).toBeEnabled();
    await userEvent.click(undo);
    expect(screen.getByLabelText('Path to Claude Code')).toHaveValue('C:\\bin\\claude.exe');
    expect(screen.getByRole('button', { name: 'Undo changes' })).toBeDisabled();
  });

  it('forgets the unsaved edits once saved', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\bin\\claude.exe' });
    api.saveSettings.mockImplementation(async (s: unknown) => s);
    const first = render(<SettingsPage />);
    const path = await screen.findByLabelText('Path to Claude Code');
    await userEvent.clear(path);
    await userEvent.type(path, 'D:\\new.exe');
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Settings saved.');
    first.unmount();
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'D:\\new.exe' });
    render(<SettingsPage />);
    expect(await screen.findByLabelText('Path to Claude Code')).toHaveValue('D:\\new.exe');
    expect(screen.getByRole('button', { name: 'Undo changes' })).toBeDisabled();
  });
});

describe('Pages show what they already know while they refresh', () => {
  const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
    return { promise, resolve, reject };
  };
  const project = (name: string) => ({ slug: name.toLowerCase(), name, engine: 'camunda', createdAt: '2026-01-01', currentStage: 'Plan', done: 0, total: 11, run: 'idle', needsYou: false });

  it('shows the last project list at once on a second visit, says it is updating, then shows the fresh list', async () => {
    api.projects.mockResolvedValue([project('Loan')]);
    const first = render(<ProjectsPage />);
    await screen.findByText('Loan');
    first.unmount();
    const next = deferred<unknown[]>();
    api.projects.mockReturnValue(next.promise);
    render(<ProjectsPage />);
    expect(screen.getByText('Loan')).toBeInTheDocument();
    expect(screen.queryByText('Loading projects…')).not.toBeInTheDocument();
    expect(await screen.findByText('Updating…')).toBeInTheDocument();
    next.resolve([project('Loan'), project('Orders')]);
    expect(await screen.findByText('Orders')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Updating…')).not.toBeInTheDocument());
  });

  it('keeps the last list and says plainly that it could not be refreshed when the refresh fails', async () => {
    api.projects.mockResolvedValue([project('Loan')]);
    const first = render(<ProjectsPage />);
    await screen.findByText('Loan');
    first.unmount();
    api.projects.mockRejectedValue(new Error('Studio is not answering.'));
    render(<ProjectsPage />);
    expect(screen.getByText('Loan')).toBeInTheDocument();
    expect(await screen.findByText(/Could not refresh the list/)).toBeInTheDocument();
    expect(screen.getByText('Loan')).toBeInTheDocument();
  });

  it('shows the settings form on the second visit without Loading', async () => {
    api.settings.mockResolvedValue({ ...NOTHING, agentId: 'claude', executablePath: 'C:\\a.exe' });
    const first = render(<SettingsPage />);
    await screen.findByLabelText('Path to Claude Code');
    first.unmount();
    api.settings.mockReturnValue(new Promise(() => undefined));
    api.config.mockReturnValue(new Promise(() => undefined));
    render(<SettingsPage />);
    expect(screen.queryByText('Loading your settings…')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Path to Claude Code')).toHaveValue('C:\\a.exe');
  });

  it('deleting a project forgets its drafts', async () => {
    api.projects.mockResolvedValue([project('Loan')]);
    api.deleteProject.mockResolvedValue({ deleted: true });
    setSlice('composer/loan/text', 'half a thought', { persist: true });
    render(<ProjectsPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Loan' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, delete permanently' }));
    await waitFor(() => expect(api.deleteProject).toHaveBeenCalledWith('loan', true));
    await waitFor(() => expect(getSlice('composer/loan/text', 'gone', { persist: true })).toBe('gone'));
  });
});
