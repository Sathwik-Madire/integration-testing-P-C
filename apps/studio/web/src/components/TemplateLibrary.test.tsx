// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TemplateDetail, TemplateSummary } from '../../../shared/types';
import { TemplateLibrary, type TemplatesApi } from './TemplateLibrary';

const download = vi.hoisted(() => ({ saveBlob: vi.fn() }));
vi.mock('../lib/download', () => download);

const summary: TemplateSummary = { id: 'my.tpl', name: 'My template', version: 3, description: null, source: 'local', assetKey: null, updatedAt: '2026-11-06T00:00:00Z', publishedVersion: null, historyCount: 2 };
const detail = (over: Partial<TemplateDetail> = {}): TemplateDetail => ({
  ...summary, template: { name: 'My template', id: 'my.tpl', version: 3, appliesTo: ['bpmn:ServiceTask'], properties: [] }, readme: '# Readme\n\nBody text.', category: 'Custom', tags: ['a', 'b'],
  history: [{ file: 'v2-2026-11-05T10-00-00.000Z.json', version: 2, savedAt: '2026-11-05T10:00:00.000Z' }, { file: 'v1-2026-11-04T10-00-00.000Z.json', version: 1, savedAt: '2026-11-04T10:00:00.000Z' }], ...over,
});

const makeIo = (over: Partial<TemplatesApi> = {}): TemplatesApi => ({
  get: vi.fn().mockResolvedValue(detail()),
  create: vi.fn().mockImplementation(async (b) => detail({ id: (b.template as { id: string }).id, name: 'Made', version: 1 })),
  update: vi.fn().mockImplementation(async (_id, b) => detail({ version: (b.template as { version: number }).version })),
  restore: vi.fn().mockResolvedValue(detail({ version: 1 })),
  remove: vi.fn().mockResolvedValue({ removed: 'my.tpl' }),
  publishPlan: vi.fn().mockResolvedValue({ publishing: { id: 'my.tpl', name: 'My template', version: 3 }, alsoSent: [{ id: 'old', name: 'Old one', version: 1 }] }),
  publish: vi.fn().mockResolvedValue(detail({ publishedVersion: 3 })),
  exportZip: vi.fn().mockResolvedValue({ blob: new Blob(['zip']), filename: 'my.connector-catalog.zip' }),
  ...over,
});

const open = (io = makeIo(), onChanged = vi.fn()) => {
  render(<TemplateLibrary templates={[summary]} io={io} onChanged={onChanged} />);
  return { io, onChanged };
};

describe('TemplateLibrary', () => {
  it('lists the templates with version, source and what is published', () => {
    open();
    expect(screen.getByText('My template')).toBeInTheDocument();
    expect(screen.getByText(/version 3 · Made in Studio/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'History of My template' })).toHaveTextContent('History (2)');
  });

  it('creates a template from the starter, which is valid as it stands', async () => {
    const { io, onChanged } = open();
    await userEvent.click(screen.getByRole('button', { name: 'New template' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create template' }));
    await waitFor(() => expect(io.create).toHaveBeenCalledTimes(1));
    const body = (io.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(body.template).toMatchObject({ id: 'my.connector', version: 1, appliesTo: ['bpmn:ServiceTask'] });
    expect(body.readme).toMatch(/My connector/);
    expect(await screen.findByText(/Created Made as version 1/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  });

  it('starts a new template for the Camunda version shown, and for no version it was not told', async () => {
    for (const [camunda, engines] of [['8.9', { camunda: '^8.9' }], [undefined, undefined]] as const) {
      const io = makeIo();
      const { unmount } = render(<TemplateLibrary templates={[]} camunda={camunda} io={io} onChanged={vi.fn()} />);
      await userEvent.click(screen.getByRole('button', { name: 'New template' }));
      await userEvent.click(screen.getByRole('button', { name: 'Create template' }));
      await waitFor(() => expect(io.create).toHaveBeenCalledTimes(1));
      expect((io.create as ReturnType<typeof vi.fn>).mock.calls[0][0].template.engines).toEqual(engines);
      unmount();
    }
  });

  it('says what is wrong with JSON that cannot be read, and sends nothing', async () => {
    const { io } = open();
    await userEvent.click(screen.getByRole('button', { name: 'New template' }));
    fireEvent.change(screen.getByLabelText('Template (JSON)'), { target: { value: '{ "name": ' } });
    await userEvent.click(screen.getByRole('button', { name: 'Create template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That is not valid JSON');
    expect(io.create).not.toHaveBeenCalled();
  });

  it('raises the version when a changed template keeps the old one, and says so', async () => {
    const { io } = open();
    await userEvent.click(screen.getByRole('button', { name: 'Edit My template' }));
    await screen.findByDisplayValue('Custom');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(io.update).toHaveBeenCalledTimes(1));
    const [id, body] = (io.update as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(id).toBe('my.tpl');
    expect(body.template.version).toBe(4);
    expect(body.tags).toEqual(['a', 'b']);
    expect(await screen.findByText(/The version was raised to 4\. The earlier state is kept in history/)).toBeInTheDocument();
  });

  it('shows the history and restores a chosen version', async () => {
    const { io } = open();
    await userEvent.click(screen.getByRole('button', { name: 'History of My template' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Restore version 1' }));
    await waitFor(() => expect(io.restore).toHaveBeenCalledWith('my.tpl', 'v1-2026-11-04T10-00-00.000Z.json'));
    expect(await screen.findByText(/Restored version 1/)).toBeInTheDocument();
  });

  it('asks before changing the catalog: it shows what is sent, and sends nothing until the yes', async () => {
    const { io } = open();
    await userEvent.click(screen.getByRole('button', { name: 'Publish My template to Camunda Hub' }));
    expect(await screen.findByText(/Also sent again, unchanged/)).toBeInTheDocument();
    expect(screen.getByText('Old one (version 1)')).toBeInTheDocument();
    expect(io.publish).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, publish to Camunda Hub' }));
    await waitFor(() => expect(io.publish).toHaveBeenCalledWith('my.tpl'));
    expect(await screen.findByText(/Published My template version 3 to your Camunda Hub catalog/)).toBeInTheDocument();
  });

  it('does not offer to publish a version Hub already has', async () => {
    open(makeIo({ get: vi.fn().mockResolvedValue(detail({ publishedVersion: 3 })) }));
    await userEvent.click(screen.getByRole('button', { name: 'Publish My template to Camunda Hub' }));
    expect(await screen.findByText(/Version 3 is already published/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Yes, publish to Camunda Hub' })).toBeDisabled();
  });

  it('asks before removing, and removing keeps the files in a trash folder', async () => {
    const { io, onChanged } = open();
    await userEvent.click(screen.getByRole('button', { name: 'Remove My template' }));
    expect(io.remove).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, remove it' }));
    await waitFor(() => expect(io.remove).toHaveBeenCalledWith('my.tpl'));
    expect(await screen.findByText(/Moved to the trash folder/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  });

  it('Export as ZIP on the new template page downloads what is in the form now, without saving it', async () => {
    const { io } = open();
    await userEvent.click(screen.getByRole('button', { name: 'New template' }));
    await userEvent.click(screen.getByRole('button', { name: 'Export as ZIP' }));
    await waitFor(() => expect(io.exportZip).toHaveBeenCalledTimes(1));
    const body = (io.exportZip as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(body.template).toMatchObject({ id: 'my.connector', version: 1 });
    expect(body.readme).toMatch(/My connector/);
    expect(download.saveBlob).toHaveBeenCalledWith(expect.any(Blob), 'my.connector-catalog.zip');
    expect(await screen.findByText(/Downloaded my\.connector-catalog\.zip\. Open GUIDE\.md inside it/)).toBeInTheDocument();
    expect(io.create).not.toHaveBeenCalled();
  });

  it('Export as ZIP says what is wrong with unreadable JSON and makes no file', async () => {
    const { io } = open();
    await userEvent.click(screen.getByRole('button', { name: 'New template' }));
    fireEvent.change(screen.getByLabelText('Template (JSON)'), { target: { value: '{ "id": ' } });
    await userEvent.click(screen.getByRole('button', { name: 'Export as ZIP' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That is not valid JSON');
    expect(io.exportZip).not.toHaveBeenCalled();
    expect(download.saveBlob).not.toHaveBeenCalled();
  });

  it('has no Export all in the list, and one Export (.zip) per template', () => {
    open();
    expect(screen.queryByText('Export all (.zip)')).toBeNull();
    expect(screen.getByRole('link', { name: 'Export My template as a ZIP for GitHub' })).toHaveAttribute('href', '/api/connectors/templates/my.tpl/export.zip');
  });

  it('shows the README of a template', async () => {
    open();
    await userEvent.click(screen.getByRole('button', { name: 'README of My template' }));
    expect(await screen.findByText('Body text.')).toBeInTheDocument();
  });
});
