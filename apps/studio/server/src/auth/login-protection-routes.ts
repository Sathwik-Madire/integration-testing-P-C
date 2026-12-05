import type { Request, Response, Router } from 'express';
import { LOGIN_REQUIRED_CODE } from '../../../shared/types.js';
import { PeopleError, type Actor, type Audit } from './keycloak-admin.js';
import { LoginProtection, loadLoginProtectionConfig, LoginProtectionConfigError, type LoginProtectionConfig } from './login-protection.js';
import { fileAudit } from './people-routes.js';
import { LOGIN_MESSAGE, userOf } from './rules.js';
import type { AuthService } from './service.js';

const NOT_AVAILABLE = 'Sign-in protection is not available because sign-in is not set up.';
const WRONG_REQUEST = 'The request was not in the form Studio expects.';

export interface LoginProtectionRouteOptions {
  /** The settings file to read (default: configuration/login-protection.json). Tests point it elsewhere. */
  configFile?: string;
  audit?: Audit;
}

/**
 * Administrator-only routes (both are `admin` in auth/rules.ts): say whether Keycloak limits wrong passwords, and turn the limit on. They call Keycloak with the
 * signed-in administrator's own access token, read from their session for each request and never stored, logged or sent to the page. The settings file is read
 * for each request, so a change to it applies without a restart and a broken file gives a plain 503 and touches nothing.
 */
export function registerLoginProtectionRoutes(api: Router, auth: AuthService, options: LoginProtectionRouteOptions = {}): void {
  const access = auth.adminAccess;
  const audit = options.audit ?? fileAudit();
  let held: { text: string; instance: LoginProtection } | null = null;

  /** One instance per distinct settings, so the queue that keeps two writes apart survives between requests. */
  const instance = (): LoginProtection => {
    let cfg: LoginProtectionConfig;
    try {
      cfg = loadLoginProtectionConfig(options.configFile);
    } catch (error) {
      if (error instanceof LoginProtectionConfigError) throw new PeopleError(503, error.message);
      throw error;
    }
    const text = JSON.stringify(cfg);
    if (held === null || held.text !== text) held = { text, instance: new LoginProtection({ cfg: access!.config, transport: access!.transport, protection: cfg, audit }) };
    return held.instance;
  };

  const run = (work: (lp: LoginProtection, token: string, actor: Actor, req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      if (!access) throw new PeopleError(503, NOT_AVAILABLE);
      const user = userOf(res);
      if (!user) return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
      const lp = instance();
      const token = await auth.accessTokenFor(req);
      if (token === null) return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
      res.status(200).json(await work(lp, token, { subject: user.subject, username: user.username }, req));
    } catch (error) {
      if (error instanceof PeopleError) return void res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.detail ? { detail: error.detail } : {}) });
      res.status(500).json({ error: 'Something went wrong while checking sign-in protection. Check the Studio window.' });
    }
  };

  /** The apply request carries nothing: the numbers come from the settings file, never from the page. A body of any other kind (a form, plain text) is refused outright. */
  const emptyBody = (req: Request): void => {
    const hasBody = (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') || req.headers['transfer-encoding'] !== undefined;
    if (hasBody && !req.is('application/json')) throw new PeopleError(400, WRONG_REQUEST);
    const body: unknown = req.body ?? {};
    if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).length > 0) throw new PeopleError(400, WRONG_REQUEST);
  };

  api.get('/security/login-protection', run((lp, token) => lp.status(token)));
  api.post('/security/login-protection/apply', run((lp, token, actor, req) => { emptyBody(req); return lp.apply(token, actor); }));
}
