import type { AuthRole } from '../../../shared/types';

/** One person as the People page shows them (GET /api/people). `role` is `none` for someone Keycloak knows who has no Orkest-AI role. */
export interface PersonEntry { id: string; email: string | null; name: string | null; role: AuthRole | 'none'; enabled: boolean; status: 'active' | 'invited' | 'disabled'; self: boolean; /** Keycloak's own answer: true only after the person accepted a verification email. */ emailVerified?: boolean }
export interface PeoplePage { people: PersonEntry[]; total: number; first: number; max: number }

/** Whether Keycloak limits wrong passwords (GET /api/security/login-protection). The numbers are the realm's now and the ones Studio's settings file asks for; `technical` is for a fold. */
export interface LoginProtectionStatus {
  on: boolean;
  matches: boolean;
  failedAttempts: number | null;
  lockSeconds: number | null;
  wanted: { failedAttempts: number; lockSeconds: number };
  summary: string;
  technical: string[];
}
export interface LoginProtectionResult extends LoginProtectionStatus { changed: boolean }
