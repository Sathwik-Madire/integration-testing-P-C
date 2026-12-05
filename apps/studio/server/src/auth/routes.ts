import type { Express, Router } from 'express';
import { LOGIN_REQUIRED_CODE, SIGN_IN_NOT_SET_UP_CODE, SIGN_IN_UNREACHABLE_CODE } from '../../../shared/types.js';
import type { AgentTokens } from '../agent-secret.js';
import { UNREACHABLE_MESSAGE } from './http.js';
import { authGate, LOGIN_MESSAGE, ruleOf } from './rules.js';
import type { AuthService } from './service.js';

const CLAIM_REFUSED = 'This sign-in step is not valid any more (it may have been used already). Sign in again.';
const TICKET_REFUSED = 'A ticket can only be asked for an address that shows information (not for sign-in, the agent or anything that changes something).';

/**
 * The sign-in routes and the gate. Call this right after the person proof (person.ts) and before every other route of `api`:
 * the sign-in routes answer for themselves, every route after the gate needs the rule the table gives it.
 */
export function registerAuth(app: Express, api: Router, auth: AuthService, agent: Pick<AgentTokens, 'check'>): void {
  api.get('/auth/login', (req, res) => void auth.login(req, res));
  api.get('/auth/setup-info', (_req, res) => void res.json(auth.setupInfo()));
  api.get('/auth/me', async (req, res) => {
    const who = await auth.identify(req);
    if (who.kind === 'user') return void res.json(who.user);
    if (who.kind === 'not-set-up') return void res.status(503).json({ error: who.message, code: SIGN_IN_NOT_SET_UP_CODE });
    if (who.kind === 'down') return void res.status(503).json({ error: UNREACHABLE_MESSAGE, code: SIGN_IN_UNREACHABLE_CODE });
    res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
  });
  api.post('/auth/logout', (req, res) => void auth.logout(req, res));
  // The page trades the one-time code from the address fragment for its session secret. The answer is the only place the secret is ever sent.
  api.post('/auth/session', (req, res) => {
    const session = auth.redeemClaim((req.body as { code?: unknown } | undefined)?.code);
    res.setHeader('Cache-Control', 'no-store');
    if (session === null) return void res.status(400).json({ error: CLAIM_REFUSED });
    res.json({ session });
  });
  // A ticket stands in for the header on one GET that the browser makes by itself (live updates, a download): single use, short life, one exact address.
  api.post('/auth/ticket', async (req, res) => {
    // Who asks is settled first, so a request with no session is told to sign in whatever else it sent.
    const who = await auth.identify(req);
    if (who.kind === 'not-set-up') return void res.status(503).json({ error: who.message, code: SIGN_IN_NOT_SET_UP_CODE });
    if (who.kind === 'down') return void res.status(503).json({ error: UNREACHABLE_MESSAGE, code: SIGN_IN_UNREACHABLE_CODE });
    if (who.kind === 'none') return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
    // The whole request target, path and query: the ticket is good for exactly that GET and no other.
    const target = (req.body as { path?: unknown } | undefined)?.path;
    const valid = typeof target === 'string' && target.startsWith('/') && !target.startsWith('//') && !/[#\s]/.test(target) && target.length < 1024 && !target.split('?').slice(1).join('?').split('&').some((p) => p.startsWith('ticket='));
    const rule = valid ? await ruleOf({ method: 'GET', url: target.split('?')[0], headers: {} } as never) : undefined;
    if (!valid || (rule !== 'any' && rule !== 'admin')) return void res.status(400).json({ error: TICKET_REFUSED });
    const made = await auth.issueTicket(req, target);
    res.setHeader('Cache-Control', 'no-store');
    if (made === null) return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
    res.json(made);
  });
  // The identity provider sends the browser here, outside /api, at the address registered for the client.
  if (auth.callbackPath) app.get(auth.callbackPath, (req, res) => void auth.callback(req, res));
  api.use(authGate(auth, agent));
}
