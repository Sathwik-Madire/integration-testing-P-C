import React, { createContext, useContext } from 'react';

/**
 * The signed-in user as the portal needs it:
 *   { id, name, roles: ['hsbcpaym-users'], groups: ['maker-hsbc'] }
 * roles  = portal access (Pega access groups)   groups = work queues (Pega work baskets = Camunda candidate groups)
 * Fill it from your identity provider (OIDC token claims or a /me endpoint) - see identity/idp-claims.md.
 */
const AuthCtx = createContext({ id: null, name: null, roles: [], groups: [] });

export function AuthProvider({ user, children }) {
  return <AuthCtx.Provider value={user || { id: null, roles: [], groups: [] }}>{children}</AuthCtx.Provider>;
}

export function useAuth() {
  return useContext(AuthCtx);
}

export function hasAnyRole(user, roles = []) {
  if (!roles || roles.length === 0) return true;
  return (user.roles || []).some((r) => roles.includes(r));
}
