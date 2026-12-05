import type { AuthConfig } from './config.js';
import { isSecureUrl } from './config.js';
import { AuthError, parseJson, send, UNREACHABLE_MESSAGE, type Transport } from './http.js';

export interface Discovery {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  endSessionEndpoint: string | null;
}

export type Jwk = Record<string, unknown> & { kid?: unknown; kty?: unknown };

/** The standard place an identity provider publishes its description (RFC 8414 / OpenID Connect Discovery). */
const DISCOVERY_PATH = '/.well-known/openid-configuration';

/** Finds the identity provider's endpoints and signing keys, and keeps them for the configured time. Never accepts an endpoint on another site. */
export class KeyStore {
  private discovered: { at: number; value: Discovery } | null = null;
  private keys = new Map<string, Jwk>();
  private keysAt = 0;
  private lastRefetch = Number.NEGATIVE_INFINITY;
  private failedAt: number | null = null;
  /** One call to the provider at a time for each kind of question: callers that arrive meanwhile wait for the same answer. */
  private discoveryFlight: Promise<Discovery> | null = null;
  private keysFlight: Promise<void> | null = null;

  constructor(private readonly cfg: AuthConfig, private readonly transport: Transport, private readonly now: () => number) {}

  /** The endpoints. A failure to reach the provider is remembered for the configured time, so a busy page does not retry on every request. */
  async discovery(): Promise<Discovery> {
    const at = this.now();
    if (this.discovered && at - this.discovered.at < this.cfg.keysCacheSeconds * 1000) return this.discovered.value;
    if (this.failedAt !== null && at - this.failedAt < this.cfg.reachabilityCacheSeconds * 1000) throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, 'recent failure');
    // Not async, so one caller starts the call and every other caller meanwhile shares it.
    this.discoveryFlight ??= this.fetchDiscovery(at).finally(() => void (this.discoveryFlight = null));
    return this.discoveryFlight;
  }

  private async fetchDiscovery(at: number): Promise<Discovery> {
    try {
      const body = parseJson(await send(this.transport, { url: `${this.cfg.issuer}${DISCOVERY_PATH}`, method: 'GET', headers: { accept: 'application/json' } }, this.cfg.requestTimeoutSeconds), 'The discovery document');
      const value = this.readDiscovery(body);
      this.discovered = { at, value };
      this.failedAt = null;
      return value;
    } catch (error) {
      this.failedAt = at;
      throw error;
    }
  }

  private readDiscovery(body: Record<string, unknown>): Discovery {
    if (body.issuer !== this.cfg.issuer) throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, 'the discovery document names another issuer');
    const origin = new URL(this.cfg.issuer).origin;
    const own = (key: string, required: boolean): string | null => {
      const value = body[key];
      if (value === undefined && !required) return null;
      if (typeof value !== 'string') throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, `the discovery document has no ${key}`);
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, `${key} is not an address`);
      }
      if (url.username !== '' || url.password !== '') throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, `${key} carries a user name or password`);
      if (!isSecureUrl(url) || url.origin !== origin) throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, `${key} is not on the issuer's own site`);
      // The normalised address is what is kept and called, not the text as sent.
      return url.href;
    };
    return {
      authorizationEndpoint: own('authorization_endpoint', true) as string,
      tokenEndpoint: own('token_endpoint', true) as string,
      jwksUri: own('jwks_uri', true) as string,
      endSessionEndpoint: own('end_session_endpoint', false),
    };
  }

  /** True when the provider answers (from the remembered answer when it is fresh). */
  async reachable(): Promise<boolean> {
    try {
      await this.discovery();
      return true;
    } catch (error) {
      if (error instanceof AuthError && error.code === 'UNREACHABLE') return false;
      throw error;
    }
  }

  private load(): Promise<void> {
    this.keysFlight ??= this.fetchKeys().finally(() => void (this.keysFlight = null));
    return this.keysFlight;
  }

  private async fetchKeys(): Promise<void> {
    const { jwksUri } = await this.discovery();
    const body = parseJson(await send(this.transport, { url: jwksUri, method: 'GET', headers: { accept: 'application/json' } }, this.cfg.requestTimeoutSeconds), 'The key list');
    if (!Array.isArray(body.keys)) throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, 'the key list has no keys');
    const next = new Map<string, Jwk>();
    for (const entry of body.keys as unknown[]) {
      const key = entry as Jwk;
      if (typeof entry === 'object' && entry !== null && typeof key.kid === 'string' && key.kty === 'RSA') next.set(key.kid, key);
    }
    this.keys = next;
    this.keysAt = this.now();
  }

  /**
   * The key with this id. An unknown id makes one fresh read of the key list (a rotation), but not more often than the configured time,
   * so a stream of made-up ids cannot make Studio hammer the provider. A token is never accepted on a key that is not in the list.
   */
  async key(kid: string): Promise<Jwk> {
    const at = this.now();
    if (this.keys.size === 0 || at - this.keysAt >= this.cfg.keysCacheSeconds * 1000) {
      this.lastRefetch = at;
      await this.load();
    }
    let found = this.keys.get(kid);
    if (!found && this.now() - this.lastRefetch >= this.cfg.keysRefetchMinSeconds * 1000) {
      this.lastRefetch = this.now();
      await this.load();
      found = this.keys.get(kid);
    }
    if (!found) throw new AuthError('UNKNOWN_KEY', 'The sign-in could not be checked: it was signed with a key that is not known.', 'unknown key id');
    return found;
  }
}
