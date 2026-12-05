import { describe, expect, it, vi } from 'vitest';
import { HANDOFF_PREFIX, HANDOFF_VALUE, HANDOFF_VARIABLE, handoffRequested, handoffShow } from '../src/person-handoff.js';
import { PersonProof } from '../src/person.js';

/**
 * Attack set 1 on the hand-over of the one-time link to the desktop app: hostile text in the message, a code that is too long or not plain, a request that is
 * not exactly the agreed one, and the same code or a flood of requests used again. Each case says what must NOT reach the pipe.
 */
const ON = { [HANDOFF_VARIABLE]: HANDOFF_VALUE };
const pipeShow = (written: string[]) => handoffShow({ env: ON, isPipe: () => true, write: (line) => written.push(line) });

describe('attack 1: what may be written to the pipe', () => {
  it('writes one line holding the code and nothing from the rest of a hostile message', () => {
    const written: string[] = [];
    const show = pipeShow(written);
    const forged = `${HANDOFF_PREFIX} forgedforgedforged`;
    // The message tries to smuggle a second hand-over line and other text in after and before the real code.
    expect(show?.(`before\n${forged}\n#open=realcode_1234567890\r\n${forged}\n#open=second_code_12345678\n`)).toBe(true);
    expect(written).toEqual([`\n${HANDOFF_PREFIX} realcode_1234567890\n`]);
    expect(written[0].split('\n').filter((l) => l.startsWith(HANDOFF_PREFIX))).toHaveLength(1);
    expect(written[0]).not.toContain('forged');
  });

  it('writes nothing when the code runs on into characters that are not plain', () => {
    for (const text of [
      '#open=abc def',
      '#open=abc\u0000def',
      '#open=abc/../../etc',
      '#open=abc?x=1',
      '#open=abc%0d%0aX',
      '#open=ａｂｃ',
      '#open=',
      '#open= ',
      'open=abc',
      '#OPEN=abc',
    ]) {
      const written: string[] = [];
      const result = pipeShow(written)?.(text);
      // A run of plain characters before the bad one is a different (shorter) code, never the whole text: the line may only hold plain characters.
      for (const line of written) expect(line).toMatch(new RegExp(`^\\n${HANDOFF_PREFIX} [\\w-]{1,128}\\n$`));
      if (written.length === 0) expect(result).toBe(false);
    }
    const written: string[] = [];
    expect(pipeShow(written)?.('#open=abc\u0000def')).toBe(false);
    expect(pipeShow(written)?.('#open=ａｂｃ')).toBe(false);
    expect(written).toEqual([]);
  });

  it('refuses a code longer than the app accepts instead of cutting it', () => {
    const written: string[] = [];
    const show = pipeShow(written);
    expect(show?.(`#open=${'a'.repeat(129)}`)).toBe(false);
    expect(show?.(`#open=${'a'.repeat(1_000_000)}`)).toBe(false);
    expect(written).toEqual([]);
    expect(show?.(`#open=${'a'.repeat(128)}`)).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0].length).toBeLessThan(200);
  });

  it('is only asked for with the exact agreed value', () => {
    for (const value of ['parent-pipe ', ' parent-pipe', 'Parent-Pipe', 'parent_pipe', 'true', '1', 'yes', '', 'parent-pipe\n', 'parent-pipe,other', 'parent-pipe\u0000x']) {
      expect(handoffRequested({ [HANDOFF_VARIABLE]: value }), JSON.stringify(value)).toBe(false);
    }
    expect(handoffRequested({ [HANDOFF_VARIABLE.toLowerCase()]: HANDOFF_VALUE })).toBe(false);
    expect(handoffRequested({ [`X${HANDOFF_VARIABLE}`]: HANDOFF_VALUE })).toBe(false);
    expect(handoffRequested({ [HANDOFF_VARIABLE]: undefined })).toBe(false);
  });

  it('never writes when the output is not a pipe, whatever the message holds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const written: string[] = [];
    const show = handoffShow({ env: ON, isPipe: () => false, write: (line) => written.push(line) });
    expect(show).toBeUndefined();
    expect(written).toEqual([]);
    // The warning names the variable but never a code.
    expect(String(warn.mock.calls[0]?.[0])).not.toMatch(/#open|[A-Za-z0-9_-]{30,}/);
    warn.mockRestore();
  });

  it('treats a pipe check that throws as "not a pipe"', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const show = handoffShow({ env: ON, isPipe: () => { throw new Error('boom'); }, write: () => { throw new Error('must not write'); } });
    // A throwing check must not crash start-up: it counts as "not a pipe", so there is no hand-over.
    expect(show).toBeUndefined();
    warn.mockRestore();
  });
});

describe('attack 1: the same code or a flood of requests', () => {
  it('hands over the unused code again for a quick repeat, and never writes more than one line within the repeat window', () => {
    const written: string[] = [];
    let now = 1_000_000;
    const proof = new PersonProof('http://127.0.0.1:4100', pipeShow(written), () => now);
    for (let n = 0; n < 500; n++) proof.showLink();
    expect(written).toHaveLength(1);
    now += 3_001;
    proof.showLink();
    // After the window the same still-unused code is shown again, not a new one.
    expect(written).toHaveLength(2);
    expect(written[1]).toBe(written[0]);
  });

  it('gives a used code no second life: a new request makes a different code and the old one stays dead', () => {
    const written: string[] = [];
    let now = 0;
    const proof = new PersonProof('http://127.0.0.1:4100', pipeShow(written), () => now);
    proof.showLink();
    const first = written[0].trim().split(' ')[1];
    expect(proof.open(first)).not.toBeNull();
    expect(proof.open(first)).toBeNull();
    now += 5_000;
    proof.showLink();
    const second = written[1].trim().split(' ')[1];
    expect(second).not.toBe(first);
    expect(proof.open(first)).toBeNull();
    expect(proof.open(second)).not.toBeNull();
    expect(proof.open(second)).toBeNull();
  });

  it('refuses guessed, empty, non-text and overlong codes without trading anything', () => {
    const proof = new PersonProof('http://127.0.0.1:4100', pipeShow([]));
    proof.showLink();
    for (const code of ['', 'a', 'x'.repeat(10_000), null, undefined, 123, {}, [], ['a'], { toString: () => 'a' }]) {
      expect(proof.open(code as never), JSON.stringify(code)).toBeNull();
    }
  });

  it('holds the cookie-and-header pair only for a browser that traded a real code', async () => {
    // The test setup lets every route test act as the person; the real rule is in a fresh copy of the module.
    vi.resetModules();
    const real = await import('../src/person.js');
    const written: string[] = [];
    const proof = new real.PersonProof('http://127.0.0.1:4100', pipeShow(written));
    proof.showLink();
    const made = proof.open(written[0].trim().split(' ')[1]);
    expect(made).not.toBeNull();
    expect(proof.holds([made!.cookie], made!.header)).toBe(true);
    expect(proof.holds([made!.cookie], undefined)).toBe(false);
    expect(proof.holds([made!.cookie], `${made!.header}x`)).toBe(false);
    expect(proof.holds([], made!.header)).toBe(false);
    expect(proof.holds([`${made!.cookie}x`], made!.header)).toBe(false);
  });
});
