import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { ALLOWED_EXTENSIONS, ORGANIZATION_EXTENSIONS, sanitizeFileName, saveUploads, validateUploads } from '../src/uploads.js';
import { REPO_ROOT } from './helpers.js';

const file = (name: string, content = 'x') => ({ originalname: name, buffer: Buffer.from(content) });
const limits = { maxFiles: 3, maxFileBytes: 10 };

describe('sanitizeFileName', () => {
  it('keeps only the base name, so a path can never escape', () => {
    expect(sanitizeFileName('../../etc/passwd.md')).toBe('passwd.md');
    expect(sanitizeFileName('C:\\Users\\x\\brd.pdf')).toBe('brd.pdf');
  });

  it('removes control characters and characters Windows rejects', () => {
    expect(sanitizeFileName('a\u0000b<c>:d"e|f?g*.md')).toBe('abcdefg.md');
  });

  it('refuses names that are hidden, empty or reserved', () => {
    for (const bad of ['', '...', '   ', 'CON.txt', 'nul', 'COM1.md']) expect(() => sanitizeFileName(bad)).toThrow(HttpError);
    expect(sanitizeFileName('.hidden.md')).toBe('hidden.md');
  });

  it('shortens very long names but keeps the extension', () => {
    const name = sanitizeFileName(`${'a'.repeat(300)}.pdf`);
    expect(name.length).toBeLessThanOrEqual(120);
    expect(name.endsWith('.pdf')).toBe(true);
  });
});

describe('validateUploads', () => {
  it('accepts supported types', () => {
    expect(() => validateUploads([file('brd.pdf'), file('notes.MD')], limits)).not.toThrow();
  });

  it.each([
    [[], 'at least one'],
    [[file('a.md'), file('b.md'), file('c.md'), file('d.md')], 'up to 3'],
    [[file('virus.exe')], 'not a supported type'],
    [[file('empty.md', '')], 'is empty'],
    [[file('big.md', 'x'.repeat(11))], 'larger than'],
  ])('rejects %#', (files, message) => {
    expect(() => validateUploads(files, limits)).toThrow(new RegExp(message));
  });

  it('allows exactly the file types the graph tools can read', () => {
    const python = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'graph_common.py'), 'utf-8');
    const literal = /SUPPORTED_EXTS = \{([^}]+)\}/.exec(python)![1];
    const supported = [...literal.matchAll(/"(\.[a-z]+)"/g)].map((m) => m[1]).sort();
    expect([...ALLOWED_EXTENSIONS].sort()).toEqual(supported);
  });
});

describe('organization materials', () => {
  const org = { allowed: ORGANIZATION_EXTENSIONS, noun: 'organization' };

  it('has its own list of types: design and brand files, not scanned documents', () => {
    expect([...ORGANIZATION_EXTENSIONS].sort()).toEqual(['.css', '.csv', '.doc', '.docx', '.jpeg', '.jpg', '.json', '.md', '.pdf', '.png', '.svg', '.txt', '.webp']);
  });

  it('accepts a logo and a style sheet that requirements may not be', () => {
    expect(() => validateUploads([file('logo.svg'), file('brand.css')], limits, org)).not.toThrow();
    expect(() => validateUploads([file('logo.svg')], limits)).toThrow(/not a supported type/);
  });

  it('refuses a type outside its list and names the kind of file', () => {
    expect(() => validateUploads([file('tool.exe')], limits, org)).toThrow(/not a supported type/);
    expect(() => validateUploads([], limits, org)).toThrow(/at least one organization file/);
  });
});

describe('saveUploads', () => {
  it('stores files, never overwrites, and numbers duplicates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-up-'));
    try {
      const first = saveUploads(dir, [file('brd.md', 'one')]);
      const second = saveUploads(dir, [file('brd.md', 'two')]);
      expect(first).toEqual([{ name: 'brd.md', size: 3 }]);
      expect(second[0].name).toBe('brd (2).md');
      expect(fs.readFileSync(path.join(dir, 'brd.md'), 'utf-8')).toBe('one');
      expect(fs.readdirSync(dir).sort()).toEqual(['brd (2).md', 'brd.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes nothing outside the target folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-up-'));
    try {
      saveUploads(dir, [file('../escape.md')]);
      expect(fs.readdirSync(dir)).toEqual(['escape.md']);
      expect(fs.existsSync(path.join(dir, '..', 'escape.md'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
