import { describe, expect, it } from 'vitest';
import { AuthError } from '../src/auth/http.js';
import { SessionStore } from '../src/auth/session.js';
import type { Identity } from '../src/auth/verify.js';
import { FakeIdp, testAuthConfig } from './auth-fakes.js';

const person = (subject: string): Identity => ({ subject, username: subject, email: null, name: null, roles: ['developer'], expiresAt: Number.MAX_SAFE_INTEGER });

describe('the session limits', () => {
  const make = (globalLimit: number) => {
    const clock = { now: 1_000_000 };
    const cfg = { ...testAuthConfig(new FakeIdp()), maxSessions: 2 };
    return { clock, store: new SessionStore(cfg, () => clock.now, globalLimit) };
  };

  it('evicts only the same person oldest session at the per-person cap', () => {
    const { clock, store } = make(100);
    const bob = store.create(person('bob'), 't', null);
    const a: string[] = [];
    for (let i = 0; i < 3; i++) { clock.now += 1000; a.push(store.create(person('alice'), 't', null)); }
    expect(store.get(bob)).not.toBeNull();
    expect(store.get(a[0])).toBeNull();
    expect(store.get(a[1])).not.toBeNull();
    expect(store.get(a[2])).not.toBeNull();
  });

  it('lets a person at the cap sign in again while the global total is under the limit', () => {
    const { clock, store } = make(5);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) { clock.now += 1000; ids.push(store.create(person('alice'), 't', null)); }
    expect(ids.slice(0, 2).every((id) => store.get(id) === null)).toBe(true);
    expect(ids.slice(2).every((id) => store.get(id) !== null)).toBe(true);
  });

  it('refuses a new session with a BUSY error at the global limit instead of evicting someone else', () => {
    const { clock, store } = make(3);
    const ids = ['a', 'b', 'c'].map((n) => { clock.now += 1000; return store.create(person(n), 't', null); });
    let caught: unknown;
    try { store.create(person('d'), 't', null); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(AuthError);
    expect((caught as AuthError).code).toBe('BUSY');
    expect((caught as AuthError).message).toBe('Too many people are signed in right now. Try again in a moment.');
    for (const id of ids) expect(store.get(id)).not.toBeNull();
  });
});
