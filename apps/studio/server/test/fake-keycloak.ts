import crypto from 'node:crypto';
import type { HttpRequest, HttpResult, Transport } from '../src/auth/http.js';
import type { FakeIdp } from './auth-fakes.js';

/** A fake Keycloak admin REST API for tests, served through the injected transport (no network). Sign-in questions go on to the fake identity provider. */
export interface FakeUser { id: string; username: string; email: string; firstName?: string; lastName?: string; enabled: boolean; emailVerified: boolean; requiredActions: string[]; roles: Set<string>; serviceAccountClientId?: string }

export class FakeKeycloak {
  users = new Map<string, FakeUser>();
  roleIds: Record<string, string> = {};
  /** When false every admin call answers 403 (the account lacks the realm-management roles). */
  permission = true;
  smtpBroken = false;
  /** Passwords Keycloak holds, by user id (a test can prove one was set; Studio never sees them again). */
  passwords = new Map<string, { value: string; temporary: boolean }>();
  /** A realm password policy: a password it rejects is answered 400 with an errorMessage, as Keycloak does. Returns the reason, or null to accept. */
  passwordPolicy?: (value: string) => string | null;
  /** Makes reset-password answer this status (for example 500) instead of working. */
  resetPasswordStatus?: number;
  /** Roles whose removal Keycloak ignores (the role also comes from a group). */
  sticky = new Set<string>();
  down = false;
  /** The realm itself (GET and PUT on the realm address): Keycloak's own defaults for brute-force detection (off), and a few unrelated settings that must survive a change. */
  realm: Record<string, unknown> = {};
  /** The realm-management roles the signed-in account holds for the realm itself: GET needs view-realm, PUT needs manage-realm. */
  realmRoles = new Set(['view-realm', 'manage-realm']);
  /** Answers 204 to a realm PUT but keeps nothing (a change Keycloak accepted and then did not apply). */
  ignoreRealmWrite = false;
  /** Lets a test make one admin call misbehave (wrong status, garbage, huge, never answering). Return nothing to let the fake answer. */
  override?: (req: { method: string; path: string; query: URLSearchParams }) => HttpResult | Promise<HttpResult> | undefined;
  /** Everything that happened, as "METHOD path" lines, for the tests to look at. */
  calls: { method: string; path: string; query: URLSearchParams; body: unknown; bearer: string }[] = [];
  mails: { id: string; actions: unknown; lifespan: string | null }[] = [];
  base: string;
  private readonly inner: Transport;

  constructor(idp: FakeIdp, readonly adminRole: string, readonly developerRole: string) {
    this.inner = idp.transport;
    this.base = `${new URL(idp.issuer).pathname.replace('/realms/', '/admin/realms/')}`;
    for (const r of [adminRole, developerRole]) this.roleIds[r] = crypto.randomUUID();
    this.realm = {
      id: crypto.randomUUID(), realm: this.base.split('/').pop(), displayName: 'Orkest AI', loginTheme: 'orkest', accessTokenLifespan: 300, sslRequired: 'external',
      smtpServer: { host: 'smtp.example.test', port: '587', password: '**********' }, attributes: { frontendUrl: 'https://kc.example.test' },
      bruteForceProtected: false, permanentLockout: false, maxTemporaryLockouts: 0, failureFactor: 30, waitIncrementSeconds: 60, maxFailureWaitSeconds: 900,
      minimumQuickLoginWaitSeconds: 60, quickLoginCheckMilliSeconds: 1000, maxDeltaTimeSeconds: 43200,
    };
  }

  add(user: Partial<Omit<FakeUser, 'roles'>> & { email: string; roles?: string[] }): FakeUser {
    const id = user.id ?? crypto.randomUUID();
    const made: FakeUser = { enabled: true, emailVerified: true, requiredActions: [], ...user, id, username: user.username ?? user.email, roles: new Set(user.roles ?? []) };
    this.users.set(id, made);
    return made;
  }

  count(method: string, pathStart: string): number {
    return this.calls.filter((c) => c.method === method && c.path.startsWith(pathStart)).length;
  }

  private rep(u: FakeUser) {
    return { id: u.id, username: u.username, email: u.email, firstName: u.firstName, lastName: u.lastName, enabled: u.enabled, emailVerified: u.emailVerified, requiredActions: u.requiredActions, ...(u.serviceAccountClientId ? { serviceAccountClientId: u.serviceAccountClientId } : {}) };
  }

  /** The transport to hand to the sign-in service: admin paths here, everything else to the identity provider. */
  transport: Transport = async (req: HttpRequest): Promise<HttpResult> => {
    const url = new URL(req.url);
    if (!url.pathname.startsWith(this.base)) return this.inner(req);
    if (this.down) throw new Error('connection refused');
    const path = url.pathname.slice(this.base.length);
    const bearer = String(req.headers?.authorization ?? '').replace(/^Bearer /, '');
    const body: unknown = req.body ? JSON.parse(req.body) : undefined;
    this.calls.push({ method: req.method, path, query: url.searchParams, body, bearer });
    if (this.override) { const forced = await this.override({ method: req.method, path, query: url.searchParams }); if (forced) return forced; }
    const out = (status: number, value?: unknown): HttpResult => ({ status, body: value === undefined ? '' : JSON.stringify(value) });
    if (!bearer.startsWith('eyJ')) return out(401);
    if (!this.permission) return out(403, { error: 'HTTP 403 Forbidden' });
    const q = url.searchParams;
    const page = <T,>(list: T[]): T[] => list.slice(Number(q.get('first') ?? 0), Number(q.get('first') ?? 0) + Number(q.get('max') ?? 100));
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 0 && (req.method === 'GET' || req.method === 'PUT')) {
      if (!this.realmRoles.has(req.method === 'GET' ? 'view-realm' : 'manage-realm')) return out(403, { error: 'HTTP 403 Forbidden' });
      if (req.method === 'GET') return out(200, { ...this.realm });
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return out(400, { errorMessage: 'bad realm' });
      // Keycloak 26 sets each field only when the request holds it, so a request with a few fields changes those and nothing else.
      if (!this.ignoreRealmWrite) Object.assign(this.realm, body);
      return out(204);
    }
    if (parts[0] === 'users' && parts.length === 1 && req.method === 'GET') {
      let list = [...this.users.values()];
      const exact = q.get('exact') === 'true';
      if (q.get('email')) list = list.filter((u) => (exact ? u.email === q.get('email') : u.email.includes(q.get('email') as string)));
      if (q.get('username')) list = list.filter((u) => u.username === q.get('username'));
      if (q.get('search')) { const s = (q.get('search') as string).toLowerCase(); list = list.filter((u) => `${u.username} ${u.email} ${u.firstName ?? ''} ${u.lastName ?? ''}`.toLowerCase().includes(s)); }
      return out(200, page(list).map((u) => this.rep(u)));
    }
    if (parts[0] === 'users' && parts[1] === 'count') {
      const s = (q.get('search') ?? '').toLowerCase();
      return out(200, [...this.users.values()].filter((u) => `${u.username} ${u.email}`.toLowerCase().includes(s)).length);
    }
    if (parts[0] === 'users' && parts.length === 1 && req.method === 'POST') {
      const b = body as { email: string; username: string; enabled: boolean; emailVerified: boolean; requiredActions: string[] };
      if ([...this.users.values()].some((u) => u.email === b.email || u.username === b.username)) return out(409, { errorMessage: `User exists with same email ${b.email}` });
      this.add({ email: b.email, username: b.username, enabled: b.enabled, emailVerified: b.emailVerified, requiredActions: b.requiredActions });
      return out(201);
    }
    if (parts[0] === 'users' && parts.length >= 2) {
      const user = this.users.get(parts[1]);
      if (!user) return out(404, { error: 'User not found' });
      if (parts.length === 2) {
        if (req.method === 'GET') return out(200, this.rep(user));
        if (req.method === 'PUT') { Object.assign(user, body); return out(204); }
        if (req.method === 'DELETE') { this.users.delete(user.id); return out(204); }
      }
      if (parts[2] === 'logout') return out(204);
      if (parts[2] === 'role-mappings' && parts[4] === 'composite') return out(200, [...user.roles].map((name) => ({ id: this.roleIds[name], name })));
      if (parts[2] === 'role-mappings') {
        const roles = body as { name: string }[];
        for (const r of roles) { if (req.method === 'POST') user.roles.add(r.name); else if (!this.sticky.has(r.name)) user.roles.delete(r.name); }
        return out(204);
      }
      if (parts[2] === 'reset-password' && req.method === 'PUT') {
        if (this.resetPasswordStatus) return out(this.resetPasswordStatus, { errorMessage: 'boom' });
        const b = body as { type?: string; value?: string; temporary?: boolean };
        if (b?.type !== 'password' || typeof b.value !== 'string') return out(400, { errorMessage: 'bad credential' });
        const refused = this.passwordPolicy?.(b.value);
        if (refused) return out(400, { error: 'invalidPasswordMinLengthMessage', errorMessage: refused });
        this.passwords.set(user.id, { value: b.value, temporary: b.temporary === true });
        if (b.temporary === true && !user.requiredActions.includes('UPDATE_PASSWORD')) user.requiredActions.push('UPDATE_PASSWORD');
        return out(204);
      }
      if (parts[2] === 'execute-actions-email') {
        if (this.smtpBroken) return out(500, { errorMessage: 'Failed to send execute actions email' });
        this.mails.push({ id: user.id, actions: body, lifespan: q.get('lifespan') });
        return out(204);
      }
    }
    if (parts[0] === 'roles') {
      const name = decodeURIComponent(parts[1] ?? '');
      if (!(name in this.roleIds)) return out(404, { error: 'Could not find role' });
      if (parts.length === 2) return out(200, { id: this.roleIds[name], name });
      if (parts[2] === 'users') return out(200, page([...this.users.values()].filter((u) => u.roles.has(name))).map((u) => this.rep(u)));
    }
    return out(404, { error: 'not found' });
  };
}
