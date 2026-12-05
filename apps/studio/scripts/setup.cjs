'use strict';
// `npm run setup`: gives the repository its own Python environment (.venv) with the packages the tools need.
// Uses uv when it is installed, otherwise Python's own venv and pip. Safe to run again. Plain Node, no dependencies.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { resolvePython, NOT_FOUND_TEXT } = require('../../../.claude/skills/orkest-core/scripts/python-resolve.js');
const { message: nodeProblem } = require('./check-node.cjs');

const PYTHON_VERSION_FILE = '.python-version';

/** The venv's own Python, by system. */
const venvPython = (repoRoot, platform) => (platform === 'win32' ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe') : path.join(repoRoot, '.venv', 'bin', 'python'));

/** The steps to run, in order, as { label, file, args, cwd? }. Nothing is started here. */
function planSetup({ repoRoot, hasUv, python, venvExists, migrate = false, pega = false, platform = process.platform, wanted = '3.13' }) {
  const steps = [];
  const target = venvPython(repoRoot, platform);
  const requirements = [path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'requirements.txt')];
  if (migrate) requirements.push(path.join(repoRoot, '.claude', 'skills', 'migrate-pipeline', 'scripts', 'requirements.txt'));
  if (!venvExists) {
    if (hasUv) steps.push({ label: `Creating the .venv folder with uv (Python ${wanted})`, file: 'uv', args: ['venv', '--python', wanted, path.join(repoRoot, '.venv')] });
    else steps.push({ label: 'Creating the .venv folder with Python', file: python.file, args: [...python.args, '-m', 'venv', path.join(repoRoot, '.venv')] });
  }
  for (const file of requirements) {
    const name = path.relative(repoRoot, file).split(path.sep).join('/');
    if (hasUv) steps.push({ label: `Installing ${name}`, file: 'uv', args: ['pip', 'install', '--python', target, '-r', file] });
    else steps.push({ label: `Installing ${name}`, file: target, args: ['-m', 'pip', 'install', '-r', file] });
  }
  if (pega) {
    const pegaDir = path.join(repoRoot, 'services', 'pega-to-camunda');
    if (hasUv) steps.push({ label: 'Installing Pega conversion service dependencies', file: 'uv', args: ['sync', '--project', pegaDir] });
    else steps.push({ label: 'Installing Pega conversion service dependencies', file: target, args: ['-m', 'pip', 'install', '-e', pegaDir] });
  }
  return steps;
}

/** Copies .env.example to .env at the repository root if .env does not exist yet. */
function ensureEnvFile(repoRoot) {
  const envFile = path.join(repoRoot, '.env');
  const exampleFile = path.join(repoRoot, '.env.example');
  if (!fs.existsSync(envFile) && fs.existsSync(exampleFile)) {
    fs.copyFileSync(exampleFile, envFile);
    console.log('Created .env from .env.example.');
  }
}

function wantedPython(repoRoot) {
  try {
    return fs.readFileSync(path.join(repoRoot, PYTHON_VERSION_FILE), 'utf-8').trim() || '3.13';
  } catch {
    return '3.13';
  }
}

function main(argv = process.argv.slice(2), spawn = spawnSync) {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const problem = nodeProblem();
  if (problem) return fail(problem);
  const uvCheck = spawn('uv', ['--version'], { stdio: 'ignore', windowsHide: true });
  const hasUv = !uvCheck.error && uvCheck.status === 0;
  const python = hasUv ? null : resolvePython({ repoRoot });
  if (!hasUv && !python.file) return fail(`${NOT_FOUND_TEXT} (Looked for: ${python.tried.join(', ')}.)`);
  const all = argv.includes('--all');
  const steps = planSetup({
    repoRoot,
    hasUv,
    python,
    venvExists: fs.existsSync(venvPython(repoRoot, process.platform)),
    migrate: all || argv.includes('--migrate'),
    pega: all || argv.includes('--pega'),
    wanted: wantedPython(repoRoot),
  });
  for (const step of steps) {
    console.log(`\n${step.label}...`);
    const result = spawn(step.file, step.args, { stdio: 'inherit', windowsHide: true });
    if (result.error || result.status !== 0) return fail(`That step did not finish (${step.label.toLowerCase()}). Read the lines above, fix what they say, then run "npm run setup" again.`);
  }
  ensureEnvFile(repoRoot);
  console.log('\nSetup finished. Next:\n  1. Check this computer: npm run doctor\n  2. Start Studio:        npm start');
  return 0;
}

function fail(text) {
  console.error(text);
  return 1;
}

module.exports = { planSetup, venvPython, wantedPython, main };

if (require.main === module) process.exit(main());
