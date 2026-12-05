// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  config: vi.fn(), limits: vi.fn(), checkMigrationSource: vi.fn(), checkMigrationName: vi.fn(), checkMigrationFiles: vi.fn(), startMigration: vi.fn(),
}));
vi.mock('../api/client', () => ({ api }));

import { CHECK_DELAY_MS, MigrationPage } from './MigrationPage';
import { useWaitBudget } from '../test-wait';

const found = { ok: true, kind: 'folder', processes: 2, decisions: 0, forms: 0, projectFiles: 1, truncated: false, title: 'Invoice Approval', message: 'Found 2 process models and 1 project file.' };

// The page checks a typed path or name only after typing pauses for CHECK_DELAY_MS; the check's answer then re-renders the form, and typing a path with
// userEvent alone takes seconds under load. The wait budget is derived from the page's own delay (see test-wait.ts for why a longer budget is safe).
useWaitBudget(CHECK_DELAY_MS * 20);

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  api.config.mockResolvedValue({
    engines: [
      { id: 'camunda', label: 'Camunda', runtimes: [], versions: [], defaultVersion: null, ownPage: false },
      { id: 'migration', label: 'Migration', runtimes: [], versions: ['8.8', '8.9', '8.10'].map((id) => ({ id, label: id })), defaultVersion: '8.9', ownPage: true },
    ],
    agents: [], selectedAgent: 'claude',
  });
  api.limits.mockResolvedValue({ extensions: ['.pdf'], organizationExtensions: {}, migrationExtensions: ['.bpmn', '.dmn', '.java', '.zip'], maxFiles: 5, maxLibraryFiles: 100, maxFileMb: 25, bundle: { extension: '.zip', maxMb: 100, maxEntries: 500, maxTotalMb: 200, maxEntryMb: 25, maxRatio: 100, maxDepth: 6 } });
  api.checkMigrationSource.mockResolvedValue(found);
  api.checkMigrationName.mockResolvedValue({ slug: 'invoice-approval', available: true, message: '' });
  api.checkMigrationFiles.mockImplementation(async (files: File[]) => ({ requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })), organization: [] }));
  api.startMigration.mockResolvedValue({ slug: 'invoice-approval' });
});

const start = () => screen.getByRole('button', { name: 'Start migration' });
const pathBox = () => screen.getByLabelText('Folder or file path');

describe('MigrationPage', () => {
  it('explains what migration does and does not do, and starts with sensible defaults', async () => {
    render(<MigrationPage />);
    expect(screen.getByRole('heading', { name: 'Migrate to Camunda 8' })).toBeInTheDocument();
    expect(screen.getByText(/never moves running cases or history, and never deploys anywhere, unless you ask for it/)).toBeInTheDocument();
    expect(screen.getByText(/job worker, a ready-made connector or a custom connector/)).toBeInTheDocument();
    expect(screen.getByText(/only read, never changed/)).toBeInTheDocument();
    expect(screen.getByLabelText('Approve each stage myself')).toBeChecked();
    expect(screen.getByLabelText('Also propose improvements')).not.toBeChecked();
    expect(await screen.findByRole('radio', { name: '8.9' })).toBeChecked();
    expect(start()).toBeDisabled();
  });

  it('offers the target versions the server lists, and says the tests need 8.9 or later', async () => {
    render(<MigrationPage />);
    const group = await screen.findByRole('radiogroup', { name: 'Camunda version' });
    expect(within(group).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['8.8', '8.9', '8.10']);
    expect(screen.getByText(/Moving the tests needs Camunda 8.9 or later/)).toBeInTheDocument();
    await userEvent.click(within(group).getByRole('radio', { name: '8.10' }));
    expect(within(group).getByRole('radio', { name: '8.10' })).toBeChecked();
  });

  it('checks the path in plain words, offers the project title as the name and then allows starting', async () => {
    render(<MigrationPage />);
    await userEvent.type(pathBox(), 'C:\\work\\invoice');
    expect(await screen.findByText('Found 2 process models and 1 project file.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Name of the new solution')).toHaveValue('Invoice Approval'));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(api.checkMigrationSource).toHaveBeenLastCalledWith('C:\\work\\invoice');
  });

  it('shows why a path cannot be used and keeps Start disabled', async () => {
    api.checkMigrationSource.mockResolvedValue({ ...found, ok: false, processes: 0, title: null, message: 'That folder or file does not exist on this computer.' });
    render(<MigrationPage />);
    await userEvent.type(pathBox(), 'C:\\nowhere');
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Invoice');
    expect(await screen.findByRole('alert')).toHaveTextContent('That folder or file does not exist on this computer.');
    expect(pathBox()).toHaveAttribute('aria-invalid', 'true');
    expect(start()).toBeDisabled();
  });

  it('shows a name that is taken and keeps Start disabled', async () => {
    api.checkMigrationName.mockResolvedValue({ slug: 'invoice', available: false, message: 'A project with this name already exists. Choose another name.' });
    render(<MigrationPage />);
    await userEvent.type(pathBox(), 'C:\\work\\invoice');
    await screen.findByText(found.message);
    await userEvent.clear(screen.getByLabelText('Name of the new solution'));
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Invoice');
    expect(await screen.findByText('A project with this name already exists. Choose another name.')).toBeInTheDocument();
    expect(start()).toBeDisabled();
  });

  it('changes the approval wording when automatic approval is chosen', async () => {
    render(<MigrationPage />);
    expect(screen.getByText('Studio stops after each stage and waits for your approval.')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Approve each stage myself'));
    expect(screen.getByText(/approves automatically where there is nothing wrong\. Problems and open decisions still stop and ask you\./)).toBeInTheDocument();
  });

  it('starts with the answers given and opens the new project', async () => {
    render(<MigrationPage />);
    await userEvent.type(pathBox(), 'C:\\work\\invoice');
    await waitFor(() => expect(start()).toBeEnabled());
    await userEvent.click(screen.getByRole('radio', { name: '8.10' }));
    await userEvent.click(screen.getByLabelText('Approve each stage myself'));
    await userEvent.click(screen.getByLabelText('Also propose improvements'));
    await userEvent.click(start());
    await waitFor(() => expect(api.startMigration).toHaveBeenCalledWith({ name: 'Invoice Approval', target: '8.10', auto: true, optimize: true, sourcePath: 'C:\\work\\invoice' }));
    expect(window.location.hash).toBe('#/p/invoice-approval');
  });

  it('shows the reason when starting fails and lets the person try again', async () => {
    api.startMigration.mockRejectedValue(new Error('A project with this name already exists. Choose another name.'));
    render(<MigrationPage />);
    await userEvent.type(pathBox(), 'C:\\work\\invoice');
    await waitFor(() => expect(start()).toBeEnabled());
    await userEvent.click(start());
    expect(await screen.findByText('A project with this name already exists. Choose another name.', { selector: 'p[role="alert"]' })).toBeInTheDocument();
    expect(start()).toBeEnabled();
  });

  it('takes uploaded files instead, checked like every upload, and sends them', async () => {
    render(<MigrationPage />);
    await userEvent.click(screen.getByRole('radio', { name: 'Upload files' }));
    expect(screen.queryByLabelText('Folder or file path')).not.toBeInTheDocument();
    expect(await screen.findByText(/BPMN, DMN, JAVA, ZIP\. Up to 100 files, 25 MB each\. A zip of the whole project: one at a time, up to 100 MB\./)).toBeInTheDocument();
    const file = new File(['<x/>'], 'invoice.bpmn');
    await userEvent.upload(screen.getByLabelText('Choose Camunda 7 files'), file);
    await screen.findByText('Looks fine');
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Invoice');
    await waitFor(() => expect(start()).toBeEnabled());
    await userEvent.click(start());
    await waitFor(() => expect(api.startMigration).toHaveBeenCalledWith(expect.objectContaining({ name: 'Invoice', auto: false, files: [file], acknowledged: [] })));
    expect(api.startMigration.mock.calls[0][0]).not.toHaveProperty('sourcePath');
  });

  it('takes a zip of the whole project: offers it in the picker, says what will be added and what is left out, and sends it', async () => {
    api.checkMigrationFiles.mockResolvedValue({
      requirements: [{
        name: 'project.zip', verdict: 'ok', looksLikeBrd: null, findings: [],
        bundle: {
          entries: [
            { path: 'app/pom.xml', size: 10, type: 'document', verdict: 'ok', findings: [] },
            { path: 'app/src/main/resources/invoice.bpmn', size: 20, type: 'document', verdict: 'ok', findings: [] },
          ],
          ignored: [{ path: 'app/target/x.bpmn', reason: 'a build or tool folder, not part of the project' }], ignoredCount: 1,
          counts: { documents: 2, text: 0, images: 0 }, keptCount: 2, totalBytes: 30, topFolder: 'app', suggestedName: 'app',
        },
      }],
      organization: [],
    });
    render(<MigrationPage />);
    await userEvent.click(screen.getByRole('radio', { name: 'Upload files' }));
    expect(await screen.findByText(/BPMN, DMN, JAVA, ZIP\./)).toBeInTheDocument();
    expect(screen.getByLabelText('Choose Camunda 7 files')).toHaveAttribute('accept', '.bpmn,.dmn,.java,.zip');
    const zip = new File(['PK'], 'project.zip');
    await userEvent.upload(screen.getByLabelText('Choose Camunda 7 files'), zip);
    // The kinds line is in project words, not PDF or Word documents or images.
    // Shown once for the eye and once in the screen-reader announcement.
    expect((await screen.findAllByText(/2 files will be added/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/2 project files · .* · 1 left out/)).toBeInTheDocument();
    expect(screen.queryByText(/PDF or Word/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Left out: 1 file/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Invoice');
    await waitFor(() => expect(start()).toBeEnabled());
    await userEvent.click(start());
    await waitFor(() => expect(api.startMigration).toHaveBeenCalledWith(expect.objectContaining({ name: 'Invoice', files: [zip] })));
  });

  it('keeps Start disabled while an uploaded file is blocked', async () => {
    api.checkMigrationFiles.mockResolvedValue({ requirements: [{ name: 'a.bpmn', verdict: 'block', looksLikeBrd: null, findings: [{ id: 'dangerous-file', severity: 'block', message: 'Not accepted.' }] }], organization: [] });
    render(<MigrationPage />);
    await userEvent.click(screen.getByRole('radio', { name: 'Upload files' }));
    await userEvent.upload(screen.getByLabelText('Choose Camunda 7 files'), new File(['x'], 'a.bpmn'));
    await userEvent.type(screen.getByLabelText('Name of the new solution'), 'Invoice');
    await screen.findByText('Blocked');
    expect(start()).toBeDisabled();
  });

  it('shows nothing technical on the page', async () => {
    const { container } = render(<MigrationPage />);
    await screen.findByRole('radio', { name: '8.9' });
    expect(container.textContent).not.toMatch(/--auto|--optimize|--target|slug|engine|stage id|json|terminal|command|\.bpmn|pom\.xml|log|token|agent/i);
  });

  it('names every control, groups related choices and announces results politely', async () => {
    const { container } = render(<MigrationPage />);
    await screen.findByRole('radio', { name: '8.9' });
    for (const control of container.querySelectorAll<HTMLInputElement>('input:not([hidden])')) {
      expect(control.labels?.length || control.getAttribute('aria-label'), control.outerHTML).toBeTruthy();
    }
    expect(screen.getAllByRole('radiogroup').map((g) => g.getAttribute('aria-label'))).toEqual(['Where your Camunda 7 project is', 'Camunda version']);
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    await userEvent.type(pathBox(), 'C:\work');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Found 2 process models'));
    expect(pathBox()).toHaveAccessibleDescription(/Found 2 process models/);
  });
});
