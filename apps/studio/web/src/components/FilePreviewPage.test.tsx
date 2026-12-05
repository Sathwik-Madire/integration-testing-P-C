// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentReport } from '../../../shared/types';

const api = vi.hoisted(() => ({ config: vi.fn(), limits: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { FAKE_CONFIG } from '../test-engines';
import { NewProject } from './NewProject';

/** Renders the page and chooses an engine, which Create needs. */
async function renderNew() {
  const view = render(<NewProject />);
  return view;
}

const picker = () => screen.getByLabelText('Choose requirements files') as HTMLInputElement;
const preview = (name: string) => screen.getByRole('button', { name: `Preview ${name}` });
const region = (name: string) => screen.queryByRole('region', { name: `Preview of ${name}` });
const next = () => screen.getByRole('complementary', { name: 'What happens next' });
const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

let revoked: string[];
beforeEach(() => {
  vi.clearAllMocks();
  api.config.mockResolvedValue(FAKE_CONFIG);
  revoked = [];
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:t/${++n}`);
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  api.limits.mockResolvedValue({
    extensions: ['.pdf', '.md', '.png', '.docx', '.tiff'], organizationExtensions: {}, maxFiles: 5, maxFileMb: 25,
    bundle: { extension: '.zip', maxMb: 100, maxEntries: 500, maxTotalMb: 200, maxEntryMb: 25, maxRatio: 100, maxDepth: 6 },
  });
  api.suggestTitle.mockResolvedValue({ title: null });
  api.checkDocuments.mockImplementation(async (files: File[]) => ({
    requirements: files.map((f): DocumentReport => {
      if (f.name === 'bad.pdf') return { name: f.name, verdict: 'block', findings: [{ id: 'x', severity: 'block', message: 'Blocked.' }], looksLikeBrd: null };
      if (f.name.endsWith('.zip')) {
        return {
          name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null,
          bundle: {
            entries: [{ path: 'Loan/brd.md', size: 2048, type: 'text', verdict: 'ok', findings: [] }, { path: 'Loan/flow.png', size: 4096, type: 'image', verdict: 'ok', findings: [] }],
            ignored: [], ignoredCount: 0, counts: { documents: 0, text: 1, images: 1 }, keptCount: 2, totalBytes: 6144, topFolder: 'Loan', suggestedName: 'Loan',
          },
        };
      }
      return { name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null };
    }),
    organization: [],
  }));
});

async function add(...files: File[]) {
  await renderNew();
  await userEvent.upload(picker(), files);
  await waitFor(() => expect(screen.getAllByText(/Looks fine|Blocked/).length).toBeGreaterThan(0));
}

describe('New project: preview', () => {
  it('opens the preview in the right column and moves What happens next below the project name', async () => {
    await add(new File(['x'], 'notes.md'));
    const create = screen.getByRole('button', { name: 'Create project' });
    // Closed: What happens next follows the buttons, on the right.
    expect(before(create, next())).toBe(true);
    await userEvent.click(preview('notes.md'));
    expect(region('notes.md')).toBeInTheDocument();
    const name = screen.getByLabelText('Project name');
    expect(before(name, next())).toBe(true);
    expect(before(next(), create)).toBe(true);
    expect(before(screen.getByRole('list', { name: 'Selected files' }), region('notes.md') as HTMLElement)).toBe(true);
    expect(before(region('notes.md') as HTMLElement, name)).toBe(true);
  });

  it('closes with the Close button, puts What happens next back, and returns focus to Preview', async () => {
    await add(new File(['x'], 'notes.md'));
    await userEvent.click(preview('notes.md'));
    await userEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(region('notes.md')).not.toBeInTheDocument();
    expect(before(screen.getByRole('button', { name: 'Create project' }), next())).toBe(true);
    expect(preview('notes.md')).toHaveFocus();
  });

  it('closes with Escape and returns focus to the Preview button that opened it', async () => {
    await add(new File(['x'], 'a.md'), new File(['y'], 'b.md'));
    await userEvent.click(preview('b.md'));
    await userEvent.keyboard('{Escape}');
    expect(region('b.md')).not.toBeInTheDocument();
    expect(preview('b.md')).toHaveFocus();
  });

  it('shows one preview at a time and switches when another file is chosen', async () => {
    await add(new File(['x'], 'a.md'), new File(['y'], 'b.png'));
    await userEvent.click(preview('a.md'));
    await userEvent.click(preview('b.png'));
    expect(region('a.md')).not.toBeInTheDocument();
    expect(region('b.png')).toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: /^Preview of/ })).toHaveLength(1);
    expect(preview('b.png')).toHaveAttribute('aria-pressed', 'true');
    expect(preview('a.md')).toHaveAttribute('aria-pressed', 'false');
  });

  it('closes the preview when the previewed file is removed', async () => {
    await add(new File(['x'], 'a.md'), new File(['y'], 'b.md'));
    await userEvent.click(preview('a.md'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove a.md' }));
    expect(screen.queryByRole('region', { name: /^Preview of/ })).not.toBeInTheDocument();
    expect(before(screen.getByRole('button', { name: 'Create project' }), next())).toBe(true);
  });

  it('revokes the object URL when the preview closes', async () => {
    await add(new File(['x'], 'pic.png'));
    await userEvent.click(preview('pic.png'));
    expect(screen.getByRole('img', { name: 'pic.png' })).toHaveAttribute('src', 'blob:t/1');
    await userEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(revoked).toEqual(['blob:t/1']);
  });

  it('says plainly that a Word file or a TIFF cannot be shown', async () => {
    await add(new File(['x'], 'brd.docx'), new File(['x'], 'scan.tiff'));
    await userEvent.click(preview('brd.docx'));
    expect(within(region('brd.docx') as HTMLElement).getByText(/Studio cannot show this kind of file here/)).toBeInTheDocument();
    await userEvent.click(preview('scan.tiff'));
    expect(within(region('scan.tiff') as HTMLElement).getByText(/It is still checked now and read when the plan starts\./)).toBeInTheDocument();
  });

  it('shows only the names inside a zip, with no Preview buttons for it or its files', async () => {
    await add(new File(['PK'], 'brd.zip'));
    expect(screen.queryByRole('button', { name: /^Preview/ })).not.toBeInTheDocument();
    const inside = screen.getByRole('list', { name: 'Files in brd.zip' });
    expect(within(inside).getByText('Loan/brd.md')).toBeInTheDocument();
    expect(within(inside).getByText('Loan/flow.png')).toBeInTheDocument();
    expect(within(inside).queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers no Preview for a blocked file', async () => {
    await add(new File(['x'], 'bad.pdf'), new File(['x'], 'ok.md'));
    expect(screen.queryByRole('button', { name: 'Preview bad.pdf' })).not.toBeInTheDocument();
    expect(preview('ok.md')).toBeInTheDocument();
  });

  it('revokes the object URL when the page goes away', async () => {
    const { unmount } = await renderNew();
    await userEvent.upload(picker(), new File(['x'], 'pic.png'));
    await userEvent.click(await screen.findByRole('button', { name: 'Preview pic.png' }));
    unmount();
    expect(revoked).toEqual(['blob:t/1']);
  });
});
