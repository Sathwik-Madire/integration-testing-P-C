import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { AGENT_HEADER, AGENT_SECRET_REQUIRED_CODE, LOGIN_REQUIRED_CODE, SIGN_IN_NOT_SET_UP_CODE, SIGN_IN_UNREACHABLE_CODE } from '../../../shared/types.js';
import type { AgentGrant, AgentTokens } from '../agent-secret.js';
import { asActor } from './actor.js';
import type { AuthService, SessionUser } from './service.js';
import { UNREACHABLE_MESSAGE } from './http.js';

/**
 * Who may call each route of the API.
 *  - public:  no sign-in needed (the sign-in routes themselves, health, and the person-proof routes).
 *  - any:     a signed-in person with a role (admin or developer).
 *  - admin:   a signed-in administrator.
 *  - agent:   the coding agent's own routes. They are not for a signed-in person and carry no user rights, so no session is asked of them. They need the
 *             agent secret instead (agent-secret.ts): Studio gives it only to the agent processes it starts.
 * Anything not listed is refused: a route added without a rule is unreachable until someone decides who may call it.
 */
export type RouteRule = 'public' | 'any' | 'admin' | 'agent';
export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

const PUBLIC = [
  'GET /health', 'GET /person', 'POST /person/open', 'POST /person/link',
  'GET /auth/login', 'GET /auth/me', 'POST /auth/logout', 'GET /auth/setup-info', 'POST /auth/session',
];

const AGENT = [
  'POST /agent/camunda/restart', 'POST /agent/camunda/stop', 'POST /agent/camunda/start', 'POST /agent/runtime/:family/:action',
  'GET /agent/hub/catalog', 'POST /agent/hub/add', 'POST /agent/stage/:action', 'POST /agent/run/:kind/:label',
];

/** Global Settings, secrets, installs, deletions, the Pega plan approval: administrators only. */
const ADMIN = [
  'POST /models', 'PUT /settings', 'PUT /settings/model-providers', 'POST /settings/provider-keys/save', 'DELETE /settings/provider-keys/:name',
  'POST /settings/test', 'POST /settings/detect', 'POST /settings/sandbox/prepare', 'POST /connectors/catalog/sync',
  'PUT /settings/custom-model', 'DELETE /settings/custom-model', 'PUT /settings/custom-model/key', 'DELETE /settings/custom-model/key', 'POST /settings/custom-model/check',
  'PUT /projects/:slug/secrets/:name', 'DELETE /projects/:slug/secrets/:name', 'POST /projects/:slug/secrets/use-file',
  'PUT /projects/:slug/required-env/:name', 'DELETE /projects/:slug/required-env/:name', 'POST /projects/:slug/required-env/:name/use-shared', 'DELETE /projects/:slug/required-env/:name/use-shared',
  'POST /connectors/templates', 'PUT /connectors/templates/:id', 'POST /connectors/templates/:id/restore', 'DELETE /connectors/templates/:id', 'POST /connectors/templates/pull',
  'POST /connectors/templates/:id/publish', 'POST /connectors/marketplace/refresh', 'POST /connectors/marketplace/add',
  'POST /organization/:group', 'DELETE /organization/:group/:name', 'PUT /organization/:group/:name/projects',
  'DELETE /projects/:slug', 'POST /projects/:slug/permissions/:id/decision',
  'POST /projects/:slug/pega-to-camunda/plan/approve',
  // People administration through Keycloak, as the signed-in administrator (auth/people-routes.ts).
  'GET /people', 'POST /people/invite', 'PATCH /people/:id/role', 'POST /people/:id/disable', 'POST /people/:id/enable', 'POST /people/:id/resend-invite', 'POST /people/:id/send-verification',
  // The limit on wrong passwords, which lives in Keycloak's brute-force detection (auth/login-protection-routes.ts).
  'GET /security/login-protection', 'POST /security/login-protection/apply',
];

/** Reading, and the work of one project: creating it, talking to the agent, files, running it, stage approvals, the project's own choices. */
const ANY = [
  'POST /auth/ticket', 'POST /desktop/skills-key',
  'GET /doctor', 'GET /vault/status', 'GET /limits', 'GET /config', 'GET /settings', 'GET /settings/model-providers', 'GET /settings/provider-keys', 'GET /settings/custom-model',
  'GET /settings/camunda', 'GET /settings/sandbox', 'GET /settings/models', 'GET /settings/working', 'GET /settings/skills', 'GET /settings/installed',
  'GET /projects/:slug/secrets', 'GET /projects/:slug/required-env',
  'GET /projects/:slug/connector-choices', 'PUT /projects/:slug/connector-choices/:nodeId', 'DELETE /projects/:slug/connector-choices/:nodeId', 'POST /projects/:slug/connector-choices/leave-rest-to-agent',
  'POST /pega-to-camunda/projects', 'POST /projects/:slug/pega-to-camunda/runs', 'GET /projects/:slug/pega-to-camunda/status', 'POST /projects/:slug/pega-to-camunda/cancel',
  'GET /projects/:slug/pega-to-camunda/plan', 'POST /projects/:slug/pega-to-camunda/plan/generate', 'POST /projects/:slug/pega-to-camunda/build',
  'GET /projects/:slug/pega-to-camunda/edge', 'GET /projects/:slug/pega-to-camunda/checks', 'GET /projects/:slug/pega-to-camunda/report', 'GET /projects/:slug/pega-to-camunda/graph',
  'GET /projects/:slug/pega-to-camunda/item', 'GET /projects/:slug/pega-to-camunda/mindmap', 'GET /projects/:slug/pega-to-camunda/conversion-report',
  'GET /connectors/templates', 'GET /connectors/templates/:id/export.zip', 'POST /connectors/templates/export.zip', 'GET /connectors/templates/:id',
  'GET /connectors/implementation-badges', 'GET /connectors/marketplace', 'GET /connectors/templates/:id/publish-plan',
  'GET /projects/:slug/runtime', 'POST /projects/:slug/runtime/:action',
  'GET /projects', 'POST /suggest-title', 'POST /projects', 'POST /projects/:slug/files',
  'GET /organization', 'GET /migration/check-source', 'GET /migration/check-name', 'POST /migration/check-files', 'POST /migration/start',
  'GET /projects/:slug', 'GET /projects/:slug/members', 'PUT /projects/:slug/members', 'PUT /projects/:slug/model-providers', 'GET /projects/:slug/live', 'GET /projects/:slug/pega-migration-report', 'GET /projects/:slug/security',
  'GET /projects/:slug/checks', 'GET /projects/:slug/tests', 'GET /projects/:slug/migration-report', 'GET /projects/:slug/verification', 'GET /projects/:slug/cost',
  'GET /projects/:slug/data-model', 'GET /projects/:slug/build-map', 'PATCH /projects/:slug', 'POST /projects/:slug/messages', 'POST /projects/:slug/approvals', 'POST /projects/:slug/stages/:stage/skip',
  'GET /projects/:slug/permissions', 'POST /projects/:slug/cancel', 'POST /projects/:slug/session/clear', 'GET /projects/:slug/file', 'GET /projects/:slug/tree',
  'GET /projects/:slug/code.zip', 'GET /projects/:slug/code', 'GET /projects/:slug/migration-graph', 'GET /projects/:slug/requirements-graph',
  'GET /projects/:slug/pega-facts', 'POST /projects/:slug/pega-facts', 'DELETE /projects/:slug/pega-facts/:id', 'GET /projects/:slug/pega-graph', 'GET /projects/:slug/graph', 'GET /projects/:slug/events',
];

export interface RuleEntry { method: Method; pattern: string; rule: RouteRule }

const parse = (lines: string[], rule: RouteRule): RuleEntry[] =>
  lines.map((line) => {
    const [method, pattern] = line.split(' ');
    return { method: method.toLowerCase() as Method, pattern, rule };
  });

// The check route is written on its own line: the literal scan (test/hardcode-scan.ts) allows exactly this spelling of that address.
const CHECK: RuleEntry = { method: 'post', pattern: "/projects/check", rule: 'any' };

export const RULE_TABLE: readonly RuleEntry[] = [...parse(PUBLIC, 'public'), ...parse(AGENT, 'agent'), ...parse(ADMIN, 'admin'), CHECK, ...parse(ANY, 'any')];

const MATCHED = Symbol('rule');
type Marked = Request & { [MATCHED]?: RouteRule };

/** A router that holds the table's routes with handlers that only note the rule. It uses Express's own matching, so case, trailing slashes, encoding and HEAD are decided exactly as they are for the real routes. */
function matcherFor(entries: readonly RuleEntry[]): (req: Request) => Promise<RouteRule | undefined> {
  const router = express.Router();
  for (const { method, pattern, rule } of entries) {
    router[method](pattern, (req: Request, _res: Response, next: NextFunction) => {
      (req as Marked)[MATCHED] = rule;
      next('router');
    });
  }
  return (req) =>
    new Promise((resolve) => {
      // OPTIONS has no rule: Express would answer it itself, which the rule check must not trigger.
      if (req.method === 'OPTIONS') return resolve(undefined);
      const marked = req as Marked;
      delete marked[MATCHED];
      router(req, undefined as unknown as Response, () => resolve(marked[MATCHED]));
    });
}

/** The rule of a request, or undefined when the table has none (the request is then refused). */
export const ruleOf = matcherFor(RULE_TABLE);

/** Every rule the table holds for a request, one entry at a time: a request that two entries match with different rules is a mistake the tests look for. */
export async function allRulesOf(req: Request): Promise<RouteRule[]> {
  const found: RouteRule[] = [];
  for (const entry of RULE_TABLE) {
    const rule = await matcherFor([entry])(req);
    if (rule) found.push(rule);
  }
  return found;
}

export const USER_KEY = 'user';
export const SESSION_REF_KEY = 'sessionRef';
/** The signed-in person of a request, once the gate let it through (public and agent routes have none). */
/** The key of the session behind a request (a hash, not the secret), or undefined. */
export const sessionRefOf = (res: Response): string | undefined => (res.locals[SESSION_REF_KEY] as string | null | undefined) ?? undefined;
export const userOf = (res: Response): SessionUser | undefined => res.locals[USER_KEY] as SessionUser | undefined;

const NO_RULE_MESSAGE = 'This action is not available.';
export const ADMIN_ONLY_MESSAGE = 'Only an administrator can do this. Ask an administrator, or sign in with an administrator account.';
export const LOGIN_MESSAGE = 'Sign in to Orkest-AI to continue.';
export const AGENT_ONLY_MESSAGE = 'This address is only for the coding agent that Studio started.';
export const AGENT_PROJECT_MESSAGE = 'This agent was started for another project, so this request was refused.';
export const AGENT_KEY = 'agentGrant';
/** The run an agent request belongs to (its project and the person it acts for), once the gate accepted its token. */
export const agentGrantOf = (res: Response): AgentGrant | undefined => res.locals[AGENT_KEY] as AgentGrant | undefined;

/**
 * The gate every API request passes, after the this-computer check and the person proof. Deny by default: no rule means 403.
 * An agent route needs the agent secret in its header (never in the address); every other route needs a signed-in person.
 */
export function authGate(auth: Pick<AuthService, 'identify'>, agent: Pick<AgentTokens, 'check'>): RequestHandler {
  return async (req, res, next) => {
    try {
      const rule = await ruleOf(req);
      if (rule === undefined) return void res.status(403).json({ error: NO_RULE_MESSAGE });
      if (rule === 'public') return next();
      if (rule === 'agent') {
        const grant = agent.check(req.headers[AGENT_HEADER]);
        if (grant === null) return void res.status(401).json({ error: AGENT_ONLY_MESSAGE, code: AGENT_SECRET_REQUIRED_CODE });
        // A run's token is for its own project: a request that names another (or names it in a way that cannot be compared) is refused.
        const named = [req.query.project, (req.body as { project?: unknown } | undefined)?.project].filter((v) => v !== undefined);
        if (named.some((v) => v !== grant.slug)) return void res.status(403).json({ error: AGENT_PROJECT_MESSAGE });
        res.locals[AGENT_KEY] = grant;
        return next();
      }
      const who = await auth.identify(req);
      if (who.kind === 'not-set-up') return void res.status(503).json({ error: who.message, code: SIGN_IN_NOT_SET_UP_CODE });
      if (who.kind === 'down') return void res.status(503).json({ error: UNREACHABLE_MESSAGE, code: SIGN_IN_UNREACHABLE_CODE });
      if (who.kind === 'none') return void res.status(401).json({ error: LOGIN_MESSAGE, code: LOGIN_REQUIRED_CODE });
      if (rule === 'admin' && !who.user.roles.includes('admin')) return void res.status(403).json({ error: ADMIN_ONLY_MESSAGE });
      res.locals[USER_KEY] = who.user;
      // Ties a live stream to this session, so it ends with it.
      res.locals[SESSION_REF_KEY] = who.ref;
      // Whatever this request starts (a run, a database change, an approval) knows who asked.
      asActor(who.user.username, next, who.user.roles.includes('admin'));
    } catch (error) {
      next(error);
    }
  };
}
