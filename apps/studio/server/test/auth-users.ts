import type { SessionUser } from '../src/auth/service.js';

/** The signed-in people route tests act as. Kept apart from helpers.ts so the test setup can use them without loading the whole server. */
export const TEST_ADMIN: SessionUser = { subject: 'sub-test-admin', username: 'test-admin', email: null, name: null, roles: ['admin'], expiresAt: Number.MAX_SAFE_INTEGER };
export const TEST_DEVELOPER: SessionUser = { subject: 'sub-test-developer', username: 'test-developer', email: null, name: null, roles: ['developer'], expiresAt: Number.MAX_SAFE_INTEGER };
