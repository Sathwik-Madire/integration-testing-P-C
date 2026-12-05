import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/**
 * Everything that is specific to one site (the identity provider, the client, the role names, the lengths of a session, the cookie names) is read from
 * configuration/auth.json. Nothing here has a built-in value to fall back on: a missing or placeholder key stops Studio from signing anyone in and says which.
 */
export interface AuthConfig {
  issuer: string;
  clientId: string;
  /** Path of the private certificate authority file the identity provider's certificate is checked against, or null to use this computer's own list. */
  caFile: string | null;
  audience: string;
  /** The names the identity provider gives the two roles Studio knows. */
  adminRole: string;
  developerRole: string;
  roleClaim: string;
  scopes: string;
  clockSkewSeconds: number;
  /**
   * The longest access-token lifetime accepted, in seconds. Roles are read again from the identity provider on every token refresh (never kept from the
   * first sign-in), so a role that was taken away stops working within this time at the latest.
   */
  maxTokenLifetimeSeconds: number;
  /** The longest user name accepted from a token. */
  maxUsernameLength: number;
  /** The path on Studio's own address that the identity provider sends the browser back to. */
  callbackPath: string;
  /** Name prefix of the one short-lived cookie that ties a sign-in to the browser that started it. The session itself is never a cookie. */
  loginCookiePrefix: string;
  sessionIdleSeconds: number;
  sessionAbsoluteSeconds: number;
  refreshBeforeSeconds: number;
  maxSessions: number;
  /** Unfinished sign-ins held at once. At the cap a new start is refused (429); a pending sign-in younger than `minPendingAgeSeconds` is never dropped to make room. */
  maxPendingLogins: number;
  minPendingAgeSeconds: number;
  /** A token bucket on the sign-in start route: `loginBucketCapacity` starts at once, one more every `loginBucketRefillSeconds`. */
  loginBucketCapacity: number;
  loginBucketRefillSeconds: number;
  pendingLoginSeconds: number;
  /** How long a finished sign-in waits for the page to pick up its session. */
  claimSeconds: number;
  /** How long a single-use ticket for a browser request that cannot carry a header (live updates, downloads) is valid, and how many are held. */
  ticketSeconds: number;
  maxTickets: number;
  keysCacheSeconds: number;
  keysRefetchMinSeconds: number;
  reachabilityCacheSeconds: number;
  requestTimeoutSeconds: number;
  /** People administration (keycloak-admin.ts): the page size used when none is asked for, and the largest page that may be asked for. */
  adminPageSize: number;
  adminPageSizeMax: number;
  /** The furthest position (offset) a list may start at. */
  adminMaxOffset: number;
  /** The longest search text and the longest email address accepted. */
  adminSearchMaxLength: number;
  adminEmailMaxLength: number;
  /** How long the link in an invitation email works, in seconds. */
  adminInviteLifespanSeconds: number;
  /** The most administrators read from Keycloak when checking that one is always left (more than this is taken as "enough"). */
  adminRoleMembersMax: number;
  /** How many Keycloak calls for one page of people run at the same time. */
  adminParallelCalls: number;
  /** The most invitation emails (new or resent) Studio asks Keycloak to send in one minute. */
  adminMailsPerMinute: number;
  /** The most invitation or verification emails Studio asks Keycloak to send to one address in an hour. */
  adminMailsPerAddressPerHour: number;
  /** Stage ids whose approval only an administrator may give (a production step). */
  productionStages: string[];
}

/** The marker the shipped file uses for a value that each site must set. A value that starts with it is refused. */
export const PLACEHOLDER_MARKER = 'set for your site';

export type Role = 'admin' | 'developer';

const STRINGS = ['issuer', 'clientId', 'audience', 'adminRole', 'developerRole', 'roleClaim', 'scopes', 'callbackPath', 'loginCookiePrefix'] as const;
const NUMBERS = ['clockSkewSeconds', 'sessionIdleSeconds', 'sessionAbsoluteSeconds', 'refreshBeforeSeconds', 'maxSessions', 'maxPendingLogins', 'minPendingAgeSeconds', 'loginBucketCapacity', 'loginBucketRefillSeconds', 'maxTokenLifetimeSeconds', 'maxUsernameLength', 'pendingLoginSeconds', 'claimSeconds', 'ticketSeconds', 'maxTickets', 'keysCacheSeconds', 'keysRefetchMinSeconds', 'reachabilityCacheSeconds', 'requestTimeoutSeconds', 'adminPageSize', 'adminPageSizeMax', 'adminMaxOffset', 'adminSearchMaxLength', 'adminEmailMaxLength', 'adminInviteLifespanSeconds', 'adminRoleMembersMax', 'adminParallelCalls', 'adminMailsPerMinute', 'adminMailsPerAddressPerHour'] as const;
const KNOWN = new Set<string>([...STRINGS, ...NUMBERS, 'caFile', 'productionStages']);

export class AuthConfigError extends Error {}

const fail = (message: string): never => {
  throw new AuthConfigError(message);
};

/** True for an address on this computer, the only place a plain http identity provider is accepted (a test server). */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  return bare === 'localhost' || (net.isIP(bare) === 4 && bare.startsWith('127.')) || bare === '::1';
}

/** True when a URL may carry the sign-in: https, or http to this computer. */
export function isSecureUrl(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

/** Checks a parsed configuration strictly. Returns it, or throws an AuthConfigError whose message is plain words. */
export function checkAuthConfig(raw: unknown, repoRoot: string): AuthConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('The sign-in settings file (configuration/auth.json) must be a JSON object.');
  const given = raw as Record<string, unknown>;
  const unknown = Object.keys(given).filter((key) => !KNOWN.has(key));
  if (unknown.length > 0) fail(`The sign-in settings file has settings Studio does not know: ${unknown.join(', ')}.`);
  for (const key of [...STRINGS, ...NUMBERS, 'caFile', 'productionStages']) {
    if (!(key in given)) fail(`The sign-in settings file is missing "${key}". Add it in configuration/auth.local.json (see configuration/auth.example.json).`);
  }
  for (const key of STRINGS) {
    const value = given[key];
    if (typeof value !== 'string' || value.trim() === '') fail(`The sign-in setting "${key}" must be a non-empty text.`);
    if ((value as string).toLowerCase().includes(PLACEHOLDER_MARKER)) fail(`The sign-in setting "${key}" still holds the placeholder. Set it for your site in configuration/auth.json.`);
  }
  for (const key of NUMBERS) {
    const value = given[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || (key !== 'clockSkewSeconds' && key !== 'keysRefetchMinSeconds' && key !== 'reachabilityCacheSeconds' && value === 0)) {
      fail(`The sign-in setting "${key}" must be a whole number${key === 'clockSkewSeconds' || key === 'keysRefetchMinSeconds' || key === 'reachabilityCacheSeconds' ? ' (0 or more)' : ' above 0'}.`);
    }
  }
  const text = (key: (typeof STRINGS)[number]): string => (given[key] as string).trim();
  const number = (key: (typeof NUMBERS)[number]): number => given[key] as number;

  let issuer: URL;
  try {
    issuer = new URL(text('issuer'));
  } catch {
    return fail('The sign-in setting "issuer" is not a web address.');
  }
  if (!isSecureUrl(issuer)) fail('The sign-in setting "issuer" must be an https address.');
  if (issuer.search !== '' || issuer.hash !== '' || issuer.username !== '' || issuer.password !== '') fail('The sign-in setting "issuer" must be a plain address without a query, a fragment or a password.');
  if (!text('callbackPath').startsWith('/') || text('callbackPath').startsWith('//') || /[?#\s]/.test(text('callbackPath'))) fail('The sign-in setting "callbackPath" must be a path that starts with one "/".');
  // An identity token is issued to the client; if the audience were the client id, an identity token would pass as an access token.
  if (text('audience') === text('clientId')) fail('The sign-in settings "audience" and "clientId" must differ.');
  if (text('adminRole') === text('developerRole')) fail('The sign-in settings "adminRole" and "developerRole" must be two different role names.');
  if (!/^[\w.-]+$/.test(text('loginCookiePrefix'))) fail('The sign-in setting "loginCookiePrefix" must be a name made of letters, digits, dots, dashes or underscores.');
  const scopes = text('scopes').split(/\s+/);
  if (!scopes.includes('openid')) fail('The sign-in setting "scopes" must include "openid".');
  if (number('adminPageSize') > number('adminPageSizeMax')) fail('The sign-in setting "adminPageSize" cannot be larger than "adminPageSizeMax".');
  if (number('adminRoleMembersMax') < 2) fail('The sign-in setting "adminRoleMembersMax" must be 2 or more.');
  if (number('sessionIdleSeconds') > number('sessionAbsoluteSeconds')) fail('The sign-in setting "sessionIdleSeconds" cannot be longer than "sessionAbsoluteSeconds".');

  const ca = given.caFile;
  if (ca !== null && (typeof ca !== 'string' || ca.trim() === '' || ca.toLowerCase().includes(PLACEHOLDER_MARKER))) {
    fail('The sign-in setting "caFile" must be the path of the certificate authority file, or null to use this computer\'s own list.');
  }
  let caFile: string | null = null;
  if (typeof ca === 'string') {
    caFile = path.resolve(repoRoot, ca.trim());
    if (!fs.existsSync(caFile) || !fs.statSync(caFile).isFile()) fail(`The certificate authority file named in the sign-in settings was not found (${ca.trim()}). Put the file there, or change "caFile".`);
  }
  const stages = given.productionStages;
  if (!Array.isArray(stages) || stages.some((s) => typeof s !== 'string' || s.trim() === '')) fail('The sign-in setting "productionStages" must be a list of stage ids (it may be empty).');

  return {
    issuer: text('issuer').replace(/\/+$/, ''),
    clientId: text('clientId'),
    caFile,
    audience: text('audience'),
    adminRole: text('adminRole'),
    developerRole: text('developerRole'),
    roleClaim: text('roleClaim'),
    scopes: scopes.join(' '),
    clockSkewSeconds: number('clockSkewSeconds'),
    callbackPath: text('callbackPath'),
    loginCookiePrefix: text('loginCookiePrefix'),
    sessionIdleSeconds: number('sessionIdleSeconds'),
    sessionAbsoluteSeconds: number('sessionAbsoluteSeconds'),
    refreshBeforeSeconds: number('refreshBeforeSeconds'),
    maxSessions: number('maxSessions'),
    maxPendingLogins: number('maxPendingLogins'),
    minPendingAgeSeconds: number('minPendingAgeSeconds'),
    loginBucketCapacity: number('loginBucketCapacity'),
    loginBucketRefillSeconds: number('loginBucketRefillSeconds'),
    maxTokenLifetimeSeconds: number('maxTokenLifetimeSeconds'),
    maxUsernameLength: number('maxUsernameLength'),
    pendingLoginSeconds: number('pendingLoginSeconds'),
    claimSeconds: number('claimSeconds'),
    ticketSeconds: number('ticketSeconds'),
    maxTickets: number('maxTickets'),
    keysCacheSeconds: number('keysCacheSeconds'),
    keysRefetchMinSeconds: number('keysRefetchMinSeconds'),
    reachabilityCacheSeconds: number('reachabilityCacheSeconds'),
    requestTimeoutSeconds: number('requestTimeoutSeconds'),
    adminPageSize: number('adminPageSize'),
    adminPageSizeMax: number('adminPageSizeMax'),
    adminMaxOffset: number('adminMaxOffset'),
    adminSearchMaxLength: number('adminSearchMaxLength'),
    adminEmailMaxLength: number('adminEmailMaxLength'),
    adminInviteLifespanSeconds: number('adminInviteLifespanSeconds'),
    adminRoleMembersMax: number('adminRoleMembersMax'),
    adminParallelCalls: number('adminParallelCalls'),
    adminMailsPerMinute: number('adminMailsPerMinute'),
    adminMailsPerAddressPerHour: number('adminMailsPerAddressPerHour'),
    productionStages: (stages as string[]).map((s) => s.trim()),
  };
}

/** The file each site creates for its own values; git ignores it. It overrides the tracked template key by key. */
export const LOCAL_FILE = 'auth.local.json';
export const TEMPLATE_FILE = 'auth.json';
export const EXAMPLE_FILE = 'auth.example.json';

function readObject(file: string, label: string, required: boolean): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (error) {
    // Only "no such file" means absent. A file that is there but cannot be read (no permission, a folder, a broken disk) stops the sign-in: it must never be skipped.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!required) return null;
      return fail(`The sign-in settings file (configuration/${label}) was not found.`);
    }
    return fail(`The sign-in settings file (configuration/${label}) exists but could not be read.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(`The sign-in settings file (configuration/${label}) is not valid JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fail(`The sign-in settings file (configuration/${label}) must be a JSON object.`);
  const unknown = Object.keys(parsed).filter((key) => !KNOWN.has(key));
  if (unknown.length > 0) fail(`The sign-in settings file (configuration/${label}) has settings Studio does not know: ${unknown.join(', ')}.`);
  return parsed as Record<string, unknown>;
}

/**
 * The sign-in settings of this site: the tracked template (configuration/auth.json, placeholders only) with configuration/auth.local.json laid over it key by key.
 * The checks, including the refusal of placeholders, run on the merged result. Throws an AuthConfigError in plain words.
 */
export function loadAuthConfig(repoRoot: string, file = path.join(repoRoot, 'configuration', TEMPLATE_FILE)): AuthConfig {
  const base = readObject(file, path.basename(file), true) as Record<string, unknown>;
  const localFile = path.join(path.dirname(file), path.basename(file).replace(/\.json$/, `.local.json`));
  const local = readObject(localFile, path.basename(localFile), false);
  return checkAuthConfig({ ...base, ...(local ?? {}) }, repoRoot);
}

/**
 * What an installer needs when the settings are not valid: the pieces of the merged files that can still be read, without the checks. A placeholder or a
 * value of the wrong kind is simply not offered.
 */
export function peekSetup(repoRoot: string, file = path.join(repoRoot, 'configuration', TEMPLATE_FILE)): { callbackPath: string | null; clientId: string | null; issuerHost: string | null } {
  const read = (target: string): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(target, 'utf-8'));
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const merged = { ...read(file), ...read(path.join(path.dirname(file), path.basename(file).replace(/\.json$/, '.local.json'))) };
  const real = (key: string): string | null => {
    const value = merged[key];
    return typeof value === 'string' && value.trim() !== '' && !value.toLowerCase().includes(PLACEHOLDER_MARKER) ? value.trim() : null;
  };
  const callback = real('callbackPath');
  let host: string | null = null;
  try {
    const issuer = real('issuer');
    host = issuer === null ? null : new URL(issuer).hostname;
  } catch {
    host = null;
  }
  return { callbackPath: callback !== null && callback.startsWith('/') && !callback.startsWith('//') && !/[?#\s]/.test(callback) ? callback : null, clientId: real('clientId'), issuerHost: host };
}
