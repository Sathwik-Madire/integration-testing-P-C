// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), limits: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn(), organization: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { FAKE_CONFIG } from '../test-engines';
import { NEW_PROJECT_ORGANIZATION } from '../state/pages';
import { getSlice, resetStore, setSlice } from '../state/store';
import { NewProject } from './NewProject';

/** Renders the page and chooses an engine, which Create needs. */
async function renderNew() {
  render(<NewProject />);
}

const file = (name: string, content = 'x') => new File([content], name);
const requirementsPicker = () => screen.getByLabelText('Choose requirements files') as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  api.config.mockResolvedValue(FAKE_CONFIG);
  api.limits.mockResolvedValue({ extensions: ['.pdf', '.md'], organizationExtensions: {}, maxFiles: 5, maxFileMb: 25 });
  api.suggestTitle.mockResolvedValue({ title: null });
  // No company files by default: the page then creates the project exactly as it always did.
  api.organization.mockRejectedValue(new Error('no list'));
  api.checkDocuments.mockImplementation(async (files: File[]) => ({
    requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })),
    organization: [],
  }));
});

describe('NewProject', () => {
  it('asks for requirements only, with no organization zone', async () => {
    await renderNew();
    expect(screen.getByText('Drop requirements files here')).toBeInTheDocument();
    expect(screen.queryByText(/organization/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/organization/i)).not.toBeInTheDocument();
    expect(await screen.findByText(/PDF, MD\. Up to 5 files, 25 MB each\./)).toBeInTheDocument();
    expect(requirementsPicker()).toHaveAttribute('accept', '.pdf,.md');
  });

  it('lists a requirements file even though the browser empties the input right after the change', async () => {
    await renderNew();
    const input = requirementsPicker();
    const live: File[] = [file('picked.pdf')];
    Object.defineProperty(input, 'files', { configurable: true, get: () => live });
    Object.defineProperty(input, 'value', { configurable: true, get: () => '', set: () => { live.length = 0; } });
    fireEvent.change(input);
    expect(within(screen.getByRole('list', { name: 'Selected files' })).getByText('picked.pdf')).toBeInTheDocument();
  });

  it('ignores the same file chosen twice and lets one be removed', async () => {
    await renderNew();
    await userEvent.upload(requirementsPicker(), file('brd.pdf'));
    await userEvent.upload(requirementsPicker(), file('brd.pdf'));
    expect(within(screen.getByRole('list', { name: 'Selected files' })).getAllByRole('listitem')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Remove brd.pdf' }));
    expect(screen.queryByRole('list', { name: 'Selected files' })).not.toBeInTheDocument();
  });

  it('creates the project with the requirements and the names chosen to use anyway', async () => {
    api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
    await renderNew();
    await userEvent.upload(requirementsPicker(), file('brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', [expect.objectContaining({ name: 'brd.pdf' })], [], { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } }));
  });
});

describe('NewProject: Organization artifacts for this project', () => {
  const entry = (name: string, kind: 'file' | 'folder' = 'file') => ({ name, kind, fileCount: kind === 'folder' ? 3 : 1, size: 10, addedAt: '2026-10-01T10:00:00Z', check: { verdict: 'ok' as const, findingIds: [] }, projects: [] });
  const library = {
    groups: [
      { id: 'backend-skills', label: 'Backend skills', purpose: 'x', files: [entry('spring', 'folder')] },
      { id: 'frontend', label: 'Frontend', purpose: 'x', files: [entry('brand.css')] },
      { id: 'rules', label: 'Rules', purpose: 'x', files: [entry('naming.md'), entry('security.md')] },
    ],
    projects: [],
  };
  const fillAndCreate = async () => {
    await userEvent.upload(requirementsPicker(), file('brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
  };
  const choices = { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } };

  beforeEach(() => {
    api.organization.mockResolvedValue(library);
    api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
    resetStore();
  });

  it('lists the library with every item chosen at first, in plain words', async () => {
    render(<NewProject />);
    const section = within(await screen.findByRole('group', { name: 'Organization artifacts for this project' }));
    expect(section.getByText("Choose which of your company's files this project should follow. They are read as text and never run.")).toBeInTheDocument();
    expect(section.getAllByRole('checkbox')).toHaveLength(4);
    section.getAllByRole('checkbox').forEach((box) => expect(box).toBeChecked());
    expect(section.getByText('4 of 4 chosen')).toBeInTheDocument();
    expect(section.getByText('folder, 3 files')).toBeInTheDocument();
  });

  it('creates the project with exactly the items left chosen', async () => {
    render(<NewProject />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'security.md' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /^spring/ }));
    expect(screen.getByText('2 of 4 chosen')).toBeInTheDocument();
    await fillAndCreate();
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', [expect.objectContaining({ name: 'brd.pdf' })], [], choices, ['frontend/brand.css', 'rules/naming.md']));
  });

  it('chooses none, and then the project follows none of them', async () => {
    render(<NewProject />);
    await userEvent.click(await screen.findByRole('button', { name: 'Choose none' }));
    expect(screen.getByText('This project follows none of them.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose none' })).toBeDisabled();
    await fillAndCreate();
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', expect.anything(), [], choices, []));
  });

  it('starts with the items a "Create a project with these artifacts" button chose, and drops names that are no longer in the library', async () => {
    setSlice(NEW_PROJECT_ORGANIZATION, ['rules/naming.md', 'rules/gone.md']);
    render(<NewProject />);
    await screen.findByRole('group', { name: 'Organization artifacts for this project' });
    expect(screen.getByRole('checkbox', { name: 'naming.md' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'security.md' })).not.toBeChecked();
    expect(screen.getByText('1 of 4 chosen')).toBeInTheDocument();
    await fillAndCreate();
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan', expect.anything(), [], choices, ['rules/naming.md']));
  });

  it('forgets the choice once the project is created', async () => {
    setSlice(NEW_PROJECT_ORGANIZATION, ['rules/naming.md']);
    render(<NewProject />);
    await screen.findByRole('group', { name: 'Organization artifacts for this project' });
    await fillAndCreate();
    await waitFor(() => expect(api.createProject).toHaveBeenCalled());
    expect(getSlice(NEW_PROJECT_ORGANIZATION, null, { persist: true })).toBeNull();
  });

  it('shows no such section when the library is empty, and creates the project as before when it cannot be listed', async () => {
    api.organization.mockResolvedValue({ groups: library.groups.map((g) => ({ ...g, files: [] })), projects: [] });
    const { unmount } = render(<NewProject />);
    await waitFor(() => expect(api.organization).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: 'Organization artifacts for this project' })).not.toBeInTheDocument();
    unmount();
    api.organization.mockRejectedValue(new Error('down'));
    render(<NewProject />);
    await fillAndCreate();
    await waitFor(() => expect(api.createProject).toHaveBeenLastCalledWith('Loan', expect.anything(), [], choices));
  });
});
