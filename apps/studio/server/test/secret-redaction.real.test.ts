import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDocuments, redactDocument } from '../src/guardrails.js';
import { findPython } from '../src/python.js';

// The real checker and the real redactor (.claude/skills/orkest-core/scripts/document_guard.py), no fakes: the two sides must agree on what a finding and a change look like.
const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const python = findPython(repoRoot).found;
const run = python ? it : it.skip;

// Built from pieces, so this file holds no secret-looking text itself.
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const PASSWORD = 'Summer2024' + '!x';
const BRD = '# Business requirements\n\nThe purpose of this document is to describe the scope and the requirements of the process.\n\n## Requirements\n- The system shall let a clerk approve a request.\n';
const upload = (name: string, text: string) => ({ name, buffer: Buffer.from(`${BRD}\nkey ${AWS}\npassword = ${PASSWORD}\n${text}`) });

describe('the real checker and redactor', () => {
  run('report the secrets with their line and a masked sample, and say the file can be cleaned', async () => {
    const [report] = await checkDocuments([upload('brd.md', '')], 'requirements', { repoRoot });
    const aws = report.findings.find((f) => f.id === 'secret-aws-key');
    expect(report.verdict).toBe('warn');
    expect(aws?.redactable).toBe(true);
    expect(aws?.changes).toEqual([{ kind: 'cloud access key', line: BRD.split('\n').length + 1, masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' }]);
    expect(JSON.stringify(report)).not.toContain(AWS);
    expect(JSON.stringify(report)).not.toContain(PASSWORD);
  });

  run('write a cleaned copy that holds no secret, keeps the rest of the text, and passes the checker again without a secret warning', async () => {
    const file = upload('brd.md', 'Final line.');
    const cleaned = await redactDocument(file, { repoRoot });
    expect(cleaned).not.toBeNull();
    const text = cleaned!.buffer.toString('utf-8');
    expect(text).not.toContain(AWS);
    expect(text).not.toContain(PASSWORD);
    expect(text).toContain('key AKIAIOSFODNN7EXAMPLE');
    expect(text).toContain('password = <YOUR_PASSWORD_EXAMPLE>');
    expect(text).toContain('Final line.');
    expect(cleaned!.changes.map((c) => c.kind)).toEqual(['cloud access key', 'password, secret or key value']);
    const [again] = await checkDocuments([{ name: 'brd.md', buffer: cleaned!.buffer }], 'requirements', { repoRoot });
    expect(again.findings.filter((f) => f.id.startsWith('secret-'))).toEqual([]);
  });

  run('refuse to clean a file that is not plain text, so the caller never mistakes it for clean', async () => {
    expect(await redactDocument({ name: 'x.bin', buffer: Buffer.alloc(200, 1) }, { repoRoot })).toBeNull();
  });

  run('refuse when no Python can be found, instead of passing the file on', async () => {
    expect(await redactDocument(upload('brd.md', ''), { repoRoot, python: () => null })).toBeNull();
  });
});
