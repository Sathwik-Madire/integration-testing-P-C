import { send, UNREACHABLE_MESSAGE, AuthError, type Transport } from './http.js';
import type { AuthConfig, Role } from './config.js';

/**
 * People administration through Keycloak, done as the signed-in administrator: every call carries that person's own access token, so Keycloak itself
 * decides what they may do. Studio holds no client secret, no service account and nothing between requests. The token is passed in per call and is never
 * logged, returned or kept; an email address is never logged in full.
 */

export type PersonRole = Role | 'none';
export type PersonStatus = 'active' | 'invited' | 'disabled';
export interface Person { id: string; email: string | null; name: string | null; role: PersonRole; enabled: boolean; status: PersonStatus; self: boolean; emailVerified: boolean }
export interface PeoplePage { people: Person[]; total: number; first: number; max: number }
/** The signed-in administrator who is acting: their Keycloak id (the token's subject) and the user name that goes into the record. */
export interface Actor { subject: string; username: string }

export interface AuditRecord { at: string; actor: string; actorId: string; action: string; target: string | null; targetLabel: string | null; detail: Record<string, string | boolean>; outcome: 'done' | 'refused' | 'failed' }
export type Audit = (record: AuditRecord) => void;

export class PeopleError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, /** Technical, for a fold: a status and a route shape. Never a token, an email or an answer body. */ readonly detail?: string) {
    super(message);
  }
}

export const NEEDS_PERMISSION_CODE = 'KEYCLOAK_PERMISSION';
/** The Keycloak realm-management roles an administrator needs for this page. They are Keycloak's own fixed names. */
export const REQUIRED_KEYCLOAK_ROLES = ['manage-users', 'view-users', 'query-users'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@(?:[^\s@<>()[\]\\,;:".]+\.)+[^\s@<>()[\]\\,;:".]+$/;
/** The two things a new person has to do before the first sign-in (Keycloak's own action names). */
const INVITE_ACTIONS = ['UPDATE_PASSWORD', 'VERIFY_EMAIL'] as const;

const WRONG_FORM = 'Keycloak answered in a form Studio does not understand, so nothing was changed. Try again; if it keeps happening, check Keycloak.';

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** `https://host:port/realms/<realm>` becomes `https://host:port/admin/realms/<realm>` (a path in front of /realms is kept). Null when the issuer does not look like that. */
export function adminBaseOf(issuer: string): string | null {
  let url: URL;
  try { url = new URL(issuer); } catch { return null; }
  const found = /^(.*)\/realms\/([^/]+)$/.exec(url.pathname.replace(/\/+$/, ''));
  return found ? `${url.origin}${found[1]}/admin/realms/${found[2]}` : null;
}

/** Shortens an address for a record: the first letter and the domain. */
export const maskEmail = (email: string | null | undefined): string | null => {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  return at < 1 ? '***' : `${email[0]}***${email.slice(at)}`;
};

interface UserRep { id?: unknown; username?: unknown; email?: unknown; firstName?: unknown; lastName?: unknown; enabled?: unknown; emailVerified?: unknown; requiredActions?: unknown; serviceAccountClientId?: unknown }
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);

export interface PeopleAdminDeps { cfg: AuthConfig; transport: Transport; now?: () => number; audit?: Audit }

export class PeopleAdmin {
  private readonly base: string | null;
  private readonly now: () => number;
  private readonly audit: Audit;
  private mails: number[] = [];
  private addressMails = new Map<string, number[]>();
  /** Changes run one after the other, so two at the same moment cannot both pass the "another administrator is left" check. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: PeopleAdminDeps) {
    this.base = adminBaseOf(deps.cfg.issuer);
    this.now = deps.now ?? Date.now;
    this.audit = deps.audit ?? (() => undefined);
  }

  // ------------------------------------------------------------------ calls to Keycloak
  private async call(token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, shape: string, query?: URLSearchParams, body?: unknown, okStatuses: number[] = [200, 201, 204], explain?: (status: number, answer: string) => PeopleError | undefined): Promise<{ status: number; body: unknown }> {
    if (this.base === null) throw new PeopleError(503, 'People administration is not available: the sign-in address in the settings does not look like a Keycloak realm address (…/realms/<name>).', undefined, 'issuer has no /realms/<name> ending');
    const url = `${this.base}${route}${query && [...query.keys()].length > 0 ? `?${query.toString()}` : ''}`;
    let result;
    try {
      result = await send(this.deps.transport, { url, method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, this.deps.cfg.requestTimeoutSeconds);
    } catch (error) {
      if (error instanceof AuthError) throw new PeopleError(503, UNREACHABLE_MESSAGE, undefined, `${method} ${shape}: no answer`);
      throw error;
    }
    if (okStatuses.includes(result.status)) {
      let parsed: unknown = null;
      if (result.body.trim() !== '') {
        try { parsed = JSON.parse(result.body); } catch { parsed = null; }
      }
      return { status: result.status, body: parsed };
    }
    throw (explain ? explain(result.status, result.body) : undefined) ?? this.refusal(result.status, method, shape);
  }

  private refusal(status: number, method: string, shape: string): PeopleError {
    const detail = `${method} ${shape}: Keycloak answered ${status}`;
    if (status === 401) return new PeopleError(502, 'Keycloak no longer accepts your sign-in. Sign out of Orkest-AI, sign in again and retry.', undefined, detail);
    if (status === 403) {
      return new PeopleError(403, 'Keycloak will not let your account manage people yet. Ask whoever looks after Keycloak to allow your account to manage users, then sign out of Orkest-AI and sign in again.', NEEDS_PERMISSION_CODE,
        `${detail}. In Keycloak, give the "${this.deps.cfg.adminRole}" role (or your account) these realm-management roles: ${REQUIRED_KEYCLOAK_ROLES.join(', ')}.`);
    }
    if (status === 404) return new PeopleError(404, 'That person or role was not found in Keycloak.', undefined, detail);
    if (status === 409) return new PeopleError(409, 'Keycloak says that already exists.', undefined, detail);
    if (status === 405) return new PeopleError(502, 'Keycloak, or a proxy or firewall in front of it, rejected the kind of request Studio sent (HTTP method not allowed). Ask whoever looks after Keycloak to allow PUT and POST requests to its admin address.', undefined, detail);
    return new PeopleError(502, 'Keycloak could not do that. Try again; if it keeps failing, check Keycloak.', undefined, detail);
  }

  /** An answer that must be a list. Anything else (a login page, an object, nothing) stops the work: a wrong shape is never read as "empty" or "none". */
  private asList(answer: { body: unknown }): unknown[] {
    if (Array.isArray(answer.body)) return answer.body;
    throw new PeopleError(502, WRONG_FORM);
  }

  // ------------------------------------------------------------------ small helpers
  private person(rep: UserRep, roles: PersonRole, actor: Actor): Person | null {
    if (!isUuid(rep.id)) return null;
    const first = text(rep.firstName);
    const last = text(rep.lastName);
    const enabled = rep.enabled === true;
    const pending = Array.isArray(rep.requiredActions) && rep.requiredActions.some((a) => (INVITE_ACTIONS as readonly unknown[]).includes(a));
    return {
      id: rep.id, email: text(rep.email), name: first || last ? [first, last].filter(Boolean).join(' ') : text(rep.username),
      role: roles, enabled, status: !enabled ? 'disabled' : pending || rep.emailVerified !== true ? 'invited' : 'active', self: rep.id === actor.subject, emailVerified: rep.emailVerified === true,
    };
  }

  private rolesOf(names: unknown[]): PersonRole {
    const have = new Set(names.map((r) => (r as { name?: unknown } | null)?.name));
    return have.has(this.deps.cfg.adminRole) ? 'admin' : have.has(this.deps.cfg.developerRole) ? 'developer' : 'none';
  }

  /** True when the person holds both Orkest roles, or neither: not "exactly one". */
  private async notExactlyOne(token: string, id: string): Promise<boolean> {
    const answer = await this.call(token, 'GET', `/users/${id}/role-mappings/realm/composite`, '/users/{id}/role-mappings/realm/composite');
    const have = new Set((this.asList(answer) as { name?: unknown }[]).map((r) => r?.name));
    return have.has(this.deps.cfg.adminRole) === have.has(this.deps.cfg.developerRole);
  }

  private async effectiveRole(token: string, id: string): Promise<PersonRole> {
    const answer = await this.call(token, 'GET', `/users/${id}/role-mappings/realm/composite`, '/users/{id}/role-mappings/realm/composite');
    return this.rolesOf(this.asList(answer));
  }

  private async getUser(token: string, id: string): Promise<UserRep> {
    const answer = await this.call(token, 'GET', `/users/${id}`, '/users/{id}');
    const rep = answer.body as UserRep | null;
    if (rep === null || typeof rep !== 'object' || !isUuid(rep.id) || rep.id.toLowerCase() !== id.toLowerCase()) throw new PeopleError(404, 'That person was not found in Keycloak.');
    // A service account is a program's login, not a person: it is never shown and never changed here.
    if (rep.serviceAccountClientId !== undefined && rep.serviceAccountClientId !== null) throw new PeopleError(404, 'That person was not found in Keycloak.');
    return rep;
  }

  private async findByEmail(token: string, email: string): Promise<UserRep[]> {
    const byEmail = await this.call(token, 'GET', '/users', '/users', new URLSearchParams({ email, exact: 'true', max: '2' }));
    const byName = await this.call(token, 'GET', '/users', '/users', new URLSearchParams({ username: email, exact: 'true', max: '2' }));
    return [...this.asList(byEmail), ...this.asList(byName)] as UserRep[];
  }

  /** True when another enabled administrator exists. Reads at most `adminRoleMembersMax` members: a list that long is taken as enough. */
  private async otherAdminExists(token: string, exceptId: string): Promise<boolean> {
    const cap = this.deps.cfg.adminRoleMembersMax;
    const answer = await this.call(token, 'GET', `/roles/${encodeURIComponent(this.deps.cfg.adminRole)}/users`, '/roles/{role}/users', new URLSearchParams({ first: '0', max: String(cap), briefRepresentation: 'true' }));
    const members = this.asList(answer) as UserRep[];
    if (members.length >= cap) return true;
    return members.some((m) => m.enabled === true && isUuid(m.id) && m.id.toLowerCase() !== exceptId.toLowerCase() && (m.serviceAccountClientId === undefined || m.serviceAccountClientId === null));
  }

  private async realmRole(token: string, name: string): Promise<{ id: string; name: string }> {
    const answer = await this.call(token, 'GET', `/roles/${encodeURIComponent(name)}`, '/roles/{role}');
    const rep = answer.body as { id?: unknown; name?: unknown } | null;
    if (!rep || typeof rep.id !== 'string' || rep.name !== name) throw new PeopleError(502, `Keycloak has no role named "${name}". Create it in Keycloak (Realm roles) first.`);
    return { id: rep.id, name };
  }

  /** Exactly one Orkest role: the wanted one is added first, then the other is taken away, so nobody is ever left with neither. */
  private async setOnlyRole(token: string, id: string, role: Role): Promise<void> {
    const wanted = await this.realmRole(token, role === 'admin' ? this.deps.cfg.adminRole : this.deps.cfg.developerRole);
    const other = await this.realmRole(token, role === 'admin' ? this.deps.cfg.developerRole : this.deps.cfg.adminRole);
    await this.call(token, 'POST', `/users/${id}/role-mappings/realm`, '/users/{id}/role-mappings/realm', undefined, [wanted]);
    await this.call(token, 'DELETE', `/users/${id}/role-mappings/realm`, '/users/{id}/role-mappings/realm', undefined, [other]);
  }

  private takeMailSlot(): void {
    const cutoff = this.now() - 60_000;
    this.mails = this.mails.filter((t) => t > cutoff);
    if (this.mails.length >= this.deps.cfg.adminMailsPerMinute) throw new PeopleError(429, 'Too many invitations or password changes were made in the last minute. Wait a moment and try again.');
    this.mails.push(this.now());
  }

  /** Refuses another email to the same address within the hour (checked before anything is made or sent; `recordAddress` counts it once it is allowed). */
  private checkAddress(email: string): void {
    const key = email.trim().toLowerCase();
    const cutoff = this.now() - 3_600_000;
    for (const [address, times] of this.addressMails) {
      const recent = times.filter((t) => t > cutoff);
      if (recent.length === 0) this.addressMails.delete(address); else this.addressMails.set(address, recent);
    }
    if ((this.addressMails.get(key)?.length ?? 0) >= this.deps.cfg.adminMailsPerAddressPerHour) throw new PeopleError(429, 'Too many emails were already sent to this address in the last hour. Wait before sending another.');
  }

  private recordAddress(email: string): void {
    const key = email.trim().toLowerCase();
    this.addressMails.set(key, [...(this.addressMails.get(key) ?? []), this.now()]);
  }

  private async sendInvite(token: string, id: string, actions: readonly string[], slotTaken = false, newPerson = false, address?: string): Promise<void> {
    if (!slotTaken) {
      if (address) this.checkAddress(address);
      this.takeMailSlot();
      if (address) this.recordAddress(address);
    }
    try {
      await this.call(token, 'PUT', `/users/${id}/execute-actions-email`, '/users/{id}/execute-actions-email', new URLSearchParams({ lifespan: String(this.deps.cfg.adminInviteLifespanSeconds) }), [...actions]);
    } catch (error) {
      if (error instanceof PeopleError && error.status === 502) {
        // Keycloak answers 500 when it cannot send mail (a wrong mail server); any other answer is not a mail problem.
        const mailFailure = error.detail?.endsWith('answered 500') === true;
        // For a person made in this very request the caller takes the account back, so these words only give the reason.
        if (newPerson) throw new PeopleError(502, mailFailure ? 'Keycloak could not send the email. Fix the email settings in Keycloak (Realm settings, Email) and try again.' : error.message, undefined, error.detail);
        if (mailFailure) throw new PeopleError(502, 'Keycloak could not send the invitation email. Fix the email settings in Keycloak (Realm settings, Email) and try again.', undefined, error.detail);
        throw new PeopleError(502, `${error.message} The email was not sent; once that is fixed try again.`, undefined, error.detail);
      }
      throw error;
    }
  }

  private record(actor: Actor, action: string, target: { id: string; email?: string | null } | null, detail: AuditRecord['detail'], outcome: AuditRecord['outcome']): void {
    try {
      this.audit({ at: new Date(this.now()).toISOString(), actor: actor.username, actorId: actor.subject, action, target: target?.id ?? null, targetLabel: maskEmail(target?.email), detail, outcome });
    } catch {
      // The record is best effort; a failure to write it never changes what happened.
    }
  }

  /** Runs one change and records how it ended (done, refused by a rule or by Keycloak, or failed). */
  private async act<T>(actor: Actor, action: string, target: { id: string; email?: string | null } | null, detail: AuditRecord['detail'], work: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(work, work);
    this.queue = turn.catch(() => undefined);
    try {
      const out = await turn;
      this.record(actor, action, target, detail, 'done');
      return out;
    } catch (error) {
      this.record(actor, action, target, detail, error instanceof PeopleError && error.status < 500 ? 'refused' : 'failed');
      throw error;
    }
  }

  // ------------------------------------------------------------------ what the routes use
  /** Checks the query of the list. Strict: anything odd is refused in words, a page larger than the cap is cut to the cap. */
  parseListQuery(query: Record<string, unknown>): { search: string; first: number; max: number } {
    const cfg = this.deps.cfg;
    const one = (v: unknown): string | undefined => (v === undefined ? undefined : typeof v === 'string' ? v : (() => { throw new PeopleError(400, 'Each search or paging value may be given once.'); })());
    const search = (one(query.search) ?? '').trim();
    if (search.length > cfg.adminSearchMaxLength) throw new PeopleError(400, `The search is too long (at most ${cfg.adminSearchMaxLength} characters).`);
    if (CONTROL.test(search)) throw new PeopleError(400, 'The search holds characters that are not allowed.');
    const whole = (v: string | undefined, fallback: number, what: string): number => {
      if (v === undefined || v === '') return fallback;
      if (!/^\d{1,9}$/.test(v)) throw new PeopleError(400, `"${what}" must be a whole number.`);
      return Number(v);
    };
    const first = whole(one(query.first), 0, 'first');
    if (first > cfg.adminMaxOffset) throw new PeopleError(400, 'That page is too far down the list. Use the search instead.');
    const asked = whole(one(query.max), cfg.adminPageSize, 'max');
    return { search, first, max: Math.min(Math.max(asked, 1), cfg.adminPageSizeMax) };
  }

  async list(token: string, actor: Actor, query: { search: string; first: number; max: number }): Promise<PeoplePage> {
    const params = new URLSearchParams({ first: String(query.first), max: String(query.max), briefRepresentation: 'false' });
    const count = new URLSearchParams();
    if (query.search !== '') { params.set('search', query.search); count.set('search', query.search); }
    const [users, total] = await Promise.all([
      this.call(token, 'GET', '/users', '/users', params),
      this.call(token, 'GET', '/users/count', '/users/count', count),
    ]);
    const reps = (this.asList(users) as UserRep[]).filter((u) => u && typeof u === 'object' && (u.serviceAccountClientId === undefined || u.serviceAccountClientId === null) && isUuid(u.id)).slice(0, query.max);
    const people: Person[] = [];
    const width = this.deps.cfg.adminParallelCalls;
    for (let i = 0; i < reps.length; i += width) {
      const chunk = reps.slice(i, i + width);
      const roles = await Promise.all(chunk.map((u) => this.effectiveRole(token, u.id as string)));
      chunk.forEach((u, n) => { const p = this.person(u, roles[n], actor); if (p) people.push(p); });
    }
    if (typeof total.body !== 'number' || !Number.isInteger(total.body) || total.body < 0) throw new PeopleError(502, WRONG_FORM);
    return { people, total: total.body, first: query.first, max: query.max };
  }

  parseEmail(value: unknown): string {
    const cfg = this.deps.cfg;
    if (typeof value !== 'string') throw new PeopleError(400, 'Enter the email address of the person to invite.');
    const email = value.trim().toLowerCase();
    if (email === '' || email.length > cfg.adminEmailMaxLength || CONTROL.test(email) || !EMAIL.test(email) || email.split('@').length !== 2) throw new PeopleError(400, 'That does not look like an email address. Check it and try again.');
    return email;
  }

  parseRole(value: unknown): Role {
    if (value === 'admin' || value === 'developer') return value;
    throw new PeopleError(400, 'Choose one role: administrator or developer.');
  }

  parseId(value: unknown): string {
    if (!isUuid(value)) throw new PeopleError(400, 'That is not a valid person id.');
    return value.toLowerCase();
  }

  async invite(token: string, actor: Actor, input: { email: unknown; role: unknown }): Promise<Person> {
    const email = this.parseEmail(input.email);
    const role = this.parseRole(input.role);
    const detail: AuditRecord['detail'] = { role, email: maskEmail(email) ?? '', emailSent: true };
    return this.act(actor, 'invite', null, detail, async () => {
      if ((await this.findByEmail(token, email)).length > 0) throw new PeopleError(409, 'Somebody with that email address already has an account. Use "Change role" or "Resend invitation" for them instead.');
      // The limit is checked before the account is made, so a flood of invitations cannot fill Keycloak with accounts that never got a mail.
      this.checkAddress(email);
      this.takeMailSlot();
      this.recordAddress(email);
      // Studio never marks an address as verified: only Keycloak's verify-email action, accepted by the person, does. The email carries both actions.
      const actions: string[] = [...INVITE_ACTIONS];
      try {
        await this.call(token, 'POST', '/users', '/users', undefined, { username: email, email, enabled: true, emailVerified: false, requiredActions: [] });
      } catch (error) {
        if (error instanceof PeopleError && error.status === 409) throw new PeopleError(409, 'Somebody with that email address already has an account. Use "Change role" or "Resend invitation" for them instead.', undefined, error.detail);
        throw error;
      }
      const created = (await this.findByEmail(token, email))[0];
      if (!created || !isUuid(created.id)) throw new PeopleError(502, 'Keycloak created the account but Studio could not find it again. Look for it in the list.');
      const id = created.id.toLowerCase();
      try {
        await this.setOnlyRole(token, id, role);
      } catch (error) {
        // An account with no role cannot use Orkest-AI; taking it back leaves nothing half done.
        await this.call(token, 'DELETE', `/users/${id}`, '/users/{id}', undefined, undefined).catch(() => undefined);
        throw error;
      }
      try {
        await this.sendInvite(token, id, actions, true, true);
      } catch (error) {
        // Only the account made in this request is taken back (its role goes with it); nobody who already existed is touched.
        const removed = await this.call(token, 'DELETE', `/users/${id}`, '/users/{id}', undefined, undefined).then(() => true, () => false);
        if (error instanceof PeopleError) throw new PeopleError(error.status, `The invitation email could not be sent, so ${removed ? 'no one was added' : 'the person may still have been added; look for them in the list'}. ${error.message}`, undefined, error.detail);
        throw error;
      }
      const person = this.person({ ...created, emailVerified: false, requiredActions: actions }, role, actor);
      if (!person) throw new PeopleError(502, 'Keycloak answered in a form Studio does not understand.');
      return person;
    });
  }

  async changeRole(token: string, actor: Actor, idInput: unknown, roleInput: unknown): Promise<Person> {
    const id = this.parseId(idInput);
    const role = this.parseRole(roleInput);
    return this.act(actor, 'role', { id }, { role }, async () => {
      const rep = await this.getUser(token, id);
      const before = await this.effectiveRole(token, id);
      if (id === actor.subject.toLowerCase() && role !== 'admin') throw new PeopleError(403, 'You cannot take the administrator role away from yourself. Ask another administrator to do it.');
      const demoting = before === 'admin' && role !== 'admin';
      if (demoting && rep.enabled === true && !(await this.otherAdminExists(token, id))) throw new PeopleError(409, 'This is the last administrator. Make someone else an administrator first, so Orkest-AI is never left without one.');
      if (before !== role) {
        await this.setOnlyRole(token, id, role);
        const after = await this.effectiveRole(token, id);
        if (after !== role || (await this.notExactlyOne(token, id))) {
          if (before !== 'none') await this.setOnlyRole(token, id, before).catch(() => undefined);
          throw new PeopleError(409, 'The role could not be changed because it also comes from a group or a composite role in Keycloak. Change it there.');
        }
        if (demoting && rep.enabled === true && !(await this.otherAdminExists(token, id))) {
          // Someone else was changed at the same moment: put the role back rather than leave no administrator.
          await this.setOnlyRole(token, id, 'admin');
          throw new PeopleError(409, 'This is the last administrator. Make someone else an administrator first, so Orkest-AI is never left without one.');
        }
      }
      return this.person(rep, role, actor) as Person;
    });
  }

  async setEnabled(token: string, actor: Actor, idInput: unknown, enabled: boolean): Promise<Person> {
    const id = this.parseId(idInput);
    return this.act(actor, enabled ? 'enable' : 'disable', { id }, {}, async () => {
      const rep = await this.getUser(token, id);
      const role = await this.effectiveRole(token, id);
      if (!enabled) {
        if (id === actor.subject.toLowerCase()) throw new PeopleError(403, 'You cannot turn off your own account. Ask another administrator to do it.');
        if (role === 'admin' && rep.enabled === true && !(await this.otherAdminExists(token, id))) throw new PeopleError(409, 'This is the last administrator. Make someone else an administrator first, so Orkest-AI is never left without one.');
      }
      await this.call(token, 'PUT', `/users/${id}`, '/users/{id}', undefined, { enabled });
      if (!enabled) {
        if (role === 'admin' && !(await this.otherAdminExists(token, id))) {
          await this.call(token, 'PUT', `/users/${id}`, '/users/{id}', undefined, { enabled: true });
          throw new PeopleError(409, 'This is the last administrator. Make someone else an administrator first, so Orkest-AI is never left without one.');
        }
        // Ends the sessions the person already has; a failure here does not undo the change.
        await this.call(token, 'POST', `/users/${id}/logout`, '/users/{id}/logout').catch(() => undefined);
      }
      return this.person({ ...rep, enabled }, role, actor) as Person;
    });
  }

  /** Asks Keycloak to email the person a link that verifies their address (the only way an address becomes verified). */
  async sendVerification(token: string, actor: Actor, idInput: unknown): Promise<{ ok: true }> {
    const id = this.parseId(idInput);
    return this.act(actor, 'send-verification', { id }, {}, async () => {
      const rep = await this.getUser(token, id);
      if (rep.enabled !== true) throw new PeopleError(409, 'This account is turned off. Turn it on first, then send the verification email.');
      if (rep.emailVerified === true) throw new PeopleError(409, 'This email address is already verified.');
      await this.sendInvite(token, id, ['VERIFY_EMAIL'], false, false, text(rep.email) ?? undefined);
      return { ok: true as const };
    });
  }

  async resendInvite(token: string, actor: Actor, idInput: unknown): Promise<{ ok: true }> {
    const id = this.parseId(idInput);
    return this.act(actor, 'resend-invite', { id }, {}, async () => {
      const rep = await this.getUser(token, id);
      if (rep.enabled !== true) throw new PeopleError(409, 'This account is turned off. Turn it on first, then resend the invitation.');
      const pending = Array.isArray(rep.requiredActions) ? rep.requiredActions.filter((a): a is string => (INVITE_ACTIONS as readonly unknown[]).includes(a)) : [];
      if (pending.length === 0 && rep.emailVerified === true) throw new PeopleError(409, 'This person has already finished setting up their account, so there is nothing to resend.');
      await this.sendInvite(token, id, pending.length > 0 ? pending : ['VERIFY_EMAIL'], false, false, text(rep.email) ?? undefined);
      return { ok: true as const };
    });
  }
}
