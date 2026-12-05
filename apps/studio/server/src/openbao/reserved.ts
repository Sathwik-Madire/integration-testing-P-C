/**
 * Secret names in the shared vault that belong to the platform, never to a project: a project of the same name must not be able to save into or read from
 * them (deploy/openbao/README.md, docs/desktop-skills-key-release.md). `desktop-skills` is the desktop skills key (skills-key.ts).
 */
export const RESERVED_SECRET_NAMES: ReadonlySet<string> = new Set(['desktop-skills', 'platform', 'approvals', 'approval-key']);
