// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_REQUIRED_CODE, SESSION_HEADER, SIGN_IN_NOT_SET_UP_CODE, type AuthMe } from '../../../shared/types';
import { navigation, retryDelay } from '../api/auth';
import { claimSession } from '../api/person';
import { keptSession } from '../api/sessionKept';
import { AuthGate } from './AuthGate';
import { UserMenu } from './UserMenu';

const ME: AuthMe = { username: 'asha', email: 'asha@example.test', name: 'Asha Rao', roles: ['developer'], expiresAt: 9_999_999_999 };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A fake Studio: `me` is what /api/auth/me answers (a function, so a test can change it between calls). */
function studio(me: () => Response, extra: Record<string, () => Response> = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url === '/api/auth/me') return me();
    if (extra[url]) return extra[url]();
    if (url === '/api/auth/logout') return json(200, { ok: true });
    if (url === '/api/auth/setup-info') return json(200, { redirectUri: 'http://127.0.0.1:5999/auth/callback', clientId: 'the-client', issuerHost: 'sso.example.test' });
    return json(200, {});
  }));
  return calls;
}
const signedOut = () => json(401, { error: 'Sign in first.', code: LOGIN_REQUIRED_CODE });
const App = () => (
  <>
    <UserMenu />
    <p>The app is showing</p>
  </>
);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the sign-in gate', () => {
  it('draws nothing of the app until Studio says who is signed in, then draws it', async () => {
    studio(() => json(200, ME));
    render(<AuthGate><App /></AuthGate>);
    expect(screen.queryByText('The app is showing')).toBeNull();
    expect(await screen.findByText('The app is showing')).toBeInTheDocument();
  });

  it('asks a person who is not signed in to sign in, with one button, and does not start a sign-in by itself', async () => {
    studio(signedOut);
    const assign = vi.spyOn(navigation, 'go').mockImplementation(() => undefined);
    render(<AuthGate><App /></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'Sign in to Orkest-AI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByText('The app is showing')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/api/auth/login');
  });

  it('tells an administrator that sign-in is not set up, with the exact address to register, a copy button and the file to create', async () => {
    studio(() => json(503, { error: 'Sign-in is not set up on this computer yet, so Orkest-AI cannot be used. An administrator must create configuration/auth.local.json.', code: SIGN_IN_NOT_SET_UP_CODE }));
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    render(<AuthGate><App /></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'Sign-in is not set up yet' })).toBeInTheDocument();
    expect(screen.getByText('configuration/auth.local.json', { selector: 'code' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Redirect address')).toHaveTextContent('http://127.0.0.1:5999/auth/callback');
    expect(screen.getByText(/Register this address as a valid redirect URI for the Studio client/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Copy address' }));
    expect(write).toHaveBeenCalledWith('http://127.0.0.1:5999/auth/callback');
    // Nothing but the address is shown outside the Technical details fold.
    expect(screen.queryByText(/the-client|sso\.example\.test/)).toBeNull();
    expect(screen.getByText('Technical details')).toBeInTheDocument();
  });

  it('says plainly that the sign-in service cannot be reached, offers Try again, and retries by itself with longer waits', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: () => Response = () => json(503, { error: 'Orkest-AI cannot reach the sign-in service.' });
    const calls = studio(() => answer());
    render(<AuthGate><App /></AuthGate>);
    expect(await screen.findByRole('heading', { name: 'Orkest-AI cannot reach the sign-in service' })).toBeInTheDocument();
    const asked = () => calls.filter((c) => c.url === '/api/auth/me').length;
    expect(asked()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(retryDelay(0) + 50));
    expect(asked()).toBe(2);
    // The second wait is longer than the first: nothing happens at the first wait again.
    await act(() => vi.advanceTimersByTimeAsync(retryDelay(0) + 50));
    expect(asked()).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(retryDelay(1)));
    expect(asked()).toBe(3);
    // It comes back: the app is shown without any click.
    answer = () => json(200, ME);
    await act(() => vi.advanceTimersByTimeAsync(retryDelay(2) + 50));
    expect(await screen.findByText('The app is showing')).toBeInTheDocument();
  });

  it('Try again asks at once', async () => {
    let answer: () => Response = () => json(503, { error: 'Orkest-AI cannot reach the sign-in service.' });
    studio(() => answer());
    render(<AuthGate><App /></AuthGate>);
    await screen.findByRole('button', { name: 'Try again' });
    answer = () => json(200, ME);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('The app is showing')).toBeInTheDocument();
  });

  it('shows "session ended" with Sign in again when Studio refuses a request, and keeps the page the person was on', async () => {
    let answer: () => Response = () => json(200, ME);
    studio(() => answer(), { '/api/projects': signedOut });
    window.location.hash = '#/p/loan-approval';
    const assign = vi.spyOn(navigation, 'go').mockImplementation(() => undefined);
    const { studioFetch } = await import('../api/person');
    render(<AuthGate><App /></AuthGate>);
    await screen.findByText('The app is showing');
    answer = signedOut;
    await act(async () => void (await studioFetch('/api/projects')));
    expect(await screen.findByRole('heading', { name: 'Your session has ended' })).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(sessionStorage.getItem('orkest.return')).toBe('#/p/loan-approval');
    expect(assign).toHaveBeenCalledWith('/api/auth/login');
  });

  it('brings the person back to the page they were on after signing in', async () => {
    sessionStorage.setItem('orkest.return', '#/settings');
    studio(() => json(200, ME));
    render(<AuthGate><App /></AuthGate>);
    await screen.findByText('The app is showing');
    expect(window.location.hash).toBe('#/settings');
    expect(sessionStorage.getItem('orkest.return')).toBeNull();
  });

  it('never goes back to a remembered place that is not one of Studio\'s own pages', async () => {
    sessionStorage.setItem('orkest.return', '//evil.example/x');
    studio(() => json(200, ME));
    render(<AuthGate><App /></AuthGate>);
    await screen.findByText('The app is showing');
    expect(window.location.hash).toBe('');
  });
});

describe('the hand-over after signing in', () => {
  it('trades the one-time code, keeps the secret only in the page\'s storage, clears the address and shows no secret anywhere', async () => {
    const secret = 'super-secret-session-value';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pushed = vi.spyOn(window.history, 'replaceState');
    let me: () => Response = signedOut;
    const calls = studio(() => me(), { '/api/auth/session': () => json(200, { session: secret }) });
    window.location.hash = '#login=one-time-code';
    render(<AuthGate><App /></AuthGate>);
    await screen.findByRole('heading', { name: 'Sign in to Orkest-AI' });
    me = () => json(200, ME);
    await act(() => claimSession());
    // The address is clean, in the address bar and in the history entry.
    expect(window.location.hash).toBe('#/');
    expect(pushed).toHaveBeenCalledWith(undefined, '', expect.not.stringContaining('one-time-code'));
    expect(window.location.href).not.toContain(secret);
    // The gate read who is signed in again and drew the app.
    expect(await screen.findByText('The app is showing')).toBeInTheDocument();
    expect(keptSession()).toBe(secret);
    expect(document.cookie).toBe('');
    expect(document.body.innerHTML).not.toContain(secret);
    expect(document.body.innerHTML).not.toContain('one-time-code');
    // The secret goes in the header of the follow-up request, and only there.
    const afterwards = calls.filter((c) => c.url === '/api/auth/me').at(-1);
    expect((afterwards?.init?.headers as Record<string, string>)[SESSION_HEADER]).toBe(secret);
    for (const spy of [log, warn, error]) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  });
});

describe('the account menu and signing out', () => {
  it('shows the display name and the role in plain words', async () => {
    studio(() => json(200, { ...ME, roles: ['admin'] }));
    render(<AuthGate><App /></AuthGate>);
    const trigger = await screen.findByRole('button', { name: /Asha Rao, Administrator/ });
    await userEvent.click(trigger);
    expect(screen.getByText('Role: Administrator')).toBeInTheDocument();
    expect(screen.getByText('asha@example.test')).toBeInTheDocument();
  });

  it('says Developer for a developer, falls back to the user name, and closes with Escape', async () => {
    studio(() => json(200, { ...ME, name: null }));
    render(<AuthGate><App /></AuthGate>);
    const trigger = await screen.findByRole('button', { name: /asha, Developer/ });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('Sign out ends the session, clears the kept secret and shows the sign-in screen', async () => {
    localStorage.setItem('orkest.session', 'kept-secret');
    const calls = studio(() => json(200, ME));
    render(<AuthGate><App /></AuthGate>);
    await userEvent.click(await screen.findByRole('button', { name: /Account menu/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to Orkest-AI' })).toBeInTheDocument();
    expect(screen.getByText('You are signed out.')).toBeInTheDocument();
    expect(calls.some((c) => c.url === '/api/auth/logout' && c.init?.method === 'POST')).toBe(true);
    expect(keptSession()).toBeNull();
    expect(localStorage.getItem('orkest.session')).toBeNull();
    expect(screen.queryByText('The app is showing')).toBeNull();
  });

  it('forgets the secret even when Studio does not answer the sign-out', async () => {
    localStorage.setItem('orkest.session', 'kept-secret');
    studio(() => json(200, ME), { '/api/auth/logout': () => { throw new Error('down'); } });
    render(<AuthGate><App /></AuthGate>);
    await userEvent.click(await screen.findByRole('button', { name: /Account menu/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(localStorage.getItem('orkest.session')).toBeNull());
  });
});
