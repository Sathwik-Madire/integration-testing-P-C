import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { projectSlug, suggestTitle } from '../src/slug.js';

describe('projectSlug', () => {
  it('uses the same rules as the pipeline', () => {
    expect(projectSlug('Café Orders & Returns!')).toBe('cafe-orders-returns');
    expect(projectSlug('  Loan   Approval  ')).toBe('loan-approval');
    expect(projectSlug('A'.repeat(100))).toHaveLength(48);
  });

  it('rejects names that cannot make a folder', () => {
    for (const bad of ['', '   ', '!!!', '日本語']) expect(() => projectSlug(bad)).toThrow(HttpError);
    expect(() => projectSlug('x'.repeat(121))).toThrow(/under 120/);
  });

  it('accepts a real name that happens to be the word project', () => {
    expect(projectSlug('Project')).toBe('project');
  });
});

describe('suggestTitle', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('uses the first heading of a Markdown file', () => {
    expect(suggestTitle('brd.md', bytes('\n\n# **Loan Approval** BRD\n\nBody'))).toBe('Loan Approval BRD');
  });

  it('falls back to the first non-empty line of a text file', () => {
    expect(suggestTitle('brd.txt', bytes('\n  Order Fulfilment  \nmore'))).toBe('Order Fulfilment');
  });

  it('does not guess for binary formats or empty files', () => {
    expect(suggestTitle('brd.pdf', bytes('%PDF-1.7'))).toBeNull();
    expect(suggestTitle('brd.docx', bytes('PK'))).toBeNull();
    expect(suggestTitle('empty.md', bytes('\n \n'))).toBeNull();
  });

  it('keeps the suggestion short', () => {
    expect(suggestTitle('a.md', bytes(`# ${'word '.repeat(60)}`))!.length).toBeLessThanOrEqual(80);
  });
});
