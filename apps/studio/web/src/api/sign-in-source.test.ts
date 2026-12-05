// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The sign-in and role code of the page. Role names come from shared/types.ts (ROLE_ADMIN, ROLE_DEVELOPER) and the server's answer; addresses and ports from the server.
const FILES = [
  'api/auth.ts', 'api/messages.ts', 'hooks/useAccess.tsx', 'components/AuthGate.tsx', 'components/SignInScreens.tsx', 'components/UserMenu.tsx', 'components/NeedsAdmin.tsx',
];
const SRC = join(__dirname, '..');

describe('the sign-in and role code of the page', () => {
  for (const file of FILES) {
    it(`${file} spells out no role name, host or port`, () => {
      const text = readFileSync(join(SRC, file), 'utf8');
      expect(text).not.toMatch(/['"`](admin|developer)['"`]/);
      expect(text).not.toMatch(/\b(127\.0\.0\.1|localhost)\b|:\d{4,5}\b/);
    });
  }
});
