import crypto from 'node:crypto';
import type { AuthConfig } from './config.js';
import { AuthError } from './http.js';
import type { Identity } from './verify.js';

export interface Session {
  identity: Identity;
  /** Server-side only: never sent to the browser, never logged. */
  accessToken: string;
  refreshToken: string | null;
  createdAt: number;
  lastSeen: number;
  /** One refresh at a time per session. */
  refreshing: Promise<'ok' | 'down' | 'refused'> | null;
}

const hashed = (id: string): string => crypto.createHash('sha256').update(id).digest('hex');
/** Bytes of randomness in a session id. */
const ID_BYTES = 32;
/** A generous safety limit on all sessions held at once. Reaching it refuses new sign-ins; it never ends anyone else's session. */
export const GLOBAL_SESSION_LIMIT = 10_000;

/**
 * Sessions live in memory only. The browser holds just an opaque random id; the map is keyed by its hash, so looking one up compares no secret text.
 * A session ends by being idle too long, by reaching its absolute age, by logout, or when Studio stops.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  /** What to do when a session ends, by session key: an open live stream ends with its session. */
  private readonly watchers = new Map<string, Set<() => void>>();

  constructor(private readonly cfg: AuthConfig, private readonly now: () => number, private readonly globalLimit: number = GLOBAL_SESSION_LIMIT) {}

  get size(): number {
    return this.sessions.size;
  }

  /** The key a session is held under (a hash, not the secret): safe to keep next to an open request and to compare. */
  keyOf(id: string): string {
    return hashed(id);
  }

  /** Removes a session and tells whoever watches it. Every way a session ends (logout, expiry, eviction, a refused renewal) passes through here. */
  private drop(key: string): Session | null {
    const session = this.sessions.get(key) ?? null;
    this.sessions.delete(key);
    const callbacks = this.watchers.get(key);
    this.watchers.delete(key);
    callbacks?.forEach((end) => {
      try {
        end();
      } catch {
        // One watcher failing must not keep another open.
      }
    });
    return session;
  }

  /** Makes a new session with a new id (a sign-in never keeps an id the browser held before) and returns that id. */
  create(identity: Identity, accessToken: string, refreshToken: string | null): string {
    this.sweep();
    // The cap is per person: at it, that person's own session unused for the longest time makes room. Another person's session is never touched.
    const subject = identity.subject;
    // One pass over the person's own sessions, oldest use first (the map keeps no such order), then drop as many as make room for the new one.
    const own = [...this.sessions].filter(([, s]) => s.identity.subject === subject).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    for (const [key] of own.slice(0, Math.max(0, own.length - this.cfg.maxSessions + 1))) this.drop(key);
    if (this.sessions.size >= this.globalLimit) throw new AuthError('BUSY', 'Too many people are signed in right now. Try again in a moment.', 'the global session limit is reached');
    const id = crypto.randomBytes(ID_BYTES).toString('base64url');
    const at = this.now();
    const session: Session = { identity, accessToken, refreshToken, createdAt: at, lastSeen: at, refreshing: null };
    // The tokens are not enumerable: printing, logging or serialising a session shows neither of them.
    for (const field of ['accessToken', 'refreshToken'] as const) Object.defineProperty(session, field, { enumerable: false, writable: true, configurable: true, value: session[field] });
    this.sessions.set(hashed(id), session);
    return id;
  }

  private expired(session: Session, at: number): boolean {
    return at - session.lastSeen >= this.cfg.sessionIdleSeconds * 1000 || at - session.createdAt >= this.cfg.sessionAbsoluteSeconds * 1000;
  }

  private sweep(): void {
    const at = this.now();
    for (const [key, s] of this.sessions) if (this.expired(s, at)) this.drop(key);
  }

  /** The live session for a cookie id, or null. Using a session counts as activity. */
  get(id: string): Session | null {
    const key = hashed(id);
    const session = this.sessions.get(key);
    if (!session) return null;
    const at = this.now();
    if (this.expired(session, at)) {
      this.drop(key);
      return null;
    }
    session.lastSeen = at;
    return session;
  }

  delete(id: string): Session | null {
    return this.drop(hashed(id));
  }

  /** Ends the session held under this key (a hash), like `delete` does for the secret. */
  deleteKey(key: string): Session | null {
    return this.drop(key);
  }

  /** The live sessions of one person (by the verified subject) as [key, session]. Looking does not count as activity, so it never keeps an idle session alive. */
  forSubject(subject: string): [string, Session][] {
    const at = this.now();
    const found: [string, Session][] = [];
    for (const [key, session] of [...this.sessions]) {
      if (session.identity.subject !== subject) continue;
      if (this.expired(session, at)) this.drop(key);
      else found.push([key, session]);
    }
    return found;
  }

  /** True while the session behind this key exists, has not been idle or old too long, and its token has not run out. Looking does not count as activity. */
  live(key: string): boolean {
    const session = this.sessions.get(key);
    if (!session) return false;
    const at = this.now();
    if (this.expired(session, at) || session.identity.expiresAt <= at) {
      this.drop(key);
      return false;
    }
    return true;
  }

  /** Calls `onEnd` once when the session behind this key ends. Returns the way to stop watching (a stream that closed by itself). */
  watch(key: string, onEnd: () => void): () => void {
    const set = this.watchers.get(key) ?? new Set<() => void>();
    set.add(onEnd);
    this.watchers.set(key, set);
    return () => {
      set.delete(onEnd);
      if (set.size === 0 && this.watchers.get(key) === set) this.watchers.delete(key);
    };
  }
}

/** Every value sent under this cookie name. Another program on this computer's address may set one of the same name, which must not hide the real one. */
export function cookiesNamed(header: string | undefined, name: string): string[] {
  return (header ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`)).map((part) => part.slice(name.length + 1)).filter((v) => v !== '');
}

/** The cookie that ties one sign-in to the browser that started it: its name comes from that sign-in's state, so a newer start never replaces an older one's. The session itself is never a cookie. */
/** Bytes of the state's hash kept in the cookie name. */
const COOKIE_STATE_BYTES = 8;
export const loginCookieName = (cfg: Pick<AuthConfig, 'loginCookiePrefix'>, port: number, state: string): string =>
  `${cfg.loginCookiePrefix}_${port}_${crypto.createHash('sha256').update(state).digest('hex').slice(0, COOKIE_STATE_BYTES * 2)}`;

/** A Set-Cookie value: not readable by page scripts, never sent along with a request from another site, valid for all of Studio's paths. */
export function setCookie(name: string, value: string, maxAgeSeconds: number, sameSite: 'Strict' | 'Lax', secure = false): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
export const clearCookie = (name: string, sameSite: 'Strict' | 'Lax'): string => setCookie(name, '', 0, sameSite);

/**
 * Codes that are used once and soon expire: the claim that hands a finished sign-in to the page, and the tickets for browser requests that cannot
 * carry a header. The code is random; only its hash is kept, so looking one up compares no secret text. Taking a code removes it, valid or not.
 */
export class OneTimeCodes<T> {
  private readonly held = new Map<string, { value: T; expiresAt: number }>();

  constructor(private readonly max: number, private readonly now: () => number) {}

  get size(): number {
    return this.held.size;
  }

  put(value: T, seconds: number): string {
    const at = this.now();
    for (const [key, entry] of this.held) if (entry.expiresAt <= at) this.held.delete(key);
    // At the cap the oldest code makes room.
    while (this.held.size >= this.max) this.held.delete(this.held.keys().next().value as string);
    const code = crypto.randomBytes(ID_BYTES).toString('base64url');
    this.held.set(hashed(code), { value, expiresAt: at + seconds * 1000 });
    return code;
  }

  take(code: unknown): T | null {
    if (typeof code !== 'string' || code === '') return null;
    const key = hashed(code);
    const entry = this.held.get(key);
    this.held.delete(key);
    return entry && entry.expiresAt > this.now() ? entry.value : null;
  }
}
