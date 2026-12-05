import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { launchFor, spawnCommandFor } from '../src/agents/launch.js';
import { agentIds, getAgent } from '../src/agents/index.js';
import { detectAgent, probeExecutable, standardFolders, versionWarning } from '../src/settings-probe.js';
import { olderThan } from '../src/version.js';
import { EMPTY_SETTINGS } from '../src/settings.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, settle, type TestEnv } from './helpers.js';

let dirs: string[] = [];
let env: TestEnv | undefined;
afterEach(() => {
  env?.cleanup();
  env = undefined;
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-port-'));
  dirs.push(d);
  return d;
};
const write = (file: string, text = ''): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (!file.endsWith('.exe') && !file.endsWith('.cmd') && process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
};
const exeShim = (rel: string) => `@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\${rel}"   %*\r\n`;
const forwardingShim = (rel: string, extra = '') => `@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\${rel}" ${extra}%*\r\n`;

function scripted(out: string, code = 0, error?: NodeJS.ErrnoException) {
  const calls: { file: string; args: string[]; options: Record<string, unknown> }[] = [];
  const impl = ((file: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ file, args, options });
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(child, { stdout, stderr: new PassThrough(), kill: () => true });
    setImmediate(() => {
      if (error) return void child.emit('error', error);
      stdout.write(out);
      stdout.end();
      setImmediate(() => child.emit('close', code));
    });
    return child;
  }) as unknown as typeof spawn;
  return { impl, calls };
}
const errno = (code: string) => Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

describe('probing through a Windows shim (simulated platform)', () => {
  it('runs the .exe behind an npm .cmd shim instead of the shim', async () => {
    const dir = tmp();
    const real = write(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    const shim = write(path.join(dir, 'claude.cmd'), exeShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
    const { impl, calls } = scripted('2.1.302 (Claude Code)\n');
    const result = await probeExecutable({ agentId: 'claude', executablePath: shim, wsl: null }, { spawnImpl: impl, platform: 'win32' });
    expect(result).toEqual({ ok: true, version: '2.1.302' });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(real);
    expect(calls[0].args).toEqual(['--version']);
    expect(calls[0].options.shell).toBeFalsy();
  });

  it('runs the .cmd next to an extensionless npm shim', async () => {
    const dir = tmp();
    const real = write(path.join(dir, 'node_modules', 'claude-code', 'bin', 'claude.exe'));
    write(path.join(dir, 'claude.cmd'), exeShim('node_modules\\claude-code\\bin\\claude.exe'));
    const bare = write(path.join(dir, 'claude'), '#!/bin/sh\n');
    const { impl, calls } = scripted('2.1.302');
    const result = await probeExecutable({ agentId: 'claude', executablePath: bare, wsl: null }, { spawnImpl: impl, platform: 'win32' });
    expect(result.ok).toBe(true);
    expect(calls[0].file).toBe(real);
  });

  it('uses cmd.exe /d /s /c with verbatim arguments for a shim it cannot unwrap', async () => {
    const dir = tmp();
    write(path.join(dir, 'node_modules', 'x', 'bin', 'x.exe'));
    const shim = write(path.join(dir, 'claude.cmd'), forwardingShim('node_modules\\x\\bin\\x.exe', '--flag '));
    const { impl, calls } = scripted('1.2.3');
    const result = await probeExecutable({ agentId: 'claude', executablePath: shim, wsl: null }, { spawnImpl: impl, platform: 'win32' });
    expect(result.ok).toBe(true);
    expect(calls[0].file.toLowerCase()).toMatch(/cmd(\.exe)?$/);
    expect(calls[0].args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(calls[0].options.windowsVerbatimArguments).toBe(true);
    expect(calls[0].options.shell).toBeFalsy();
  });

  it('says a plain shell script is the wrong kind of file for Windows', async () => {
    const dir = tmp();
    const bare = write(path.join(dir, 'claude'), '#!/bin/sh\n');
    const { impl, calls } = scripted('1.0.0');
    const result = await probeExecutable({ agentId: 'claude', executablePath: bare, wsl: null }, { spawnImpl: impl, platform: 'win32' });
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/Windows cannot run this kind of file/) });
    expect(calls).toHaveLength(0);
  });

  it('works on a path with spaces', async () => {
    const dir = path.join(tmp(), 'Program Files', 'Claude Code');
    const exe = write(path.join(dir, 'claude.exe'));
    const { impl, calls } = scripted('2.0.1');
    expect((await probeExecutable({ agentId: 'claude', executablePath: exe, wsl: null }, { spawnImpl: impl, platform: 'win32' })).ok).toBe(true);
    expect(calls[0].file).toBe(exe);
  });
});

describe('plain messages for start failures', () => {
  const NODE = process.execPath;
  it.each([
    ['EINVAL', /\.exe|could not be started/],
    ['ENOENT', /was not found/],
    ['EACCES', /./],
    ['EPERM', /./],
    ['EFTYPE', /could not be started/],
  ])('%s', async (code, pattern) => {
    const { impl } = scripted('', 0, errno(code));
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl });
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(pattern) });
    if (!result.ok) expect(result.reason).not.toContain(path.dirname(NODE));
  });

  it('says a program without a version is a different program, and a non-zero exit is an error', async () => {
    expect(await probeExecutable({ agentId: 'claude', executablePath: process.execPath, wsl: null }, { spawnImpl: scripted('hello').impl })).toEqual({
      ok: false, reason: 'This looks like a different program: it did not report a version.',
    });
    expect(await probeExecutable({ agentId: 'claude', executablePath: process.execPath, wsl: null }, { spawnImpl: scripted('', 3).impl })).toEqual({
      ok: false, reason: expect.stringMatching(/exited with an error/),
    });
  });

  it('refuses a file that is not runnable on Linux or macOS', async () => {
    if (process.platform === 'win32') return;
    const file = path.join(tmp(), 'claude');
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);
    const result = await probeExecutable({ agentId: 'claude', executablePath: file, wsl: null }, { spawnImpl: scripted('1.0.0').impl });
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/chmod/) });
  });
});

describe('version minimum', () => {
  it('compares versions numerically', () => {
    expect(olderThan('1.9.0', '2.0.0')).toBe(true);
    expect(olderThan('2.0.0', '2.0.0')).toBe(false);
    expect(olderThan('2.10.0', '2.9.9')).toBe(false);
    expect(olderThan('2.0.0-beta.1', '2.0.0')).toBe(false);
  });
  it('warns for an older Claude Code, stays quiet for a new one or an agent without a documented minimum', () => {
    const claude = getAgent('claude')!;
    expect(claude.minVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(versionWarning(claude, '1.0.0')).toMatch(/older than/);
    expect(versionWarning(claude, '2.1.302')).toBeNull();
    expect(versionWarning(getAgent('codex')!, '0.0.1')).toBeNull();
    expect(versionWarning(claude, null)).toBeNull();
  });
  it('puts the warning in the probe result without failing it', async () => {
    const result = await probeExecutable({ agentId: 'claude', executablePath: process.execPath, wsl: null }, { spawnImpl: scripted('claude 1.0.0').impl });
    expect(result).toEqual({ ok: true, version: '1.0.0', warning: expect.stringMatching(/older than/) });
  });
});

describe('standard install folders', () => {
  const claude = getAgent('claude')!;
  const win = standardFolders(claude, { env: { APPDATA: 'C:\\Users\\Me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Me\\AppData\\Local' }, platform: 'win32', home: 'C:\\Users\\Me', execPath: 'C:\\Program Files\\nodejs\\node.exe' });
  it('Windows: native installer, npm global, WinGet, node folder', () => {
    expect(win).toContain('C:\\Users\\Me\\.local\\bin');
    expect(win).toContain('C:\\Users\\Me\\AppData\\Roaming\\npm');
    expect(win).toContain('C:\\Users\\Me\\AppData\\Local\\Microsoft\\WinGet\\Links');
    expect(win).toContain('C:\\Program Files\\nodejs');
  });
  it('macOS: Homebrew on Apple silicon and Intel, npm folders, native installer', () => {
    const mac = standardFolders(claude, { env: { npm_config_prefix: '/Users/me/.npm-prefix' }, platform: 'darwin', home: '/Users/me', execPath: '/usr/local/bin/node' });
    expect(mac).toEqual(expect.arrayContaining(['/Users/me/.local/bin', '/opt/homebrew/bin', '/usr/local/bin', '/Users/me/.npm-global/bin', '/Users/me/.npm-prefix/bin']));
  });
  it('Linux: native installer, /usr/local/bin, /usr/bin, linuxbrew', () => {
    const linux = standardFolders(claude, { env: {}, platform: 'linux', home: '/home/me', execPath: '/usr/bin/node' });
    expect(linux).toEqual(expect.arrayContaining(['/home/me/.local/bin', '/usr/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin']));
    expect(linux.some((f) => f.includes('\\'))).toBe(false);
  });
  it('names each Windows agent folder from its own binary names (Cursor)', () => {
    const cursor = standardFolders(getAgent('cursor')!, { env: { LOCALAPPDATA: 'C:\\L' }, platform: 'win32', home: 'C:\\H', execPath: 'C:\\n\\node.exe' });
    expect(cursor).toContain('C:\\L\\cursor-agent');
  });
});

describe('detecting the agent', () => {
  const home = () => tmp();

  it('finds a .cmd shim and a .exe through PATH and PATHEXT, the .exe first, and lists the folders searched', async () => {
    const a = tmp();
    const b = tmp();
    const shim = write(path.join(a, 'claude.cmd'), exeShim('node_modules\\c\\claude.exe'));
    const exe = write(path.join(b, 'claude.exe'));
    const result = await detectAgent(getAgent('claude')!, {
      env: { PATH: [a, b].join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS' }, platform: 'win32', home: home(), spawnImpl: scripted('', 1, errno('ENOENT')).impl,
    });
    expect(result.candidates.map((c) => c.path)).toEqual([exe, shim]);
    expect(result.searched.slice(0, 2)).toEqual([a, b]);
    expect(result.searched.length).toBeGreaterThan(2);
  });

  it('does not offer an extensionless npm script on Windows', async () => {
    const a = tmp();
    write(path.join(a, 'claude'), '#!/bin/sh\n');
    const result = await detectAgent(getAgent('claude')!, { env: { PATH: a }, platform: 'win32', home: home(), spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(result.candidates).toEqual([]);
  });

  it('does not take a desktop app of the same name for the command line program (a Devin or Cursor IDE is not their CLI)', async () => {
    const h = home();
    const app = path.join(h, 'AppData', 'Local', 'Programs', 'devin');
    const exe = write(path.join(app, 'devin.exe'));
    write(path.join(app, 'chrome_100_percent.pak'));
    const ide = await detectAgent(getAgent('devin')!, { env: { PATH: '' }, platform: 'win32', home: h, spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(ide.candidates.map((c) => c.path)).not.toContain(exe);
    expect(ide.candidates).toEqual([]);
    // The same name in a plain folder, with no application files beside it, is still found.
    const plain = tmp();
    const cli = write(path.join(plain, 'devin.exe'));
    const found = await detectAgent(getAgent('devin')!, { env: { PATH: plain }, platform: 'win32', home: h, spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(found.candidates.map((c) => c.path.toLowerCase())).toContain(cli.toLowerCase());
  });

  it('finds the agent in a standard folder that is not on PATH (native installer layout)', async () => {
    const h = home();
    const exe = write(path.join(h, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'));
    const result = await detectAgent(getAgent('claude')!, { env: { PATH: '' }, platform: process.platform, home: h, spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(result.candidates.map((c) => c.path)).toContain(exe);
    expect(result.searched).toContain(path.join(h, '.local', 'bin'));
  });

  it.skipIf(process.platform !== 'win32')('finds an npm global layout through APPDATA on Windows', async () => {
    const h = home();
    const roaming = path.join(h, 'AppData', 'Roaming');
    const shim = write(path.join(roaming, 'npm', 'claude.cmd'), exeShim('node_modules\\c\\claude.exe'));
    const result = await detectAgent(getAgent('claude')!, { env: { PATH: '', APPDATA: roaming }, platform: 'win32', home: h, spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(result.candidates.map((c) => c.path.toLowerCase())).toContain(shim.toLowerCase());
  });

  it('copes with quotes and empty entries in PATH, and a folder that does not exist', async () => {
    const a = tmp();
    const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const exe = write(path.join(a, name));
    const result = await detectAgent(getAgent('claude')!, { env: { PATH: [`"${a}"`, '', path.join(a, 'gone')].join(path.delimiter) }, platform: process.platform, home: home(), spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(result.candidates.map((c) => c.path)).toEqual([exe]);
  });

  it('reports the searched folders even when nothing is found', async () => {
    const result = await detectAgent(getAgent('claude')!, { env: { PATH: '' }, platform: process.platform, home: home(), spawnImpl: scripted('', 1, errno('ENOENT')).impl });
    expect(result.candidates).toEqual([]);
    expect(result.searched.length).toBeGreaterThan(0);
  });
});

describe('help text for finding an agent', () => {
  it.each(agentIds)('%s: one command that prints one path, no where.exe, and says which line to paste', (id) => {
    const agent = getAgent(id)!;
    const first = agent.binaries[0];
    expect(agent.findHelp.windows[0]).toContain(`Get-Command ${first} -CommandType Application`);
    expect(agent.findHelp.windows[0]).toContain('Select-Object -First 1');
    expect(agent.findHelp.windows.join(' ')).not.toContain('where.exe');
    expect(agent.findHelp.windows[1]).toMatch(/Paste exactly that line/);
    expect(agent.findHelp.macos[0]).toBe(`Open Terminal and run: command -v ${first}`);
    expect(agent.findHelp.linux[0]).toBe(`Open a terminal and run: command -v ${first}`);
    for (const os of ['windows', 'macos', 'linux'] as const) expect(agent.findHelp[os][1]).toMatch(/one line/);
  });
  it('mentions the second command name for Cursor', () => {
    expect(getAgent('cursor')!.findHelp.macos.join(' ')).toContain('"agent"');
  });
});

describe('launching from Settings', () => {
  it('unwraps a Windows shim for a run, and keeps a plain program as it was', () => {
    const dir = tmp();
    const real = write(path.join(dir, 'node_modules', 'p', 'bin', 'p.exe'));
    const shim = write(path.join(dir, 'p.cmd'), exeShim('node_modules\\p\\bin\\p.exe'));
    expect(launchFor({ ...EMPTY_SETTINGS, executablePath: shim }, dir, 'win32')).toEqual({ file: real, prefixArgs: [] });
    expect(launchFor({ ...EMPTY_SETTINGS, executablePath: process.execPath }, dir)).toEqual({ file: process.execPath, prefixArgs: [] });
  });

  it('builds a cmd.exe command for a shim that cannot be unwrapped, and refuses a prompt with line breaks plainly', () => {
    const dir = tmp();
    const shim = write(path.join(dir, 'p.cmd'), forwardingShim('node_modules\\gone\\p.exe', '--x '));
    const launch = launchFor({ ...EMPTY_SETTINGS, executablePath: shim }, dir, 'win32')!;
    expect(launch.program).toMatchObject({ kind: 'cmd' });
    const spec = spawnCommandFor(launch, ['-p', 'hello'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
    expect(spec).toMatchObject({ file: 'C:\\Windows\\System32\\cmd.exe', verbatim: true });
    expect(spawnCommandFor(launch, ['-p', 'a\nb'])).toEqual({ problem: expect.stringMatching(/\.exe/) });
  });

  it('passes WSL launches through untouched', () => {
    const launch = launchFor({ ...EMPTY_SETTINGS, executablePath: '/home/me/x', wsl: { distro: 'Ubuntu' } }, 'C:\\repo', 'win32')!;
    expect(spawnCommandFor(launch, ['go'])).toEqual({ file: 'wsl.exe', args: ['-d', 'Ubuntu', '--cd', '/mnt/c/repo', '-e', '/home/me/x', 'go'], verbatim: false });
  });
});

describe('a run that cannot start', () => {
  const runWith = (error: NodeJS.ErrnoException | null, settings = claudeSettings({ agentId: 'claude' })) => {
    env = makeEnv();
    env.store.create('loan', 'Loan');
    const spawned = fakeSpawn([error ? { lines: [], error } : { lines: [] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings);
    runner.send('loan', { text: 'go', engine: 'auto' });
    return { runner, spawned };
  };
  const last = () => env!.hub.read('loan').flatMap((i) => (i.event.type === 'message' ? [i.event] : [])).at(-1)!.text;

  it.each([
    ['EINVAL', /\.exe|could not be started/],
    ['EACCES', /./],
    ['ENOENT', /was not found/],
  ])('says in plain words what %s means', async (code, pattern) => {
    const { runner } = runWith(errno(code));
    await settle();
    expect(runner.status('loan')).toBe('failed');
    expect(last()).toMatch(/^Claude Code could not be started\./);
    expect(last()).toMatch(pattern);
    expect(last()).not.toContain(process.execPath);
  });

  it.skipIf(process.platform !== 'win32')('starts an agent through its .cmd shim without the shell (Windows)', async () => {
    const dir = tmp();
    const real = write(path.join(dir, 'node_modules', 'p', 'bin', 'p.exe'));
    const shim = write(path.join(dir, 'p.cmd'), exeShim('node_modules\\p\\bin\\p.exe'));
    const { spawned } = runWith(null, claudeSettings({ agentId: 'claude', executablePath: shim }));
    await settle();
    expect(spawned.calls[0].bin).toBe(real);
  });
});
