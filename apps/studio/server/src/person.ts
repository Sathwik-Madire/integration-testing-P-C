import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { NextFunction, Request, Response, Router } from 'express';
import { PERSON_HEADER } from '../../shared/types.js';
import type { StudioConfig } from './config.js';

/**
 * Proof that a request comes from the person's own browser page. A Host or Origin header proves nothing against a program on this computer, which can
 * write any header it likes, so everything that changes something also needs a secret that only the person was given.
 *
 *  - Studio shows a link in its own window. The code in it works once; a new one is made at every start and nothing of it is kept on disk.
 *  - The page trades the code for two secrets: a cookie the browser keeps from page scripts, and a value the page sends in a header. Both are needed.
 *    The browser sends a cookie to every port of 127.0.0.1, so to a generated application as well; the header value belongs to Studio's own address only.
 *  - Both live in Studio's memory. They are never put in an environment, an argument or a file, and the link is never written where output is captured.
 *
 * The coding agent's own few routes (`/agent/...`) ask for no proof: they stay as narrow as they were (routes-runtime.ts, routes-connectors.ts).
 * What this cannot stop is a program of the same Windows user that reads Studio's memory or window, or the browser's own files.
 */

export const NOT_PROVEN = 'Studio could not confirm that this came from your own browser page, so nothing was changed. Open the link shown in the window where you started Studio, then try again.';
export const USED_LINK = 'That link has already been used, or it is from an earlier start of Studio. Ask for a new link and open the newest one.';
const NOT_SHOWN = 'Studio did not show its link, because it is not running in a terminal window. Close Studio and start it from a terminal window.';
/** A page may ask for the link again; it is not printed more often than this. */
const REPEAT_MS = 3000;
/** How long the browser keeps the cookie. It stops working when Studio stops, whatever this says. */
const COOKIE_SECONDS = 30 * 24 * 3600;

const secret = (): string => randomBytes(32).toString('base64url');
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Writes to the window the person started Studio in, and nowhere that output is collected: to the terminal when Studio writes to one, else straight to
 * the console device (output that is piped, as `npm run dev:hmr` does, or redirected to a file never holds it). False when there is no window.
 */
export function showInWindow(text: string, out: { isTTY?: boolean; write: (text: string) => unknown } = process.stdout, device = process.platform === 'win32' ? '\\\\.\\CONOUT$' : '/dev/tty'): boolean {
  if (out.isTTY) {
    out.write(text);
    return true;
  }
  try {
    const handle = fs.openSync(device, 'r+');
    try {
      fs.writeSync(handle, text);
    } finally {
      fs.closeSync(handle);
    }
    return true;
  } catch {
    return false;
  }
}

/** Where the person opens Studio: the web dev server when this is the server half of `npm run dev:hmr`, else this server. */
export function pageAddress(cfg: Pick<StudioConfig, 'host' | 'port' | 'webPort'>, env: NodeJS.ProcessEnv = process.env): string {
  return `http://${cfg.host}:${env.npm_lifecycle_event === 'dev:server' ? cfg.webPort : cfg.port}`;
}

export class PersonProof {
  private code: string | null = null;
  private shownAt = 0;
  private shown = false;
  /** Cookie value to header value, one pair for each browser that opened a link. */
  private readonly browsers = new Map<string, string>();

  constructor(private readonly address: string, private readonly show: (text: string) => boolean = showInWindow, private readonly now: () => number = Date.now) {}

  /** Shows the link that is still unused, making one when there is none. False when there is no window to show it in. */
  showLink(): boolean {
    if (this.shown && this.code !== null && this.now() - this.shownAt < REPEAT_MS) return true;
    this.code ??= secret();
    this.shownAt = this.now();
    this.shown = this.show(`\nOpen Studio in your browser with this link:\n\n  ${this.address}/#open=${this.code}\n\nThe link works once. Studio shows a new one each time it starts.\n\n`);
    if (!this.shown) console.log(NOT_SHOWN);
    return this.shown;
  }

  /** Trades the code of the shown link for a browser's two secrets. Null for any other code, and for one that was used. */
  open(code: unknown): { cookie: string; header: string } | null {
    if (this.code === null || typeof code !== 'string' || !same(code, this.code)) return null;
    this.code = null;
    const made = { cookie: secret(), header: secret() };
    this.browsers.set(made.cookie, made.header);
    return made;
  }

  holds(cookies: string[], header: string | undefined): boolean {
    return header !== undefined && cookies.some((cookie) => {
      const expected = this.browsers.get(cookie);
      return expected !== undefined && same(header, expected);
    });
  }
}

/** Every value sent under this cookie name: another program on this computer's address may set one of the same name, which must not hide the real one. */
const cookiesNamed = (header: string | undefined, name: string): string[] =>
  (header ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`)).map((part) => part.slice(name.length + 1));

/**
 * Registers the three routes of the proof and, after them, the rule itself: it must be registered before every other route of `api`. Every request
 * that changes something needs the proof, so a route added later is covered without being listed.
 */
export function registerPersonProof(api: Router, person: PersonProof, port: number): void {
  const name = `orkest_person_${port}`;
  const proven = (req: Request): boolean => person.holds(cookiesNamed(req.headers.cookie, name), req.get(PERSON_HEADER));
  const needed = (req: Request, res: Response, next: NextFunction): void => {
    if (proven(req)) return next();
    res.status(401).set(PERSON_HEADER, 'missing').json({ error: NOT_PROVEN });
  };

  api.get('/person', (req, res) => void res.json({ proven: proven(req) }));

  api.post('/person/open', (req, res) => {
    const made = person.open((req.body as { code?: unknown } | undefined)?.code);
    if (!made) return void res.status(401).json({ error: USED_LINK });
    res.setHeader('Set-Cookie', `${name}=${made.cookie}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_SECONDS}${req.protocol === 'https' ? '; Secure' : ''}`);
    res.json({ header: made.header });
  });

  // Anyone on this computer may ask; the link only ever appears in Studio's own window, never in the answer.
  api.post('/person/link', (_req, res) => void res.json({ shown: person.showLink() }));

  api.use((req, res, next) => (req.method === 'GET' || req.method === 'HEAD' || req.path.startsWith('/agent/') ? next() : needed(req, res, next)));
}
