import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, Router } from 'express';
import { studioFolder } from './studio-folder.js';
import { sessionRefOf, userOf } from './auth/rules.js';
import type { Vault, VaultPerson } from './openbao/central-vault.js';
import { vaultPersonOf } from './openbao/person-stores.js';

/**
 * Release of the desktop app's skills key (finding DESK-02, docs/desktop-skills-key-release.md).
 *
 * The desktop app ships the agent skills encrypted. Its key is not in the installer: after a person signs in, the app asks THIS route for it. Studio reads
 * the key from the shared vault as that person (their own short-lived vault login, the same one Studio uses for its secrets), so the vault's role policy
 * decides, and hands it once to the desktop host over 127.0.0.1. Nothing here writes the key to disk, to a log, to the audit record or to a cache.
 *
 * Who may call: a signed-in person with a role (the route table), from this computer, who also shows the per-start desktop token that the app put into
 * Studio's environment when it started it. A browser or another program on this computer has the session at most, never that token.
 */

/** The request header that carries the desktop token. Never in the address. */
export const DESKTOP_TOKEN_HEADER = 'x-orkest-desktop-token';
/** The variable the desktop app sets at start (a fresh random value each start). Studio reads it once and removes it from its own environment. */
export const DESKTOP_TOKEN_ENV = 'ORKEST_DESKTOP_TOKEN';
/** The route, below /api. Listed in auth/rules.ts. */
export const SKILLS_KEY_ROUTE = '/desktop/skills-key';
/** The secret in the shared vault (below the mount) that holds the key: `current` names the key id, and `key-<id>` is the base64 of the 32 key bytes. */
export const SKILLS_KEY_SECRET = 'desktop-skills';
export const CURRENT_FIELD = 'current';
/** Optional: the one older key id that may still be asked for while a rotation is under way. Remove it when the window ends. */
export const PREVIOUS_FIELD = 'previous';
export const AUDIT_FILE = 'skills-key-audit.jsonl';
const KEY_BYTES = 32;
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TOKEN_BYTES_MIN = 32;

export const MESSAGES = {
  notDesktop: 'This address is only for the Orkest AI desktop app.',
  tooMany: 'Too many requests for the skills key. Wait a minute and try again.',
  noRole: 'Your account may not read the skills key. Ask an administrator.',
  vaultDown: 'The shared vault cannot be used right now, so the skills key could not be fetched. Nothing was stored. Check your network and try again.',
  notProvisioned: 'The skills key has not been put in the shared vault yet. Ask the person who runs it.',
  badKey: 'The shared vault holds a skills key that is not usable. Ask the person who runs it.',
  noVault: 'The shared vault is not in use on this computer, so there is no skills key to release.',
  keyIdRefused: 'That skills key id may not be released. Update the desktop app.',
  badRequest: 'The request was not in the form Studio expects.',
} as const;

export type Outcome = 'released' | 'refused-desktop' | 'refused-rate' | 'refused-role' | 'refused-request' | 'refused-key-id' | 'vault-unavailable' | 'not-provisioned' | 'bad-key' | 'no-vault';
/** One line of the audit: who, when, which key id and what happened. Never the key. */
export interface AuditRecord { at: string; event: 'skills-key'; outcome: Outcome; actor: string | null; role: string | null; keyId: string | null }
export type Audit = (record: AuditRecord) => void;

export function skillsKeyAudit(folder: string = studioFolder()): Audit {
  const file = path.join(folder, AUDIT_FILE);
  return (record) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'a' });
  };
}

const digest = (text: string): Buffer => crypto.createHash('sha256').update(text).digest();

/** True when `given` equals `expected`, compared in constant time over their digests (so the length does not leak either). */
export function sameToken(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || given === '') return false;
  return crypto.timingSafeEqual(digest(expected), digest(given));
}

/** A fixed window per session: at most `max` calls in `windowMs`. In memory, so a restart clears it (the app calls once per start). */
export class RateWindow {
  readonly #hits = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}
  allow(who: string): boolean {
    const now = this.now();
    const recent = (this.#hits.get(who) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) { this.#hits.set(who, recent); return false; }
    recent.push(now);
    this.#hits.set(who, recent);
    if (this.#hits.size > 256) this.#hits.delete(this.#hits.keys().next().value as string);
    return true;
  }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const fromThisComputer = (req: Request): boolean => LOOPBACK.has(req.socket?.remoteAddress ?? '');

/** The key for one id out of the vault's fields, or null when it is absent or not exactly 32 bytes. */
export function pickKey(values: Map<string, string>, wanted: string | null): { keyId: string; key: string } | 'missing' | 'bad' | 'refused' {
  const current = values.get(CURRENT_FIELD) ?? '';
  const keyId = wanted ?? current;
  if (keyId === '') return 'missing';
  // Only the current id, or the one previous id the secret names for a rotation window, may be released.
  if (keyId !== current && keyId !== values.get(PREVIOUS_FIELD)) return 'refused';
  if (!KEY_ID.test(keyId)) return 'bad';
  const encoded = values.get(`key-${keyId}`);
  if (encoded === undefined) return 'missing';
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== KEY_BYTES || bytes.toString('base64') !== encoded) return 'bad';
  return { keyId, key: encoded };
}

export interface SkillsKeyDeps {
  /** The shared vault, or undefined when this computer uses its own store (no key is released then). */
  vault: Vault | undefined;
  /** The environment Studio was started with. The desktop token is read from it and removed. */
  env: NodeJS.ProcessEnv;
  audit?: Audit;
  /** Tests only. */
  rate?: RateWindow;
  now?: () => Date;
}

export function registerSkillsKeyRoutes(api: Router, deps: SkillsKeyDeps): void {
  const raw = deps.env[DESKTOP_TOKEN_ENV]?.trim() ?? '';
  // Removed at once so no program Studio starts later inherits it.
  delete deps.env[DESKTOP_TOKEN_ENV];
  const token = raw.length >= TOKEN_BYTES_MIN ? raw : null;
  const audit = deps.audit ?? skillsKeyAudit(studioFolder(deps.env));
  const rate = deps.rate ?? new RateWindow(5, 60_000);
  const clock = deps.now ?? (() => new Date());

  api.post(SKILLS_KEY_ROUTE, async (req: Request, res: Response) => {
    const user = userOf(res);
    const person: VaultPerson | null = user ? vaultPersonOf(user) : null;
    let keyId: string | null = null;
    const done = (outcome: Outcome, status: number, error?: string, key?: { keyId: string; key: string }) => {
      try {
        audit({ at: clock().toISOString(), event: 'skills-key', outcome, actor: user?.username ?? null, role: person?.role ?? null, keyId: key?.keyId ?? keyId });
      } catch {
        // The record is best effort for a refusal; a release is not made without it (below).
        if (outcome === 'released') return void res.status(503).json({ error: MESSAGES.vaultDown });
      }
      res.set({ 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0', 'Content-Type': 'application/json; charset=utf-8' });
      if (key) return void res.status(200).send(JSON.stringify({ keyId: key.keyId, algorithm: 'AES-256-GCM', encoding: 'base64', key: key.key }));
      res.status(status).send(JSON.stringify({ error: error ?? MESSAGES.badRequest }));
    };

    if (token === null || !fromThisComputer(req) || !sameToken(token, req.headers[DESKTOP_TOKEN_HEADER])) return done('refused-desktop', 403, MESSAGES.notDesktop);
    if (!user || !person || user.roles.length === 0) return done('refused-role', 403, MESSAGES.noRole);
    if (!rate.allow(sessionRefOf(res) ?? user.subject)) return done('refused-rate', 429, MESSAGES.tooMany);
    const body: unknown = req.body ?? {};
    if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).some((k) => k !== 'keyId')) return done('refused-request', 400, MESSAGES.badRequest);
    const asked = (body as { keyId?: unknown }).keyId;
    if (asked !== undefined && (typeof asked !== 'string' || !KEY_ID.test(asked))) return done('refused-request', 400, MESSAGES.badRequest);
    keyId = typeof asked === 'string' ? asked : null;
    if (!deps.vault || deps.vault.mode !== 'central') return done('no-vault', 503, MESSAGES.noVault);

    const read = await deps.vault.read(person, SKILLS_KEY_SECRET).catch(() => null);
    if (read === null) return done('vault-unavailable', 503, MESSAGES.vaultDown);
    if (!read.ok) {
      if (read.state === 'refused') return done('refused-role', 403, MESSAGES.noRole);
      return done('vault-unavailable', 503, MESSAGES.vaultDown);
    }
    const picked = pickKey(read.value.values, keyId);
    if (picked === 'refused') return done('refused-key-id', 403, MESSAGES.keyIdRefused);
    if (picked === 'missing') return done('not-provisioned', 503, MESSAGES.notProvisioned);
    if (picked === 'bad') return done('bad-key', 503, MESSAGES.badKey);
    return done('released', 200, undefined, picked);
  });
}
