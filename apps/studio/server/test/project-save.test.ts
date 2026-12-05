import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => { vi.restoreAllMocks(); env?.cleanup(); });

const strays = (slug: string) => fs.readdirSync(env.store.brdPath(slug)).filter((n) => n.endsWith('.tmp'));

describe('saving a project record', () => {
  it('leaves no temporary file behind and keeps every earlier setting', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    env.store.update('demo', { sessionId: 'one' });
    env.store.update('demo', { agentId: 'two' });
    expect(env.store.get('demo')).toMatchObject({ name: 'Demo', sessionId: 'one', agentId: 'two' });
    expect(strays('demo')).toEqual([]);
  });

  it('never writes to a shared temporary name, so two writers cannot collide on one file', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    const used: string[] = [];
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { used.push(path.basename(String(from))); return rename(from, to); });
    env.store.update('demo', { sessionId: 'a' });
    env.store.update('demo', { sessionId: 'b' });
    expect(used).toHaveLength(2);
    expect(used[0]).not.toBe(used[1]);
    expect(used.every((n) => n !== '.studio.json.tmp')).toBe(true);
  });

  it('tries again when Windows briefly refuses the swap, then succeeds', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    const rename = fs.renameSync;
    let refused = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (refused < 2) { refused++; throw Object.assign(new Error('busy'), { code: 'EPERM' }); }
      return rename(from, to);
    });
    env.store.update('demo', { sessionId: 'after-retry' });
    expect(refused).toBe(2);
    expect(env.store.get('demo').sessionId).toBe('after-retry');
    expect(strays('demo')).toEqual([]);
  });

  it('removes its temporary file and reports the error when the swap keeps failing, leaving the old record intact', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    env.store.update('demo', { sessionId: 'keep-me' });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    expect(() => env.store.update('demo', { sessionId: 'lost' })).toThrow('disk full');
    vi.restoreAllMocks();
    expect(env.store.get('demo').sessionId).toBe('keep-me');
    expect(strays('demo')).toEqual([]);
  });
});
