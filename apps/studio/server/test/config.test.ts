import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { brdRef, LAYOUT, loadConfig, LOOPBACK_HOST, sharedPorts } from '../src/config.js';
import { bundleStatements } from '../src/bundle.js';
import { migrationInvocation } from '../src/migration.js';
import { organizationReminder, organizationStatement } from '../src/runner.js';

describe('ports come from configuration/ports.json and the environment, never from the code', () => {
  it('reads the three ports from the file, and an environment value replaces each', () => {
    const file = JSON.parse(fs.readFileSync(path.join(path.resolve(import.meta.dirname, '..', '..', '..', '..'), 'configuration', 'ports.json'), 'utf-8'));
    const cfg = loadConfig({});
    expect([cfg.port, cfg.webPort, cfg.pegaServicePort]).toEqual([file.studio, file.studioWeb, file.pegaService]);
    const over = loadConfig({ STUDIO_PORT: '4200', STUDIO_WEB_PORT: '4201', PEGA_SERVICE_PORT: '4202' });
    expect([over.port, over.webPort, over.pegaServicePort]).toEqual([4200, 4201, 4202]);
  });

  it('stops with a plain sentence when the file is missing, instead of using a port from the code', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ports-'));
    expect(() => sharedPorts(empty, empty)).toThrow(/ports\.json/);
    // A repository folder without the file uses the one of the checkout Studio runs from.
    expect(() => loadConfig({ STUDIO_REPO_ROOT: empty })).not.toThrow();
  });
});

describe('the BRD folder is written as the configuration names it', () => {
  const root = path.resolve(os.tmpdir(), 'orkest-brd-root');
  it('is relative to the repository, with posix slashes, when it is inside it', () => {
    expect(brdRef({ repoRoot: root, brdDir: path.join(root, 'requirements', 'incoming') })).toBe('requirements/incoming');
    expect(brdRef(loadConfig({}))).toBe(path.relative(loadConfig({}).repoRoot, loadConfig({}).brdDir).replace(/\\/g, '/'));
  });
  it('follows BRD_DIR, relative or absolute', () => {
    expect(brdRef(loadConfig({ STUDIO_REPO_ROOT: root, BRD_DIR: 'inbox' }))).toBe('inbox');
    const outside = path.resolve(os.tmpdir(), 'orkest-elsewhere', 'brd');
    expect(brdRef(loadConfig({ STUDIO_REPO_ROOT: root, BRD_DIR: outside }))).toBe(outside.replace(/\\/g, '/'));
  });
  it('is the folder every prompt and command names, never a literal BRD', () => {
    const brd = brdRef({ repoRoot: root, brdDir: path.join(root, 'inbox') });
    const folder = { name: 'Loan', files: ['a.md'] };
    expect(bundleStatements('loan', [folder], brd).join(' ')).toContain('--sources "inbox/loan/Loan"');
    expect(organizationStatement('loan', ['rules/a'], brd)).toContain('"inbox/loan/organization/rules/a"');
    expect(organizationReminder('loan', ['rules/a'], brd)).toContain('"inbox/loan/organization/rules"');
    expect(migrationInvocation('loan', 'Loan', { source: { kind: 'upload' }, target: '8.9' } as never, brd)).toContain('"inbox/loan"');
    expect(`${bundleStatements('loan', [folder], brd)}${organizationStatement('loan', ['rules/a'], brd)}`).not.toContain('BRD/');
  });
  it('listens on the one loopback host', () => {
    expect(loadConfig({}).host).toBe(LOOPBACK_HOST);
  });
});

describe('the project folders come from configuration/paths.json', () => {
  it('LAYOUT is the file, folder for folder', () => {
    const file = JSON.parse(fs.readFileSync(path.join(path.resolve(import.meta.dirname, '..', '..', '..', '..'), 'configuration', 'paths.json'), 'utf-8'));
    expect(LAYOUT).toMatchObject({ requirements: file.requirementsDir, docs: file.docsDir, state: file.stateDir, resources: file.resourcesDir, c7ModelRoot: file.c7ModelRoot });
    expect(LAYOUT.versions).toBe('versions');
  });
});
