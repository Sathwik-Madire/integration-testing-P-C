import crypto from 'node:crypto';
import { AGENT_SECRET_ENV } from '../../shared/types.js';

/** Bytes of randomness in a run token. */
const TOKEN_BYTES = 32;
const digest = (text: string): Buffer => crypto.createHash('sha256').update(text).digest();

/** What a run token stands for: the one project the run is for, and the signed-in person whose request started the work. */
export interface AgentGrant {
  slug: string;
  /** The verified person the run acts for (never a name the agent supplies). */
  actor: string;
  /** Whether that person is an administrator: some of the agent's calls (adding a template from Camunda Hub) are only for a run an administrator started. */
  admin: boolean;
}

export interface RunToken {
  /** The secret, for the one agent process the run starts. Never logged, never put in an answer. */
  readonly token: string;
  /** Ends the token. Called when the run ends; a token that is not revoked ends with Studio. */
  revoke(): void;
}

/**
 * One token for each coding agent run, made when the run starts, bound to that run's project and person, and revoked when the run ends. The agent's own routes
 * (`/api/agent/...`) accept a request only when it carries a live token, and only for the project the token belongs to. A Host or Origin header proves nothing
 * against a program on this computer; a token does, because that program was not given one. Tokens live in memory only and are compared in constant time.
 */
export class AgentTokens {
  readonly #held = new Map<symbol, { digest: Buffer; grant: AgentGrant }>();

  /** Makes a token for one run. */
  issue(grant: AgentGrant): RunToken {
    const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
    const key = Symbol('run');
    this.#held.set(key, { digest: digest(token), grant: { ...grant } });
    // Printing, logging or serialising the result shows nothing.
    const out = {
      revoke: () => void this.#held.delete(key),
      toJSON: () => '[run token]',
      toString: () => '[run token]',
    } as unknown as RunToken;
    Object.defineProperty(out, 'token', { value: token, enumerable: false });
    return out;
  }

  /** The grant behind a value a request carried, or null. Every held token is compared, in constant time, whatever the first one says. */
  check(given: unknown): AgentGrant | null {
    if (typeof given !== 'string' || given === '') return null;
    const probe = digest(given);
    let found: AgentGrant | null = null;
    for (const entry of this.#held.values()) if (crypto.timingSafeEqual(probe, entry.digest)) found = entry.grant;
    return found === null ? null : { ...found };
  }

  /** How many tokens are held (for tests and a status line). */
  get size(): number {
    return this.#held.size;
  }

  /** The variable to add to a coding agent's environment, for one run's token. Call it only where an agent process is launched. */
  static env(run: RunToken): Record<string, string> {
    return { [AGENT_SECRET_ENV]: run.token };
  }

  toJSON(): string {
    return '[agent tokens]';
  }
  toString(): string {
    return '[agent tokens]';
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[agent tokens]';
  }
}
