// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentReport } from '../../../shared/types';

const api = vi.hoisted(() => ({ config: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { Composer } from './Composer';

const fine = (name: string): DocumentReport => ({ name, verdict: 'ok', findings: [], looksLikeBrd: null });
const warned = (name: string): DocumentReport => ({
  name, verdict: 'warn', looksLikeBrd: null,
  findings: [{ id: 'pii-emails', severity: 'warn', message: 'This contains personal email addresses.' }],
});
const blocked = (name: string): DocumentReport => ({
  name, verdict: 'block', looksLikeBrd: null,
  findings: [{ id: 'svg-script', severity: 'block', message: 'This image contains a script.' }],
});
const judge = (f: File) => (f.name.startsWith('warn') ? warned(f.name) : f.name.startsWith('bad') ? blocked(f.name) : fine(f.name));

function setup(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const handlers = { onSend: vi.fn().mockResolvedValue(undefined), onStop: vi.fn(), onClear: vi.fn().mockResolvedValue(undefined), onAddFiles: vi.fn().mockResolvedValue(undefined) };
  render(<Composer engine="camunda" busy={false} {...handlers} {...props} />);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  api.config.mockResolvedValue({ engines: [], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  api.checkDocuments.mockImplementation(async (files: File[], org: File[] = []) => ({ requirements: files.map(judge), organization: org.map(judge) }));
});

const picker = () => screen.getByLabelText('Add requirement files');
const panel = () => screen.getByRole('group', { name: /Files to add/ });
const confirm = () => within(panel()).getByRole('button', { name: /^Add (these )?files?$|^Add \d+ files?$/ });

describe('Composer: adding files is checked first', () => {
  it('checks requirements files, then adds them with no acknowledgements', async () => {
    const { onAddFiles } = setup();
    const picked = new File(['x'], 'brd.md');
    await userEvent.upload(picker(), picked);
    expect(within(panel()).getByText('brd.md')).toBeInTheDocument();
    expect(await within(panel()).findByText('Looks fine')).toBeInTheDocument();
    expect(api.checkDocuments).toHaveBeenCalledWith([picked], []);
    expect(onAddFiles).not.toHaveBeenCalled();
    await userEvent.click(confirm());
    expect(onAddFiles).toHaveBeenCalledWith([picked], []);
    await waitFor(() => expect(screen.queryByRole('group', { name: /Files to add/ })).not.toBeInTheDocument());
  });

  it('shows Checking and keeps Add disabled until the result is in', async () => {
    let release!: () => void;
    api.checkDocuments.mockImplementationOnce((files: File[]) => new Promise((resolve) => { release = () => resolve({ requirements: files.map(judge), organization: [] }); }));
    setup();
    await userEvent.upload(picker(), new File(['x'], 'brd.md'));
    expect(within(panel()).getByText('Checking…')).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    await waitFor(() => expect(api.checkDocuments).toHaveBeenCalled());
    release();
    await within(panel()).findByText('Looks fine');
    expect(confirm()).toBeEnabled();
  });

  it('needs Use anyway for a warned file and sends its name', async () => {
    const { onAddFiles } = setup();
    const picked = new File(['x'], 'warn.md');
    await userEvent.upload(picker(), picked);
    await within(panel()).findByText('Check this');
    expect(confirm()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Use anyway: warn.md' }));
    expect(confirm()).toBeEnabled();
    await userEvent.click(confirm());
    expect(onAddFiles).toHaveBeenCalledWith([picked], ['warn.md']);
  });

  it('never offers Use anyway for a blocked file, keeps Add disabled, and lets it be removed', async () => {
    const { onAddFiles } = setup();
    await userEvent.upload(picker(), [new File(['x'], 'bad.svg'), new File(['x'], 'logo.png')]);
    await within(panel()).findAllByText('Looks fine');
    expect(within(panel()).getByText('Blocked')).toBeInTheDocument();
    expect(within(panel()).getByText('This image contains a script.')).toBeInTheDocument();
    expect(within(panel()).queryByRole('button', { name: /anyway/ })).not.toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Remove bad.svg' }));
    expect(confirm()).toBeEnabled();
    expect(onAddFiles).not.toHaveBeenCalled();
  });

  it('can be cancelled, and empties the picker so the same file can be chosen again', async () => {
    const { onAddFiles } = setup();
    await userEvent.upload(picker(), new File(['x'], 'brd.md'));
    await userEvent.click(within(panel()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: /Files to add/ })).not.toBeInTheDocument();
    expect((picker() as HTMLInputElement).value).toBe('');
    expect(onAddFiles).not.toHaveBeenCalled();
  });

  it('says why the server refused the files and keeps them listed', async () => {
    const onAddFiles = vi.fn().mockRejectedValue(Object.assign(new Error('Cannot upload "brd.md". This Word file contains a macro.'), { reports: { requirements: [blocked('brd.md')], organization: [] } }));
    setup({ onAddFiles });
    await userEvent.upload(picker(), new File(['x'], 'brd.md'));
    await within(panel()).findByText('Looks fine');
    await userEvent.click(confirm());
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot upload "brd.md". This Word file contains a macro.');
    expect(within(panel()).getByText('Blocked')).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
  });

  it('offers only the requirements button', async () => {
    setup();
    expect(screen.getByRole('button', { name: 'Add requirements' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add organization materials' })).not.toBeInTheDocument();
  });
});

describe('Composer: a zip of the BRD folder', () => {
  const entry = (path: string, verdict: 'ok' | 'warn' = 'ok') => ({
    path, size: 1024, type: 'text' as const, verdict,
    findings: verdict === 'warn' ? [{ id: 'inject-ignore', severity: 'warn' as const, message: 'The text tells an AI to ignore its instructions.' }] : [],
  });
  const zipReport = (name: string): DocumentReport => ({
    name, verdict: 'warn', looksLikeBrd: null, findings: [],
    bundle: {
      entries: [entry('BRD/a.md'), entry('BRD/b.md', 'warn')], ignored: [], ignoredCount: 0, counts: { documents: 0, text: 2, images: 0 },
      keptCount: 2, totalBytes: 2048, topFolder: 'BRD', suggestedName: 'BRD',
    },
  });

  it('shows what is inside, asks Use anyway for the warned file, and sends the zip and file names', async () => {
    api.checkDocuments.mockImplementation(async (files: File[]) => ({ requirements: files.map((f) => zipReport(f.name)), organization: [] }));
    const { onAddFiles } = setup();
    const picked = new File(['PK'], 'brd.zip');
    await userEvent.upload(picker(), picked);
    expect(await within(panel()).findByRole('region', { name: 'Inside brd.zip' })).toBeInTheDocument();
    expect(within(panel()).getByText('2 files will be added')).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Use anyway: BRD/b.md' }));
    await userEvent.click(confirm());
    expect(onAddFiles).toHaveBeenCalledWith([picked], ['brd.zip!BRD/b.md']);
  });
});
