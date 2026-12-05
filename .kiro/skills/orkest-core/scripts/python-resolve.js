'use strict';
/**
 * The one place that decides which Python runs the repository's tools. Used by Studio (guardrails.ts, doctor),
 * by .claude/skills/orkest-core/scripts/generation-state/engine.js and by the setup script. Documented in docs/portability.md.
 *
 * Order: ORKEST_PYTHON, the repository's .venv, `py -3` (Windows), python3, python.
 * A candidate counts only if it really runs Python 3: the Windows Store "python.exe" stub exits non-zero
 * and is therefore skipped. No npm dependencies: plain Node.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const PROBE_CODE = 'import sys; print(sys.version_info[0], sys.version_info[1], sys.version_info[2])';

/** The candidates in order, as { label, file, args } (args come before the script). Nothing is run here. */
function candidates({ repoRoot, env = process.env, platform = process.platform } = {}) {
  const list = [];
  if (env.ORKEST_PYTHON) list.push({ label: 'ORKEST_PYTHON', file: env.ORKEST_PYTHON, args: [] });
  if (repoRoot) {
    const venv = platform === 'win32' ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe') : path.join(repoRoot, '.venv', 'bin', 'python');
    list.push({ label: 'the .venv folder', file: venv, args: [], mustExist: true });
  }
  if (platform === 'win32') list.push({ label: 'py -3', file: 'py', args: ['-3'] });
  list.push({ label: 'python3', file: 'python3', args: [] });
  list.push({ label: 'python', file: 'python', args: [] });
  return list;
}

/** Runs the candidate once; returns its version string ("3.13.5") or null when it does not run Python 3. */
function versionOf(candidate, spawn = spawnSync) {
  if (candidate.mustExist && !fs.existsSync(candidate.file)) return null;
  let result;
  try {
    result = spawn(candidate.file, [...candidate.args, '-c', PROBE_CODE], { encoding: 'utf-8', timeout: 20000, windowsHide: true });
  } catch {
    return null;
  }
  if (!result || result.error || result.status !== 0) return null;
  const match = /^(\d+) (\d+) (\d+)\s*$/.exec(String(result.stdout || ''));
  if (!match || Number(match[1]) < 3) return null;
  return `${match[1]}.${match[2]}.${match[3]}`;
}

/** The first working Python: { file, args, version, label }, or { file: null, tried: [labels] }. */
function resolvePython(options = {}) {
  const list = candidates(options);
  for (const candidate of list) {
    const version = versionOf(candidate, options.spawn);
    if (version) return { file: candidate.file, args: candidate.args, version, label: candidate.label, tried: [] };
  }
  return { file: null, args: [], version: null, label: null, tried: list.map((c) => c.label) };
}

const NOT_FOUND_TEXT =
  'Python 3 was not found. Install Python 3.13 from python.org (on Windows tick "Add python.exe to PATH"), then run "npm run setup" in apps/studio. ' +
  'To use a Python in another place, set ORKEST_PYTHON to its full path.';

module.exports = { candidates, versionOf, resolvePython, NOT_FOUND_TEXT };
