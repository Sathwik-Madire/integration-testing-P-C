import { describe, expect, it } from 'vitest';
import { PREVIEW_TEXT_CAP, canPreview, isZip, previewKind, typeWord } from './preview';

describe('previewKind', () => {
  it.each([
    ['a.png', '', 'image'], ['a.JPG', '', 'image'], ['a.jpeg', 'image/jpeg', 'image'], ['scan.JFIF', '', 'image'], ['a.webp', '', 'image'],
    ['brd.pdf', 'application/pdf', 'pdf'], ['BRD.PDF', '', 'pdf'],
    ['notes.md', '', 'text'], ['NOTES.TXT', 'text/plain', 'text'],
    ['scan.tif', '', 'unsupported'], ['scan.TIFF', 'image/tiff', 'unsupported'], ['a.doc', '', 'unsupported'], ['a.DOCX', '', 'unsupported'],
    ['mystery.xyz', '', 'unsupported'], ['noext', '', 'unsupported'],
  ])('%s (%s) is %s', (name, mime, kind) => {
    expect(previewKind(name, mime)).toBe(kind);
  });

  it('trusts the extension over a wrong mime type, and falls back to the mime type without an extension', () => {
    expect(previewKind('a.pdf', 'text/html')).toBe('pdf');
    expect(previewKind('picture', 'image/png')).toBe('image');
  });
});

describe('zip and type words', () => {
  it('knows a zip by its extension, in any case', () => {
    expect(isZip('BRD.ZIP')).toBe(true);
    expect(isZip('brd.pdf')).toBe(false);
    expect(canPreview('brd.zip')).toBe(false);
    expect(canPreview('brd.docx')).toBe(true);
  });
  it('names the type in plain words', () => {
    expect(typeWord('a.png')).toBe('Image');
    expect(typeWord('a.pdf')).toBe('PDF');
    expect(typeWord('a.md')).toBe('Markdown');
    expect(typeWord('a.txt')).toBe('Text');
    expect(typeWord('a.docx')).toBe('Word document');
    expect(typeWord('a.tiff')).toBe('Image');
  });
  it('caps the text preview at 200 KB', () => {
    expect(PREVIEW_TEXT_CAP).toBe(200 * 1024);
  });
});
