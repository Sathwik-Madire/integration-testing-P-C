import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveReadable } from '../src/artifacts.js';
import { HttpError } from '../src/errors.js';
import { isBelow, realPathBelow } from '../src/safe-path.js';
import { makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
let outside: string;

beforeEach(() => {
  env = makeEnv();
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.md'), 'top secret');
  env.store.create('loan', 'Loan');
  fs.mkdirSync(path.join(env.cfg.projectsDir, 'loan', 'docs'), { recursive: true });
  fs.writeFileSync(path.join(env.cfg.projectsDir, 'loan', 'docs', 'plan.md'), '# plan');
});
afterEach(() => {
  env.cleanup();
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('isBelow', () => {
  const root = path.resolve('some', 'root');
  it('accepts only strict descendants', () => {
    expect(isBelow(path.join(root, 'a.txt'), root)).toBe(true);
    expect(isBelow(path.join(root, 'a', 'b.txt'), root)).toBe(true);
    expect(isBelow(root, root)).toBe(false);
    expect(isBelow(`${root}-sibling${path.sep}a.txt`, root)).toBe(false);
    expect(isBelow(path.resolve('some', 'other', 'a.txt'), root)).toBe(false);
  });
});

describe('realPathBelow', () => {
  it('returns the real path of a file inside the root', () => {
    const root = path.join(env.cfg.projectsDir, 'loan');
    expect(realPathBelow(root, path.join(root, 'docs', 'plan.md'))).toBe(fs.realpathSync(path.join(root, 'docs', 'plan.md')));
  });

  it('throws for a file that does not exist', () => {
    const root = path.join(env.cfg.projectsDir, 'loan');
    expect(() => realPathBelow(root, path.join(root, 'docs', 'missing.md'))).toThrow();
  });

  it('throws for the root itself and for a path that climbs out of it', () => {
    const root = path.join(env.cfg.projectsDir, 'loan');
    expect(() => realPathBelow(root, root)).toThrow();
    expect(() => realPathBelow(root, path.resolve(root, '..', 'loan', '..', 'loan'))).toThrow();
    expect(() => realPathBelow(root, path.join(outside, 'secret.md'))).toThrow();
  });

  it('throws for a link that leaves the root', () => {
    const root = path.join(env.cfg.projectsDir, 'loan');
    fs.symlinkSync(outside, path.join(root, 'docs', 'escape'), 'junction');
    expect(() => realPathBelow(root, path.join(root, 'docs', 'escape', 'secret.md'))).toThrow();
  });

  it('follows a link that stays inside the root', () => {
    const root = path.join(env.cfg.projectsDir, 'loan');
    fs.mkdirSync(path.join(root, 'docs', 'real'));
    fs.writeFileSync(path.join(root, 'docs', 'real', 'a.md'), 'a');
    fs.symlinkSync(path.join(root, 'docs', 'real'), path.join(root, 'docs', 'alias'), 'junction');
    expect(realPathBelow(root, path.join(root, 'docs', 'alias', 'a.md'))).toBe(fs.realpathSync(path.join(root, 'docs', 'real', 'a.md')));
  });
});

describe('resolveReadable keeps refusing what it refused before the shared helper', () => {
  const refused = (requested: string) => {
    try {
      resolveReadable(env.store, 'loan', requested);
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(404);
      expect((e as HttpError).message).toBe('That file is not available.');
      return true;
    }
    return false;
  };

  it('serves a review file', () => {
    const file = resolveReadable(env.store, 'loan', 'docs/plan.md');
    expect(fs.readFileSync(file.absolute, 'utf-8')).toBe('# plan');
  });

  it.each(['../secret.md', 'docs/../../secret.md', '..\\secret.md', '/etc/passwd', 'C:\\Windows\\win.ini', 'docs/a\0.md', 'DOCS/plan.md'])('refuses %j', (p) => {
    expect(refused(p)).toBe(true);
  });

  it('refuses a file reached through a link that leaves the project', () => {
    fs.symlinkSync(outside, path.join(env.cfg.projectsDir, 'loan', 'docs', 'escape'), 'junction');
    expect(refused('docs/escape/secret.md')).toBe(true);
  });

  it('refuses a file larger than the read cap', () => {
    fs.writeFileSync(path.join(env.cfg.projectsDir, 'loan', 'docs', 'big.md'), Buffer.alloc(6 * 1024 * 1024));
    expect(refused('docs/big.md')).toBe(true);
  });
});
