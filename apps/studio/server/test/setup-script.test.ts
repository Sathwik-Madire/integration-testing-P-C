import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './helpers.js';

const require = createRequire(import.meta.url);
const setup = require('../../scripts/setup.cjs') as {
  planSetup: (o: Record<string, unknown>) => { label: string; file: string; args: string[] }[];
  venvPython: (root: string, platform: string) => string;
  wantedPython: (root: string) => string;
};
const check = require('../../scripts/check-node.cjs') as { tooOld: (a: string, b: string) => boolean; message: (have: string, need: string) => string | null; minimum: () => string };

const root = path.join(path.sep, 'repo');
const python = { file: 'python3', args: [] as string[] };

describe('npm run setup: the plan', () => {
  it('with uv: creates the venv for the wanted Python and installs the shared requirements into it', () => {
    const steps = setup.planSetup({ repoRoot: root, hasUv: true, python: null, venvExists: false, platform: 'linux', wanted: '3.13' });
    expect(steps.map((s) => s.file)).toEqual(['uv', 'uv']);
    expect(steps[0].args).toEqual(['venv', '--python', '3.13', path.join(root, '.venv')]);
    expect(steps[1].args).toEqual(['pip', 'install', '--python', path.join(root, '.venv', 'bin', 'python'), '-r', path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'requirements.txt')]);
  });

  it('without uv: uses Python venv and pip', () => {
    const steps = setup.planSetup({ repoRoot: root, hasUv: false, python, venvExists: false, platform: 'linux' });
    expect(steps[0]).toMatchObject({ file: 'python3', args: ['-m', 'venv', path.join(root, '.venv')] });
    expect(steps[1]).toMatchObject({ file: path.join(root, '.venv', 'bin', 'python'), args: ['-m', 'pip', 'install', '-r', path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'requirements.txt')] });
  });

  it('keeps leading arguments of a launcher such as py -3', () => {
    const steps = setup.planSetup({ repoRoot: root, hasUv: false, python: { file: 'py', args: ['-3'] }, venvExists: false, platform: 'win32' });
    expect(steps[0]).toMatchObject({ file: 'py', args: ['-3', '-m', 'venv', path.join(root, '.venv')] });
    expect(steps[1].file).toBe(path.join(root, '.venv', 'Scripts', 'python.exe'));
  });

  it('skips creating a venv that exists, so it is safe to run again', () => {
    const steps = setup.planSetup({ repoRoot: root, hasUv: true, python: null, venvExists: true, platform: 'linux' });
    expect(steps).toHaveLength(1);
    expect(steps[0].label).toMatch(/Installing \.claude\/skills\/orkest-core\/scripts\/requirements\.txt/);
  });

  it('adds the migration requirements only when asked', () => {
    const steps = setup.planSetup({ repoRoot: root, hasUv: true, python: null, venvExists: true, migrate: true, platform: 'linux' });
    expect(steps.map((s) => s.label)).toEqual(['Installing .claude/skills/orkest-core/scripts/requirements.txt', 'Installing .claude/skills/migrate-pipeline/scripts/requirements.txt']);
  });

  it('reads the wanted Python from .python-version', () => {
    expect(setup.wantedPython(REPO_ROOT)).toMatch(/^3\.\d+/);
    expect(setup.wantedPython(path.join(path.sep, 'nowhere'))).toBe('3.13');
  });
});

describe('the Node check', () => {
  it('compares numerically and says what to do', () => {
    expect(check.tooOld('22.17.9', '22.18')).toBe(true);
    expect(check.tooOld('22.18.0', '22.18')).toBe(false);
    expect(check.tooOld('24.1.0', '22.18')).toBe(false);
    expect(check.message('20.0.0', '22.18')).toMatch(/Node 22\.18 or newer.*Node 20\.0\.0.*nodejs\.org/);
    expect(check.message('24.0.0', '22.18')).toBeNull();
  });
  it('reads the minimum from package.json, and .nvmrc names a version that satisfies it', () => {
    const minimum = check.minimum();
    const nvmrc = fs.readFileSync(path.join(REPO_ROOT, '.nvmrc'), 'utf-8').trim();
    expect(check.tooOld(nvmrc, minimum)).toBe(false);
  });
});
