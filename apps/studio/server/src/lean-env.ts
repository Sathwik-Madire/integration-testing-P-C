/**
 * The environment a coding agent starts with. Studio's own environment holds every credential on the computer (database and mail passwords, tokens set in
 * Windows, the secret store's), and an agent that follows an injected instruction can print or send whatever it holds. So the agent gets the environment
 * without anything that looks like a credential, except the names this project declared.
 */
import { HUB_CREDENTIAL_NAMES } from '../../shared/hub-credentials.js';

const CREDENTIAL_NAME =/(^|_)(KEY|KEYS|TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDENTIALS|AUTH|BAO|VAULT|PRIVKEY|APIKEY)(_|$)/i;
export const URL_WITH_LOGIN = /:\/\/[^/\s:@]+:[^/\s@]+@/;
/**
 * Nothing from Studio's own environment (a terminal, the repository .env, Windows user variables) is kept for the agent: a provider key reaches the agent only
 * when it was saved in the secret store and the run needs it. The agent CLI signs in with its own login in its own home folder, which is not touched here.
 */
export const AGENT_SIGN_IN: ReadonlySet<string> = new Set<string>();
/** Names that match the pattern but are not credentials. */
const HARMLESS = new Set(['PWD', 'OLDPWD', 'SSH_AUTH_SOCK']);

export function isCredentialName(name: string): boolean {
  return !HARMLESS.has(name.toUpperCase()) && CREDENTIAL_NAME.test(name);
}

/** `env` without credentials. `keep` names (the project's declared ones, the run's own additions) are not touched here: the caller adds them back by name. */
export function leanEnv(env: NodeJS.ProcessEnv, keep: Iterable<string> = []): NodeJS.ProcessEnv {
  const kept = new Set([...AGENT_SIGN_IN, ...keep].map((n) => n.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!kept.has(name.toUpperCase()) && (isCredentialName(name) || isSecretName(name) || URL_WITH_LOGIN.test(value))) continue;
    out[name] = value;
  }
  return out;
}

/** Names the secret store client itself needs (BAO_ADDR, ORKEST_BAO_MOUNT...); the token is taken out of the environment by openSecretStore. */
const STORE_CLIENT_NAME = /(^|_)BAO(_|$)/i;

/** THE definition of a secret name, shared by every lookup: credential-looking (above), apart from the secret store client's own settings. */
export const isSecretName = (name: string): boolean => (isCredentialName(name) && !STORE_CLIENT_NAME.test(name)) || HUB_CREDENTIAL_NAMES.includes(name);

/** `env` without any secret-named variable. */
export function withoutSecretNames(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!isSecretName(name)) out[name] = value;
  return out;
}
