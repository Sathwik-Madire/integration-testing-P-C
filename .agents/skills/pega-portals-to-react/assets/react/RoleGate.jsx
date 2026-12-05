import React from 'react';
import { useAuth, hasAnyRole } from './AuthContext';

/** Renders children only for users holding one of `roles` (Pega: access group -> portal). Server APIs must check too. */
export default function RoleGate({ roles, children, fallback = <p role="alert">You do not have access to this page.</p> }) {
  const user = useAuth();
  return hasAnyRole(user, roles) ? children : fallback;
}
