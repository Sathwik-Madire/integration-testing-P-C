import crypto from 'node:crypto';
import type { HttpRequest, HttpResult, Transport } from '../src/auth/http.js';
import { FakeIdp, testAuthConfig } from './auth-fakes.js';
import type { SetupIO } from '../../../../deploy/keycloak/setup-admin-lib.js';

/** A tiny stand-in for Keycloak's master-realm sign-in and the parts of its admin API the setup tool uses. It records every call. */
export interface StubUser { id: string; username: string; enabled: boolean; realmRoles: Set<string>; clientRoles: Set<string>; serviceAccountClientId?: string }
export type StubMode = 'ok' | 'down' | 'server-error' | 'garbage' | 'huge' | 'redirect' | 'html';
export interface Call { method: string; url: string; body: string | undefined; authorization: string | undefined }

export const MANAGEMENT_ROLES = ['manage-users', 'view-users', 'query-users', 'manage-realm', 'view-realm', 'realm-admin', 'view-clients'];

export class StubKeycloak {
  readonly idp = new FakeIdp();
  readonly cfg = testAuthConfig(this.idp);
  adminName = 'kc-admin';
  /** Made at run time, so no password is written in a file. */
  adminSecret = crypto.randomBytes(12).toString('hex');
  readonly realm = 'test-realm';
  readonly managementClientId = crypto.randomUUID();
  readonly roleIds = new Map<string, string>(MANAGEMENT_ROLES.map((r) => [r, crypto.randomUUID()]));
  readonly adminRoleId = crypto.randomUUID();
  users: StubUser[] = [];
  realmRep: Record<string, unknown> = { realm: 'test-realm', displayName: 'Test', sslRequired: 'external', bruteForceProtected: false, failureFactor: 30, waitIncrementSeconds: 60, registrationAllowed: false };
  calls: Call[] = [];
  mode: StubMode = 'ok';
  /** Set to make the next token request answer something else. */
  tokenStatus = 200;
  private tokens = new Set<string>();
  /** When true a write is answered 204 but not kept (to prove the read-back is checked). */
  forgetWrites = false;
  /** When true the user search ignores `exact=true` and answers every name that merely contains the text (a looser Keycloak than the real one). */
  ignoreExact = false;

  constructor() {
    this.addUser('pavansai', { realmRoles: [this.cfg.adminRole] });
  }

  addUser(username: string, over: { realmRoles?: string[]; clientRoles?: string[]; enabled?: boolean; serviceAccountClientId?: string } = {}): StubUser {
    const user: StubUser = { id: crypto.randomUUID(), username, enabled: over.enabled ?? true, realmRoles: new Set(over.realmRoles ?? []), clientRoles: new Set(over.clientRoles ?? []), ...(over.serviceAccountClientId ? { serviceAccountClientId: over.serviceAccountClientId } : {}) };
    this.users.push(user);
    return user;
  }

  user(username: string): StubUser {
    const found = this.users.find((u) => u.username === username);
    if (!found) throw new Error(`no stub user ${username}`);
    return found;
  }

  writes(): Call[] { return this.calls.filter((c) => c.method !== 'GET' && !c.url.includes('/protocol/openid-connect/token')); }

  private json(status: number, value: unknown): HttpResult { return { status, body: JSON.stringify(value) }; }

  readonly transport: Transport = async (req: HttpRequest): Promise<HttpResult> => {
    this.calls.push({ method: req.method, url: req.url, body: req.body, authorization: req.headers?.authorization });
    if (this.mode === 'down') throw new Error('connect ECONNREFUSED');
    if (this.mode === 'server-error') return { status: 503, body: 'upstream error' };
    if (this.mode === 'garbage') return { status: 200, body: '<<not json>>' };
    if (this.mode === 'html') return { status: 200, body: '<html>login</html>' };
    if (this.mode === 'huge') return { status: 200, body: 'x'.repeat(2 * 1024 * 1024) };
    if (this.mode === 'redirect') return { status: 302, body: '' };
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'POST' && path === '/realms/master/protocol/openid-connect/token') {
      const form = new URLSearchParams(req.body ?? '');
      if (this.tokenStatus !== 200) return this.json(this.tokenStatus, { error: 'invalid_grant' });
      if (form.get('client_id') !== 'admin-cli' || form.get('grant_type') !== 'password' || form.get('username') !== this.adminName || form.get('password') !== this.adminSecret) return this.json(401, { error: 'invalid_grant', error_description: 'Invalid user credentials' });
      const token = crypto.randomBytes(24).toString('hex');
      this.tokens.add(token);
      return this.json(200, { access_token: token, expires_in: 60, token_type: 'Bearer' });
    }
    const bearer = /^Bearer (\S+)$/.exec(req.headers?.authorization ?? '');
    if (!bearer || !this.tokens.has(bearer[1])) return this.json(401, { error: 'HTTP 401 Unauthorized' });
    const base = `/admin/realms/${this.realm}`;
    if (!path.startsWith(base)) return this.json(404, { error: 'Realm not found.' });
    const rest = path.slice(base.length);
    if (rest === '' && req.method === 'GET') return this.json(200, this.realmRep);
    if (rest === '' && req.method === 'PUT') {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      if (!this.forgetWrites) this.realmRep = { ...this.realmRep, ...body };
      return { status: 204, body: '' };
    }
    if (rest === '/users' && req.method === 'GET') {
      const name = url.searchParams.get('username') ?? '';
      const exact = url.searchParams.get('exact') === 'true' && !this.ignoreExact;
      const hits = this.users.filter((u) => (exact ? u.username === name.toLowerCase() : u.username.toLowerCase().includes(name.toLowerCase())));
      return this.json(200, hits.map((u) => ({ id: u.id, username: u.username, enabled: u.enabled, ...(u.serviceAccountClientId ? { serviceAccountClientId: u.serviceAccountClientId } : {}) })));
    }
    if (rest === '/clients' && req.method === 'GET') {
      return this.json(200, url.searchParams.get('clientId') === 'realm-management' ? [{ id: this.managementClientId, clientId: 'realm-management' }] : []);
    }
    let m = /^\/users\/([^/]+)\/role-mappings\/clients\/([^/]+)\/composite$/.exec(rest);
    if (m && req.method === 'GET') {
      const user = this.users.find((u) => u.id === m![1]);
      if (!user || m[2] !== this.managementClientId) return this.json(404, { error: 'not found' });
      const effective = new Set(user.clientRoles);
      if (effective.has('realm-admin')) for (const r of MANAGEMENT_ROLES) effective.add(r);
      return this.json(200, [...effective].map((name) => ({ id: this.roleIds.get(name), name })));
    }
    m = /^\/clients\/([^/]+)\/roles\/([^/]+)$/.exec(rest);
    if (m && req.method === 'GET') {
      const name = decodeURIComponent(m[2]);
      return this.roleIds.has(name) ? this.json(200, { id: this.roleIds.get(name), name }) : this.json(404, { error: 'Could not find role' });
    }
    m = /^\/users\/([^/]+)\/role-mappings\/clients\/([^/]+)$/.exec(rest);
    if (m && req.method === 'POST') {
      const user = this.users.find((u) => u.id === m![1]);
      if (!user) return this.json(404, { error: 'not found' });
      const roles = JSON.parse(req.body ?? '[]') as { id: string; name: string }[];
      for (const role of roles) if (this.roleIds.get(role.name) === role.id && !this.forgetWrites) user.clientRoles.add(role.name);
      return { status: 204, body: '' };
    }
    m = /^\/users\/([^/]+)\/role-mappings\/realm\/composite$/.exec(rest);
    if (m && req.method === 'GET') {
      const user = this.users.find((u) => u.id === m![1]);
      return user ? this.json(200, [...user.realmRoles].map((name) => ({ id: name === this.cfg.adminRole ? this.adminRoleId : crypto.randomUUID(), name }))) : this.json(404, { error: 'not found' });
    }
    m = /^\/roles\/([^/]+)$/.exec(rest);
    if (m && req.method === 'GET') {
      const name = decodeURIComponent(m[1]);
      return name === this.cfg.adminRole ? this.json(200, { id: this.adminRoleId, name }) : this.json(404, { error: 'Could not find role' });
    }
    m = /^\/users\/([^/]+)\/role-mappings\/realm$/.exec(rest);
    if (m && req.method === 'POST') {
      const user = this.users.find((u) => u.id === m![1]);
      if (!user) return this.json(404, { error: 'not found' });
      const roles = JSON.parse(req.body ?? '[]') as { id: string; name: string }[];
      for (const role of roles) if (role.id === this.adminRoleId && !this.forgetWrites) user.realmRoles.add(role.name);
      return { status: 204, body: '' };
    }
    return this.json(404, { error: 'unknown route in the stub' });
  };
}

/** A terminal that types the given answers, in order, and records everything shown. */
export class FakeTerminal implements SetupIO {
  out: string[] = [];
  err: string[] = [];
  asked: { question: string; hidden: boolean }[] = [];
  constructor(private answers: string[], private tty = true) {}
  isTTY(): boolean { return this.tty; }
  write(line: string): void { this.out.push(line); }
  writeError(line: string): void { this.err.push(line); }
  async ask(question: string): Promise<string> { return this.next(question, false); }
  async askHidden(question: string): Promise<string> { return this.next(question, true); }
  private next(question: string, hidden: boolean): string {
    this.asked.push({ question, hidden });
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error('the test did not give an answer for: ' + question);
    return answer;
  }
  /** Everything a person would see. */
  all(): string { return [...this.out, ...this.err, ...this.asked.map((a) => a.question)].join('\n'); }
}
