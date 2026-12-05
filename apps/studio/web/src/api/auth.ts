import { LOGIN_PATH, LOGIN_REQUIRED_CODE, SIGN_IN_NOT_SET_UP_CODE, type AuthMe, type AuthSetupInfo } from '../../../shared/types';
import { forgetSession } from './sessionKept';
import { resetSignInTrip, studioFetch } from './person';

/** What Studio says about who is using this page. Every screen of the sign-in gate is one of these. */
export type SessionState =
  | { kind: 'user'; me: AuthMe }
  | { kind: 'signed-out' }
  | { kind: 'not-set-up'; message: string }
  | { kind: 'unreachable'; message: string };

const NO_ANSWER = 'Studio is not responding. Check that it is still running, then try again.';

/** Asks Studio who is signed in. Never throws: a failure is a state the gate can show. */
export async function fetchSession(): Promise<SessionState> {
  let response: Response;
  try {
    response = await studioFetch('/api/auth/me');
  } catch {
    return { kind: 'unreachable', message: NO_ANSWER };
  }
  const body = (await response.json().catch(() => ({}))) as Partial<AuthMe> & { error?: unknown; code?: unknown };
  if (response.ok && typeof body.username === 'string' && Array.isArray(body.roles)) return { kind: 'user', me: body as AuthMe };
  if (response.status === 401 || body.code === LOGIN_REQUIRED_CODE) return { kind: 'signed-out' };
  const message = typeof body.error === 'string' && body.error !== '' ? body.error : NO_ANSWER;
  if (response.status === 503) {
    // Studio answers 503 both for "sign-in is not set up here" and for "the sign-in service cannot be reached"; only the first one is fixed by an administrator.
    // The two are told apart by the stable code of the answer, never by its wording.
    if (body.code === SIGN_IN_NOT_SET_UP_CODE) return { kind: 'not-set-up', message };
    return { kind: 'unreachable', message };
  }
  return { kind: 'unreachable', message };
}

/** What an administrator registers at the sign-in service. Nothing secret. Null when Studio does not answer. */
export async function fetchSetupInfo(): Promise<AuthSetupInfo | null> {
  try {
    const response = await studioFetch('/api/auth/setup-info');
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<AuthSetupInfo>;
    return { redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : null, clientId: typeof body.clientId === 'string' ? body.clientId : null, issuerHost: typeof body.issuerHost === 'string' ? body.issuerHost : null };
  } catch {
    return null;
  }
}

/** The wait before the next automatic try: 2 s, 4 s, 8 s, 16 s, then every 30 s. */
export const retryDelay = (attempt: number): number => Math.min(30_000, 2_000 * 2 ** Math.max(0, attempt));

const PLACE = 'orkest.return';
const PLACE_SHAPE = /^#\/[\w\-./%]*$/;

/** Keeps the page the person was on, in this tab only, so that signing in brings them back to it. */
export function rememberPlace(): void {
  try {
    const hash = window.location.hash;
    if (PLACE_SHAPE.test(hash) && hash !== '#/') sessionStorage.setItem(PLACE, hash);
  } catch {
    // Nothing is kept; the person lands on the project list.
  }
}

/** The page the person was on before signing in (once), when the address is still at the start. */
export function restorePlace(): void {
  try {
    const place = sessionStorage.getItem(PLACE);
    sessionStorage.removeItem(PLACE);
    if (place && PLACE_SHAPE.test(place) && (window.location.hash === '' || window.location.hash === '#/')) window.location.hash = place;
  } catch {
    // Nothing was kept.
  }
}

/** How the page leaves for another address (a stand-in in tests, where the browser must stay). */
export const navigation = { go: (address: string): void => window.location.assign(address) };

/** Goes to the sign-in address. The browser leaves this page. */
export function startSignIn(): void {
  rememberPlace();
  resetSignInTrip();
  navigation.go(LOGIN_PATH);
}

/** Ends the session at Studio (the request still carries it) and then always forgets the secret this page kept, even when Studio does not answer. */
export async function signOut(): Promise<void> {
  try {
    await studioFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Studio is not answering; the page has forgotten the session anyway.
  } finally {
    forgetSession();
    resetSignInTrip();
  }
}
