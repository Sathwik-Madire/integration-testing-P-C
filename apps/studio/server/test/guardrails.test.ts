import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDocuments, CHECK_FAILED_MESSAGE } from '../src/guardrails.js';
import { PYTHON_MISSING_TEXT } from '../src/python.js';

interface Script {
  /** What the checker prints. A string is sent as is; an object is sent as JSON. */
  out?: unknown;
  exitCode?: number;
  /** Never finish: the timeout must stop it. */
  hang?: boolean;
  error?: Error;
}

let roots: string[] = [];
afterEach(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  roots = [];
});

function repo(withVenv = false): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'));
  roots.push(root);
  if (withVenv) {
    const py = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
    fs.mkdirSync(py, { recursive: true });
    fs.writeFileSync(path.join(py, process.platform === 'win32' ? 'python.exe' : 'python'), '');
  }
  return root;
}

function fakeChecker(scripts: (Script | ((file: string) => Script))[] | Script) {
  const calls: { bin: string; args: string[]; options: Record<string, unknown>; existedDuringRun: boolean; content: string }[] = [];
  let active = 0;
  let peak = 0;
  const impl = ((bin: string, args: string[], options: Record<string, unknown>) => {
    const file = args[args.indexOf('--file') + 1];
    const pick = Array.isArray(scripts) ? scripts[calls.length] : scripts;
    const script = (typeof pick === 'function' ? pick(file) : pick) ?? {};
    calls.push({ bin, args, options, existedDuringRun: fs.existsSync(file), content: fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '' });
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    let killed = false;
    Object.assign(child, { stdout, stderr: new PassThrough(), pid: 0, kill: () => { killed = true; stdout.end(); setImmediate(() => child.emit('close', null)); return true; } });
    active++;
    peak = Math.max(peak, active);
    child.on('close', () => { active--; });
    setImmediate(() => {
      if (script.error) return void child.emit('error', script.error);
      if (script.hang) return;
      if (script.out !== undefined) stdout.write(typeof script.out === 'string' ? script.out : JSON.stringify(script.out));
      stdout.end();
      setImmediate(() => !killed && child.emit('close', script.exitCode ?? 0));
    });
    return child;
  }) as unknown as typeof spawn;
  return { impl, calls, peak: () => peak };
}

/** A Python that needs no real interpreter: these tests replace spawn itself. */
const PY = () => ({ file: 'python', args: [] as string[], version: '3.13.5', label: 'python' });

const file = (name: string, body = 'hello') => ({ name, buffer: Buffer.from(body) });
const verdictOk = { verdict: 'ok', looksLikeBrd: { score: 0.8, found: ['scope'], missing: [] }, findings: [], file: { name: 'x.md', size: 5 } };

describe('checkDocuments', () => {
  it('returns the checker verdict for each file, in order, without the keys it does not know', async () => {
    const root = repo();
    const fake = fakeChecker([
      { out: verdictOk },
      { out: { verdict: 'warn', looksLikeBrd: null, findings: [{ id: 'secret-token', severity: 'warn', message: 'Looks like a token.', excerpt: 'ab…yz', extra: 'drop me' }], leaked: 'x' } },
    ]);
    const reports = await checkDocuments([file('brd.md'), file('notes.md')], 'requirements', { repoRoot: root, spawnImpl: fake.impl, python: PY });
    expect(reports).toEqual([
      { name: 'brd.md', verdict: 'ok', findings: [], looksLikeBrd: { score: 0.8, found: ['scope'], missing: [] } },
      { name: 'notes.md', verdict: 'warn', findings: [{ id: 'secret-token', severity: 'warn', message: 'Looks like a token.', excerpt: 'ab…yz' }], looksLikeBrd: null },
    ]);
  });

  it('starts the checker without a shell, with the file, the kind and a timeout', async () => {
    const root = repo();
    const fake = fakeChecker({ out: verdictOk });
    await checkDocuments([file('brd.md')], 'organization', { repoRoot: root, spawnImpl: fake.impl, python: PY });
    const [call] = fake.calls;
    expect(call.bin).toBe('python');
    expect(call.args[0]).toBe(path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'document_guard.py'));
    expect(call.args.slice(1, 2)).toEqual(['--file']);
    expect(call.args.slice(-2)).toEqual(['--kind', 'organization']);
    expect(call.options.shell).toBeFalsy();
  });

  it('starts the Python the shared lookup found, with its leading arguments (py -3)', async () => {
    const root = repo();
    const fake = fakeChecker({ out: verdictOk });
    await checkDocuments([file('brd.md')], 'requirements', { repoRoot: root, spawnImpl: fake.impl, python: () => ({ file: 'py', args: ['-3'], version: '3.13.5', label: 'py -3' }) });
    expect(fake.calls[0].bin).toBe('py');
    expect(fake.calls[0].args.slice(0, 2)).toEqual(['-3', path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'document_guard.py')]);
  });

  it('says plainly that Python is missing, and starts nothing', async () => {
    const fake = fakeChecker({ out: verdictOk });
    const [report] = await checkDocuments([file('brd.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, python: () => null });
    expect(fake.calls).toHaveLength(0);
    expect(report.verdict).toBe('block');
    expect(report.findings[0].id).toBe('python-missing');
    expect(report.findings[0].message).toMatch(/Python 3 was not found/);
    expect(report.findings[0].message).toMatch(/npm run setup/);
  });

  it('writes each file to a private temp folder under a neutral name with its extension, then removes it', async () => {
    const root = repo();
    const fake = fakeChecker({ out: verdictOk });
    await checkDocuments([file('Secret Plan 2026.DOCX', 'bytes')], 'requirements', { repoRoot: root, spawnImpl: fake.impl, python: PY });
    const [call] = fake.calls;
    const tmp = call.args[call.args.indexOf('--file') + 1];
    expect(call.existedDuringRun).toBe(true);
    expect(call.content).toBe('bytes');
    expect(path.dirname(path.dirname(tmp)).toLowerCase()).toBe(path.resolve(os.tmpdir()).toLowerCase());
    expect(path.basename(tmp)).toBe('document.docx');
    expect(path.basename(tmp)).not.toMatch(/secret|plan/i);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.existsSync(path.dirname(tmp))).toBe(false);
  });

  it('keeps no strange extension', async () => {
    const root = repo();
    const fake = fakeChecker({ out: verdictOk });
    await checkDocuments([file('a.m d'), file('b.'), file('c.' + 'x'.repeat(30))], 'requirements', { repoRoot: root, spawnImpl: fake.impl, python: PY });
    const names = fake.calls.map((c) => path.basename(c.args[c.args.indexOf('--file') + 1]));
    expect(names).toEqual(['document', 'document', 'document']);
  });

  it('removes the temp folder even when the checker fails', async () => {
    const root = repo();
    const fake = fakeChecker({ error: new Error('spawn python ENOENT') });
    await checkDocuments([file('a.md')], 'requirements', { repoRoot: root, spawnImpl: fake.impl, python: PY });
    const tmp = fake.calls[0].args[fake.calls[0].args.indexOf('--file') + 1];
    expect(fs.existsSync(path.dirname(tmp))).toBe(false);
  });

  it('checks at most three files at a time', async () => {
    const root = repo();
    const fake = fakeChecker({ out: verdictOk });
    const files = Array.from({ length: 8 }, (_, i) => file(`f${i}.md`));
    const reports = await checkDocuments(files, 'requirements', { repoRoot: root, spawnImpl: fake.impl, python: PY });
    expect(reports.map((r) => r.name)).toEqual(files.map((f) => f.name));
    expect(fake.peak()).toBeLessThanOrEqual(3);
    expect(fake.peak()).toBeGreaterThan(1);
  });

  describe('fails closed with a block when', () => {
    const blocked = (name: string) => ({
      name, verdict: 'block', looksLikeBrd: null,
      findings: [{ id: 'check-failed', severity: 'block', message: CHECK_FAILED_MESSAGE }],
    });

    it('says so in plain words', () => {
      expect(CHECK_FAILED_MESSAGE).toBe('Studio could not check this file, so it was not uploaded.');
    });

    it.each([
      ['the program cannot start', { error: new Error('spawn python ENOENT') }],
      ['the output is not JSON', { out: 'Traceback (most recent call last)' }],
      ['the output is empty', { out: '' }],
      ['the output is a list', { out: [] }],
      ['the verdict is unknown', { out: { ...verdictOk, verdict: 'fine' } }],
      ['findings are not a list', { out: { ...verdictOk, findings: 'none' } }],
      ['a finding has the wrong shape', { out: { ...verdictOk, findings: [{ id: 5, severity: 'warn', message: 'x' }] } }],
      ['a finding has an unknown severity', { out: { ...verdictOk, findings: [{ id: 'x', severity: 'fatal', message: 'x' }] } }],
      ['the BRD score is out of range', { out: { ...verdictOk, looksLikeBrd: { score: 7, found: [], missing: [] } } }],
      ['the BRD lists are not lists', { out: { ...verdictOk, looksLikeBrd: { score: 0.5, found: 'a', missing: [] } } }],
      ['the program exits with an error', { out: verdictOk, exitCode: 1 }],
    ] as [string, Script][])('%s', async (_label, script) => {
      const fake = fakeChecker(script);
      const [report] = await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, python: PY });
      expect(report).toEqual(blocked('a.md'));
    });

    it('the checker takes too long (and it is stopped)', async () => {
      const fake = fakeChecker({ hang: true });
      const [report] = await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, timeoutMs: 30, python: PY });
      expect(report).toEqual(blocked('a.md'));
    });

    it('a slow first run is tried once more, and the second (warm) run decides', async () => {
      const fake = fakeChecker([{ hang: true }, { out: verdictOk }]);
      const [report] = await checkDocuments([file('screen.png')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, timeoutMs: 30, python: PY });
      expect(fake.calls).toHaveLength(2);
      expect(report.verdict).toBe('ok');
    });

    it('the output is far too large (and the checker is stopped)', async () => {
      const fake = fakeChecker({ out: JSON.stringify({ ...verdictOk, findings: [] }) + ' '.repeat(70 * 1024) });
      const [report] = await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, python: PY });
      expect(report).toEqual(blocked('a.md'));
    });

    it('blocks only the file that failed', async () => {
      const fake = fakeChecker([{ out: verdictOk }, { out: 'nope' }, { out: verdictOk }]);
      const reports = await checkDocuments([file('a.md'), file('b.md'), file('c.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, python: PY });
      expect(reports.map((r) => r.verdict).sort()).toEqual(['block', 'ok', 'ok']);
    });
  });

  it('caps the findings, the messages and the excerpts it passes on', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `secret-${i}`, severity: 'warn', message: 'm'.repeat(1000), excerpt: 'e'.repeat(300) }));
    const fake = fakeChecker({ out: { verdict: 'warn', looksLikeBrd: null, findings: many } });
    const [report] = await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, python: PY });
    expect(report.findings).toHaveLength(30);
    expect(report.findings[0].message.length).toBeLessThanOrEqual(400);
    expect(report.findings[0].excerpt!.length).toBeLessThanOrEqual(120);
  });

  it('never reports a verdict milder than its findings', async () => {
    const fake = fakeChecker({ out: { verdict: 'ok', looksLikeBrd: null, findings: [{ id: 'dangerous-file', severity: 'block', message: 'This is a program.' }] } });
    const [report] = await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo(), spawnImpl: fake.impl, python: PY });
    expect(report.verdict).toBe('block');
    const warn = fakeChecker({ out: { verdict: 'ok', looksLikeBrd: null, findings: [{ id: 'not-a-brd', severity: 'warn', message: 'Hmm.' }] } });
    expect((await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo(), spawnImpl: warn.impl, python: PY }))[0].verdict).toBe('warn');
  });

  it('fails closed with the real spawn when the checker is not in the repository', async () => {
    const [report] = await checkDocuments([file('a.md')], 'requirements', { repoRoot: repo() });
    expect(report.verdict).toBe('block');
    // Without any Python on the computer the plain "Python is missing" message is the right answer.
    expect([CHECK_FAILED_MESSAGE, PYTHON_MISSING_TEXT]).toContain(report.findings[0].message);
  }, 60_000);
});
