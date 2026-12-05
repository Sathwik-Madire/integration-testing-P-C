import { CLAIM_FRAGMENT_KEY, LOGIN_PATH, LOGIN_REQUIRED_CODE, PERSON_HEADER, SESSION_HEADER } from '../../../shared/types';
import { forgetSession, keepSession, keptSession } from './sessionKept';

/**
 * The page's half of the proof that it is the person's own (server/src/person.ts). The link Studio shows carries a code that works once; the page
 * trades it for a cookie it cannot read and a value it sends back in a header. The value is kept for this address only, so a reload and a second tab
 * work. After Studio restarts both are refused, and the page says to open the newest link.
 */
const KEPT = 'orkest.person';
/** Sent on `window` once a finished sign-in has been traded for a session. */
export const SESSION_KEPT_EVENT = 'orkest-session-kept';
const LINK = /^#open=([\w-]+)$/;
const CLAIM = new RegExp(`^#${CLAIM_FRAGMENT_KEY}=([\\w-]+)$`);

let inMemory: string | null = null;
let missing = false;
const watchers = new Set<() => void>();

function setMissing(value: boolean): void {
  if (missing === value) return;
  missing = value;
  watchers.forEach((watcher) => watcher());
}

/** True once Studio has said it does not recognise this page. */
export const personMissing = (): boolean => missing;

export function watchPerson(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

function kept(): string | null {
  try {
    return localStorage.getItem(KEPT) ?? inMemory;
  } catch {
    return inMemory;
  }
}

function keep(value: string): void {
  inMemory = value;
  try {
    localStorage.setItem(KEPT, value);
  } catch {
    // Storage is closed to this page: the proof lasts until the page is reloaded.
  }
}

/** `fetch` with the proof. Every call that changes something goes through it. */
export async function studioFetch(url: string, init?: RequestInit): Promise<Response> {
  const value = kept();
  const session = keptSession();
  const added: Record<string, string> = { ...(value ? { [PERSON_HEADER]: value } : {}), ...(session ? { [SESSION_HEADER]: session } : {}) };
  const response = await fetch(url, Object.keys(added).length > 0 ? { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...added } } : init);
  if (response.headers?.get(PERSON_HEADER) === 'missing') setMissing(true);
  // The question "who am I" is how the sign-in gate finds out it is signed out; it answers for itself and never sends the browser anywhere.
  if (url !== '/api/auth/me') await sendToSignIn(response);
  return response;
}

let signingIn = false;

/** When Studio says "sign in first", the browser goes to the sign-in address, once: a second answer while it is on its way does not start another trip. */
async function sendToSignIn(response: Response): Promise<void> {
  if (signingIn || response.status !== 401) return;
  try {
    const body = (await response.clone().json()) as { code?: unknown };
    if (body.code !== LOGIN_REQUIRED_CODE) return;
  } catch {
    return;
  }
  // Whatever session this page held is not valid any more.
  forgetSession();
  // When the sign-in gate is showing, it tells the person and offers "Sign in again". Without it, the browser goes to the sign-in address, once.
  if (onSessionEnded) {
    onSessionEnded();
    return;
  }
  signingIn = true;
  window.location.assign(LOGIN_PATH);
}

let onSessionEnded: (() => void) | null = null;

/** The sign-in gate registers here to be told when Studio says the session is over. Returns the way to stop. */
export function watchSessionEnd(handler: () => void): () => void {
  onSessionEnded = handler;
  return () => {
    if (onSessionEnded === handler) onSessionEnded = null;
  };
}

/** After a finished sign-in or a sign-out, a later "sign in first" answer may send the browser again. */
export function resetSignInTrip(): void {
  signingIn = false;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Asks Studio whether it recognises this page. No answer changes nothing: the next change says so itself. */
export async function checkPerson(): Promise<void> {
  try {
    const body = (await (await studioFetch('/api/person')).json()) as { proven?: unknown };
    if (typeof body.proven === 'boolean') setMissing(!body.proven);
  } catch {
    // Studio is not answering.
  }
}

/** Uses the code of an opened link, if the address holds one. The code leaves the address bar before anything else happens. */
export async function openFromLink(): Promise<void> {
  const code = LINK.exec(window.location.hash)?.[1];
  if (!code) return;
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#/`);
  try {
    const response = await fetch('/api/person/open', post({ code }));
    const body = (await response.json()) as { header?: unknown };
    if (response.ok && typeof body.header === 'string') keep(body.header);
  } catch {
    // The check that follows says whether the page is recognised.
  }
  await checkPerson();
}

/** Trades the one-time code of a finished sign-in (in the address fragment) for the session secret. The code leaves the address bar first. */
export async function claimSession(): Promise<void> {
  const code = CLAIM.exec(window.location.hash)?.[1];
  if (!code) return;
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#/`);
  try {
    const response = await studioFetch('/api/auth/session', post({ code }));
    const body = (await response.json()) as { session?: unknown };
    if (response.ok && typeof body.session === 'string') {
      keepSession(body.session);
      signingIn = false;
      // A sign-in gate that is already showing the "sign in" screen reads who is signed in again.
      window.dispatchEvent(new Event(SESSION_KEPT_EVENT));
    }
  } catch {
    // The next request says "sign in" again, once.
  }
}

/** Asks Studio to show its link again, in its own window. False when it has no window to show it in; rejects when Studio does not answer. */
export async function requestLink(): Promise<boolean> {
  const response = await fetch('/api/person/link', post({}));
  if (!response.ok) throw new Error('refused');
  return ((await response.json()) as { shown?: unknown }).shown === true;
}

/** Called once before the page is drawn, so that its first requests already carry the proof. */
export async function startPersonProof(): Promise<void> {
  // A link pasted into an open Studio tab changes only the part after #, which does not reload the page.
  window.addEventListener('hashchange', () => void (CLAIM.test(window.location.hash) ? claimSession() : openFromLink()));
  // Studio may have restarted while the page was left open, or another tab may have opened the newest link.
  window.addEventListener('focus', () => void checkPerson());
  window.addEventListener('storage', () => void checkPerson());
  if (LINK.test(window.location.hash)) await openFromLink();
  else if (CLAIM.test(window.location.hash)) await claimSession();
  else void checkPerson();
}
