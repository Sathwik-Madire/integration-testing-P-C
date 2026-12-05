// A fake shared vault over HTTPS for the vault-central tests: certificate authorities made at test time with the openssl program, and a server that
// answers like OpenBao does for the JWT login, the key-value (version 2) store with check-and-set, the list, the transit key and the seal status.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { CentralConfig } from '../src/openbao/central-config.js';

/** The public half of a key pair made for these tests, in the form the vault's key list gives it (base64 of the raw 32 bytes). */
export const TEST_VAULT_PUBLIC_KEY = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');

export function hasOpenssl(): boolean {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

const openssl = (args: string[]): void => { execFileSync('openssl', args, { stdio: 'ignore' }); };

export interface Pki {
  dir: string;
  caFile: string;
  otherCaFile: string;
  good: { key: string; cert: string };
  signedByOther: { key: string; cert: string };
  wrongName: { key: string; cert: string };
  cleanup(): void;
}

/** Two authorities, and server certificates for 127.0.0.1: one signed by the first, one by the second, one by the first but for another name. */
export function makePki(): Pki {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkest-vault-pki-'));
  const authority = (name: string): { key: string; cert: string } => {
    const key = path.join(dir, `${name}.key`);
    const cert = path.join(dir, `${name}.pem`);
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${name}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    return { key, cert };
  };
  const server = (name: string, ca: { key: string; cert: string }, san: string): { key: string; cert: string } => {
    const key = path.join(dir, `${name}.key`);
    const csr = path.join(dir, `${name}.csr`);
    const cert = path.join(dir, `${name}.pem`);
    const ext = path.join(dir, `${name}.ext`);
    fs.writeFileSync(ext, `subjectAltName=${san}\n`);
    openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', '/CN=vault']);
    openssl(['x509', '-req', '-in', csr, '-CA', ca.cert, '-CAkey', ca.key, '-CAcreateserial', '-out', cert, '-days', '2', '-extfile', ext]);
    return { key, cert };
  };
  const ca = authority('test-ca');
  const other = authority('other-ca');
  const load = (p: { key: string; cert: string }) => ({ key: fs.readFileSync(p.key, 'utf-8'), cert: fs.readFileSync(p.cert, 'utf-8') });
  return {
    dir,
    caFile: ca.cert,
    otherCaFile: other.cert,
    good: load(server('good', ca, 'IP:127.0.0.1')),
    signedByOther: load(server('foreign', other, 'IP:127.0.0.1')),
    wrongName: load(server('wrongname', ca, 'DNS:other.test')),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export const ROLE_NAMES = { admin: 'vr-admin', developer: 'vr-dev' } as const;

interface Held { values: Record<string, string>; version: number }
export interface FakeVaultOptions { key: string; cert: string; leaseSeconds?: number }

/** Behaviour a test switches on. */
export interface FakeVaultState {
  sealed: boolean;
  uninitialized: boolean;
  /** Milliseconds every answer is held back. */
  delayMs: number;
  /** What the key list answers (null: one good key at version 1); a test sets it to rotate keys or to send an odd answer. */
  keys: Record<string, unknown> | null;
  /** Every key-value request answers 403, whatever the token. */
  denyData: boolean;
  /** Answer the login with this status instead. */
  loginStatus: number | null;
  /** Answer data requests with this redirect. */
  redirectTo: string | null;
  /** Answer the first key-value read with a body this large. */
  hugeBody: number;
  leaseSeconds: number;
}

export interface Seen { method: string; url: string; token: string | null; body: unknown }

/**
 * The tokens the fake accepts as a person's Keycloak token: `jwt-admin-*` may sign in as the admin role, `jwt-dev-*` as the developer role; anything else is
 * refused. The vault tokens it gives out are `vt.<role>.<n>`.
 */
export async function startFakeVault(options: FakeVaultOptions): Promise<{ server: https.Server; address: string; state: FakeVaultState; seen: Seen[]; logins: () => number; revoked: Set<string>; stop: () => Promise<void> }> {
  const state: FakeVaultState = { sealed: false, uninitialized: false, delayMs: 0, keys: null, denyData: false, loginStatus: null, redirectTo: null, hugeBody: 0, leaseSeconds: options.leaseSeconds ?? 3600 };
  const seen: Seen[] = [];
  const data = new Map<string, Held>([['shared', { values: { SHARED_API_KEY: 'seed-value' }, version: 1 }]]);
  const issued = new Map<string, 'admin' | 'developer'>();
  const revoked = new Set<string>();
  let counter = 0;
  let loginCount = 0;
  const server = https.createServer({ key: options.key, cert: options.cert, minVersion: 'TLSv1.2' }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8');
      let body: unknown = undefined;
      try { body = text === '' ? undefined : JSON.parse(text); } catch { /* not JSON */ }
      const token = (req.headers['x-vault-token'] as string | undefined) ?? null;
      const url = new URL(req.url ?? '/', 'https://x');
      const route = url.pathname.replace(/^\/v1\//, '');
      seen.push({ method: req.method ?? '', url: req.url ?? '', token, body });
      const send = (status: number, payload?: unknown, headers: Record<string, string> = {}): void => {
        const out = payload === undefined ? '' : JSON.stringify(payload);
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(out);
      };
      const answer = (): void => {
        if (route === 'sys/seal-status') return send(200, { initialized: !state.uninitialized, sealed: state.sealed });
        if (state.sealed || state.uninitialized) return send(503, { errors: ['Vault is sealed'] });
        if (route === 'auth/jwt/login') {
          loginCount++;
          if (state.loginStatus !== null) return send(state.loginStatus, { errors: ['no'] });
          const b = (body ?? {}) as { role?: string; jwt?: string };
          const allowed = b.jwt?.startsWith('jwt-admin-') ? 'admin' : b.jwt?.startsWith('jwt-dev-') ? 'developer' : null;
          if (!allowed || b.role !== ROLE_NAMES[allowed]) return send(400, { errors: ['claim does not match'] });
          const vt = `vt.${allowed}.${++counter}`;
          issued.set(vt, allowed);
          return send(200, { auth: { client_token: vt, lease_duration: state.leaseSeconds, renewable: true } });
        }
        if (route === 'auth/token/revoke-self') { if (token) revoked.add(token); return send(204); }
        const role = token && !revoked.has(token) ? issued.get(token) : undefined;
        if (!role || state.denyData) return send(403, { errors: ['permission denied'] });
        if (state.redirectTo) return send(302, undefined, { Location: state.redirectTo });
        if (route.startsWith('orkest-ai/data/')) {
          if (state.hugeBody > 0) return send(200, { data: { data: { BIG: 'x'.repeat(state.hugeBody) }, metadata: { version: 1 } } });
          const name = route.slice('orkest-ai/data/'.length);
          const held = data.get(name);
          if (req.method === 'GET') return held ? send(200, { data: { data: held.values, metadata: { version: held.version } } }) : send(404, { errors: [] });
          if (role !== 'admin') return send(403, { errors: ['permission denied'] });
          if (req.method === 'DELETE') { data.delete(name); return send(204); }
          const b = body as { data: Record<string, string>; options?: { cas?: number } };
          if ((b.options?.cas ?? 0) !== (held?.version ?? 0)) return send(400, { errors: ['check-and-set parameter did not match the current version'] });
          data.set(name, { values: b.data, version: (held?.version ?? 0) + 1 });
          return send(200, { data: { version: (held?.version ?? 0) + 1 } });
        }
        if (route === 'orkest-ai/metadata/' && url.searchParams.get('list') === 'true') return send(200, { data: { keys: [...data.keys(), 'folder/'] } });
        if (route === 'transit/sign/orkest-approvals') {
          if (role !== 'admin') return send(403, { errors: ['permission denied'] });
          const input = (body as { input: string }).input;
          return send(200, { data: { signature: `vault:v1:${crypto.createHash('sha256').update(input).digest('base64')}` } });
        }
        if (route === 'transit/keys/orkest-approvals') {
          // The public half of the approval key, as OpenBao returns it for an Ed25519 key: base64 of the raw 32 bytes, per key version.
          const answer = state.keys ?? { '1': { public_key: TEST_VAULT_PUBLIC_KEY } };
          return send(200, { data: { name: 'orkest-approvals', type: 'ed25519', keys: answer } });
        }
        if (route === 'transit/verify/orkest-approvals') {
          const b = body as { input: string; signature: string };
          return send(200, { data: { valid: b.signature === `vault:v1:${crypto.createHash('sha256').update(b.input).digest('base64')}` } });
        }
        return send(404, { errors: [`no handler for route "${route}"`] });
      };
      if (state.delayMs > 0) setTimeout(answer, state.delayMs); else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    server, address, state, seen, revoked, logins: () => loginCount,
    stop: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** A plain http server that records what it is asked: the place a redirect must never be followed to. */
export async function startWitness(): Promise<{ address: string; hits: () => number; stop: () => Promise<void> }> {
  let count = 0;
  const server = http.createServer((_req, res) => { count++; res.end('{}'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, hits: () => count, stop: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** The configuration of a vault at `address`, with test-only names (they are only what the fake above answers to). */
export function centralConfig(address: string, caFile: string, over: Partial<CentralConfig> = {}): CentralConfig {
  return {
    address,
    caFile,
    jwtMount: 'jwt',
    transitMount: 'transit',
    approvalKey: 'orkest-approvals',
    roles: { ...ROLE_NAMES },
    requestTimeoutMs: 5000,
    maxResponseBytes: 65536,
    maxRequestBytes: 65536,
    renewBeforeSeconds: 120,
    maxCachedLogins: 3,
    casAttempts: 5,
    mount: 'orkest-ai',
    sharedName: 'shared',
    cacheMs: 1,
    refreshMs: 30000,
    renewEveryMs: 43200000,
    maxCachedNames: 50,
    ...over,
  };
}
