// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_REQUIRED_CODE, SIGN_IN_NOT_SET_UP_CODE, SIGN_IN_UNREACHABLE_CODE } from '../../../shared/types';
import { api } from './client';
import { fetchSession, fetchSetupInfo, retryDelay } from './auth';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const studio = (answer: () => Response) => vi.stubGlobal('fetch', vi.fn(async () => answer()));

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('fetchSession', () => {
  it('tells the five states apart', async () => {
    studio(() => json(200, { username: 'a', email: null, name: null, roles: ['x'], expiresAt: 1 }));
    expect((await fetchSession()).kind).toBe('user');
    studio(() => json(401, { error: 'Sign in.', code: LOGIN_REQUIRED_CODE }));
    expect((await fetchSession()).kind).toBe('signed-out');
    studio(() => json(503, { error: 'Sign-in is not set up on this computer yet.', code: SIGN_IN_NOT_SET_UP_CODE }));
    expect((await fetchSession()).kind).toBe('not-set-up');
    studio(() => json(503, { error: 'Orkest-AI cannot reach the sign-in service.', code: SIGN_IN_UNREACHABLE_CODE }));
    expect((await fetchSession()).kind).toBe('unreachable');
    // The words do not decide: a 503 that says "not set up" without the code is not taken for it, and the code wins over any wording.
    studio(() => json(503, { error: 'Sign-in is not set up on this computer yet.' }));
    expect((await fetchSession()).kind).toBe('unreachable');
    studio(() => json(503, { error: 'Orkest-AI cannot reach the sign-in service.', code: SIGN_IN_NOT_SET_UP_CODE }));
    expect((await fetchSession()).kind).toBe('not-set-up');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    expect((await fetchSession()).kind).toBe('unreachable');
  });

  it('does not take an answer without a person in it for a sign-in', async () => {
    studio(() => json(200, {}));
    expect((await fetchSession()).kind).toBe('unreachable');
  });
});

describe('fetchSetupInfo', () => {
  it('keeps only the three plain fields and is null when Studio does not answer', async () => {
    studio(() => json(200, { redirectUri: 'http://h/cb', clientId: 'c', issuerHost: 'i', secret: 'no' }));
    expect(await fetchSetupInfo()).toEqual({ redirectUri: 'http://h/cb', clientId: 'c', issuerHost: 'i' });
    studio(() => json(500, {}));
    expect(await fetchSetupInfo()).toBeNull();
  });
});

describe('retryDelay', () => {
  it('doubles from 2 seconds and stops at 30', () => {
    expect([0, 1, 2, 3, 4, 10].map(retryDelay)).toEqual([2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe('a request the server refuses with 403', () => {
  it('shows "Only an administrator can do this" through the one place that words API errors', async () => {
    studio(() => json(403, {}));
    await expect(api.removeProviderKey('KEY')).rejects.toThrow(/^Only an administrator can do this/);
  });
});
