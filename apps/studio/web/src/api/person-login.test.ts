// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_PATH } from '../../../shared/types';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('an answer that says "sign in first"', () => {
  it('sends the browser to the sign-in address once, however many answers say so', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, hash: '' });
    vi.stubGlobal('fetch', vi.fn(async () => answer(401, { error: 'Sign in to Orkest-AI to continue.', code: 'LOGIN_REQUIRED' })));
    const { studioFetch } = await import('./person');
    await studioFetch('/api/projects');
    await studioFetch('/api/settings');
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(LOGIN_PATH);
  });

  it('does nothing for any other refusal', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, hash: '' });
    vi.stubGlobal('fetch', vi.fn(async () => answer(401, { error: 'Studio could not confirm that this came from your own browser page.' })));
    const { studioFetch } = await import('./person');
    await studioFetch('/api/projects');
    vi.stubGlobal('fetch', vi.fn(async () => answer(403, { error: 'Only an administrator can do this.' })));
    await studioFetch('/api/settings');
    expect(assign).not.toHaveBeenCalled();
  });
});
