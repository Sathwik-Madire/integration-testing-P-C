import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { PersonProof } from '../src/person.js';
import { NotSetUpAuth } from '../src/auth/service.js';
import { TEST_ADMIN } from './auth-users.js';

// Route tests act as the person's own page: the proof Studio asks of every change is taken as given here, in tests only. Studio has no setting that
// does this. person.test.ts loads a fresh copy of the server, so it, and the security check's probe, judge the real rule.
PersonProof.prototype.holds = () => true;
// The same for the sign-in: a server built with no `auth` option acts as an administrator in tests only (the production default refuses everything). Tests of the real
// rules (auth-*.test.ts, person.test.ts) pass their own `auth`; Studio has no setting that does this.
NotSetUpAuth.prototype.identify = async () => ({ kind: 'user', user: TEST_ADMIN, ref: null });

// Studio keeps the person's settings, keys and Organization Artifacts library in ~/.orkest-studio. A test that does not name its own folder would
// read and write that real one (a test once left a "rules" folder in a person's library). Every test file gets its own empty folder instead.
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-home-'));
process.env.STUDIO_SETTINGS_FILE = path.join(folder, 'settings.json');
// A Claude Code run reads the person's own Claude Code settings (agents/claude/profile.ts): a test never depends on what this computer holds.
process.env.CLAUDE_CONFIG_DIR = path.join(folder, 'claude');
// No test, and no program a test starts, ever reaches the person's secret store or holds a token for it: the address points at a port nothing answers on.
delete process.env.BAO_TOKEN;
delete process.env.VAULT_TOKEN;
process.env.BAO_ADDR = 'http://127.0.0.1:1';
process.env.ORKEST_BAO_HOME = path.join(folder, 'openbao');
// The engine goes into its strict, signed mode when a Studio signing key exists on the computer. A test never depends on that: it sees an empty key folder (the tests of the key itself set their own).
process.env.ORKEST_STUDIO_HOME = path.join(folder, 'studio-key');
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));
