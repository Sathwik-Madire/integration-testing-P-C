import type { Request, Response } from 'express';
import { CLAIM_FRAGMENT_KEY, SESSION_HEADER, SIGN_IN_NOT_SET_UP_CODE, SIGN_IN_UNREACHABLE_CODE, type AuthSetupInfo } from '../../../shared/types.js';
import { AuthConfigError, EXAMPLE_FILE, loadAuthConfig, LOCAL_FILE, peekSetup, type AuthConfig, type Role } from './config.js';
import { AuthError, realTransport, UNREACHABLE_MESSAGE, type Transport } from './http.js';
import { KeyStore } from './jwks.js';
import { Oidc, redirectHint } from './oidc.js';
import { DESKTOP_PAGE_CSP, reopenPage, signedInPage } from './desktop-pages.js';
import { OneTimeCodes, SessionStore } from './session.js';

/** What Studio knows about the person behind a request. Never holds a token. */
export interface SessionUser { subject: string; username: string; email: string | null; name: string | null; roles: Role[]; expiresAt: number }

export type Identified =
  /** `ref` names the session (a hash, not its secret) so a live stream can be tied to it; null for a stand-in that has no sessions. */
  | { kind: 'user'; user: SessionUser; ref: string | null }
  /** No valid session: the person has to sign in. */
  | { kind: 'none' }
  /** The sign-in service cannot be reached and there is no session that is still valid. */
  | { kind: 'down' }
  /** Sign-in is not set up on this computer. `message` is for the person; `problem` names files and keys and goes to the Studio console only, never to a browser. */
  | { kind: 'not-set-up'; problem: string; message: string };

export interface AuthService {
  /** The path the identity provider returns the browser to, or null when sign-in is not set up. */
  readonly callbackPath: string | null;
  /** Production stage ids that only an administrator may approve. */
  readonly productionStages: readonly string[];
  /** Who is behind a request: the session named by the session header, or (for a GET) by a ticket that was issued for exactly that address. Cookies are never looked at. */
  identify(req: Request): Promise<Identified>;
  login(req: Request, res: Response): Promise<void>;
  callback(req: Request, res: Response): Promise<void>;
  logout(req: Request, res: Response): Promise<void>;
  /** Trades the one-time code of a finished sign-in for the session secret. Null for any other code, an expired one or a used one. */
  redeemClaim(code: unknown): string | null;
  /** A single-use, short-lived ticket for one GET of exactly this request target, path and query (a request the browser makes without a header). Null when nobody is signed in. */
  issueTicket(req: Request, target: string): Promise<{ ticket: string; seconds: number } | null>;
  /** What an installer registers at the identity provider. Nothing secret. */
  setupInfo(): AuthSetupInfo;
  /** Calls `onEnd` once when the session behind `ref` ends (logout, expiry, eviction, a refused renewal). Returns the way to stop watching. */
  watch(ref: string, onEnd: () => void): () => void;
  /** True while the session behind `ref` still exists and its token has not run out. */
  isLive(ref: string): boolean;
  /**
   * The verified, unexpired access token of the signed-in person: for a request (read from its session header) or for a session secret. Renews it first when it is
   * close to its end. Null when there is no live session. For Studio's own calls made as that person (never shown to a browser, never logged, never serialised).
   */
  accessTokenFor(source: string | Request): Promise<string | null>;
  /**
   * The same for a person, by the verified subject (`sub`) of the token: the freshest live session of that person that can still be renewed, or null when the
   * person has none. For the shared vault's login (openbao/central-vault.ts). Looking never counts as activity. The token is never logged or serialised.
   */
  accessTokenForPerson(personId: string): Promise<string | null>;
  /** What people administration (keycloak-admin.ts) needs to call the identity provider as the signed-in administrator. Absent when sign-in is not set up. */
  readonly adminAccess?: { config: AuthConfig; transport: Transport };
}

const NOT_SET_UP_BASE = `Sign-in is not set up on this computer yet, so Orkest-AI cannot be used. An administrator must create configuration/${LOCAL_FILE} with this site's sign-in values (start from configuration/${EXAMPLE_FILE}).`;

/** The plain message for a computer where sign-in is not set up; names the address to register when it is known. */
export const notSetUpMessage = (info: AuthSetupInfo): string => (info.redirectUri ? `${NOT_SET_UP_BASE} ${redirectHint(info.redirectUri)}` : NOT_SET_UP_BASE);

const statusOf = (error: AuthError): number => (error.code === 'UNREACHABLE' ? 503 : error.code === 'NO_ROLE' ? 403 : error.code === 'TOO_MANY' ? 429 : error.code === 'BUSY' ? 503 : 400);
/** Seconds a person is told to wait when Studio is holding as many sign-ins as it safely can. */
const BUSY_RETRY_SECONDS = 30;
/** The most sign-in claims (one-time codes that hand a finished sign-in to the page) held at once. Not tied to the per-person session cap. */
const MAX_PENDING_CLAIMS = 1000;

/**
 * A request target (path and query) without its ticket, or null when it holds no ticket or more than one. Compared as text, so a changed path, case, trailing slash,
 * extra or missing query parameter, or another order all fail.
 */
export function targetWithoutTicket(target: string): string | null {
  const at = target.indexOf('?');
  const path = at === -1 ? target : target.slice(0, at);
  const parts = at === -1 ? [] : target.slice(at + 1).split('&');
  const tickets = parts.filter((p) => p.startsWith('ticket='));
  if (tickets.length !== 1) return null;
  const rest = parts.filter((p) => !p.startsWith('ticket='));
  return rest.length > 0 ? `${path}?${rest.join('&')}` : path;
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (message: string, extra: string[] = [], retry?: string): string =>
  `<!doctype html><meta charset="utf-8"><title>Orkest-AI sign-in</title><body style="font-family:sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>Sign-in</h1><p>${escapeHtml(message)}</p>${extra.map((t) => `<p>${escapeHtml(t)}</p>`).join('')}${retry ? `<p><a href="${escapeHtml(retry)}">Sign in again</a></p>` : ''}</body>`;

/** Used when the sign-in settings are missing or wrong: the app starts, answers /health and the sign-in routes, and serves no data. */
export class NotSetUpAuth implements AuthService {
  readonly callbackPath: string | null = null;
  readonly productionStages: readonly string[] = [];
  constructor(readonly problem: string, private readonly setup: AuthSetupInfo = { redirectUri: null, clientId: null, issuerHost: null }) {}
  async identify(): Promise<Identified> {
    return { kind: 'not-set-up', problem: this.problem, message: notSetUpMessage(this.setup) };
  }
  async login(_req: Request, res: Response): Promise<void> {
    res.status(503).json({ error: notSetUpMessage(this.setup), code: SIGN_IN_NOT_SET_UP_CODE });
  }
  async callback(_req: Request, res: Response): Promise<void> {
    res.status(503).type('html').send(page(notSetUpMessage(this.setup)));
  }
  async logout(_req: Request, res: Response): Promise<void> {
    res.json({ ok: true });
  }
  redeemClaim(): string | null {
    return null;
  }
  async issueTicket(): Promise<null> {
    return null;
  }
  watch(): () => void {
    return () => undefined;
  }
  isLive(): boolean {
    return false;
  }
  async accessTokenFor(): Promise<null> {
    return null;
  }
  async accessTokenForPerson(): Promise<null> {
    return null;
  }
  setupInfo(): AuthSetupInfo {
    return { ...this.setup };
  }
}

export interface OidcAuthDeps {
  cfg: AuthConfig;
  /** Studio's own listening address, from its configuration: where the identity provider returns the browser to. */
  studio: { host: string; port: number };
  /** The address of the page to open after a sign-in. */
  pageUrl: string;
  /** The path of the sign-in start route, for the "sign in again" link. */
  loginUrl: string;
  /** Set only when the desktop app started Studio: gives it the claim code of a finished sign-in (false when the app cannot be reached). The browser is then not sent the code. */
  desktopHandoff?: (code: string) => boolean;
  transport?: Transport;
  now?: () => number;
}

type Live = NonNullable<ReturnType<SessionStore['get']>>;

/** The real sign-in: code flow with PKCE against the configured identity provider, tokens and sessions kept in memory. */
export class OidcAuth implements AuthService {
  readonly callbackPath: string;
  readonly productionStages: readonly string[];
  private readonly keys: KeyStore;
  private readonly oidc: Oidc;
  private readonly store: SessionStore;
  private readonly claims: OneTimeCodes<string>;
  private readonly tickets: OneTimeCodes<{ sessionId: string; target: string }>;
  private readonly now: () => number;
  readonly adminAccess: { config: AuthConfig; transport: Transport };

  constructor(private readonly deps: OidcAuthDeps) {
    const { cfg, studio } = deps;
    this.now = deps.now ?? Date.now;
    const transport = deps.transport ?? realTransport(cfg);
    this.adminAccess = { config: cfg, transport };
    this.keys = new KeyStore(cfg, transport, this.now);
    this.oidc = new Oidc(cfg, this.keys, transport, this.now, `http://${studio.host}:${studio.port}${cfg.callbackPath}`);
    this.store = new SessionStore(cfg, this.now);
    this.claims = new OneTimeCodes(MAX_PENDING_CLAIMS, this.now);
    this.tickets = new OneTimeCodes(cfg.maxTickets, this.now);
    this.callbackPath = cfg.callbackPath;
    this.productionStages = cfg.productionStages;
  }

  /** Counts, for tests and for a status line: how many sessions, unfinished sign-ins and unused tickets are held. */
  get counts(): { sessions: number; pending: number; tickets: number; claims: number } {
    return { sessions: this.store.size, pending: this.oidc.pendingCount, tickets: this.tickets.size, claims: this.claims.size };
  }

  setupInfo(): AuthSetupInfo {
    return { redirectUri: this.oidc.redirectUri, clientId: this.deps.cfg.clientId, issuerHost: new URL(this.deps.cfg.issuer).hostname };
  }

  private user(session: Live): SessionUser {
    const { subject, username, email, name, roles, expiresAt } = session.identity;
    return { subject, username, email, name, roles: [...roles], expiresAt };
  }

  /** The session secret a request carries in its header, or null. Only that header counts: a cookie or a query value never names a session. */
  private headerSession(req: Request): string | null {
    const value = req.headers[SESSION_HEADER];
    return typeof value === 'string' && value !== '' ? value : null;
  }

  async identify(req: Request): Promise<Identified> {
    let id = this.headerSession(req);
    if (id === null && (req.method === 'GET' || req.method === 'HEAD') && typeof req.query.ticket === 'string') {
      const ticket = this.tickets.take(req.query.ticket);
      // The ticket is for one exact request: the same path and the same query (apart from the ticket itself), and it must be the only ticket in it.
      if (ticket && ticket.target === targetWithoutTicket(req.url)) id = ticket.sessionId;
    }
    const session = id === null ? null : this.store.get(id);
    if (id !== null && session) {
      const state = await this.fresh(this.store.keyOf(id), session);
      if (state === 'ok') return { kind: 'user', user: this.user(session), ref: this.store.keyOf(id) };
      if (state === 'down') return { kind: 'down' };
    }
    return (await this.keys.reachable()) ? { kind: 'none' } : { kind: 'down' };
  }

  /** Renews the token shortly before it runs out. Without a refresh, a session works only until its token expires; when the provider cannot be reached it is not extended. */
  private async fresh(key: string, session: Live): Promise<'ok' | 'none' | 'down'> {
    const remaining = session.identity.expiresAt - this.now();
    if (remaining > this.deps.cfg.refreshBeforeSeconds * 1000) return 'ok';
    if (session.refreshToken === null) {
      if (remaining > 0) return 'ok';
      this.store.deleteKey(key);
      return 'none';
    }
    session.refreshing ??= this.renew(session).finally(() => void (session.refreshing = null));
    const outcome = await session.refreshing;
    if (outcome === 'ok') return 'ok';
    // A refused refresh (or a role taken away) ends the session at once; an unreachable provider does not extend it past its token.
    if (outcome === 'refused') {
      this.store.deleteKey(key);
      return 'none';
    }
    if (session.identity.expiresAt - this.now() > 0) return 'ok';
    return 'down';
  }

  private async renew(session: Live): Promise<'ok' | 'down' | 'refused'> {
    try {
      const tokens = await this.oidc.refresh(session.refreshToken as string);
      session.accessToken = tokens.accessToken;
      session.refreshToken = tokens.refreshToken ?? session.refreshToken;
      // A renewal must be for the same person: a token for another subject ends the session instead of changing who it belongs to.
      if (tokens.identity.subject !== session.identity.subject) return 'refused';
      session.identity = tokens.identity;
      return 'ok';
    } catch (error) {
      return error instanceof AuthError && error.code === 'UNREACHABLE' ? 'down' : 'refused';
    }
  }

  private fail(res: Response, error: unknown): void {
    if (error instanceof AuthError) {
      if (error.code === 'BUSY') res.setHeader('Retry-After', String(BUSY_RETRY_SECONDS));
      return void res.status(statusOf(error)).json({ error: error.message, ...(error.code === 'UNREACHABLE' ? { code: SIGN_IN_UNREACHABLE_CODE } : {}), ...(error.detail ? { detail: error.detail } : {}) });
    }
    res.status(500).json({ error: 'Sign-in failed for a reason Studio could not name. Check the Studio window.' });
  }

  async login(_req: Request, res: Response): Promise<void> {
    try {
      // The pending login is kept by state on the server (no cookie), so the callback may arrive in another browser (RFC 8252 native app).
      const { location } = await this.oidc.start();
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, location);
    } catch (error) {
      this.fail(res, error);
    }
  }

  async callback(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const tokens = await this.oidc.complete(req.query as Record<string, unknown>);
      // No cookie carries the session. The page picks it up with a one-time code in the address fragment (which no server and no other port ever sees).
      const id = this.store.create(tokens.identity, tokens.accessToken, tokens.refreshToken);
      const claim = this.claims.put(id, this.deps.cfg.claimSeconds);
      if (this.deps.desktopHandoff) {
        // The system browser only completes the sign-in; the app's window gets the claim over the pipe and the browser is shown a plain page, never the code.
        const handed = this.deps.desktopHandoff(claim);
        if (!handed) {
          this.claims.take(claim);
          this.store.delete(id);
        }
        res.status(handed ? 200 : 503).setHeader('Content-Security-Policy', DESKTOP_PAGE_CSP);
        return void res.type('html').send(handed ? signedInPage() : reopenPage());
      }
      res.redirect(302, `${this.deps.pageUrl}/#${CLAIM_FRAGMENT_KEY}=${claim}`);
    } catch (error) {
      const message = error instanceof AuthError ? error.message : 'The sign-in did not finish. Start it again.';
      const status = error instanceof AuthError ? statusOf(error) : 500;
      const hint = redirectHint(this.oidc.redirectUri);
      const busy = error instanceof AuthError && error.code === 'BUSY';
      if (busy) res.setHeader('Retry-After', String(BUSY_RETRY_SECONDS));
      res.status(status).type('html').send(page(message, busy || (error instanceof AuthError && error.code === 'UNREACHABLE') ? [] : [`If the identity provider says this address is not allowed: ${hint}`], error instanceof AuthError && error.code === 'UNREACHABLE' ? undefined : this.deps.loginUrl));
    }
  }

  redeemClaim(code: unknown): string | null {
    const id = this.claims.take(code);
    return id !== null && this.store.get(id) !== null ? id : null;
  }

  async issueTicket(req: Request, target: string): Promise<{ ticket: string; seconds: number } | null> {
    const id = this.headerSession(req);
    if (id === null) return null;
    const who = await this.identify(req);
    if (who.kind !== 'user') return null;
    return { ticket: this.tickets.put({ sessionId: id, target }, this.deps.cfg.ticketSeconds), seconds: this.deps.cfg.ticketSeconds };
  }

  watch(ref: string, onEnd: () => void): () => void {
    return this.store.watch(ref, onEnd);
  }

  isLive(ref: string): boolean {
    return this.store.live(ref);
  }

  async accessTokenFor(source: string | Request): Promise<string | null> {
    if (source === null || source === undefined) return null;
    const id = typeof source === 'string' ? (source === '' ? null : source) : this.headerSession(source);
    const session = id === null ? null : this.store.get(id);
    if (id === null || session === null) return null;
    if ((await this.fresh(this.store.keyOf(id), session)) !== 'ok') return null;
    return session.identity.expiresAt > this.now() ? session.accessToken : null;
  }

  async accessTokenForPerson(personId: string): Promise<string | null> {
    if (typeof personId !== 'string' || personId === '') return null;
    // The session whose token lasts longest first; one that cannot be renewed or has run out is skipped, and the next is tried.
    const sessions = this.store.forSubject(personId).sort((a, b) => b[1].identity.expiresAt - a[1].identity.expiresAt);
    for (const [key, session] of sessions) {
      if ((await this.fresh(key, session)) === 'ok' && session.identity.expiresAt > this.now()) return session.accessToken;
    }
    return null;
  }

  async logout(req: Request, res: Response): Promise<void> {
    const id = this.headerSession(req);
    const ended = id === null ? null : this.store.delete(id);
    if (ended) void this.oidc.endProviderSession(ended.refreshToken);
    res.json({ ok: true });
  }
}

/** Builds the real sign-in from configuration/auth.json and auth.local.json, or the "not set up" stand-in with the reason. Never throws. */
export function buildAuth(opts: { repoRoot: string; studio: { host: string; port: number }; pageUrl: string; loginUrl: string; configFile?: string; desktopHandoff?: (code: string) => boolean }): AuthService {
  const peeked = (): AuthSetupInfo => {
    const found = peekSetup(opts.repoRoot, opts.configFile);
    return { redirectUri: found.callbackPath ? `http://${opts.studio.host}:${opts.studio.port}${found.callbackPath}` : null, clientId: found.clientId, issuerHost: found.issuerHost };
  };
  let cfg: AuthConfig;
  try {
    cfg = loadAuthConfig(opts.repoRoot, opts.configFile);
  } catch (error) {
    return new NotSetUpAuth(error instanceof AuthConfigError ? error.message : 'The sign-in settings could not be loaded.', peeked());
  }
  try {
    return new OidcAuth({ cfg, studio: opts.studio, pageUrl: opts.pageUrl, loginUrl: opts.loginUrl, ...(opts.desktopHandoff ? { desktopHandoff: opts.desktopHandoff } : {}) });
  } catch {
    return new NotSetUpAuth('The certificate authority file named in the sign-in settings could not be read.', peeked());
  }
}

export { UNREACHABLE_MESSAGE };
