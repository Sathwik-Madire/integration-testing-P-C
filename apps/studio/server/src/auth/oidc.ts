import crypto from 'node:crypto';
import type { AuthConfig } from './config.js';
import { AuthError, parseJson, send, type Transport } from './http.js';
import type { KeyStore } from './jwks.js';
import { verifyAccessToken, verifyIdToken, type Identity } from './verify.js';

export interface Tokens { accessToken: string; refreshToken: string | null; identity: Identity }

interface Pending { verifier: string; nonce: string; createdAt: number; expiresAt: number }

const random = (bytes: number): string => crypto.randomBytes(bytes).toString('base64url');
const challengeOf = (verifier: string): string => crypto.createHash('sha256').update(verifier).digest('base64url');
/** Bytes of randomness in a PKCE verifier (RFC 7636 asks for 32). */
const VERIFIER_BYTES = 32;
const SECRET_BYTES = 32;

/** Said (with a 429) when sign-in starts come faster than the limits allow. */
export const TOO_MANY_MESSAGE = 'Too many sign-in attempts at once. Try again in a minute.';

const LOGIN_FAILED = 'The sign-in did not finish. Start it again from the sign-in page.';

/** The one sentence that tells an installer what to register at the identity provider, with the exact address Studio sends. */
export const redirectHint = (address: string): string => `Register this address as a valid redirect URI for the Studio client: ${address}`;
/** True when the identity provider's answer says it did not accept the return address. */
const refusesRedirect = (error: unknown, description: unknown): boolean => error === 'invalid_redirect_uri' || (typeof description === 'string' && /redirect[_ ]?uri/i.test(description));

/** The browser sign-in (OpenID Connect code flow with PKCE, as a public client: no secret). All tokens stay in this process. */
export class Oidc {
  private readonly pending = new Map<string, Pending>();
  /** Token bucket on sign-in starts: filled to `loginBucketCapacity`, one more token every `loginBucketRefillSeconds`. */
  private tokens: number;
  private tokensAt: number;

  constructor(
    private readonly cfg: AuthConfig,
    private readonly keys: KeyStore,
    private readonly transport: Transport,
    private readonly now: () => number,
    /** The address the provider sends the browser back to: Studio's own configured host, port and callback path. */
    readonly redirectUri: string,
  ) {
    this.tokens = cfg.loginBucketCapacity;
    this.tokensAt = now();
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private purge(): void {
    const at = this.now();
    for (const [state, entry] of this.pending) if (entry.expiresAt <= at) this.pending.delete(state);
  }

  private takeToken(): boolean {
    const at = this.now();
    const gained = Math.floor((at - this.tokensAt) / (this.cfg.loginBucketRefillSeconds * 1000));
    if (gained > 0) {
      this.tokens = Math.min(this.cfg.loginBucketCapacity, this.tokens + gained);
      this.tokensAt += gained * this.cfg.loginBucketRefillSeconds * 1000;
    }
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /**
   * Starts a sign-in. The pending login (state, nonce, PKCE verifier) lives only here, keyed by its state, so it can finish in another browser than
   * the one that started it: the desktop window starts it, the system browser (RFC 8252) receives the callback. No browser cookie is involved. Starts are limited by a bucket and by the number held at once. At the cap a sign-in is dropped
   * only when it is older than the minimum age, so someone mid-way through signing in is never pushed out by a flood; the new start is refused instead.
   */
  async start(): Promise<{ location: string; state: string }> {
    const { authorizationEndpoint } = await this.keys.discovery();
    if (!this.takeToken()) throw new AuthError('TOO_MANY', TOO_MANY_MESSAGE, 'the start bucket is empty');
    this.purge();
    const at = this.now();
    while (this.pending.size >= this.cfg.maxPendingLogins) {
      const [oldestState, oldest] = this.pending.entries().next().value as [string, Pending];
      if (at - oldest.createdAt < this.cfg.minPendingAgeSeconds * 1000) throw new AuthError('TOO_MANY', TOO_MANY_MESSAGE, 'the pending sign-ins are all recent');
      this.pending.delete(oldestState);
    }
    const state = random(SECRET_BYTES);
    const entry: Pending = { verifier: random(VERIFIER_BYTES), nonce: random(SECRET_BYTES), createdAt: at, expiresAt: at + this.cfg.pendingLoginSeconds * 1000 };
    this.pending.set(state, entry);
    const url = new URL(authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.cfg.clientId,
      redirect_uri: this.redirectUri,
      scope: this.cfg.scopes,
      state,
      nonce: entry.nonce,
      code_challenge: challengeOf(entry.verifier),
      code_challenge_method: 'S256',
    }).toString();
    return { location: url.toString(), state };
  }

  /**
   * Finishes a sign-in. The state is used up by the first look at it, whatever follows, so a copied address works at most once. An
   * answer that carries an unknown, used or expired state is refused, and so is an answer that carries an error.
   */
  async complete(query: { code?: unknown; state?: unknown; error?: unknown }): Promise<Tokens> {
    this.purge();
    const state = typeof query.state === 'string' ? query.state : '';
    const entry = this.pending.get(state);
    this.pending.delete(state);
    if (!entry) throw new AuthError('LOGIN_FAILED', 'This sign-in link is not valid any more (it may have been used already). Start the sign-in again.', 'state unknown or used');
    if (typeof query.error === 'string') {
      const redirect = refusesRedirect(query.error, (query as { error_description?: unknown }).error_description);
      throw new AuthError('LOGIN_FAILED', redirect ? `The identity provider did not accept Studio's sign-in address. ${redirectHint(this.redirectUri)}` : 'The sign-in was not completed. Start it again when you are ready.', redirect ? 'the provider refused the redirect address' : 'the provider answered with an error');
    }
    if (typeof query.code !== 'string' || query.code === '') throw new AuthError('LOGIN_FAILED', LOGIN_FAILED, 'no code');
    const given = await this.token({ grant_type: 'authorization_code', code: query.code, redirect_uri: this.redirectUri, client_id: this.cfg.clientId, code_verifier: entry.verifier }, entry.nonce);
    return given;
  }

  /** Trades a refresh token for fresh tokens. The roles come from the new token, so a role taken away stops working here. */
  async refresh(refreshToken: string): Promise<Tokens> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: this.cfg.clientId });
  }

  private async token(form: Record<string, string>, nonce?: string): Promise<Tokens> {
    const { tokenEndpoint } = await this.keys.discovery();
    const result = await send(this.transport, { url: tokenEndpoint, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() }, this.cfg.requestTimeoutSeconds);
    if (result.status < 200 || result.status >= 300) {
      let answer: Record<string, unknown> = {};
      try { answer = parseJson(result, 'The token answer'); } catch { /* no usable body */ }
      if (result.status >= 500) throw new AuthError('UNREACHABLE', 'Orkest-AI cannot reach the sign-in service.', `token endpoint status ${result.status}`);
      if (refusesRedirect(answer.error, answer.error_description)) throw new AuthError('LOGIN_FAILED', `The identity provider did not accept Studio's sign-in address. ${redirectHint(this.redirectUri)}`, 'the token endpoint refused the redirect address');
      throw new AuthError('LOGIN_FAILED', LOGIN_FAILED, `token endpoint refused: ${String(answer.error ?? result.status)}`);
    }
    const body = parseJson(result, 'The token answer');
    const access = body.access_token;
    if (typeof access !== 'string') throw new AuthError('LOGIN_FAILED', LOGIN_FAILED, 'no access token in the answer');
    const at = this.now();
    // A sign-in (it has a nonce) must come with an id token that carries the nonce Studio sent; a refresh has neither.
    if (nonce !== undefined) {
      if (typeof body.id_token !== 'string') throw new AuthError('LOGIN_FAILED', LOGIN_FAILED, 'no id token in the sign-in answer');
      await verifyIdToken(body.id_token, this.cfg, this.keys, at, nonce);
    }
    const identity = await verifyAccessToken(access, this.cfg, this.keys, at, nonce);
    return { accessToken: access, refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null, identity };
  }

  /** Ends the provider's own session for this person, by the back channel. Best effort: a failure is ignored, Studio's session is already gone. */
  async endProviderSession(refreshToken: string | null): Promise<void> {
    if (!refreshToken) return;
    try {
      const { endSessionEndpoint } = await this.keys.discovery();
      if (!endSessionEndpoint) return;
      await send(this.transport, { url: endSessionEndpoint, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: this.cfg.clientId, refresh_token: refreshToken }).toString() }, this.cfg.requestTimeoutSeconds);
    } catch {
      // The person is signed out of Studio either way.
    }
  }
}
