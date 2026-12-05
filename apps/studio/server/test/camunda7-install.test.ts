import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { C7RUN_ENV, c7ShutdownScript, c7StartScript, detectCamunda7Installs, installMatching, runtimeInstallNote, type CamundaInstall } from '../src/camunda-install.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-c7-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A Camunda 7 Run folder as unpacked: the scripts and the program they start. */
function c7run(parent: string, version: string, over: { scripts?: boolean; jar?: boolean } = {}): string {
  const dir = path.join(root, parent, `camunda-bpm-run-${version}`);
  fs.mkdirSync(path.join(dir, 'internal'), { recursive: true });
  if (over.scripts !== false) for (const f of ['start.sh', 'shutdown.sh']) fs.writeFileSync(path.join(dir, f), '');
  if (over.jar !== false) fs.writeFileSync(path.join(dir, 'internal', 'camunda-bpm-run-core.jar'), '');
  return dir;
}
const detect = (options: Parameters<typeof detectCamunda7Installs>[0] = {}) => detectCamunda7Installs({ roots: [root], platform: 'linux', env: {}, ...options });
const install = (version: string, runnable = true): CamundaInstall => ({ version, minor: version.split('.').slice(0, 2).join('.'), dir: `/c/camunda-bpm-run-${version}`, runnable });

describe('detectCamunda7Installs', () => {
  it('finds every version, newest first, in a folder such as C:/camunda', () => {
    c7run('camunda', '7.23.0');
    c7run('camunda', '7.24.0');
    const found = detect({ roots: [root, path.join(root, 'camunda')] });
    expect(found.map((i) => i.version)).toEqual(['7.24.0', '7.23.0']);
    expect(found.every((i) => i.runnable && i.minor === i.version.slice(0, 4))).toBe(true);
    expect(found[0].dir).toBe(path.resolve(root, 'camunda', 'camunda-bpm-run-7.24.0'));
  });

  it('finds an install directly in the root, and one two folders down inside a Camunda folder', () => {
    c7run('', '7.24.0');
    fs.mkdirSync(path.join(root, 'tools', 'camunda-stuff'), { recursive: true });
    c7run(path.join('tools', 'camunda-stuff'), '7.23.0');
    expect(detect().map((i) => i.version).sort()).toEqual(['7.23.0', '7.24.0']);
  });

  it('marks an install that lacks its scripts or its program as not runnable', () => {
    c7run('a', '7.24.0', { scripts: false });
    c7run('b', '7.23.0', { jar: false });
    const found = detect({ roots: [path.join(root, 'a'), path.join(root, 'b')] });
    expect(found.map((i) => [i.version, i.runnable])).toEqual([['7.24.0', false], ['7.23.0', false]]);
  });

  it('ignores a folder that is not named like an install and counts one folder reached twice once', () => {
    fs.mkdirSync(path.join(root, 'camunda-bpm-run-7.24.0-old'));
    fs.mkdirSync(path.join(root, 'camunda-bpm-run'));
    c7run('', '7.24.0');
    expect(detect({ roots: [root, root] }).map((i) => i.version)).toEqual(['7.24.0']);
  });

  it(`reads ${C7RUN_ENV} whether it names the install folder or the folder that holds it`, () => {
    const dir = c7run('somewhere-unusual', '7.24.0');
    expect(detect({ roots: [], env: { [C7RUN_ENV]: dir } }).map((i) => i.version)).toEqual(['7.24.0']);
    expect(detect({ roots: [], env: { [C7RUN_ENV]: path.dirname(dir) } }).map((i) => i.version)).toEqual(['7.24.0']);
    expect(detect({ roots: [], env: { [C7RUN_ENV]: `${dir}${path.sep}` } }).map((i) => i.version)).toEqual(['7.24.0']);
  });

  it('does not take a Camunda 8 Run folder for a Camunda 7 one', () => {
    fs.mkdirSync(path.join(root, 'c8run', 'camunda-zeebe-8.9.19'), { recursive: true });
    expect(detect()).toEqual([]);
  });

  it('names the scripts of the platform with forward slashes', () => {
    const i = install('7.24.0');
    expect(c7StartScript(i, 'win32')).toBe('/c/camunda-bpm-run-7.24.0/start.bat');
    expect(c7ShutdownScript(i, 'linux')).toBe('/c/camunda-bpm-run-7.24.0/shutdown.sh');
  });
});

describe('installMatching: never another version than the project needs', () => {
  const installs = [install('7.24.0'), install('7.23.0')];
  it('takes the exact version for a full version and any patch for a minor', () => {
    expect(installMatching(installs, '7.24.0')?.version).toBe('7.24.0');
    expect(installMatching(installs, '7.23')?.version).toBe('7.23.0');
    expect(installMatching(installs, '7.25.0')).toBeNull();
    expect(installMatching(installs, '7.24.1')).toBeNull();
    expect(installMatching(installs, null)).toBeNull();
  });
});

describe('runtimeInstallNote', () => {
  it('is silent when the version is installed and runnable', () => {
    expect(runtimeInstallNote('Camunda 7 Run', [install('7.24.0')], '7.24.0')).toBeNull();
  });
  it('says "installed 7.23.0, but this project needs 7.24.0" when another version is installed', () => {
    expect(runtimeInstallNote('Camunda 7 Run', [install('7.23.0')], '7.24.0')).toBe('Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0. Install Camunda 7 Run 7.24.0 to run this project.');
    expect(runtimeInstallNote('Camunda 7 Run', [install('7.23.0'), install('7.22.0')], '7.24.0')).toContain('7.23.0 and 7.22.0 are installed, but this project needs 7.24.0');
  });
  it('says when nothing is installed, or the start program is missing', () => {
    expect(runtimeInstallNote('Camunda 7 Run', [], '7.24.0')).toBe('Camunda 7 Run 7.24.0 is not installed on this computer. Install Camunda 7 Run 7.24.0 to run this project.');
    expect(runtimeInstallNote('Camunda 7 Run', [install('7.24.0', false)], '7.24.0')).toContain('start program is missing');
  });
  it('with no version asked for, any runnable install will do', () => {
    expect(runtimeInstallNote('Camunda 7 Run', [install('7.24.0')], null)).toBeNull();
    expect(runtimeInstallNote('Camunda 7 Run', [], null)).toBe('Camunda 7 Run is not installed on this computer.');
  });
});

describe('audit STUDIO-17: a Camunda 7 Run made inside the repository is not an install', () => {
  const repo = () => path.join(root, 'repo');

  it('ignores a look-alike a run could have created in the repository, and finds the same one outside it', () => {
    c7run('repo/camunda', '7.24.0');
    expect(detect({ roots: [repo(), path.join(repo(), 'camunda')], repoRoot: repo() })).toEqual([]);
    c7run('camunda', '7.24.0');
    expect(detect({ roots: [root, path.join(root, 'camunda')], repoRoot: repo() }).map((i) => i.version)).toEqual(['7.24.0']);
  });

  it('keeps using the folder the person names with C7RUN_DIR, even inside the repository', () => {
    const own = c7run('repo/own', '7.24.0');
    expect(detect({ roots: [], env: { [C7RUN_ENV]: path.dirname(own) }, repoRoot: repo() }).map((i) => i.version)).toEqual(['7.24.0']);
  });
});
