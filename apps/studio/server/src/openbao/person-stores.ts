import type { SessionUser } from '../auth/service.js';
import { CENTRAL_TEXT, type Vault, type VaultPerson } from './central-vault.js';
import { LOGICAL_ROLES, type LogicalRole } from './central-config.js';
import { SecretStore } from './store.js';

/**
 * The secret store of each signed-in person, for the shared vault. A store is bound to one person's own vault login (their role from the verified session), so two
 * people never share one: the cache is keyed by the verified subject AND the role. The cache holds at most `max` stores (the oldest unused is revoked and dropped);
 * a person's stores are revoked and their vault login ended when their last session ends (logout, expiry, a refused renewal).
 */

/** What the sign-in service offers this needs. */
export interface PersonAuth {
  watch(ref: string, onEnd: () => void): () => void;
  accessTokenForPerson(personId: string): Promise<string | null>;
}

export interface PersonStoresOptions {
  /** The most stores held at once (from the shared vault's settings). */
  max: number;
  /** Names read beside the shared ones on every refresh (see SecretStore). */
  always: string[];
}

/** The vault person of a verified session: the subject is the id, an administrator role wins over developer. */
export const vaultPersonOf = (user: Pick<SessionUser, 'subject' | 'roles'>): VaultPerson => ({ id: user.subject, role: user.roles.includes('admin') ? 'admin' : 'developer' });

export class PersonStores {
  private readonly stores = new Map<string, SecretStore>();
  /** The sessions seen, by session ref: who each is and with which role it last asked. A store lives while a session of that person and role does. */
  private readonly sessions = new Map<string, { personId: string; role: LogicalRole }>();
  private readonly watching = new Map<string, () => void>();

  constructor(private readonly vault: Vault, private readonly auth: PersonAuth, private readonly options: PersonStoresOptions) {}

  get size(): number {
    return this.stores.size;
  }

  private key(person: VaultPerson): string {
    return JSON.stringify([person.id, person.role]);
  }

  /** The store of this signed-in person. `ref` names the session the request came with, so the stores end with it. */
  storeFor(user: Pick<SessionUser, 'subject' | 'roles'>, ref: string | null): SecretStore {
    const person = vaultPersonOf(user);
    const key = this.key(person);
    let store = this.stores.get(key);
    if (store) {
      // Most recently used last.
      this.stores.delete(key);
    } else {
      store = new SecretStore(this.vault.client(person), this.options.always, { text: CENTRAL_TEXT, keepWhenUnreachable: true });
    }
    this.stores.set(key, store);
    while (this.stores.size > this.options.max) {
      const oldest = this.stores.entries().next();
      if (oldest.done) break;
      this.stores.delete(oldest.value[0]);
      oldest.value[1].revoke();
    }
    if (ref !== null) this.track(ref, person);
    return store;
  }

  private track(ref: string, person: VaultPerson): void {
    const held = this.sessions.get(ref);
    if (held === undefined) {
      this.sessions.set(ref, { personId: person.id, role: person.role });
      this.watching.set(ref, this.auth.watch(ref, () => this.ended(ref)));
    } else if (held.role !== person.role) {
      // The session's role changed (a role was taken away): the store of the role it no longer has goes unless another session still holds that role.
      const before = held.role;
      held.role = person.role;
      void this.retire(held.personId, before);
    }
  }

  private ended(ref: string): void {
    const held = this.sessions.get(ref);
    this.sessions.delete(ref);
    this.watching.delete(ref);
    if (held) void this.retire(held.personId, held.role).then(() => this.checkPerson(held.personId));
  }

  /** When no session of this person and role is left, that role's store is revoked and dropped now, and the vault login of that role ended. */
  private async retire(personId: string, role: LogicalRole): Promise<void> {
    if ([...this.sessions.values()].some((s) => s.personId === personId && s.role === role)) return;
    const key = this.key({ id: personId, role });
    const store = this.stores.get(key);
    this.stores.delete(key);
    store?.revoke();
    await this.vault.forget(personId, role).catch(() => undefined);
  }

  /** A person with no live session at all (also for a store made without a session) loses every store and vault login. */
  private async checkPerson(personId: string): Promise<void> {
    try {
      if ((await this.auth.accessTokenForPerson(personId)) !== null) return;
    } catch {
      // Not knowing whether they are still signed in counts as signed out.
    }
    for (const role of LOGICAL_ROLES) {
      const key = this.key({ id: personId, role });
      this.stores.get(key)?.revoke();
      this.stores.delete(key);
    }
    await this.vault.forget(personId).catch(() => undefined);
  }
}
