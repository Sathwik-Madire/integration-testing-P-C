import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CaseAttachmentsApi,
  type AttachmentClientContext,
  type AttachmentResponse,
  type AttachmentType,
  type CategoryResponse,
  type EngineType,
} from './attachmentsApi';

export interface CaseAttachmentsPanelProps {
  caseId: string;
  processInstanceKey?: string;
  engineType: EngineType;
  client?: AttachmentClientContext;
}

type ComposerMode = 'FILE' | 'NOTE' | 'URL';

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Default Case Attachments panel for generated Pega -> Camunda 7/8 Case Workspace UIs.
 * Supports Files, Notes, URLs, Correspondence archives, category filtering, and inline preview.
 */
export const CaseAttachmentsPanel: React.FC<CaseAttachmentsPanelProps> = ({
  caseId,
  processInstanceKey,
  engineType,
  client,
}) => {
  const api = useMemo(() => new CaseAttachmentsApi(client), [client]);

  const [items, setItems] = useState<AttachmentResponse[]>([]);
  const [categories, setCategories] = useState<CategoryResponse[]>([]);
  const [typeFilter, setTypeFilter] = useState<AttachmentType | 'ALL'>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [composerMode, setComposerMode] = useState<ComposerMode>('FILE');
  const [selectedCategory, setSelectedCategory] = useState('General');
  const [title, setTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [externalUrl, setExternalUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewItem, setPreviewItem] = useState<AttachmentResponse | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cats, list] = await Promise.all([
        api.listCategories(),
        api.listByCase(caseId, {
          type: typeFilter === 'ALL' ? undefined : typeFilter,
          category: categoryFilter === 'ALL' ? undefined : categoryFilter,
          q: search.trim() || undefined,
        }),
      ]);
      setCategories(cats);
      setItems(list);
      if (cats.length > 0 && !cats.some((c) => c.code === selectedCategory)) {
        setSelectedCategory(cats[0].code);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load attachments');
    } finally {
      setLoading(false);
    }
  }, [api, caseId, typeFilter, categoryFilter, search, selectedCategory]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      for (const file of Array.from(files)) {
        await api.uploadFile(caseId, file, {
          title: title.trim() || undefined,
          categoryCode: selectedCategory,
          processInstanceKey,
          engineType,
        });
      }
      setTitle('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File upload failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !noteBody.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.createNote(caseId, {
        title: title.trim(),
        noteBody: noteBody.trim(),
        categoryCode: selectedCategory,
        processInstanceKey,
        engineType,
      });
      setTitle('');
      setNoteBody('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add note');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUrlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !externalUrl.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.createUrl(caseId, {
        title: title.trim(),
        externalUrl: externalUrl.trim(),
        categoryCode: selectedCategory,
        processInstanceKey,
        engineType,
      });
      setTitle('');
      setExternalUrl('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add URL');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePreviewOrDownload = async (item: AttachmentResponse, inline: boolean) => {
    setError(null);
    try {
      const blob = await api.fetchBlob(item.id, inline);
      const objectUrl = URL.createObjectURL(blob);
      if (inline) {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        setPreviewUrl(objectUrl);
        setPreviewItem(item);
      } else {
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = item.fileName || item.title;
        a.click();
        URL.revokeObjectURL(objectUrl);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed');
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await api.deleteAttachment(id);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  return (
    <section aria-label="Case Attachments" className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <h3 className="text-base font-semibold text-slate-900">Case Attachments</h3>
          <p className="text-xs text-slate-500">
            Case {caseId} · {items.length} {items.length === 1 ? 'item' : 'items'}
          </p>
        </div>
        <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="tablist">
          {(['FILE', 'NOTE', 'URL'] as ComposerMode[]).map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={composerMode === mode}
              onClick={() => setComposerMode(mode)}
              className={`rounded-md px-3 py-1 text-xs font-medium ${
                composerMode === mode ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              + {mode}
            </button>
          ))}
        </div>
      </header>

      {error && (
        <div role="alert" className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
          {error}
        </div>
      )}

      <div className="mb-4 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
        <div className="grid gap-2 sm:grid-cols-[180px_1fr]">
          <select
            aria-label="Attachment category"
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
          >
            {categories.length === 0 ? (
              <option value="General">General</option>
            ) : (
              categories.map((cat) => (
                <option key={cat.code} value={cat.code}>
                  {cat.displayName}
                </option>
              ))
            )}
          </select>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={composerMode === 'FILE' ? 'Optional title (defaults to filename)' : 'Title'}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
          />
        </div>

        {composerMode === 'FILE' && (
          <label
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              void handleFileUpload(e.dataTransfer.files);
            }}
            className={`block cursor-pointer rounded-lg border-2 border-dashed p-4 text-center text-xs ${
              dragActive ? 'border-slate-900 bg-white' : 'border-slate-300 bg-white text-slate-600'
            }`}
          >
            <input type="file" multiple disabled={submitting} className="hidden" onChange={(e) => void handleFileUpload(e.target.files)} />
            {submitting ? 'Uploading...' : 'Click to browse or drop files to attach'}
          </label>
        )}

        {composerMode === 'NOTE' && (
          <form onSubmit={(e) => void handleNoteSubmit(e)} className="space-y-2">
            <textarea
              rows={3}
              required
              value={noteBody}
              onChange={(e) => setNoteBody(e.target.value)}
              placeholder="Write a case note..."
              className="w-full rounded-md border border-slate-300 bg-white p-2 text-sm"
            />
            <button type="submit" disabled={submitting} className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white">
              {submitting ? 'Saving...' : 'Add Note'}
            </button>
          </form>
        )}

        {composerMode === 'URL' && (
          <form onSubmit={(e) => void handleUrlSubmit(e)} className="flex gap-2">
            <input
              type="url"
              required
              value={externalUrl}
              onChange={(e) => setExternalUrl(e.target.value)}
              placeholder="https://example.com/document"
              className="flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
            />
            <button type="submit" disabled={submitting} className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white">
              {submitting ? 'Saving...' : 'Attach URL'}
            </button>
          </form>
        )}
      </div>

      <div className="mb-3 flex flex-wrap gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search attachments..."
          className="min-w-[180px] flex-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-sm"
        />
        <select
          aria-label="Filter by type"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as AttachmentType | 'ALL')}
          className="rounded-md border border-slate-300 px-2.5 py-1.5 text-sm"
        >
          <option value="ALL">All types</option>
          <option value="FILE">Files</option>
          <option value="NOTE">Notes</option>
          <option value="URL">URLs</option>
          <option value="CORRESPONDENCE">Correspondence</option>
        </select>
        <select
          aria-label="Filter by category"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-md border border-slate-300 px-2.5 py-1.5 text-sm"
        >
          <option value="ALL">All categories</option>
          {categories.map((cat) => (
            <option key={cat.code} value={cat.code}>
              {cat.displayName}
            </option>
          ))}
        </select>
      </div>

      {loading && items.length === 0 ? (
        <p className="py-6 text-center text-xs text-slate-500">Loading attachments...</p>
      ) : items.length === 0 ? (
        <p className="py-6 text-center text-xs text-slate-500">No attachments yet.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-slate-200 p-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    {item.attachmentType}
                  </span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                    {item.categoryCode}
                  </span>
                  <strong className="text-sm text-slate-900">{item.title}</strong>
                  {item.sizeBytes ? <span className="text-xs text-slate-500">{formatBytes(item.sizeBytes)}</span> : null}
                </div>
                {item.noteBody && <p className="mt-1 whitespace-pre-wrap text-xs text-slate-700">{item.noteBody}</p>}
                {item.externalUrl && (
                  <a href={item.externalUrl} target="_blank" rel="noreferrer" className="mt-1 block break-all text-xs text-blue-600 underline">
                    {item.externalUrl}
                  </a>
                )}
                <p className="mt-1 text-[11px] text-slate-400">
                  {item.uploadedBy} · {new Date(item.createdAt).toLocaleString()}
                </p>
              </div>
              <div className="flex gap-1.5">
                {item.downloadUrl && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handlePreviewOrDownload(item, true)}
                      className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-700 hover:bg-slate-50"
                    >
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => void handlePreviewOrDownload(item, false)}
                      className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-700 hover:bg-slate-50"
                    >
                      Download
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void handleDelete(item.id)}
                  className="rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700 hover:bg-red-100"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {previewUrl && previewItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
          <div className="flex h-[80vh] w-[min(900px,95vw)] flex-col overflow-hidden rounded-xl bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2.5">
              <strong className="text-sm">{previewItem.fileName || previewItem.title}</strong>
              <button
                type="button"
                onClick={() => {
                  URL.revokeObjectURL(previewUrl);
                  setPreviewUrl(null);
                  setPreviewItem(null);
                }}
                className="rounded border border-slate-300 px-2.5 py-1 text-xs"
              >
                Close
              </button>
            </div>
            <div className="flex-1 overflow-auto p-3">
              {previewItem.mimeType?.startsWith('image/') ? (
                <img src={previewUrl} alt={previewItem.title} className="mx-auto max-h-full max-w-full object-contain" />
              ) : (
                <iframe src={previewUrl} title={previewItem.title} className="h-full w-full border-0" />
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
