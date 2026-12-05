import fs from 'node:fs';
import tty from 'node:tty';

/**
 * The desktop app's way to receive the person's one-time link (apps/desktop, apps/desktop/README.md). Studio normally shows the link only in a terminal
 * window (person.ts). The desktop app has no terminal, and the link must still never reach a file or a log, so on an explicit request Studio hands the
 * code to its parent program over its own standard output, and only when that output is an anonymous pipe: a pipe belongs to the two programs that hold
 * its ends, and no other program on the computer can open it. A terminal, a file or any other kind of output is refused and the normal way is used.
 *
 * The request is the environment variable below with the exact value below. It holds no secret. Nothing else changes: the code is the same single-use
 * code, made at every start, and the rest of the proof (person.ts) is untouched.
 */
export const HANDOFF_VARIABLE = 'ORKEST_PROOF_HANDOFF';
export const HANDOFF_VALUE = 'parent-pipe';
/** The one line the parent looks for: this word, a space, the code, a line break. The parent must not write it anywhere. */
export const HANDOFF_PREFIX = 'ORKEST-PROOF-HANDOFF/1';

/**
 * The desktop app's second hand-over: when a sign-in finishes in the person's system browser, the one-time claim code goes to the app's window the same way
 * (one line on the same anonymous pipe), so the window, not the browser, ends up signed in. Only when the app started Studio with ORKEST_DESKTOP=1 (set by
 * nothing else) on top of the request above; any other start keeps the normal redirect of the browser.
 */
export const DESKTOP_VARIABLE = 'ORKEST_DESKTOP';
/** A random value the app makes for each start and puts in this process's environment; it is repeated on the hand-over line so the app can tell the line from any look-alike text. Never logged. */
export const DESKTOP_TOKEN_VARIABLE = 'ORKEST_DESKTOP_TOKEN';
const TOKEN = /^[\w-]{32,128}$/;
export const LOGIN_HANDOFF_PREFIX = 'ORKEST-LOGIN-HANDOFF/1';
const CLAIM = /^[\w-]{16,128}$/;

export interface LoginHandoffParts extends HandoffParts { desktop?: boolean }

/** The function the sign-in callback uses to give its claim code to the desktop app; undefined unless this is a desktop start with a pipe to its parent. It returns false when the line could not be written (the app is gone). */
export function loginHandoff({ env = process.env, isPipe = outputIsPipe, write = (line) => void fs.writeSync(1, line), desktop = env[DESKTOP_VARIABLE] === '1' && TOKEN.test(env[DESKTOP_TOKEN_VARIABLE] ?? '') }: LoginHandoffParts = {}): ((code: string) => boolean) | undefined {
  if (!desktop || !handoffRequested(env)) return undefined;
  let pipe = false;
  try {
    pipe = isPipe();
  } catch {
    pipe = false;
  }
  if (!pipe) return undefined;
  const token = env[DESKTOP_TOKEN_VARIABLE] ?? '';
  return (code) => {
    if (!CLAIM.test(code)) return false;
    try {
      write(`\n${LOGIN_HANDOFF_PREFIX} ${token} ${code}\n`);
      return true;
    } catch {
      return false;
    }
  };
}

/** The code is the plain letters, digits, dash and underscore Studio makes, never longer than the app accepts, and ends at a space or the end of the text. A longer or odder run is refused, not cut. */
const CODE = /#open=([\w-]{1,128})(?=\s|$)/;

/** True only when this process was asked, with the exact value, to hand the code to its parent. */
export const handoffRequested = (env: NodeJS.ProcessEnv = process.env): boolean => env[HANDOFF_VARIABLE] === HANDOFF_VALUE;

/**
 * True when standard output is an anonymous pipe: not a terminal, not a file, not a folder and not a device such as NUL. Node reports a pipe as a FIFO
 * (or a socket pair) on Unix, but as a handle of no known kind on Windows, so there "a handle that is none of the others" is the pipe.
 */
export function outputIsPipe(fd = 1, platform: string = process.platform): boolean {
  try {
    const kind = fs.fstatSync(fd);
    if (tty.isatty(fd) || kind.isFile() || kind.isDirectory() || kind.isCharacterDevice()) return false;
    return kind.isFIFO() || kind.isSocket() || platform === 'win32';
  } catch {
    return false;
  }
}

export interface HandoffParts {
  env?: NodeJS.ProcessEnv;
  isPipe?: () => boolean;
  write?: (line: string) => void;
}

/**
 * The function PersonProof uses to show its link, or undefined when this start was not asked to hand it over, or when standard output is not a pipe
 * (the caller then uses the normal terminal way). It receives the whole message PersonProof would print, takes only the code out of it and writes
 * that one line; the explanatory text is dropped, so nothing else of the message reaches the parent.
 */
export function handoffShow({ env = process.env, isPipe = outputIsPipe, write = (line) => void fs.writeSync(1, line) }: HandoffParts = {}): ((text: string) => boolean) | undefined {
  if (!handoffRequested(env)) return undefined;
  let pipe = false;
  try {
    pipe = isPipe();
  } catch {
    pipe = false;
  }
  if (!pipe) {
    console.warn(`${HANDOFF_VARIABLE} was set, but Studio's output is not a pipe from a parent program, so the link is shown the normal way instead.`);
    return undefined;
  }
  return (text) => {
    const code = CODE.exec(text)?.[1];
    if (!code) return false;
    try {
      // A leading line break so the line starts clean even when another message was cut off just before it.
      write(`\n${HANDOFF_PREFIX} ${code}\n`);
      return true;
    } catch {
      return false;
    }
  };
}
