/**
 * The signed-in session's secret, kept where only this page can read it: this address's own storage (a program on another port of the same host has a
 * different storage, and the browser never sends it anywhere by itself). It is never a cookie, so a program that sees the cookies the browser sends
 * cannot use it. It is sent in a header by studioFetch, and by nothing else.
 */
const KEPT = 'orkest.session';

let inMemory: string | null = null;

export function keptSession(): string | null {
  try {
    return localStorage.getItem(KEPT) ?? inMemory;
  } catch {
    return inMemory;
  }
}

export function keepSession(value: string): void {
  inMemory = value;
  try {
    localStorage.setItem(KEPT, value);
  } catch {
    // Storage is closed to this page: the session lasts until the page is reloaded.
  }
}

export function forgetSession(): void {
  inMemory = null;
  try {
    localStorage.removeItem(KEPT);
  } catch {
    // Nothing kept.
  }
}
