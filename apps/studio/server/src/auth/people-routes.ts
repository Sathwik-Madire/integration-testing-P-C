import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, Router } from 'express';
import { LOGIN_REQUIRED_CODE } from '../../../shared/types.js';
import { studioFolder } from '../studio-folder.js';
import { PeopleAdmin, PeopleError, type Actor, type Audit } from './keycloak-admin.js';
import { LOGIN_MESSAGE, userOf } from './rules.js';
import type { AuthService } from './service.js';

/** The file Studio appends one line to for each people action (who, what, when). No tokens, no full email addresses. */
export const PEOPLE_AUDIT_FILE = 'people-audit.jsonl';

/** An append-only record in Studio's own folder. It is only ever opened for appending. */
export function fileAudit(folder: string = studioFolder()): Audit {
  const file = path.join(folder, PEOPLE_AUDIT_FILE);
  return (record) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'a' });
  };
}

const NOT_AVAILABLE = 'People administration is not available because sign-in is not set up.';
const BODY_KEYS = { invite: ['email', 'role'], role: ['role'], none: [] as string[] };

/** A request body that is a plain object with no key outside `allowed`. */
function bodyOf(req: Request, allowed: string[]): Record<string, unknown> {
  const body: unknown = req.body ?? {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new PeopleError(400, 'The request was not in the form Studio expects.');
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new PeopleError(400, 'The request holds something Studio does not accept.');
  return body as Record<string, unknown>;
}

/**
 * Administrator-only people routes (each is listed as `admin` in auth/rules.ts). They call Keycloak with the signed-in administrator's own access token, which is
 * read from their session for each request and never stored, logged or sent to the page.
 */
export function registerPeopleRoutes(api: Router, auth: AuthService, audit: Audit = fileAudit()): void {
  const access = auth.adminAccess;
  const admin = access ? new PeopleAdmin({ cfg: access.config, transport: access.transport, audit }) : null;

  const run = (work: (admin: PeopleAdmin, token: string, actor: Actor, req: Request) => Promise<unknown>, success = 200) => async (req: Request, res: Response) => {
    // Answers about people and passwords are never kept by a cache (the whole API says so too; this holds if the route moves).
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (admin === null) throw new PeopleError(503, NOT_AVAILABLE);
      const user = userOf(res);
      if (!user) return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
      const token = await auth.accessTokenFor(req);
      if (token === null) return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
      const out = await work(admin, token, { subject: user.subject, username: user.username }, req);
      res.status(success).json(out);
    } catch (error) {
      if (error instanceof PeopleError) return void res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.detail ? { detail: error.detail } : {}) });
      res.status(500).json({ error: 'Something went wrong while managing people. Check the Studio window.' });
    }
  };

  api.get('/people', run((a, token, actor, req) => a.list(token, actor, a.parseListQuery(req.query as Record<string, unknown>))));
  api.post('/people/invite', run((a, token, actor, req) => { const b = bodyOf(req, BODY_KEYS.invite); return a.invite(token, actor, { email: b.email, role: b.role }); }, 201));
  api.post('/people/:id/send-verification', run((a, token, actor, req) => { bodyOf(req, BODY_KEYS.none); return a.sendVerification(token, actor, req.params.id); }));
  api.patch('/people/:id/role', run((a, token, actor, req) => a.changeRole(token, actor, req.params.id, bodyOf(req, BODY_KEYS.role).role)));
  api.post('/people/:id/disable', run((a, token, actor, req) => { bodyOf(req, BODY_KEYS.none); return a.setEnabled(token, actor, req.params.id, false); }));
  api.post('/people/:id/enable', run((a, token, actor, req) => { bodyOf(req, BODY_KEYS.none); return a.setEnabled(token, actor, req.params.id, true); }));
  api.post('/people/:id/resend-invite', run((a, token, actor, req) => { bodyOf(req, BODY_KEYS.none); return a.resendInvite(token, actor, req.params.id); }));
}
