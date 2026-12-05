import { isSecretName } from './lean-env.js';
import { readEnvFile } from './openbao/required-env.js';

/**
 * Studio reads credentials from the secret store only. A credential that sits in the repository .env or in the environment Studio was started with (a terminal, the
 * Windows user or computer settings) is ignored: this finds those by NAME so the person can be told. A value is never read out, returned or logged.
 */
export interface IgnoredCredentials { inEnvFile: string[]; inEnvironment: string[] }

/** Names only, sorted. `inEnvFile` are in the repository .env; `inEnvironment` are in the environment but not in that file. A name with an empty value is not a credential. */
export function ignoredCredentials(repoRoot: string, env: NodeJS.ProcessEnv): IgnoredCredentials {
  const inEnvFile = [...readEnvFile(repoRoot)].filter(([name, value]) => value !== '' && isSecretName(name)).map(([name]) => name);
  const inFile = new Set(inEnvFile);
  const inEnvironment = Object.entries(env).filter(([name, value]) => (value ?? '') !== '' && isSecretName(name) && !inFile.has(name)).map(([name]) => name);
  return { inEnvFile: inEnvFile.sort(), inEnvironment: inEnvironment.sort() };
}

/** Plain-words warning lines (names only); [] when nothing is ignored. */
export function ignoredCredentialsWarning(found: IgnoredCredentials): string[] {
  const lines: string[] = [];
  if (found.inEnvFile.length > 0) lines.push(`These credentials are in .env and are ignored; move them with npm run secrets:move: ${found.inEnvFile.join(', ')}.`);
  if (found.inEnvironment.length > 0) lines.push(`These credentials are in your Windows or terminal environment and are ignored; save them in Studio instead: ${found.inEnvironment.join(', ')}.`);
  return lines;
}

/** Takes every secret-named variable out of `env` (Studio's own environment, once, at start) and returns what it found, for the warning. */
export function ignoreCredentials(repoRoot: string, env: NodeJS.ProcessEnv): IgnoredCredentials {
  const found = ignoredCredentials(repoRoot, env);
  for (const name of Object.keys(env)) if (isSecretName(name)) delete env[name];
  return found;
}
