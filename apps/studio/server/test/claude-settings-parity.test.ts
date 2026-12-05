// Audit AGNT-01: .claude/settings.json is the deny list Claude Code reads when it is used in this repository. It was a short hand-written list while every other
// agent's list is generated from agents/policy.json. This keeps the two from drifting apart again: every command the policy blocks is also denied here.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { POLICY } from '../src/guard.js';

const settings = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', '..', '.claude', 'settings.json'), 'utf-8')) as { permissions: { deny: string[] } };
const wrappers = new Set(POLICY.shellWrappers?.names ?? []);

describe('.claude/settings.json deny list follows the neutral policy', () => {
  const names = POLICY.blocked.flatMap((b) => b.names).filter((n) => !wrappers.has(n));

  it('has a meaningful list', () => expect(names.length).toBeGreaterThan(40));
  it.each(names)('denies %s', (name) => expect(settings.permissions.deny).toContain(`Bash(${name}:*)`));

  // Audit AGNT-09: a refused program is also refused by its full path (Claude Code looks through wrappers such as timeout, nice and nohup itself, not through a path).
  it.each(names.flatMap((n) => [`/bin/${n}`, `/usr/bin/${n}`]))('denies the full path %s', (path) => expect(settings.permissions.deny).toContain(`Bash(${path}:*)`));

  it('keeps the rules it had: the secret files and the version-control commands', () => {
    for (const rule of ['Read(./.env)', 'Read(~/.orkest-studio/**)', 'Read(~/.ssh/**)', 'Bash(git push:*)', 'Bash(git commit:*)', 'Bash(bao:*)', 'Bash(vault:*)']) expect(settings.permissions.deny).toContain(rule);
  });

  it('has no rule twice', () => expect(new Set(settings.permissions.deny).size).toBe(settings.permissions.deny.length));
});
