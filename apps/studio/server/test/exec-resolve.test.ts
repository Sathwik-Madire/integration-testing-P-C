import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanPastedPath, quoteForCmd, resolveProgram, spawnSpec, startProblem } from '../src/agents/exec.js';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-exec-'));
  dirs.push(d);
  return d;
};
const write = (file: string, text = ''): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

/** The text npm writes for a global command whose package ships a native program. */
const exeShim = (rel: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n"%dp0%\\${rel}"   %*\r\n`;
/** The text npm writes for a command whose package ships a JavaScript file. */
const jsShim = (rel: string) => `@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel}" %*\r\n`;

describe('cleanPastedPath', () => {
  const all = () => true;
  it('trims spaces and removes quotes of either kind', () => {
    expect(cleanPastedPath('  "C:\\Users\\Me\\.local\\bin\\claude.exe"  ', all)).toBe('C:\\Users\\Me\\.local\\bin\\claude.exe');
    expect(cleanPastedPath("'/home/me/.local/bin/claude'", all)).toBe('/home/me/.local/bin/claude');
  });
  it('keeps a path with spaces whole', () => {
    expect(cleanPastedPath('"C:\\Program Files\\Claude Code\\claude.exe"', all)).toBe('C:\\Program Files\\Claude Code\\claude.exe');
  });
  it('takes the first line that is a real file when several lines were pasted', () => {
    const exists = (p: string) => p.endsWith('claude.cmd');
    const pasted = 'C:\\Users\\Me\\AppData\\Roaming\\npm\\claude\r\nC:\\Users\\Me\\AppData\\Roaming\\npm\\claude.cmd\r\n';
    expect(cleanPastedPath(pasted, exists)).toBe('C:\\Users\\Me\\AppData\\Roaming\\npm\\claude.cmd');
  });
  it('falls back to the first non-empty line when none exists, so the error names something', () => {
    expect(cleanPastedPath('\n\n  /nope/one \n/nope/two\n', () => false)).toBe('/nope/one');
  });
  it('ignores blank text and answers null', () => {
    expect(cleanPastedPath('  \r\n ', all)).toBeNull();
    expect(cleanPastedPath('""', all)).toBeNull();
  });
});

describe('resolveProgram on Windows', () => {
  const win = { platform: 'win32' as const };

  it('runs a .exe or .com directly', () => {
    const dir = tmp();
    const exe = write(path.join(dir, 'claude.exe'));
    expect(resolveProgram(exe, win)).toEqual({ kind: 'direct', file: exe, args: [] });
    const com = write(path.join(dir, 'tool.COM'));
    expect(resolveProgram(com, win)).toEqual({ kind: 'direct', file: com, args: [] });
  });

  it('unwraps an npm .cmd shim to the .exe it launches', () => {
    const dir = tmp();
    const real = write(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    const shim = write(path.join(dir, 'claude.cmd'), exeShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
    expect(resolveProgram(shim, win)).toEqual({ kind: 'direct', file: real, args: [] });
  });

  it('unwraps a shim for a JavaScript program to node plus the script', () => {
    const dir = tmp();
    const script = write(path.join(dir, 'node_modules', 'codex', 'bin', 'codex.js'));
    const shim = write(path.join(dir, 'codex.cmd'), jsShim('node_modules\\codex\\bin\\codex.js'));
    expect(resolveProgram(shim, { ...win, execPath: '/usr/bin/node' })).toEqual({ kind: 'direct', file: '/usr/bin/node', args: [script] });
  });

  it('uses cmd.exe for a shim it cannot unwrap (extra arguments, missing target, plain .bat)', () => {
    const dir = tmp();
    const extra = write(path.join(dir, 'a.cmd'), exeShim('node_modules\\x\\bin\\x.exe').replace('%*', '--flag %*'));
    write(path.join(dir, 'node_modules', 'x', 'bin', 'x.exe'));
    expect(resolveProgram(extra, win)).toEqual({ kind: 'cmd', shim: extra, nodeShim: true });
    const missing = write(path.join(dir, 'b.cmd'), exeShim('node_modules\\gone\\bin\\gone.exe'));
    expect(resolveProgram(missing, win)).toEqual({ kind: 'cmd', shim: missing, nodeShim: true });
    const bat = write(path.join(dir, 'c.bat'), '@echo off\r\necho hi\r\n');
    expect(resolveProgram(bat, win)).toEqual({ kind: 'cmd', shim: bat, nodeShim: false });
  });

  it('finds the .cmd next to an extensionless npm shim or a .ps1', () => {
    const dir = tmp();
    const real = write(path.join(dir, 'node_modules', 'p', 'bin', 'p.exe'));
    write(path.join(dir, 'p.cmd'), exeShim('node_modules\\p\\bin\\p.exe'));
    const sh = write(path.join(dir, 'p'), '#!/bin/sh\n');
    const ps1 = write(path.join(dir, 'p.ps1'), '');
    expect(resolveProgram(sh, win)).toEqual({ kind: 'direct', file: real, args: [] });
    expect(resolveProgram(ps1, win)).toEqual({ kind: 'direct', file: real, args: [] });
  });

  it('says a file with no usable sibling cannot be started on Windows', () => {
    const dir = tmp();
    const sh = write(path.join(dir, 'tool'), '#!/bin/sh\n');
    expect(resolveProgram(sh, win)).toEqual({ kind: 'unusable', why: 'script' });
    expect(resolveProgram(write(path.join(dir, 'x.ps1')), win)).toEqual({ kind: 'unusable', why: 'script' });
  });

  it('runs everything directly on other systems', () => {
    expect(resolveProgram('/usr/local/bin/claude', { platform: 'linux' })).toEqual({ kind: 'direct', file: '/usr/local/bin/claude', args: [] });
    expect(resolveProgram('/opt/homebrew/bin/claude', { platform: 'darwin' })).toEqual({ kind: 'direct', file: '/opt/homebrew/bin/claude', args: [] });
  });
});

describe('spawnSpec', () => {
  it('passes a direct program and its arguments through untouched', () => {
    expect(spawnSpec({ kind: 'direct', file: 'C:\\a\\x.exe', args: ['run.js'] }, ['--version'])).toEqual({ file: 'C:\\a\\x.exe', args: ['run.js', '--version'], verbatim: false });
  });

  it('builds a cmd.exe /d /s /c line for a shim, one quoted argument at a time', () => {
    const spec = spawnSpec({ kind: 'cmd', shim: 'C:\\npm\\claude.cmd', nodeShim: true }, ['-p', 'hello world'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
    expect(spec).toMatchObject({ file: 'C:\\Windows\\System32\\cmd.exe', verbatim: true });
    const args = (spec as { args: string[] }).args;
    expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(args[3].startsWith('"') && args[3].endsWith('"')).toBe(true);
    expect(args[3]).toContain('claude.cmd');
  });

  it('refuses an argument with a line break in it, in plain words, instead of letting cmd.exe cut it short', () => {
    const spec = spawnSpec({ kind: 'cmd', shim: 'C:\\npm\\claude.cmd', nodeShim: true }, ['-p', 'line one\nline two']);
    expect(spec).toEqual({ problem: expect.stringMatching(/\.exe/) });
  });

  it('turns an unusable file into a plain problem', () => {
    expect(spawnSpec({ kind: 'unusable', why: 'script' }, [])).toEqual({ problem: expect.stringMatching(/Windows cannot run this kind of file/) });
  });
});

describe('quoteForCmd', () => {
  it('wraps in quotes and escapes what cmd.exe treats specially', () => {
    expect(quoteForCmd('plain', false)).toBe('^"plain^"');
    expect(quoteForCmd('a&b', false)).toBe('^"a^&b^"');
    expect(quoteForCmd('100%', false)).toBe('^"100^%^"');
    expect(quoteForCmd('say "hi"', false)).toBe('^"say^ \\^"hi\\^"^"');
  });
  it('escapes twice for a shim, which hands its arguments on to another command', () => {
    expect(quoteForCmd('a&b', true)).toBe('^^^"a^^^&b^^^"');
  });
});

describe.skipIf(process.platform !== 'win32')('a real cmd.exe round trip', () => {
  it('delivers awkward arguments to a program behind a shim exactly as given', () => {
    const dir = tmp();
    write(path.join(dir, 'echo.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    // An extra argument before %* keeps this from being unwrapped, so cmd.exe is really used.
    const shim = write(path.join(dir, 'echo.cmd'), `@ECHO off\r\nSET dp0=%~dp0\r\n"${process.execPath}" "%dp0%\\echo.js" --first %*\r\n`);
    const resolved = resolveProgram(shim, { platform: 'win32' });
    expect(resolved.kind).toBe('cmd');
    const wanted = ['hello world', 'a"b', '100%', 'a&b', 'x|y', '^caret', '(p)', 'C:\\dir\\', 'it\'s', 'a<b>c'];
    const spec = spawnSpec(resolved, wanted, process.env);
    if ('problem' in spec) throw new Error(spec.problem);
    const run = spawnSync(spec.file, spec.args, { encoding: 'utf-8', windowsVerbatimArguments: spec.verbatim, windowsHide: true });
    expect(run.error).toBeUndefined();
    expect(JSON.parse(run.stdout)).toEqual(['--first', ...wanted]);
  });
});

describe('startProblem', () => {
  const win = 'win32' as const;
  it('explains each error code in plain words', () => {
    expect(startProblem('EINVAL', 'C:\\x\\claude.cmd', win)).toMatch(/\.cmd/);
    expect(startProblem('EINVAL', 'C:\\x\\claude.cmd', win)).toMatch(/\.exe/);
    expect(startProblem('ENOENT', '/x/claude', 'linux')).toMatch(/was not found/);
    expect(startProblem('EACCES', '/x/claude', 'linux')).toMatch(/chmod/);
    expect(startProblem('EACCES', 'C:\\x\\claude.exe', win)).toMatch(/blocked/);
    expect(startProblem('EPERM', 'C:\\x\\claude.exe', win)).toMatch(/blocked/);
    expect(startProblem('ETIMEDOUT', '/x', 'linux')).toMatch(/did not answer in time/);
    expect(startProblem('E2BIG', '/x', 'linux')).toMatch(/command line was too long/);
    expect(startProblem('ENAMETOOLONG', '/x', 'linux')).toMatch(/command line was too long/);
  });
  it('never repeats the path', () => {
    for (const code of ['EINVAL', 'ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'EFTYPE', undefined]) {
      expect(startProblem(code, 'C:\\secret-folder\\claude.cmd', win)).not.toContain('secret-folder');
    }
  });
});
