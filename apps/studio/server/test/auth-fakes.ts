import crypto from 'node:crypto';
import type { AuthConfig } from '../src/auth/config.js';
import type { HttpRequest, HttpResult, Transport } from '../src/auth/http.js';
import { OidcAuth } from '../src/auth/service.js';
import { TEST_PORTS } from './helpers.js';

/** A fake identity provider for tests: its own keys, key list, discovery and token endpoint, served through an injected transport (no network). */

type Claims = Record<string, unknown>;
interface IssuedCode { nonce: string; challenge: string; redirectUri: string; claims: Claims; idTokenClaims: Claims | null }

const b64 = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

export interface KeyPair { kid: string; privateKey: crypto.KeyObject; publicKey: crypto.KeyObject }
const makeKey = (kid: string): KeyPair => ({ kid, ...crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) });

export class FakeIdp {
  /** Built at test time from a port that belongs to no real service. */
  readonly issuer = `http://127.0.0.1:${TEST_PORTS.studio + 1000}/realms/test-realm`;
  readonly clientId = 'test-client';
  readonly audience = 'test-audience';
  readonly roleClaim = 'test_roles';
  readonly adminRole = 'test-admin-role';
  readonly developerRole = 'test-developer-role';
  keys: KeyPair[] = [makeKey('key-1')];
  /** What the key list shows; defaults to every key. */
  listed: string[] | null = null;
  reachable = true;
  tokenStatus = 200;
  keyListFetches = 0;
  tokenCalls: Record<string, string>[] = [];
  private codes = new Map<string, IssuedCode>();
  private refreshTokens = new Map<string, Claims>();
  clock: () => number = Date.now;
  /** Replaces the claims of every token the token endpoint issues from now on. */
  tamper: ((claims: Claims) => Claims) | null = null;
  /** Signs the access token of a sign-in in some other way (a forgery). */
  accessSigner: ((claims: Claims) => string) | null = null;
  /** Claims added to the access token of every refresh (a role given or taken away). */
  refreshClaims: Claims | null = null;
  /** Makes the token endpoint refuse with this error and description (for example a redirect address it does not know). */
  tokenRefusal: { error: string; description: string } | null = null;
  /** Adds a bad id token to the next token answer. */
  idTokenOverride: ((nonce: string) => string) | null = null;

  get key(): KeyPair {
    return this.keys[0];
  }

  rotate(keepOld = false): KeyPair {
    const next = makeKey(`key-${this.keys.length + 1}-${crypto.randomBytes(2).toString('hex')}`);
    this.keys = keepOld ? [next, ...this.keys] : [next];
    return next;
  }

  claims(extra: Claims = {}, nowMs = this.clock()): Claims {
    const now = Math.floor(nowMs / 1000);
    const claims: Claims = {
      iss: this.issuer, azp: this.clientId, aud: [this.audience], iat: now, exp: now + 300,
      preferred_username: 'alice', email: 'alice@example.test', name: 'Alice Test', [this.roleClaim]: [this.developerRole], ...extra,
    };
    // The stable id of a person follows the user name unless a test says otherwise.
    return { sub: `sub-${String(claims.preferred_username)}`, ...claims };
  }

  /** Signs a token. `alg` and the signing material can be bent to make a forgery. */
  sign(claims: Claims, options: { alg?: string; kid?: string; key?: crypto.KeyObject; secret?: string | Buffer } = {}): string {
    const header = { alg: options.alg ?? 'RS256', typ: 'JWT', kid: options.kid ?? this.key.kid };
    const body = `${b64(header)}.${b64(claims)}`;
    if (options.alg === 'none') return `${body}.`;
    if (options.alg?.startsWith('HS')) return `${body}.${crypto.createHmac('sha256', options.secret ?? 'x').update(body).digest('base64url')}`;
    return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), options.key ?? this.key.privateKey).toString('base64url')}`;
  }

  publicPem(): string {
    return this.key.publicKey.export({ type: 'spki', format: 'pem' }) as string;
  }

  /** The address the browser is sent to after approving: what the identity provider does at its login page. */
  authorize(location: string, extra: Claims = {}, idTokenClaims: Claims | null = {}): string {
    const url = new URL(location);
    const code = crypto.randomBytes(12).toString('hex');
    const redirectUri = url.searchParams.get('redirect_uri') as string;
    this.codes.set(code, { nonce: url.searchParams.get('nonce') as string, challenge: url.searchParams.get('code_challenge') as string, redirectUri, claims: extra, idTokenClaims });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state') as string);
    return `${back.pathname}${back.search}`;
  }

  transport: Transport = async (req: HttpRequest): Promise<HttpResult> => {
    if (!this.reachable) throw new Error('connection refused');
    const url = new URL(req.url);
    const json = (body: unknown, status = 200): HttpResult => ({ status, body: JSON.stringify(body) });
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      const o = this.issuer;
      return json({ issuer: o, authorization_endpoint: `${o}/auth`, token_endpoint: `${o}/token`, jwks_uri: `${o}/certs`, end_session_endpoint: `${o}/logout` });
    }
    if (url.pathname.endsWith('/certs')) {
      this.keyListFetches++;
      const shown = this.keys.filter((k) => !this.listed || this.listed.includes(k.kid));
      return json({ keys: shown.map((k) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' })) });
    }
    if (url.pathname.endsWith('/logout')) return json({});
    if (url.pathname.endsWith('/token')) {
      const form = Object.fromEntries(new URLSearchParams(req.body ?? ''));
      this.tokenCalls.push(form);
      if (this.tokenRefusal) return json({ error: this.tokenRefusal.error, error_description: this.tokenRefusal.description }, 400);
      if (this.tokenStatus !== 200) return json({ error: 'invalid_grant' }, this.tokenStatus);
      if (form.client_id !== this.clientId) return json({ error: 'invalid_client' }, 400);
      if (form.grant_type === 'authorization_code') {
        const issued = this.codes.get(form.code);
        this.codes.delete(form.code);
        const verifierOk = issued && crypto.createHash('sha256').update(form.code_verifier ?? '').digest('base64url') === issued.challenge;
        if (!issued || !verifierOk || issued.redirectUri !== form.redirect_uri) return json({ error: 'invalid_grant' }, 400);
        const claims = this.claims({ nonce: issued.nonce, ...issued.claims });
        const refresh = crypto.randomBytes(8).toString('hex');
        this.refreshTokens.set(refresh, issued.claims);
        const answer: Record<string, unknown> = { access_token: this.accessSigner ? this.accessSigner(claims) : this.sign(this.tamper ? this.tamper(claims) : claims), refresh_token: refresh, expires_in: 300 };
        if (issued.idTokenClaims) answer.id_token = this.idTokenOverride ? this.idTokenOverride(issued.nonce) : this.sign({ iss: this.issuer, aud: this.clientId, exp: Math.floor(this.clock() / 1000) + 300, nonce: issued.nonce, ...issued.idTokenClaims });
        return json(answer);
      }
      if (form.grant_type === 'refresh_token') {
        const extra = this.refreshTokens.get(form.refresh_token);
        if (!extra) return json({ error: 'invalid_grant' }, 400);
        const refresh = crypto.randomBytes(8).toString('hex');
        this.refreshTokens.delete(form.refresh_token);
        this.refreshTokens.set(refresh, extra);
        return json({ access_token: this.sign(this.claims({ ...extra, ...this.refreshClaims })), refresh_token: refresh, expires_in: 300 });
      }
    }
    return json({ error: 'not found' }, 404);
  };
}

/** The sign-in settings of a test, built here and never read from configuration/auth.json. */
export function testAuthConfig(idp: FakeIdp, overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    issuer: idp.issuer, clientId: idp.clientId, caFile: null, audience: idp.audience,
    adminRole: idp.adminRole, developerRole: idp.developerRole, roleClaim: idp.roleClaim, scopes: 'openid test-scope',
    clockSkewSeconds: 30, maxTokenLifetimeSeconds: 900, maxUsernameLength: 40, callbackPath: '/auth/callback', loginCookiePrefix: 'test_login',
    sessionIdleSeconds: 600, sessionAbsoluteSeconds: 3600, refreshBeforeSeconds: 60, maxSessions: 3, maxPendingLogins: 3, minPendingAgeSeconds: 10, loginBucketCapacity: 50, loginBucketRefillSeconds: 1, pendingLoginSeconds: 120, claimSeconds: 60, ticketSeconds: 30, maxTickets: 4,
    keysCacheSeconds: 600, keysRefetchMinSeconds: 30, reachabilityCacheSeconds: 5, requestTimeoutSeconds: 5,
    adminPageSize: 3, adminPageSizeMax: 5, adminMaxOffset: 1000, adminSearchMaxLength: 20, adminEmailMaxLength: 60, adminInviteLifespanSeconds: 600, adminRoleMembersMax: 4, adminParallelCalls: 2, adminMailsPerMinute: 4, adminMailsPerAddressPerHour: 2,
    productionStages: [],
    ...overrides,
  };
}

/** A real sign-in service wired to the fake identity provider and a clock the test moves. */
export function testOidcAuth(idp: FakeIdp, overrides: Partial<AuthConfig> = {}, start = 1_800_000_000_000, extra: Partial<ConstructorParameters<typeof OidcAuth>[0]> = {}) {
  const state = { now: start };
  idp.clock = () => state.now;
  const cfg = testAuthConfig(idp, overrides);
  const auth = new OidcAuth({ cfg, studio: { host: '127.0.0.1', port: TEST_PORTS.studio }, pageUrl: `http://127.0.0.1:${TEST_PORTS.studio}`, loginUrl: '/api/auth/login', transport: idp.transport, ...extra, now: () => state.now });
  return { auth, cfg, clock: state };
}
