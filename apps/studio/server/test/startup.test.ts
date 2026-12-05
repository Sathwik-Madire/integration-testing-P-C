import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeListenError, nodeMinimum, preflight } from '../src/startup.js';
import { REPO_ROOT } from './helpers.js';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-start-'));
  dirs.push(d);
  return d;
};
const repoLike = (): string => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.claude', 'skills'), { recursive: true });
  return root;
};
const errno = (code: string) => Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

describe('preflight', () => {
  it('passes on a good setup and hands back the configuration', () => {
    const root = repoLike();
    const result = preflight({ env: { STUDIO_REPO_ROOT: root, BRD_DIR: path.join(root, 'BRD') }, nodeVersion: '22.18.0', minimumNode: '22.18' });
    expect(result.problem).toBeNull();
    expect(result.cfg?.repoRoot).toBe(root);
  });

  it('names the Node version it has and the one it needs, and what to do', () => {
    const result = preflight({ env: { STUDIO_REPO_ROOT: repoLike() }, nodeVersion: '20.11.1', minimumNode: '22.18' });
    expect(result.problem).toMatch(/Node 22\.18/);
    expect(result.problem).toMatch(/20\.11\.1/);
    expect(result.problem).toMatch(/nodejs\.org/);
  });

  it('explains a bad port in a sentence', () => {
    for (const bad of ['abc', '0', '70000', '-5', '4100.5']) {
      const result = preflight({ env: { STUDIO_REPO_ROOT: repoLike(), STUDIO_PORT: bad }, nodeVersion: '22.18.0', minimumNode: '22.18' });
      expect(result.problem, bad).toMatch(/STUDIO_PORT/);
      expect(result.problem, bad).toMatch(/1 and 65535/);
      expect(result.problem).not.toMatch(/ at |Error:/);
    }
  });

  it('explains another bad number setting in a sentence', () => {
    const result = preflight({ env: { STUDIO_REPO_ROOT: repoLike(), STUDIO_MAX_FILES: 'lots' }, nodeVersion: '22.18.0', minimumNode: '22.18' });
    expect(result.problem).toMatch(/STUDIO_MAX_FILES/);
  });

  it('explains a repository folder that is not the repository', () => {
    const empty = tmp();
    const result = preflight({ env: { STUDIO_REPO_ROOT: empty }, nodeVersion: '22.18.0', minimumNode: '22.18' });
    expect(result.problem).toMatch(/STUDIO_REPO_ROOT/);
    expect(result.problem).toMatch(/\.claude\/skills/);
  });

  it('explains an upload folder it cannot create', () => {
    const root = repoLike();
    const file = path.join(root, 'a-file');
    fs.writeFileSync(file, '');
    const result = preflight({ env: { STUDIO_REPO_ROOT: root, BRD_DIR: path.join(file, 'BRD') }, nodeVersion: '22.18.0', minimumNode: '22.18' });
    expect(result.problem).toMatch(/BRD_DIR/);
    expect(result.problem).toMatch(/cannot create/);
  });
});

describe('describeListenError', () => {
  it('explains a busy port and how to choose another', () => {
    const text = describeListenError(errno('EADDRINUSE'), 4100, '127.0.0.1');
    expect(text).toMatch(/Port 4100 is already in use/);
    expect(text).toMatch(/STUDIO_PORT/);
    expect(text).toMatch(/http:\/\/127\.0\.0\.1:4100/);
  });
  it('explains a port that needs special rights', () => {
    expect(describeListenError(errno('EACCES'), 80, '127.0.0.1')).toMatch(/does not allow/);
  });
  it('gives anything else as one plain sentence, with the code', () => {
    const text = describeListenError(errno('EADDRNOTAVAIL'), 4100, '127.0.0.1');
    expect(text).toMatch(/could not start listening/);
    expect(text).toMatch(/EADDRNOTAVAIL/);
    expect(text).not.toMatch(/ at /);
  });
});

describe('nodeMinimum', () => {
  it('reads engines.node from the package.json of apps/studio', () => {
    expect(nodeMinimum(REPO_ROOT)).toMatch(/^\d+\.\d+/);
  });
  it('falls back to a built-in number when the file is missing', () => {
    expect(nodeMinimum(tmp())).toMatch(/^\d+\.\d+/);
  });
});

describe('the real server start', () => {
  const studio = path.join(REPO_ROOT, 'apps', 'studio');
  const start = (env: Record<string, string>) => {
    const base = tmp();
    return spawnSync(process.execPath, ['--import', 'tsx', path.join('server', 'src', 'server.ts')], {
      cwd: studio, encoding: 'utf-8', timeout: 60_000, windowsHide: true,
      env: {
        ...process.env,
        STUDIO_SETTINGS_FILE: path.join(base, 'settings.json'), BRD_DIR: path.join(base, 'BRD'), PROJECTS_DIR: path.join(base, 'projects'), BACKUPS_DIR: path.join(base, 'backups'),
        ...env,
      },
    });
  };

  it('exits with one plain line for a bad port, no stack trace', () => {
    const run = start({ STUDIO_PORT: 'abc' });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/STUDIO_PORT/);
    expect(run.stderr).not.toMatch(/\n\s+at /);
    expect(run.stdout).not.toMatch(/running at/);
  }, 90_000);

  it('exits with a plain line when the port is taken', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const run = await new Promise<ReturnType<typeof spawnSync>>((resolve) => setImmediate(() => resolve(start({ STUDIO_PORT: String(port) }))));
      expect(run.status).toBe(1);
      expect(String(run.stderr)).toMatch(new RegExp(`Port ${port} is already in use`));
      expect(String(run.stderr)).not.toMatch(/\n\s+at /);
    } finally {
      blocker.close();
    }
  }, 90_000);
});
