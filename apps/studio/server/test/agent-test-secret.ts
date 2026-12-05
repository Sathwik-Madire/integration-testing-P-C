import { AGENT_HEADER, AGENT_SECRET_ENV } from '../../shared/types.js';
import { AgentTokens } from '../src/agent-secret.js';

/** The run tokens a test server gives its agent routes, and the header a test sends to act as the coding agent of a run for the project `shop` that an administrator started. */
export const TEST_AGENT_TOKENS = new AgentTokens();
const run = TEST_AGENT_TOKENS.issue({ slug: 'shop', actor: 'test-admin', admin: true });
export const TEST_AGENT_HEADERS: Record<string, string> = { [AGENT_HEADER]: AgentTokens.env(run)[AGENT_SECRET_ENV] };
const perProject = new Map<string, Record<string, string>>([['shop', TEST_AGENT_HEADERS]]);
/** The headers to add for an address: the agent's own routes carry the token of a run for `slug` (the project `shop` unless a test says another), no other address does. */
export const agentHeadersFor = (url: string, slug = 'shop'): Record<string, string> => {
  if (!url.includes('/api/agent/')) return {};
  if (!perProject.has(slug)) perProject.set(slug, { [AGENT_HEADER]: AgentTokens.env(TEST_AGENT_TOKENS.issue({ slug, actor: 'test-admin', admin: true }))[AGENT_SECRET_ENV] });
  return perProject.get(slug) as Record<string, string>;
};
