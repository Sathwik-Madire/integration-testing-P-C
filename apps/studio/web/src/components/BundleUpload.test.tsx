// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleEntry, DocumentReport } from '../../../shared/types';

const api = vi.hoisted(() => ({ config: vi.fn(), limits: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { FAKE_CONFIG } from '../test-engines';
import { NewProject } from './NewProject';

/** Renders the page and chooses an engine, which Create needs. */
async function renderNew() {
  render(<NewProject />);
}

const picker = () => screen.getByLabelText('Choose requirements files') as HTMLInputElement;
const zip = (name = 'brd.zip') => new File(['PK'], name);
const row = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

const entry = (path: string, over: Partial<BundleEntry> = {}): BundleEntry => ({ path, size: 2048, type: 'text', verdict: 'ok', findings: [], ...over });
const image = (path: string) => entry(path, { type: 'image', findings: [{ id: 'image-read-by-ai', severity: 'note', message: 'Image, read by the AI when the plan starts.' }] });

function report(name: string, entries: BundleEntry[], over: Partial<DocumentReport> = {}, bundle: Partial<NonNullable<DocumentReport['bundle']>> = {}): DocumentReport {
  const worst = entries.some((e) => e.verdict === 'block') ? 'block' : entries.some((e) => e.verdict === 'warn') ? 'warn' : 'ok';
  return {
    name, verdict: worst, findings: [], looksLikeBrd: null,
    bundle: {
      entries, ignored: [], ignoredCount: 0, counts: { documents: 0, text: entries.filter((e) => e.type === 'text').length, images: entries.filter((e) => e.type === 'image').length },
      keptCount: entries.filter((e) => e.verdict !== 'block').length, totalBytes: entries.length * 2048, topFolder: 'Loan BRD', suggestedName: 'Loan Approval', ...bundle,
    },
    ...over,
  };
}

const limits = {
  extensions: ['.pdf', '.md', '.png'], organizationExtensions: {}, maxFiles: 5, maxFileMb: 25,
  bundle: { extension: '.zip', maxMb: 100, maxEntries: 500, maxTotalMb: 200, maxEntryMb: 25, maxRatio: 100, maxDepth: 6 },
};

function answer(r: DocumentReport) {
  api.checkDocuments.mockImplementation(async (files: File[]) => ({
    requirements: files.map((f) => (f.name.endsWith('.zip') ? { ...r, name: f.name } : { name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })), organization: [],
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  api.config.mockResolvedValue(FAKE_CONFIG);
  api.limits.mockResolvedValue(limits);
  api.suggestTitle.mockResolvedValue({ title: null });
});

describe('New project: a zip of the BRD folder', () => {
  it('says the zone takes documents, images or a zip, with the limits', async () => {
    await renderNew();
    expect(await screen.findByText('Drop requirements, images or a zip of the BRD folder here')).toBeInTheDocument();
    expect(await screen.findByText(/A zip of the BRD folder: one at a time, up to 100 MB, 500 files\./)).toBeInTheDocument();
    await waitFor(() => expect(picker()).toHaveAttribute('accept', '.pdf,.md,.png,.zip'));
  });

  it('lists what is inside in plain words: a count of what will be added, counts by type, each file in reading order with its result, and what is left out', async () => {
    answer(report('brd.zip', [entry('Loan BRD/brd.md'), image('Loan BRD/screens/page-1.png'), image('Loan BRD/screens/page-2.png')], {}, {
      ignored: [{ path: 'Loan BRD/.DS_Store', reason: 'a system file added by the computer that made the zip' }], ignoredCount: 1,
    }));
    await renderNew();
    await userEvent.upload(picker(), zip());
    const inside = await screen.findByRole('region', { name: 'Inside brd.zip' });
    expect(within(inside).getByText('3 files will be added')).toBeInTheDocument();
    expect(within(inside).getByText(/2 images, 1 text or Markdown file/)).toBeInTheDocument();
    expect(within(inside).getByText(/6\.0 KB|6 KB/)).toBeInTheDocument();
    const names = within(within(inside).getByRole('list', { name: 'Files in brd.zip' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(names[0]).toContain('Loan BRD/brd.md');
    expect(names[1]).toContain('Loan BRD/screens/page-1.png');
    expect(names[1]).toContain('Image, read by the AI');
    expect(names[0]).toContain('Looks fine');
    expect(within(inside).getByText(/read by the AI when the plan starts, so Studio cannot check what they say/)).toBeInTheDocument();
    const left = within(inside).getByRole('button', { name: /Left out: 1 file/ });
    expect(left).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(left);
    expect(within(inside).getByText(/Loan BRD\/\.DS_Store/)).toBeInTheDocument();
    expect(within(inside).getByText(/a system file added by the computer that made the zip/)).toBeInTheDocument();
  });

  it('offers the project name read from the zip, never from the zip file name', async () => {
    answer(report('workflow-1.zip', [entry('Loan BRD/brd.md')]));
    await renderNew();
    await userEvent.upload(picker(), zip('workflow-1.zip'));
    await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('Loan Approval'));
  });

  it('asks for the name when the zip does not say it', async () => {
    answer(report('Fourth Project.zip', [image('a.png')], {}, { suggestedName: null, topFolder: null }));
    await renderNew();
    await userEvent.upload(picker(), zip('Fourth Project.zip'));
    expect(await screen.findByText(/could not tell the project's name from the zip's content/)).toBeInTheDocument();
    expect(screen.getByLabelText('Project name')).toHaveValue('');
  });

  it('blocks on one bad file, names it with the reason, and keeps Create project off', async () => {
    const bad = entry('Loan BRD/run.ps1', { type: 'file', verdict: 'block', findings: [{ id: 'zip-dangerous-entry', severity: 'block', message: '"Loan BRD/run.ps1" is a script, which is not accepted.' }] });
    answer(report('brd.zip', [entry('Loan BRD/brd.md'), bad], { findings: [{ id: 'zip-dangerous-entry', severity: 'block', message: '"Loan BRD/run.ps1" is a script, which is not accepted.' }] }));
    await renderNew();
    await userEvent.upload(picker(), zip());
    const inside = await screen.findByRole('region', { name: 'Inside brd.zip' });
    expect(within(inside).getByText('Nothing from this zip will be added: 1 file is blocked')).toBeInTheDocument();
    expect(within(inside).getByText(/is a script, which is not accepted/)).toBeInTheDocument();
    expect(screen.getAllByText(/is a script, which is not accepted/)).toHaveLength(1);
    expect(within(within(inside).getByRole('list', { name: 'Files in brd.zip' })).getByText('Blocked')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    expect(screen.getByText('Remove the blocked files to continue.')).toBeInTheDocument();
  });

  it('asks for Use anyway on each warned file inside, and sends the zip and file names it was given', async () => {
    const warned = entry('Loan BRD/notes.md', { verdict: 'warn', findings: [{ id: 'inject-ignore', severity: 'warn', message: 'The text tells an AI to ignore its instructions.' }] });
    answer(report('brd.zip', [entry('Loan BRD/brd.md'), warned]));
    api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
    await renderNew();
    await userEvent.upload(picker(), zip());
    await screen.findByRole('region', { name: 'Inside brd.zip' });
    await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('Loan Approval'));
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    expect(screen.getByText('For each file marked Check this, choose Use anyway or remove it.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use anyway: Loan BRD/notes.md' }));
    expect(screen.getByText('You chose to use it.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan Approval', [expect.objectContaining({ name: 'brd.zip' })], ['brd.zip!Loan BRD/notes.md'], { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } }));
  });

  it('keeps the zip row free of a Use anyway button when only a file inside is warned', async () => {
    answer(report('brd.zip', [entry('a.md', { verdict: 'warn', findings: [{ id: 'x', severity: 'warn', message: 'Look at this.' }] })]));
    await renderNew();
    await userEvent.upload(picker(), zip());
    await screen.findByRole('region', { name: 'Inside brd.zip' });
    expect(screen.queryByRole('button', { name: 'Use anyway: brd.zip' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use anyway: a.md' })).toBeInTheDocument();
  });

  it('asks about a warning on the zip as a whole under the zip, by its own name', async () => {
    answer(report('brd.zip', [entry('a.md')], { verdict: 'warn', findings: [{ id: 'not-a-brd', severity: 'warn', message: 'The documents in the zip do not look like requirements. Not found: scope.' }] }));
    api.createProject.mockResolvedValue({ summary: { slug: 'loan' } });
    await renderNew();
    await userEvent.upload(picker(), zip());
    await screen.findByRole('region', { name: 'Inside brd.zip' });
    await userEvent.click(screen.getByRole('button', { name: 'Use anyway: brd.zip' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('Loan Approval', expect.anything(), ['brd.zip'], { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } }));
  });

  it('shows only the first files of a long list, with every blocked or warned file, until asked for all', async () => {
    const many = Array.from({ length: 30 }, (_, i) => image(`pages/page-${i + 1}.png`));
    answer(report('brd.zip', [...many, entry('pages/zz-notes.md', { verdict: 'warn', findings: [{ id: 'x', severity: 'warn', message: 'Look.' }] })]));
    await renderNew();
    await userEvent.upload(picker(), zip());
    const list = await screen.findByRole('list', { name: 'Files in brd.zip' });
    const rows = () => list.querySelectorAll(':scope > li');
    expect(rows()).toHaveLength(9);
    expect(within(list).getByText('pages/zz-notes.md')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show all 31 files' }));
    expect(rows()).toHaveLength(31);
  });

  it('refreshes from the answer of a refused upload, so a hostile zip is named after the fact too', async () => {
    answer(report('brd.zip', [entry('a.md')]));
    const refused = report('brd.zip', [entry('../evil.md', { type: 'file', verdict: 'block', findings: [{ id: 'zip-path', severity: 'block', message: '"../evil.md" has an unsafe name.' }] })]);
    api.createProject.mockRejectedValue(Object.assign(new Error('Cannot upload "brd.zip". "../evil.md" has an unsafe name.'), { reports: { requirements: [refused], organization: [] } }));
    await renderNew();
    await userEvent.upload(picker(), zip());
    await screen.findByRole('region', { name: 'Inside brd.zip' });
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('"../evil.md" has an unsafe name.');
    expect(within(row('brd.zip')).getAllByText('Blocked').length).toBeGreaterThan(0);
  });
});
