import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectCamundaInstalls, installFor, installNote, minorOf } from '../src/camunda-install.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-c8-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A Camunda 8 Run folder: the launcher file and the distribution folders it unpacked. */
function c8run(parent: string, folder: string, versions: string[], launcher = 'c8run'): string {
  const dir = path.join(root, parent, folder);
  fs.mkdirSync(dir, { recursive: true });
  if (launcher) fs.writeFileSync(path.join(dir, launcher), '');
  for (const version of versions) fs.mkdirSync(path.join(dir, `camunda-zeebe-${version}`));
  return dir;
}
const detect = (options: Parameters<typeof detectCamundaInstalls>[0] = {}) => detectCamundaInstalls({ roots: [root, path.join(root, 'Camunda')], platform: 'linux', env: {}, ...options });

describe('minorOf', () => {
  it('takes the first two numbers', () => {
    expect(minorOf('8.9.19')).toBe('8.9');
    expect(minorOf('8.10.0-alpha1')).toBe('8.10');
  });
});

describe('detectCamundaInstalls', () => {
  it('finds the version from the camunda-zeebe-<version> folder inside the c8run folder', () => {
    const dir = c8run('Camunda', 'c8run', ['8.9.19']);
    expect(detect()).toEqual([{ version: '8.9.19', minor: '8.9', dir, runnable: true }]);
  });

  it('lists several installs, newest first, with a folder that holds two versions giving both', () => {
    const a = c8run('Camunda', 'c8run-8.7', ['8.7.4']);
    const b = c8run('Camunda', 'c8run', ['8.9.19', '8.9.2']);
    expect(detect().map((i) => [i.version, i.dir])).toEqual([['8.9.19', b], ['8.9.2', b], ['8.7.4', a]]);
  });

  it('sorts versions by number, not by text', () => {
    c8run('', 'c8run', ['8.9.2', '8.10.1', '8.9.10']);
    expect(detect().map((i) => i.version)).toEqual(['8.10.1', '8.9.10', '8.9.2']);
  });

  it('finds nothing in an empty tree, a missing root, or a folder with no distribution', () => {
    expect(detect()).toEqual([]);
    expect(detectCamundaInstalls({ roots: [path.join(root, 'nope')], platform: 'linux', env: {} })).toEqual([]);
    c8run('Camunda', 'c8run', []);
    expect(detect()).toEqual([]);
  });

  it('ignores a stray file named like a distribution and folders with other names', () => {
    const dir = c8run('Camunda', 'c8run', ['8.9.19']);
    fs.writeFileSync(path.join(dir, 'camunda-zeebe-8.8.1'), '');
    fs.mkdirSync(path.join(dir, 'camunda-zeebe-latest'));
    fs.mkdirSync(path.join(dir, 'camunda-zeebe-8.9'));
    fs.mkdirSync(path.join(root, 'Camunda', 'extracted'));
    expect(detect().map((i) => i.version)).toEqual(['8.9.19']);
  });

  it('marks an install not runnable when the launcher is missing, and uses the .exe name on Windows', () => {
    const missing = c8run('Camunda', 'c8run', ['8.9.19'], '');
    expect(detect()[0]).toMatchObject({ dir: missing, runnable: false });
    fs.writeFileSync(path.join(missing, 'c8run'), '');
    expect(detect({ platform: 'win32' })[0].runnable).toBe(false);
    fs.writeFileSync(path.join(missing, 'c8run.exe'), '');
    expect(detect({ platform: 'win32' })[0].runnable).toBe(true);
  });

  it('also looks in a folder on the PATH that holds the launcher', () => {
    const dir = c8run('elsewhere', 'tools', ['8.8.3']);
    expect(detectCamundaInstalls({ roots: [], platform: 'linux', env: { PATH: [path.join(root, 'nothing'), dir].join(path.delimiter) } }).map((i) => i.version)).toEqual(['8.8.3']);
  });

  it('finds an install in a folder with any name below a first-level folder, any patch version, and via C8RUN_DIR', () => {
    const tools = c8run('Tools', 'c8run-8.9', ['8.9.21']);
    expect(detect().map((i) => [i.version, i.dir])).toEqual([['8.9.21', tools]]);
    const far = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-c8-far-'));
    try {
      fs.writeFileSync(path.join(far, 'c8run'), '');
      fs.mkdirSync(path.join(far, 'camunda-zeebe-8.9.33'));
      expect(detectCamundaInstalls({ roots: [], platform: 'linux', env: { C8RUN_DIR: far } }).map((i) => i.version)).toEqual(['8.9.33']);
    } finally {
      fs.rmSync(far, { recursive: true, force: true });
    }
  });

  it('lists one install once, however many ways lead to it', () => {
    const dir = c8run('Camunda', 'c8run', ['8.9.19']);
    expect(detectCamundaInstalls({ roots: [root, path.join(root, 'Camunda'), path.join(root, 'Camunda')], platform: 'linux', env: { PATH: dir } })).toHaveLength(1);
  });

  it('reads folders only: the module does not even load a way to start a program', () => {
    expect(fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'camunda-install.ts'), 'utf-8')).not.toMatch(/child_process|spawn|execSync|execFile/);
  });
});

describe('installFor and installNote', () => {
  const installs = [
    { version: '8.9.19', minor: '8.9', dir: '/a', runnable: true },
    { version: '8.9.2', minor: '8.9', dir: '/b', runnable: true },
    { version: '8.7.4', minor: '8.7', dir: '/c', runnable: false },
  ];

  it('picks the newest install of the minor version', () => {
    expect(installFor(installs, '8.9')?.version).toBe('8.9.19');
    expect(installFor(installs, '8.6')).toBeNull();
    expect(installFor(installs, null)).toBeNull();
  });

  it('says plainly what is missing', () => {
    expect(installNote(installs, '8.9')).toBeNull();
    expect(installNote(installs, '8.6')).toBe('Camunda 8 Run 8.6 is not installed on this computer. Install Camunda 8 Run 8.6 to run this project. Camunda 8 Run 8.9.19 and 8.7.4 are installed.');
    expect(installNote([], '8.6')).toBe('Camunda 8 Run 8.6 is not installed on this computer. Install Camunda 8 Run 8.6 to run this project.');
    expect(installNote(installs, '8.7')).toBe('Camunda 8 Run 8.7.4 is installed, but its start program is missing. Install Camunda 8 Run 8.7 again to run this project.');
  });
});

describe('audit STUDIO-17: an install made inside the repository is not an install', () => {
  /** A repository folder (any folder here stands for it) next to a place outside it. */
  const repo = () => path.join(root, 'repo');

  it('ignores a Camunda 8 Run look-alike a run could have created in the repository', () => {
    c8run('repo/camunda-run', 'c8run', ['8.9.0']);
    expect(detect({ roots: [repo()], repoRoot: repo() })).toEqual([]);
    // the same folders outside the repository are found as before
    c8run('Camunda', 'c8run', ['8.9.0']);
    expect(detect({ roots: [root, path.join(root, 'Camunda')], repoRoot: repo() }).map((i) => i.version)).toEqual(['8.9.0']);
  });

  it('ignores one reached through a link from outside the repository', () => {
    const planted = c8run('repo/hidden', 'c8run', ['8.9.1']);
    fs.mkdirSync(path.join(root, 'Downloads'), { recursive: true });
    try {
      fs.symlinkSync(planted, path.join(root, 'Downloads', 'c8run-link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // links cannot be made here
    }
    expect(detect({ roots: [path.join(root, 'Downloads')], repoRoot: repo() })).toEqual([]);
  });

  it('keeps using the folder the person names with C8RUN_DIR, even inside the repository', () => {
    const own = c8run('repo/own', 'c8run', ['8.9.2']);
    expect(detect({ roots: [], env: { C8RUN_DIR: own }, repoRoot: repo() }).map((i) => i.version)).toEqual(['8.9.2']);
  });
});
