import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from './errors.js';
import { findPython, PYTHON_MISSING_TEXT } from './python.js';

/**
 * The text of a Word file as Markdown, made by the repository's own script (.claude/skills/orkest-core/scripts/docx_to_markdown.py, python-docx).
 * A coding agent cannot open Word files, so this is what it reads instead. The file is only read, never run, and is left in a private
 * temporary folder for the moment it takes.
 */
export async function docxToMarkdown(repoRoot: string, buffer: Buffer, name: string): Promise<string> {
  const python = findPython(repoRoot).found;
  if (!python) throw new HttpError(PYTHON_MISSING_TEXT, 503);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `studio-docx-${crypto.randomBytes(4).toString('hex')}-`));
  try {
    const file = path.join(dir, 'in.docx');
    fs.writeFileSync(file, buffer, { flag: 'wx', mode: 0o600 });
    const script = path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'docx_to_markdown.py');
    return await new Promise<string>((resolve, reject) => {
      execFile(python.file, [...python.args, '-I', script, file], { timeout: 60_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, encoding: 'utf-8' }, (error, stdout, stderr) => {
        if (error) reject(new HttpError(`"${name}": ${String(stderr).trim() || 'this Word file could not be read.'}`, 422));
        else resolve(stdout);
      });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
