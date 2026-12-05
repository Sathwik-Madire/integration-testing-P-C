// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_FRAGMENT_KEY, SESSION_HEADER } from '../../../shared/types';

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('the session in the page', () => {
  it('is picked up from the one-time code in the address, kept in the page\'s own storage (never a cookie), and sent in a header', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return url === '/api/auth/session' ? answer(200, { session: 'the-session-secret' }) : answer(200, {});
    }));
    window.location.hash = `#${CLAIM_FRAGMENT_KEY}=one-time-code`;
    const { claimSession, studioFetch } = await import('./person');
    await claimSession();
    // The code left the address bar, and went to Studio once.
    expect(window.location.hash).toBe('#/');
    expect(calls.filter((c) => c.url === '/api/auth/session')).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ code: 'one-time-code' });
    // Not in a cookie, and not in the address.
    expect(document.cookie).toBe('');
    expect(window.location.href).not.toContain('the-session-secret');
    await studioFetch('/api/projects');
    const last = calls.at(-1)?.init?.headers as Record<string, string>;
    expect(last[SESSION_HEADER]).toBe('the-session-secret');
  });

  it('is not asked for again when the address holds no code, and sends no session header before sign-in', async () => {
    const fetchMock = vi.fn(async () => answer(200, {}));
    vi.stubGlobal('fetch', fetchMock);
    const { claimSession, studioFetch } = await import('./person');
    await claimSession();
    expect(fetchMock).not.toHaveBeenCalled();
    await studioFetch('/api/projects');
    const init = fetchMock.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(JSON.stringify(init[1]?.headers ?? {})).not.toContain(SESSION_HEADER);
  });

  it('is forgotten when Studio says to sign in, so a stale secret is not sent again', async () => {
    const calls: RequestInit[] = [];
    vi.stubGlobal('location', { ...window.location, assign: vi.fn(), hash: '' });
    localStorage.setItem('orkest.session', 'old-secret');
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(init ?? {});
      return answer(401, { error: 'Sign in to Orkest-AI to continue.', code: 'LOGIN_REQUIRED' });
    }));
    const { studioFetch } = await import('./person');
    await studioFetch('/api/projects');
    expect((calls[0].headers as Record<string, string>)[SESSION_HEADER]).toBe('old-secret');
    expect(localStorage.getItem('orkest.session')).toBeNull();
  });

  it('keeps nothing when Studio refuses the code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(400, { error: 'not valid' })));
    window.location.hash = `#${CLAIM_FRAGMENT_KEY}=used-code`;
    const { claimSession } = await import('./person');
    await claimSession();
    expect(localStorage.getItem('orkest.session')).toBeNull();
  });
});

describe('tickets', () => {
  it('ask Studio for one address and give it back with the ticket attached, keeping its own query', async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: String(init?.body) });
      return answer(200, { ticket: 'single-use', seconds: 30 });
    }));
    const { withTicket } = await import('./ticket');
    expect(await withTicket('/api/projects/loan/events?after=7')).toBe('/api/projects/loan/events?after=7&ticket=single-use');
    expect(await withTicket('/api/connectors/templates/x/export.zip')).toBe('/api/connectors/templates/x/export.zip?ticket=single-use');
    // The ticket is asked for the whole address, query included: Studio compares it with the request target as text.
    expect(calls[0]).toEqual({ url: '/api/auth/ticket', body: JSON.stringify({ path: '/projects/loan/events?after=7' }) });
    expect(calls[1]).toEqual({ url: '/api/auth/ticket', body: JSON.stringify({ path: '/connectors/templates/x/export.zip' }) });
  });

  it('fail when Studio gives none, so nothing is opened without one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(400, { error: 'no' })));
    const { withTicket } = await import('./ticket');
    await expect(withTicket('/api/projects')).rejects.toThrow();
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, {})));
    await expect(withTicket('/api/projects')).rejects.toThrow();
  });
});
