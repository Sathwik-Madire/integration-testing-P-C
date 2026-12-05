import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HANDOFF_PREFIX, HANDOFF_VALUE, HANDOFF_VARIABLE, handoffRequested, handoffShow, LOGIN_HANDOFF_PREFIX, loginHandoff, outputIsPipe } from '../src/person-handoff.js';
import { PersonProof } from '../src/person.js';

const MESSAGE = (code: string) => `\nOpen Studio in your browser with this link:\n\n  http://127.0.0.1:4100/#open=${code}\n\nThe link works once.\n\n`;

describe('the desktop app hand-over of the one-time link', () => {
  it('is off unless the exact value is set', () => {
    expect(handoffRequested({})).toBe(false);
    expect(handoffRequested({ [HANDOFF_VARIABLE]: '1' })).toBe(false);
    expect(handoffRequested({ [HANDOFF_VARIABLE]: 'PARENT-PIPE' })).toBe(false);
    expect(handoffRequested({ [HANDOFF_VARIABLE]: HANDOFF_VALUE })).toBe(true);
  });

  it('leaves the normal way alone when it was not asked for', () => {
    expect(handoffShow({ env: {}, isPipe: () => true, write: () => { throw new Error('must not write'); } })).toBeUndefined();
  });

  it('refuses when standard output is not a pipe, and says so without the code', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const written: string[] = [];
    expect(handoffShow({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE }, isPipe: () => false, write: (line) => written.push(line) })).toBeUndefined();
    expect(written).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('writes one line with only the code, none of the explanation', () => {
    const written: string[] = [];
    const show = handoffShow({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE }, isPipe: () => true, write: (line) => written.push(line) });
    expect(show).toBeTypeOf('function');
    expect(show?.(MESSAGE('abc_DEF-123'))).toBe(true);
    expect(written).toEqual([`\n${HANDOFF_PREFIX} abc_DEF-123\n`]);
    expect(show?.('no code in this text')).toBe(false);
    expect(written).toHaveLength(1);
  });

  it('reports failure when the pipe cannot be written', () => {
    const show = handoffShow({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE }, isPipe: () => true, write: () => { throw new Error('closed'); } });
    expect(show?.(MESSAGE('x'))).toBe(false);
  });

  it('works with PersonProof: the same code the page can trade, once', () => {
    const written: string[] = [];
    const show = handoffShow({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE }, isPipe: () => true, write: (line) => written.push(line) });
    const proof = new PersonProof('http://127.0.0.1:4100', show);
    expect(proof.showLink()).toBe(true);
    const code = written[0]?.trim().split(' ')[1] ?? '';
    expect(code.length).toBeGreaterThan(20);
    expect(proof.open(code)).not.toBeNull();
    expect(proof.open(code)).toBeNull();
  });

  it('does not treat a file or a terminal as a pipe', () => {
    const file = path.join(os.tmpdir(), `orkest-handoff-${process.pid}.txt`);
    const handle = fs.openSync(file, 'w');
    try {
      expect(outputIsPipe(handle)).toBe(false);
    } finally {
      fs.closeSync(handle);
      fs.rmSync(file, { force: true });
    }
  });

  it('recognises a real pipe from a parent, and writes nothing to a file when output is redirected', async () => {
    const script = "const m=require('node:module');" +
      `const {handoffShow}=require(${JSON.stringify(path.resolve(import.meta.dirname, '..', 'src', 'person-handoff.ts').replace(/\\/g, '/'))});` +
      "const show=handoffShow();process.stdout.write(show?'SHOW\\n':'NONE\\n');if(show)show('#open=piped_code');";
    const run = (stdio: Array<'ignore' | 'pipe' | number>): Promise<string> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', script], { env: { ...process.env, [HANDOFF_VARIABLE]: HANDOFF_VALUE }, stdio: stdio as never });
      let out = '';
      child.stdout?.on('data', (chunk: Buffer) => void (out += chunk.toString()));
      child.on('error', reject);
      child.on('close', () => resolve(out));
    });
    const piped = await run(['ignore', 'pipe', 'ignore']);
    expect(piped).toContain('SHOW');
    expect(piped).toContain(`${HANDOFF_PREFIX} piped_code`);

    const file = path.join(os.tmpdir(), `orkest-handoff-redirect-${process.pid}.txt`);
    const handle = fs.openSync(file, 'w');
    try {
      await run(['ignore', handle, 'ignore']);
    } finally {
      fs.closeSync(handle);
    }
    const content = fs.readFileSync(file, 'utf-8');
    fs.rmSync(file, { force: true });
    expect(content).toContain('NONE');
    expect(content).not.toContain('piped_code');
  }, 30_000);
});

describe('the desktop app hand-over of a finished sign-in', () => {
  const TOKEN = 'f'.repeat(64);
  const desktopEnv = { [HANDOFF_VARIABLE]: HANDOFF_VALUE, ORKEST_DESKTOP: '1', ORKEST_DESKTOP_TOKEN: TOKEN };
  const CLAIM = 'A'.repeat(43);

  it('exists only for a desktop start that also asked for the hand-over and has a pipe', () => {
    const never = () => { throw new Error('must not write'); };
    expect(loginHandoff({ env: {}, isPipe: () => true, write: never })).toBeUndefined();
    expect(loginHandoff({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE }, isPipe: () => true, write: never })).toBeUndefined();
    expect(loginHandoff({ env: { ORKEST_DESKTOP: '1', ORKEST_DESKTOP_TOKEN: TOKEN }, isPipe: () => true, write: never })).toBeUndefined();
    expect(loginHandoff({ env: { ...desktopEnv, ORKEST_DESKTOP: 'true' }, isPipe: () => true, write: never })).toBeUndefined();
    expect(loginHandoff({ env: desktopEnv, isPipe: () => false, write: never })).toBeUndefined();
    expect(loginHandoff({ env: { ...desktopEnv, ORKEST_DESKTOP_TOKEN: 'short' }, isPipe: () => true, write: never })).toBeUndefined();
    expect(loginHandoff({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE, ORKEST_DESKTOP: '1' }, isPipe: () => true, write: never })).toBeUndefined();
  });

  it('writes one line with the claim code, and refuses a code of the wrong shape or a closed pipe', () => {
    const lines: string[] = [];
    const give = loginHandoff({ env: desktopEnv, isPipe: () => true, write: (line) => lines.push(line) }) as (code: string) => boolean;
    expect(give(CLAIM)).toBe(true);
    expect(lines).toEqual([`\n${LOGIN_HANDOFF_PREFIX} ${TOKEN} ${CLAIM}\n`]);
    expect(give('short')).toBe(false);
    expect(give(`${CLAIM} extra`)).toBe(false);
    expect(lines).toHaveLength(1);
    const closed = loginHandoff({ env: desktopEnv, isPipe: () => true, write: () => { throw new Error('EPIPE'); } }) as (code: string) => boolean;
    expect(closed(CLAIM)).toBe(false);
  });
});
