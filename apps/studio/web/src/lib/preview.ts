/** What the preview panel can show. One place for the types and the size cap. */
export type PreviewKind = 'image' | 'pdf' | 'text' | 'unsupported';

/** Text previews read only this many bytes, so a large file never freezes the page. */
export const PREVIEW_TEXT_CAP = 200 * 1024;

/** The plain sentence for a file Studio cannot show here. */
export const NO_PREVIEW = 'Studio cannot show this kind of file here. It is still checked now and read when the plan starts.';

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', webp: 'image/webp' };
const TEXT_EXTENSIONS = ['md', 'txt'];

const extensionOf = (name: string) => (name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '');

export const isZip = (name: string): boolean => extensionOf(name) === 'zip';

/** The kind of preview for a file: by its extension first (any case), then by the mime type the browser gave it. */
export function previewKind(name: string, mime: string): PreviewKind {
  const ext = extensionOf(name);
  if (ext in IMAGE_TYPES) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXTENSIONS.includes(ext)) return 'text';
  if (ext) return 'unsupported';
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/plain' || mime === 'text/markdown') return 'text';
  return 'unsupported';
}

/** The mime type Studio gives the object URL, never the one the file claims: a page could otherwise be passed off as a picture. */
export const imageMime = (name: string): string => IMAGE_TYPES[extensionOf(name)] ?? 'image/png';

/** A zip shows only the names inside it; every other file has a Preview. */
export const canPreview = (name: string): boolean => !isZip(name);

export function typeWord(name: string): string {
  const ext = extensionOf(name);
  if (ext in IMAGE_TYPES || ext === 'tif' || ext === 'tiff') return 'Image';
  if (ext === 'pdf') return 'PDF';
  if (ext === 'md') return 'Markdown';
  if (ext === 'txt') return 'Text';
  if (ext === 'doc' || ext === 'docx') return 'Word document';
  if (ext === 'zip') return 'Zip';
  return 'File';
}
