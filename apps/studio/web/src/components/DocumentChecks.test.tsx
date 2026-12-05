// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentReport } from '../../../shared/types';

const api = vi.hoisted(() => ({ config: vi.fn(), limits: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { FAKE_CONFIG } from '../test-engines';
import { NewProject } from './NewProject';

/** Renders the page and chooses an engine, which Create needs. */
async function renderNew() {
  render(<NewProject />);
}

const file = (name: string, content = 'x') => new File([content], name);
const requirementsPicker = () => screen.getByLabelText('Choose requirements files') as HTMLInputElement;
const create = () => screen.getByRole('button', { name: 'Create project' });
const row = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

const fine = (name: string): DocumentReport => ({ name, verdict: 'ok', findings: [], looksLikeBrd: null });
const poem = (name: string): DocumentReport => ({
  name, verdict: 'warn',
  findings: [{ id: 'not-a-brd', severity: 'warn', message: 'This does not look like a requirements document. Not found: objectives, stakeholders, acceptance criteria.' }],
  looksLikeBrd: { score: 0.1, found: ['scope'], missing: ['objectives', 'stakeholders', 'acceptance criteria'] },
});
const token = (name: string): DocumentReport => ({
  name, verdict: 'warn',
  findings: [{ id: 'secret-token', severity: 'warn', message: 'This looks like an access token.', excerpt: 'gh…xy' }],
  looksLikeBrd: null,
});
const macro = (name: string): DocumentReport => ({
  name, verdict: 'block',
  findings: [{ id: 'office-macro-or-embedded', severity: 'block', message: 'This Word file contains a macro.' }],
  looksLikeBrd: null,
});

/** Judges by file name: `poem` and `token` warn, `macro` and `script` block, everything else is fine. */
const judge = (f: File): DocumentReport =>
  f.name.startsWith('poem') ? poem(f.name) : f.name.startsWith('token') ? token(f.name) : f.name.startsWith('macro') || f.name.startsWith('script') ? macro(f.name) : fine(f.name);

beforeEach(() => {
  vi.clearAllMocks();
  api.config.mockResolvedValue(FAKE_CONFIG);
  api.limits.mockResolvedValue({ extensions: ['.pdf', '.md', '.docx'], organizationExtensions: {}, maxFiles: 5, maxFileMb: 25 });
  api.suggestTitle.mockResolvedValue({ title: null });
  api.checkDocuments.mockImplementation(async (files: File[], org: File[] = []) => ({ requirements: files.map(judge), organization: org.map(judge) }));
});

describe('NewProject document checks', () => {
  it('shows Checking while the check runs, then Looks fine, and checks once per selection', async () => {
    let release!: () => void;
    api.checkDocuments.mockImplementationOnce((files: File[]) => new Promise((resolve) => { release = () => resolve({ requirements: files.map(judge), organization: [] }); }));
    await renderNew();
    await userEvent.upload(requirementsPicker(), file('brd.md'));
    expect(within(row('brd.md')).getByText('Checking…')).toBeInTheDocument();
    await waitFor(() => expect(api.checkDocuments).toHaveBeenCalledTimes(1));
    release();
    expect(await within(row('brd.md')).findByText('Looks fine')).toBeInTheDocument();
    expect(api.checkDocuments).toHaveBeenCalledTimes(1);
    expect(api.checkDocuments).toHaveBeenCalledWith([expect.objectContaining({ name: 'brd.md' })], []);
  });

  it('batches files chosen together into one request and does not check a file twice', async () => {
    await renderNew();
    await userEvent.upload(requirementsPicker(), [file('a.md'), file('b.md')]);
    await within(row('b.md')).findByText('Looks fine');
    expect(api.checkDocuments).toHaveBeenCalledTimes(1);
    await userEvent.upload(requirementsPicker(), file('c.md'));
    await within(row('c.md')).findByText('Looks fine');
    expect(api.checkDocuments).toHaveBeenCalledTimes(2);
    expect(api.checkDocuments).toHaveBeenLastCalledWith([expect.objectContaining({ name: 'c.md' })], []);
  });

  it('says Check this for a warned file, with the reasons behind a Details button and what is missing from a BRD', async () => {
    await renderNew();
    await userEvent.upload(requirementsPicker(), file('poem.md'));
    const li = row('poem.md');
    expect(await within(li).findByText('Check this')).toBeInTheDocument();
    const details = within(li).getByRole('button', { name: 'Details for poem.md' });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(within(li).queryByText('This does not look like a requirements document.')).not.toBeInTheDocument();
    await userEvent.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(within(li).getByText('This does not look like a requirements document.')).toBeInTheDocument();
    expect(within(li).getAllByText(/Not found:/)).toHaveLength(1);
    expect(within(li).getByText(/Not found: objectives, stakeholders, acceptance criteria\./)).toBeInTheDocument();
  });

  it('shows a masked sample in monospace', async () => {
    await renderNew();
    await userEvent.upload(requirementsPicker(), file('token.md'));
    await userEvent.click(await screen.findByRole('button', { name: 'Details for token.md' }));
    const sample = screen.getByText('gh…xy');
    expect(sample.tagName).toBe('CODE');
  });

  it('offers Use anyway only for a warned file and never for a blocked one', async () => {
    await renderNew();
    await userEvent.upload(requirementsPicker(), [file('poem.md'), file('macro.docx'), file('brd.md')]);
    await within(row('brd.md')).findByText('Looks fine');
    expect(within(row('poem.md')).getByRole('button', { name: 'Use anyway: poem.md' })).toBeInTheDocument();
    expect(within(row('macro.docx')).queryByRole('button', { name: /anyway/ })).not.toBeInTheDocument();
    expect(within(row('brd.md')).queryByRole('button', { name: /anyway/ })).not.toBeInTheDocument();
    const blocked = row('macro.docx');
    expect(within(blocked).getByText('Blocked')).toBeInTheDocument();
    expect(within(blocked).getByText('This Word file contains a macro.')).toBeInTheDocument();
    expect(within(blocked).getByRole('button', { name: 'Remove macro.docx' })).toBeInTheDocument();
  });

  it('keeps Create disabled while checking, while blocked and while a warning has no OK', async () => {
    await renderNew();
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await userEvent.upload(requirementsPicker(), file('poem.md'));
    expect(create()).toBeDisabled();
    await within(row('poem.md')).findByText('Check this');
    expect(create()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Use anyway: poem.md' }));
    expect(create()).toBeEnabled();
    await userEvent.upload(requirementsPicker(), file('macro.docx'));
    await within(row('macro.docx')).findByText('Blocked');
    expect(create()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove macro.docx' }));
    expect(create()).toBeEnabled();
  });

  it('lets the person take an OK back', async () => {
    await renderNew();
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await userEvent.upload(requirementsPicker(), file('poem.md'));
    await userEvent.click(await screen.findByRole('button', { name: 'Use anyway: poem.md' }));
    expect(create()).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Do not use: poem.md' }));
    expect(create()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Use anyway: poem.md' })).toBeInTheDocument();
  });

  it('sends the acknowledged names when creating', async () => {
    api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
    await renderNew();
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await userEvent.upload(requirementsPicker(), [file('brd.md'), file('poem.md')]);
    await userEvent.click(await screen.findByRole('button', { name: 'Use anyway: poem.md' }));
    await userEvent.click(create());
    await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(1));
    expect(api.createProject).toHaveBeenCalledWith('Loan', [expect.objectContaining({ name: 'brd.md' }), expect.objectContaining({ name: 'poem.md' })], ['poem.md'], { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } });
  });

  it('shows the server sentence and refreshes the results when create is refused', async () => {
    api.createProject.mockRejectedValue(Object.assign(new Error('Cannot upload "brd.md". This Word file contains a macro.'), {
      reports: { requirements: [macro('brd.md')], organization: [] },
    }));
    await renderNew();
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await userEvent.upload(requirementsPicker(), file('brd.md'));
    await within(row('brd.md')).findByText('Looks fine');
    await userEvent.click(create());
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot upload "brd.md". This Word file contains a macro.');
    expect(within(row('brd.md')).getByText('Blocked')).toBeInTheDocument();
    expect(create()).toBeDisabled();
  });

  it('treats a check that could not run as blocked, in plain words', async () => {
    api.checkDocuments.mockRejectedValue(new Error('Studio is not responding. Check that it is still running, then try again.'));
    await renderNew();
    await userEvent.upload(requirementsPicker(), file('brd.md'));
    const li = row('brd.md');
    expect(await within(li).findByText('Blocked')).toBeInTheDocument();
    expect(within(li).getByText('Studio could not check this file, so it was not uploaded.')).toBeInTheDocument();
  });

  it('announces results politely for screen readers', async () => {
    await renderNew();
    await userEvent.upload(requirementsPicker(), [file('brd.md'), file('poem.md')]);
    await within(row('poem.md')).findByText('Check this');
    const live = document.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toMatch(/brd\.md: Looks fine/);
    expect(live.textContent).toMatch(/poem\.md: Check this/);
  });

  it('still lists a picked file when the browser empties the input right after the change', async () => {
    await renderNew();
    const input = requirementsPicker();
    const live: File[] = [file('picked.md')];
    Object.defineProperty(input, 'files', { configurable: true, get: () => live });
    Object.defineProperty(input, 'value', { configurable: true, get: () => '', set: () => { live.length = 0; } });
    fireEvent.change(input);
    expect(screen.getByText('picked.md')).toBeInTheDocument();
    await within(row('picked.md')).findByText('Looks fine');
    expect(api.checkDocuments).toHaveBeenCalledWith([expect.objectContaining({ name: 'picked.md' })], []);
  });

  describe('focus after Remove', () => {
    it('moves to the next file, then the previous, then the Choose files button', async () => {
      await renderNew();
      await userEvent.upload(requirementsPicker(), [file('a.md'), file('b.md'), file('c.md')]);
      await within(row('c.md')).findByText('Looks fine');
      await userEvent.click(screen.getByRole('button', { name: 'Remove a.md' }));
      expect(screen.getByRole('button', { name: 'Remove b.md' })).toHaveFocus();
      await userEvent.click(screen.getByRole('button', { name: 'Remove c.md' }));
      expect(screen.getByRole('button', { name: 'Remove b.md' })).toHaveFocus();
      await userEvent.click(screen.getByRole('button', { name: 'Remove b.md' }));
      const zone = screen.getByText('Drop requirements files here').parentElement!;
      expect(within(zone).getByRole('button', { name: 'Choose files' })).toHaveFocus();
    });
  });
});
