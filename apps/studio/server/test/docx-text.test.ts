import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { docxToMarkdown } from '../src/docx-text.js';
import { findPython } from '../src/python.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const python = findPython(repoRoot).found;
const scratch: string[] = [];
afterEach(() => { while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true }); });

/** A small Word file made with python-docx, the same library the converter uses. */
function sampleDocx(): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docx-test-'));
  scratch.push(dir);
  const file = path.join(dir, 'spec.docx');
  const code = [
    'import sys', 'from docx import Document', 'd = Document()', "d.add_heading('Loan Spec', 1)", "d.add_paragraph('Approve when score > 600.')",
    "d.add_paragraph('Check credit', style='List Bullet')", 't = d.add_table(rows=2, cols=2)',
    "t.cell(0,0).text='Rule'; t.cell(0,1).text='Value'; t.cell(1,0).text='Min score'; t.cell(1,1).text='600'", 'd.save(sys.argv[1])',
  ].join('\n');
  execFileSync(python!.file, [...python!.args, '-c', code, file]);
  return fs.readFileSync(file);
}

describe('docxToMarkdown', () => {
  it.skipIf(!python)('keeps headings, bullets and tables of a real Word file', async () => {
    const md = await docxToMarkdown(repoRoot, sampleDocx(), 'spec.docx');
    expect(md).toContain('# Loan Spec');
    expect(md).toContain('- Check credit');
    expect(md).toContain('| Min score | 600 |');
  });

  it.skipIf(!python)('refuses a file that is not a Word file, with a plain sentence', async () => {
    await expect(docxToMarkdown(repoRoot, Buffer.from('not a word file'), 'x.docx')).rejects.toThrow(/could not be read/);
  });
});
