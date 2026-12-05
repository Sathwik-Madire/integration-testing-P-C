export type AttachmentType = 'FILE' | 'NOTE' | 'URL' | 'CORRESPONDENCE';
export type EngineType = 'CAMUNDA_7' | 'CAMUNDA_8';

export interface AttachmentResponse {
  id: string;
  caseId: string;
  processInstanceKey?: string | null;
  engineType: EngineType;
  attachmentType: AttachmentType;
  categoryCode: string;
  title: string;
  fileName?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
  externalUrl?: string | null;
  noteBody?: string | null;
  c8DocumentId?: string | null;
  downloadUrl?: string | null;
  uploadedBy: string;
  createdAt: string;
}

export interface CategoryResponse {
  code: string;
  displayName: string;
  allowedTypes: AttachmentType[];
}

export interface AttachmentClientContext {
  baseUrl?: string;
  userId?: string;
  userRoles?: string[];
  getAuthHeaders?: () => Record<string, string>;
}

function buildHeaders(ctx?: AttachmentClientContext, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (ctx?.userId) headers['X-User-Id'] = ctx.userId;
  if (ctx?.userRoles?.length) headers['X-User-Roles'] = ctx.userRoles.join(',');
  if (ctx?.getAuthHeaders) Object.assign(headers, ctx.getAuthHeaders());
  return headers;
}

async function parseError(res: Response): Promise<Error> {
  try {
    const body = (await res.json()) as { detail?: string; message?: string; error?: string };
    return new Error(body.detail || body.message || body.error || `Request failed (${res.status})`);
  } catch {
    return new Error(`Request failed (${res.status})`);
  }
}

export class CaseAttachmentsApi {
  private readonly baseUrl: string;
  private readonly ctx?: AttachmentClientContext;

  constructor(ctx?: AttachmentClientContext) {
    this.ctx = ctx;
    this.baseUrl = (ctx?.baseUrl ?? '').replace(/\/$/, '');
  }

  async listCategories(): Promise<CategoryResponse[]> {
    const res = await fetch(`${this.baseUrl}/api/attachment-categories`, {
      headers: buildHeaders(this.ctx),
      credentials: 'include',
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as CategoryResponse[];
  }

  async listByCase(
    caseId: string,
    filters?: { type?: AttachmentType; category?: string; q?: string }
  ): Promise<AttachmentResponse[]> {
    const params = new URLSearchParams();
    if (filters?.type) params.set('type', filters.type);
    if (filters?.category) params.set('category', filters.category);
    if (filters?.q) params.set('q', filters.q);
    const qs = params.toString();
    const res = await fetch(
      `${this.baseUrl}/api/cases/${encodeURIComponent(caseId)}/attachments${qs ? `?${qs}` : ''}`,
      { headers: buildHeaders(this.ctx), credentials: 'include' }
    );
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as AttachmentResponse[];
  }

  async uploadFile(
    caseId: string,
    file: File,
    opts?: { title?: string; categoryCode?: string; processInstanceKey?: string; engineType?: EngineType }
  ): Promise<AttachmentResponse> {
    const form = new FormData();
    form.append('file', file);
    if (opts?.title) form.append('title', opts.title);
    if (opts?.categoryCode) form.append('categoryCode', opts.categoryCode);
    if (opts?.processInstanceKey) form.append('processInstanceKey', opts.processInstanceKey);
    if (opts?.engineType) form.append('engineType', opts.engineType);

    const res = await fetch(`${this.baseUrl}/api/cases/${encodeURIComponent(caseId)}/attachments/file`, {
      method: 'POST',
      headers: buildHeaders(this.ctx),
      credentials: 'include',
      body: form,
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as AttachmentResponse;
  }

  async createNote(
    caseId: string,
    payload: { title: string; noteBody: string; categoryCode?: string; processInstanceKey?: string; engineType?: EngineType }
  ): Promise<AttachmentResponse> {
    const res = await fetch(`${this.baseUrl}/api/cases/${encodeURIComponent(caseId)}/attachments/note`, {
      method: 'POST',
      headers: buildHeaders(this.ctx, { 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as AttachmentResponse;
  }

  async createUrl(
    caseId: string,
    payload: { title: string; externalUrl: string; categoryCode?: string; processInstanceKey?: string; engineType?: EngineType }
  ): Promise<AttachmentResponse> {
    const res = await fetch(`${this.baseUrl}/api/cases/${encodeURIComponent(caseId)}/attachments/url`, {
      method: 'POST',
      headers: buildHeaders(this.ctx, { 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as AttachmentResponse;
  }

  async fetchBlob(attachmentId: string, inline = false): Promise<Blob> {
    const res = await fetch(
      `${this.baseUrl}/api/attachments/${encodeURIComponent(attachmentId)}/download?inline=${inline}`,
      { headers: buildHeaders(this.ctx), credentials: 'include' }
    );
    if (!res.ok) throw await parseError(res);
    return await res.blob();
  }

  async deleteAttachment(attachmentId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/attachments/${encodeURIComponent(attachmentId)}`, {
      method: 'DELETE',
      headers: buildHeaders(this.ctx),
      credentials: 'include',
    });
    if (!res.ok) throw await parseError(res);
  }
}
