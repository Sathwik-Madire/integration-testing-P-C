import crypto from 'node:crypto';
import type { AuthConfig, Role } from './config.js';
import { AuthError } from './http.js';
import type { Jwk } from './jwks.js';

export interface Identity {
  /** The identity provider's own stable id for the person (`sub`). A session is the same person for as long as it holds, whatever the display name becomes. */
  subject: string;
  /** The display name and the name approvals are recorded under (`preferred_username`). */
  username: string;
  email: string | null;
  name: string | null;
  roles: Role[];
  /** When the token that proved this stops being valid, in milliseconds. */
  expiresAt: number;
}

export interface KeySource { key(kid: string): Promise<Jwk> }

/** The only algorithm accepted. A token that names another (none, HS256, ES256 ...) is refused before any key is looked at. */
const ALGORITHM = 'RS256';
/** Shortest RSA key accepted, in bits. */
const MIN_KEY_BITS = 2048;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_CHARS = 16 * 1024;
const MAX_NAME_CHARS = 256;

const bad = (detail: string): AuthError => new AuthError('TOKEN_INVALID', 'The sign-in could not be checked, so it was not accepted. Sign in again.', detail);

interface Parts { header: Record<string, unknown>; claims: Record<string, unknown>; signed: string; signature: Buffer }

function parse(token: string): Parts {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_CHARS) throw bad('token has no usable size');
  const pieces = token.split('.');
  if (pieces.length !== 3 || !pieces.every((p) => BASE64URL.test(p))) throw bad('token is not three base64url parts');
  const json = (piece: string): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(Buffer.from(piece, 'base64url').toString('utf-8'));
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // falls through
    }
    throw bad('token part is not a JSON object');
  };
  return { header: json(pieces[0]), claims: json(pieces[1]), signed: `${pieces[0]}.${pieces[1]}`, signature: Buffer.from(pieces[2], 'base64url') };
}

/** Checks the signature of a token against the provider's published key. Returns the claims. */
async function signedClaims(token: string, keys: KeySource): Promise<Record<string, unknown>> {
  const { header, claims, signed, signature } = parse(token);
  if (header.alg !== ALGORITHM) throw bad('algorithm is not the accepted one');
  if (typeof header.kid !== 'string' || header.kid === '') throw bad('token names no key id');
  const jwk = await keys.key(header.kid);
  if (jwk.kty !== 'RSA' || (jwk.use !== undefined && jwk.use !== 'sig') || (jwk.alg !== undefined && jwk.alg !== ALGORITHM)) throw bad('key is not an RS256 signing key');
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
  } catch {
    throw bad('key could not be read');
  }
  if ((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_KEY_BITS) throw bad('key is too short');
  if (!crypto.verify('RSA-SHA256', Buffer.from(signed), publicKey, signature)) throw bad('signature does not match');
  return claims;
}

function checkTimes(claims: Record<string, unknown>, cfg: AuthConfig, nowMs: number): number {
  const skew = cfg.clockSkewSeconds * 1000;
  const { exp, nbf, iat } = claims;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) throw bad('token has no expiry');
  if (nowMs >= exp * 1000 + skew) throw new AuthError('TOKEN_EXPIRED', 'Your sign-in has run out. Sign in again.', 'token expired');
  if (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf) || nowMs + skew < nbf * 1000)) throw bad('token is not valid yet');
  if (iat !== undefined && (typeof iat !== 'number' || !Number.isFinite(iat) || nowMs + skew < iat * 1000 || exp <= iat)) throw bad('token was issued in the future or ends before it began');
  // A long-lived token would keep a revoked role alive: the site's own limit applies.
  if (exp * 1000 - nowMs > cfg.maxTokenLifetimeSeconds * 1000 + skew) throw bad('token lives longer than the site allows');
  return exp * 1000;
}

const audiences = (claims: Record<string, unknown>): string[] => (typeof claims.aud === 'string' ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud.filter((a): a is string => typeof a === 'string') : []);

/**
 * Verifies an access token from the identity provider: signature (RS256 only, key from the provider's own list), issuer, times (with the configured
 * clock allowance), the client it was issued to, the audience Studio needs, and the role list. A person with neither role is refused; no role is assumed.
 */
export async function verifyAccessToken(token: string, cfg: AuthConfig, keys: KeySource, nowMs: number, nonce?: string): Promise<Identity> {
  const claims = await signedClaims(token, keys);
  if (claims.iss !== cfg.issuer) throw bad('issuer is not the configured one');
  const expiresAt = checkTimes(claims, cfg, nowMs);
  // Right after a sign-in the access token may carry the nonce too: when it does, it must be this browser's.
  if (nonce !== undefined && claims.nonce !== undefined && (typeof claims.nonce !== 'string' || !same(claims.nonce, nonce))) throw bad('token nonce does not match');
  if (claims.azp !== cfg.clientId) throw bad('token was issued to another client');
  if (!audiences(claims).includes(cfg.audience)) throw bad('token is not for the expected audience');
  const claimed = claims[cfg.roleClaim];
  if (!Array.isArray(claimed) || claimed.some((r) => typeof r !== 'string')) throw bad('role claim is missing or is not a list of text');
  const roles: Role[] = [];
  if ((claimed as string[]).includes(cfg.adminRole)) roles.push('admin');
  if ((claimed as string[]).includes(cfg.developerRole)) roles.push('developer');
  const username = claims.preferred_username;
  if (typeof username !== 'string' || !usable(username, cfg.maxUsernameLength) || !/[\p{L}\p{N}]/u.test(username)) throw bad('token names no usable user name');
  const subject = claims.sub;
  if (typeof subject !== 'string' || !usable(subject, MAX_NAME_CHARS)) throw bad('token names no subject');
  if (roles.length === 0) throw new AuthError('NO_ROLE', 'You are signed in, but you have not been given access to Orkest-AI yet. Ask an administrator to give you a role.', 'no admin or developer role');
  const optional = (value: unknown): string | null => (typeof value === 'string' && value.length <= MAX_NAME_CHARS ? value : null);
  return { subject, username: username.trim(), email: optional(claims.email), name: optional(claims.name), roles, expiresAt };
}

/** Verifies an identity token only for what the sign-in needs: signature, issuer, client, times, and that it carries the nonce this browser started with. */
export async function verifyIdToken(token: string, cfg: AuthConfig, keys: KeySource, nowMs: number, nonce: string): Promise<void> {
  const claims = await signedClaims(token, keys);
  if (claims.iss !== cfg.issuer) throw bad('identity token issuer is not the configured one');
  checkTimes(claims, cfg, nowMs);
  if (!audiences(claims).includes(cfg.clientId)) throw bad('identity token is for another client');
  if (typeof claims.nonce !== 'string' || !same(claims.nonce, nonce)) throw bad('identity token nonce does not match');
}

/** A name or id that is safe to show and to record: not empty, not too long, no control characters (they could forge a line in a log or an audit trail). */
const usable = (text: string, max: number): boolean => text.trim() !== '' && text.length <= max && !/\p{Cc}/u.test(text);

/** Constant-time comparison of two texts. */
export function same(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right) && a.length === b.length;
}
