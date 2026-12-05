import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectorSecrets, isInjectableSecretName, setSharedApproved } from '../src/openbao/required-env.js';
import { useSecretStore, type SecretStore } from '../src/openbao/store.js';
import { RESERVED_SECRET_NAMES } from '../src/openbao/reserved.js';
import { SKILLS_KEY_SECRET } from '../src/skills-key.js';
import { fakeBao } from './bao-fake.js';
import { seededStore } from './bao-fake.js';
import { makeEnv, type TestEnv } from './helpers.js';

// PT-06: a project's run gets only the secrets it declares as required. Values are made up.
let env: TestEnv;
let before: SecretStore | undefined;
afterEach(() => { if (before) useSecretStore(before); before = undefined; env?.cleanup(); });

/** `approved`: the names a person allowed this project to take from the values saved for all projects (audit STUDIO-14); a shared value is not used without it. */
function setup(declared: string[], shared: Record<string, string>, own: Record<string, string> = {}, used = declared, approved: string[] = []) {
  env = makeEnv();
  const dir = path.join(env.cfg.projectsDir, 'shop');
  fs.mkdirSync(path.join(dir, 'requirements'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'requirements', 'shop-required-env.json'), JSON.stringify({ variables: declared.map((name) => ({ name, purpose: 'test' })) }));
  fs.writeFileSync(path.join(dir, 'resources', 'p.bpmn'), `<a ${used.map((n, i) => `v${i}="{{secrets.${n}}}"`).join(' ')}/>`);
  before = useSecretStore(seededStore({ shop: own, shared }));
  const studio = path.join(env.root, 'studio');
  for (const name of approved) setSharedApproved(studio, 'shop', name, true);
  return studio;
}
const run = (studio: string) => connectorSecrets(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', {}, studio);

describe('connectorSecrets injects only what the project declares', () => {
  it('a project that declares A gets A and not the shared B', () => {
    const studio = setup(['A_TOKEN'], { A_TOKEN: 'va', SECRET_B_TOKEN: 'vb', B_TOKEN: 'vb' }, {}, ['A_TOKEN'], ['A_TOKEN']);
    expect(run(studio)).toEqual({ SECRET_A_TOKEN: 'va' });
  });
  it('audit STUDIO-14: a declared name whose value is only saved for all projects gets nothing until a person approves it', () => {
    const studio = setup(['A_TOKEN'], { A_TOKEN: 'va' });
    expect(run(studio)).toEqual({});
    setSharedApproved(studio, 'shop', 'A_TOKEN', true);
    expect(run(studio)).toEqual({ SECRET_A_TOKEN: 'va' });
    setSharedApproved(studio, 'shop', 'A_TOKEN', false);
    expect(run(studio)).toEqual({});
  });
  it("audit STUDIO-14: the project's own value is used without any approval", () => {
    const studio = setup(['A_TOKEN'], { A_TOKEN: 'shared-value' }, { A_TOKEN: 'own-value' });
    expect(run(studio)).toEqual({ SECRET_A_TOKEN: 'own-value' });
  });
  it('an undeclared shared SECRET_ name never reaches the child environment', () => {
    const studio = setup(['A_TOKEN'], { A_TOKEN: 'va', SECRET_UNDECLARED: 'leak-1' });
    expect(JSON.stringify(run(studio))).not.toContain('leak-1');
    expect(Object.keys(run(studio))).not.toContain('SECRET_UNDECLARED');
  });
  it('a project that declares nothing gets nothing', () => {
    const studio = setup([], { SECRET_X: 'leak-2' }, {}, []);
    expect(run(studio)).toEqual({});
  });
  it('the skills key, the approval key and platform secrets are never injectable, even when declared and used', () => {
    const names = ['DESKTOP_SKILLS', 'desktop-skills', 'SKILLS_KEY', 'APPROVAL_KEY', 'ORKEST_HUB_CLIENT_SECRET', 'BAO_TOKEN', 'ORKEST_DESKTOP_TOKEN', 'KEYCLOAK_CLIENT_SECRET'];
    for (const n of names) expect(isInjectableSecretName(n)).toBe(false);
    expect(isInjectableSecretName('CARD_TOKEN')).toBe(true);
    // Even a name somebody approved stays blocked: the platform secrets are refused by name, not only by the missing approval.
    const studio = setup(['DESKTOP_SKILLS', 'ORKEST_HUB_CLIENT_SECRET', 'CARD_TOKEN'], { DESKTOP_SKILLS: 'leak-3', ORKEST_HUB_CLIENT_SECRET: 'leak-4', CARD_TOKEN: 'ok' }, {}, undefined, ['DESKTOP_SKILLS', 'ORKEST_HUB_CLIENT_SECRET', 'CARD_TOKEN']);
    const out = run(studio);
    expect(out).toEqual({ SECRET_CARD_TOKEN: 'ok' });
    expect(JSON.stringify(out)).not.toMatch(/leak-3|leak-4/);
  });
});

describe('platform secret names are not project names', () => {
  it('the reserved names include the skills key secret', () => expect(RESERVED_SECRET_NAMES.has(SKILLS_KEY_SECRET)).toBe(true));
  it('a project called like a reserved name cannot save into, or read from, that secret', async () => {
    const store = fakeBao({ [SKILLS_KEY_SECRET]: { current: '1' } }).store();
    await expect(store.saveProject(SKILLS_KEY_SECRET, { A_ONE: 'v' })).rejects.toThrow(/cannot be called/);
    await store.refresh(SKILLS_KEY_SECRET);
    expect(store.project(SKILLS_KEY_SECRET).size).toBe(0);
  });
});
