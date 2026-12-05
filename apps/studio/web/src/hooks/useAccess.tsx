import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { ROLE_ADMIN, ROLE_DEVELOPER, type AuthMe } from '../../../shared/types';

/**
 * What a person may do, as far as the page can tell. This only decides what the page shows (enabled or disabled, with a reason): Studio's server and the
 * secret store refuse everything that is not allowed, whatever this page does.
 */
export type AccessAction =
  | 'settings.edit'
  | 'project.delete'
  | 'secrets.write'
  | 'connectors.manage'
  | 'installs.run'
  | 'permissions.decide'
  | 'pega.plan.approve'
  | 'organization.edit';

export const ADMIN_ONLY_REASON = 'Only an administrator can do this.';
export const SETTINGS_BANNER = 'Only an administrator can change settings. You can look but not edit.';

/** The words a person sees for their role. */
export const ROLE_LABEL: Record<string, string> = { [ROLE_ADMIN]: 'Administrator', [ROLE_DEVELOPER]: 'Developer' };

export interface Access {
  /** The signed-in person, or null when the page is shown without the sign-in gate. */
  user: AuthMe | null;
  /** The role in plain words ('Administrator', 'Developer'), or '' when unknown. */
  roleLabel: string;
  isAdmin: boolean;
  can: (action: AccessAction) => boolean;
  /** Ends the session at Studio and shows the sign-in screen. */
  signOut: () => Promise<void>;
}

export function accessFor(user: AuthMe | null, signOut: () => Promise<void> = async () => undefined): Access {
  const isAdmin = user?.roles.includes(ROLE_ADMIN) ?? false;
  const roleLabel = isAdmin ? ROLE_LABEL[ROLE_ADMIN] : user?.roles.includes(ROLE_DEVELOPER) ? ROLE_LABEL[ROLE_DEVELOPER] : '';
  // Every action listed in AccessAction is administrator-only; developers use projects and tools and give normal stage approvals.
  return { user, roleLabel, isAdmin, can: () => isAdmin, signOut };
}

// Without the sign-in gate (a component shown on its own, as in a test) nothing is held back: the page is not the one that enforces anything.
const OPEN: Access = { user: null, roleLabel: '', isAdmin: true, can: () => true, signOut: async () => undefined };
const AccessContext = createContext<Access>(OPEN);

export function AccessProvider({ user, onSignOut, children }: { user: AuthMe; onSignOut: () => Promise<void>; children: ReactNode }) {
  const value = useMemo(() => accessFor(user, onSignOut), [user, onSignOut]);
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

/** Who is using Studio and what the page lets them do. */
export const useAccess = (): Access => useContext(AccessContext);
