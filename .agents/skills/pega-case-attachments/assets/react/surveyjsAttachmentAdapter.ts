import { CaseAttachmentsApi, type AttachmentClientContext, type EngineType } from './attachmentsApi';

export interface SurveyModelLike {
  onUploadFiles: {
    add: (
      handler: (
        sender: unknown,
        options: { files: File[]; name: string; callback: (status: 'success' | 'error', data?: unknown[]) => void }
      ) => void
    ) => void;
  };
  onDownloadFile?: {
    add: (
      handler: (
        sender: unknown,
        options: {
          content: string;
          fileValue: { name?: string; type?: string; content?: string };
          callback: (status: 'success' | 'error', data?: string) => void;
        }
      ) => void
    ) => void;
  };
}

export function attachSurveyJsHandlers(
  survey: SurveyModelLike,
  opts: { caseId: string; processInstanceKey?: string; engineType: EngineType; categoryCode?: string; client?: AttachmentClientContext }
): void {
  const api = new CaseAttachmentsApi(opts.client);

  survey.onUploadFiles.add(async (_sender, options) => {
    try {
      const uploaded = await Promise.all(
        options.files.map((file) =>
          api.uploadFile(opts.caseId, file, {
            categoryCode: opts.categoryCode ?? 'General',
            processInstanceKey: opts.processInstanceKey,
            engineType: opts.engineType,
          })
        )
      );
      options.callback(
        'success',
        uploaded.map((item) => ({
          file: new File([], item.fileName ?? item.title, { type: item.mimeType ?? 'application/octet-stream' }),
          content: item.id,
          name: item.fileName ?? item.title,
          type: item.mimeType ?? 'application/octet-stream',
        }))
      );
    } catch {
      options.callback('error');
    }
  });

  survey.onDownloadFile?.add(async (_sender, options) => {
    try {
      const attachmentId = options.content || options.fileValue?.content;
      if (!attachmentId) return options.callback('error');
      const blob = await api.fetchBlob(attachmentId, true);
      const reader = new FileReader();
      reader.onloadend = () =>
        typeof reader.result === 'string' ? options.callback('success', reader.result) : options.callback('error');
      reader.onerror = () => options.callback('error');
      reader.readAsDataURL(blob);
    } catch {
      options.callback('error');
    }
  });
}
