#!/usr/bin/env node
'use strict';
/**
 * Results a gate may rely on: runs that STUDIO executed and signed (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md).
 *
 * A coding agent can write any results file. Once Studio's key is in place (or the project holds Studio's attestation) a gate accepts a test result or a
 * validation record only when `<project>/.agents/studio-runs.jsonl` holds a record that Studio signed with its approval key (the same key and key mechanism as the
 * signed approvals, see signed_chat.js) for exactly:
 *   - the run configured in configuration/trusted-results.json (the command and folder are fixed there, never taken from the record), and
 *   - the SOURCES as they are now (a hash of every file under the configured roots), and
 *   - the result FILES as they are now (a hash of each file or folder Studio signed).
 * Change one byte of the sources or of the results after the run and the record no longer fits. Without Studio's key and without an attestation (local mode) nothing
 * here applies and the gates behave as they always did.
 *
 *   record (JSON line): {"kind","label","cwdBase","cwd","argv","exitCode","treeSha256","outputs":{rel:sha256},"finishedAt","sig"}
 *   signed text: ["orkest-run-v1", <project folder>, kind, label, cwdBase, cwd, argv, exitCode, treeSha256, [[rel, sha256]...sorted], finishedAt]
 *
 *   node trusted_results.js status --project P                       exit 0 when attested results are required for P, 3 when not (local mode)
 *   node trusted_results.js verify --project P --kind K --label L [--output REL]...   exit 0 when a Studio-signed run matches, 3 in local mode, 1 otherwise (reason on stderr)
 *   node trusted_results.js hash --project P --kind K                prints the hash of the sources of K
 *   node trusted_results.js record --project P --kind K --label L    RUNS the configured check and signs the result (only with Studio's private key, which Studio
 *                                                                    gives to that one child process): refused when there is nothing to check, when the sources changed while it
 *                                                                    ran, when it failed (unless the run is configured allowNonZero), when a result is missing or empty
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const signedChat = require('./signed_chat.js');
const { resolvePython, NOT_FOUND_TEXT } = require('./python-resolve.js');

const PATHS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'configuration', 'paths.json'), 'utf-8'));
const CONFIG_FILE = path.join(__dirname, '..', '..', '..', '..', 'configuration', 'trusted-results.json');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const RUNS_FILE = 'studio-runs.jsonl';
const MAX_FILES = 200000;

const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const runsFile = (projectDir) => path.join(projectDir, PATHS.stateDir, RUNS_FILE);
const folderName = (projectDir) => path.basename(path.resolve(projectDir));
/** The project's path from the repository root, with forward slashes; null when the project is not inside the repository. */
function projectPathFromRepo(projectDir) {
  const rel = path.relative(REPO_ROOT, path.resolve(projectDir));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}

/** Attested results are required when Studio's key is in place or the project holds an attestation (neither can be removed by editing the state file). */
function required(projectDir) {
  try { return signedChat.signedMode() || fs.existsSync(signedChat.attestationFile(projectDir)); } catch { return true; }
}

function loadConfig() {
  const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
  if (!c || typeof c !== 'object' || !c.kinds || typeof c.kinds !== 'object') throw new Error('trusted-results.json is malformed');
  return c;
}

/** A relative path inside a folder: not absolute, no "..", no empty part. */
const safeRel = (rel) => typeof rel === 'string' && rel !== '' && !path.isAbsolute(rel) && !rel.includes('\\') && !rel.split('/').some((p) => p === '..' || p === '');

/**
 * The hash of every file under `rootAbs`, by relative path and content, skipping folders named in `exclude` at any depth.
 * A link anywhere inside makes the hash impossible (an error): what a link points to is outside what was hashed. Files and folders that vanish while walking are an error.
 */
function hashTree(rootAbs, exclude = []) {
  const skip = new Set(exclude);
  const lines = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const here = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`a link inside the tested folder (${here}) cannot be hashed`);
      if (st.isDirectory()) { if (!skip.has(name)) walk(abs, here); continue; }
      if (!st.isFile()) throw new Error(`${here} is neither a file nor a folder`);
      if (lines.length >= MAX_FILES) throw new Error('too many files to hash');
      lines.push(`${here}\0${sha256File(abs)}\n`);
    }
  };
  walk(rootAbs, '');
  lines.sort();
  return crypto.createHash('sha256').update('orkest-tree-v1\n').update(lines.join('')).digest('hex');
}

/** The hash of the sources of one kind: every configured root, in order; a root that does not exist counts as absent (its absence is part of the hash). */
function sourcesHash(projectDir, kind) {
  const cfg = loadConfig().kinds[kind];
  if (!cfg) throw new Error(`unknown kind '${kind}'`);
  const h = crypto.createHash('sha256').update('orkest-sources-v1\n');
  for (const root of cfg.roots) {
    if (!safeRel(root)) throw new Error(`bad root '${root}'`);
    const abs = path.join(projectDir, ...root.split('/'));
    let part;
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`the tested folder ${root} is a link`);
      part = st.isDirectory() ? hashTree(abs, cfg.excludeDirs || []) : 'not-a-folder';
    } catch (e) {
      if (e && e.code === 'ENOENT') part = 'absent'; else throw e;
    }
    h.update(`${root}\0${part}\n`);
  }
  return h.digest('hex');
}

/** The hash of one result: a file's own, or a folder's tree hash. null when it does not exist. */
function outputHash(projectDir, rel) {
  if (!safeRel(rel)) return null;
  const abs = path.join(projectDir, ...rel.split('/'));
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return null;
    if (st.isDirectory()) return `dir:${hashTree(abs, [])}`;
    return st.isFile() ? `file:${sha256File(abs)}` : null;
  } catch { return null; }
}

/** `{project}` and `{projectPath}` in the configured command and results; throws when {projectPath} cannot be known. */
function expand(value, projectDir) {
  return String(value).replace(/\{project\}/g, folderName(projectDir)).replace(/\{projectPath\}/g, () => {
    const p = projectPathFromRepo(projectDir);
    if (!p) throw new Error('the project is not inside the repository');
    return p;
  });
}

/** The configured run (command, folder and results), expanded for this project. */
function runDefinition(projectDir, kind, label) {
  const cfg = loadConfig().kinds[kind];
  const run = cfg && cfg.runs && cfg.runs[label];
  if (!run) throw new Error(`no run '${label}' is configured for '${kind}'`);
  const argv = run.argv.map((a) => expand(a, projectDir));
  return { kind, label, cwdBase: run.cwdBase, cwd: run.cwd, argv, outputs: run.outputs.map((o) => expand(o, projectDir)), allowNonZero: run.allowNonZero === true };
}

/** The text Studio signs for one record of `rec` in this project folder. */
const runText = (folder, rec) => JSON.stringify([
  'orkest-run-v1', folder, rec.kind, rec.label, rec.cwdBase, rec.cwd, rec.argv, rec.exitCode, rec.treeSha256,
  Object.keys(rec.outputs).sort().map((k) => [k, rec.outputs[k]]), rec.finishedAt,
]);

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

/** True when the record is well formed and carries Studio's signature for this project folder. false on any error. */
function recordSigned(projectDir, rec) {
  try {
    if (!rec || typeof rec !== 'object' || typeof rec.sig !== 'string' || typeof rec.finishedAt !== 'string' || !Number.isSafeInteger(rec.exitCode)) return false;
    if (!rec.outputs || typeof rec.outputs !== 'object' || Array.isArray(rec.outputs) || !Array.isArray(rec.argv)) return false;
    const pub = crypto.createPublicKey(fs.readFileSync(signedChat.publicKeyFile(), 'utf-8'));
    return crypto.verify(null, Buffer.from(runText(folderName(projectDir), rec)), pub, Buffer.from(rec.sig, 'base64'));
  } catch { return false; }
}

/**
 * Whether the project holds a Studio-signed run of `kind`/`label` that fits the sources and the results as they are now.
 * @param {string[]} [needOutputs] results the caller read; each must be among the signed outputs (a file inside a signed folder counts as part of it) with its current hash
 * @returns {{ ok: boolean, local?: boolean, reason?: string, finishedAt?: string }}
 */
function verifyRun(projectDir, kind, label, needOutputs = []) {
  if (!required(projectDir)) return { ok: false, local: true, reason: 'Studio is not in use for this project' };
  let def;
  try { def = runDefinition(projectDir, kind, label); } catch (e) { return { ok: false, reason: String(e.message || e) }; }
  let lines;
  try { lines = fs.readFileSync(runsFile(projectDir), 'utf-8').split(/\r?\n/); } catch { return { ok: false, reason: `Studio has not run '${label}' for this project (no signed run is kept)` }; }
  let best = null;
  for (const text of lines) {
    if (!text.trim()) continue;
    let rec;
    try { rec = JSON.parse(text); } catch { continue; }
    if (!rec || rec.kind !== kind || rec.label !== label || !recordSigned(projectDir, rec)) continue;
    if (!best || String(rec.finishedAt) > String(best.finishedAt)) best = rec;
  }
  if (!best) return { ok: false, reason: `Studio has not run '${label}' for this project (no record carries Studio's signature)` };
  // The command and folder are the configured ones, never what a record says (a signed record of another command proves nothing here).
  if (best.cwdBase !== def.cwdBase || best.cwd !== def.cwd || !sameList(best.argv, def.argv)) return { ok: false, reason: `the signed record for '${label}' is for another command than the one configured` };
  if (best.exitCode !== 0 && !def.allowNonZero) return { ok: false, reason: `Studio's latest run of '${label}' failed (exit code ${best.exitCode})` };
  let now;
  try { now = sourcesHash(projectDir, kind); } catch (e) { return { ok: false, reason: `the sources cannot be hashed (${String(e.message || e)})` }; }
  if (now !== best.treeSha256) return { ok: false, reason: `the sources changed after Studio's run of '${label}': run it again in Studio` };
  for (const rel of def.outputs) {
    const signed = best.outputs[rel];
    const current = outputHash(projectDir, rel);
    if (typeof signed !== 'string' || current === null || signed !== current) return { ok: false, reason: `the result ${rel} is not the one Studio's run of '${label}' produced` };
  }
  for (const rel of needOutputs) {
    if (!safeRel(rel)) return { ok: false, reason: `the result ${rel} is not a valid project path` };
    if (def.outputs.some((o) => o === rel)) continue;
    // A file inside a signed folder is covered by that folder's hash, which was compared above.
    if (def.outputs.some((o) => rel.startsWith(`${o}/`) && best.outputs[o] && best.outputs[o].startsWith('dir:'))) continue;
    return { ok: false, reason: `the result ${rel} is not one Studio signs for '${label}'` };
  }
  return { ok: true, finishedAt: best.finishedAt };
}

// ---- recording a run (the signing half; only Studio's process holds the key) ----

const GATE_TRUST_FILE = path.join(__dirname, '..', '..', '..', '..', 'configuration', 'gate-trust.json');
const OUTPUT_TAIL = 6000;

function runTimeoutMs() {
  let seconds;
  try { seconds = JSON.parse(fs.readFileSync(GATE_TRUST_FILE, 'utf-8')).studioRunTimeoutSeconds; } catch { throw new Error(`Cannot read ${GATE_TRUST_FILE}. It names how long a check may run; restore it from the repository.`); }
  if (!Number.isInteger(seconds) || seconds < 1) throw new Error(`${GATE_TRUST_FILE}: "studioRunTimeoutSeconds" must be a whole number of seconds.`);
  return seconds * 1000;
}

/** Studio's private key from the environment of the process Studio started, checked against the public key Studio published. Throws a plain sentence. */
function studioPrivateKey() {
  const raw = process.env.ORKEST_APPROVAL_PRIVKEY;
  if (!raw) throw new Error('Studio records checks: it runs them and signs the result with its own key. This command holds no Studio key, so nothing was recorded.');
  let priv;
  try { priv = crypto.createPrivateKey(Buffer.from(raw, 'base64').toString('utf-8')); } catch { throw new Error('The Studio key is not valid, so nothing was recorded.'); }
  let pub;
  try { pub = fs.readFileSync(signedChat.publicKeyFile(), 'utf-8'); } catch { throw new Error("Studio's public key cannot be found, so nothing was recorded."); }
  if (crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }) !== pub) throw new Error('The key does not match the public key Studio published, so nothing was recorded.');
  return priv;
}

/** How many files lie under the configured roots of `kind` (links count as a problem, not as files: the hash refuses them). */
function sourceFileCount(projectDir, kind) {
  const cfg = loadConfig().kinds[kind];
  const skip = new Set(cfg.excludeDirs || []);
  let n = 0;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) { if (!skip.has(name)) walk(abs); } else if (st.isFile()) n += 1;
    }
  };
  for (const root of cfg.roots) {
    const abs = path.join(projectDir, ...root.split('/'));
    try { if (fs.lstatSync(abs).isDirectory()) walk(abs); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  }
  return n;
}

/** A result Studio will sign must exist and hold something: an empty file or an empty folder proves nothing. */
function outputHasContent(projectDir, rel) {
  if (!safeRel(rel)) return false;
  const abs = path.join(projectDir, ...rel.split('/'));
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return false;
    if (st.isFile()) return st.size > 0;
    if (!st.isDirectory()) return false;
    const walk = (dir) => fs.readdirSync(dir).some((name) => { const a = path.join(dir, name); const s2 = fs.lstatSync(a); return s2.isDirectory() ? walk(a) : s2.isFile() && s2.size > 0; });
    return walk(abs);
  } catch { return false; }
}

/** The program and arguments to start: `python` is the one shared Python of .claude/skills/orkest-core/scripts/python-resolve.js, `node` is this Node; on Windows a .cmd or .bat tool (mvn) needs the shell. */
function launchPlan(argv) {
  let [file, ...args] = argv;
  let shell = false;
  if (file === 'python') {
    const py = resolvePython({ repoRoot: REPO_ROOT });
    if (!py.file) throw new Error(`${NOT_FOUND_TEXT} (tried ${py.tried.join(', ')})`);
    args = [...py.args, ...args];
    file = py.file;
  } else if (file === 'node') {
    file = process.execPath;
  } else if (process.platform === 'win32' && !/[\\/]/.test(file) && path.extname(file) === '') {
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      const hit = ['.exe', '.cmd', '.bat'].find((ext) => dir && fs.existsSync(path.join(dir, file + ext)));
      if (hit) { shell = hit !== '.exe'; file += hit; break; }
    }
  }
  return { file, args, shell };
}

/**
 * Runs the configured check as Studio and signs the result. Every refusal is a plain sentence and nothing is written:
 *  - no sources to check (a run over an empty project proves nothing);
 *  - the sources changed while the check ran (the result then belongs to neither state);
 *  - the check failed (exit code not 0), unless the run is configured allowNonZero (its result files then carry the failures);
 *  - a result file is missing or empty;
 *  - the check did not finish in the configured time.
 * The check runs without Studio's key and without the agent secret in its environment.
 */
function recordRun(projectDir, kind, label) {
  const privateKey = studioPrivateKey();
  if (!Object.prototype.hasOwnProperty.call(loadConfig().kinds, kind)) throw new Error(`unknown kind '${kind}'`);
  const def = runDefinition(projectDir, kind, label);
  const base = def.cwdBase === 'project' ? path.resolve(projectDir) : def.cwdBase === 'repo' ? REPO_ROOT : null;
  if (!base || (def.cwd !== '.' && !safeRel(def.cwd))) throw new Error(`the run '${label}' names a folder that cannot be used`);
  const cwd = path.resolve(base, def.cwd);
  const inside = path.relative(base, cwd);
  if (inside.startsWith('..') || path.isAbsolute(inside) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`the folder of the run '${label}' does not exist`);
  if (sourceFileCount(projectDir, kind) === 0) throw new Error(`There is nothing to check: the project has no source files under ${loadConfig().kinds[kind].roots.join(', ')}, so a run would prove nothing.`);
  let before;
  try { before = sourcesHash(projectDir, kind); } catch (e) { throw new Error(`the sources cannot be hashed (${String(e.message || e)}), so the run was not recorded`); }
  const plan = launchPlan(def.argv);
  const env = { ...process.env };
  delete env.ORKEST_APPROVAL_PRIVKEY;
  delete env.ORKEST_AGENT_SECRET;
  const ran = spawnSync(plan.file, plan.args, { cwd, env, encoding: 'utf-8', timeout: runTimeoutMs(), maxBuffer: 50 * 1024 * 1024, shell: plan.shell, windowsHide: true });
  const text = `${ran.stdout || ''}${ran.stderr || ''}`.trim();
  const tail = text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text;
  if (ran.error && ran.error.code === 'ETIMEDOUT') throw new Error(`${tail}\nThe check took too long and was stopped, so nothing was recorded.`.trim());
  if (ran.error) throw new Error(`${tail}\nThe check could not be started (${ran.error.code || ran.error.message}), so nothing was recorded.`.trim());
  if (ran.status === null) throw new Error(`${tail}\nThe check did not finish, so nothing was recorded.`.trim());
  let after;
  try { after = sourcesHash(projectDir, kind); } catch (e) { throw new Error(`${tail}\nthe sources cannot be hashed after the run (${String(e.message || e)}), so it was not recorded`.trim()); }
  if (after !== before) throw new Error(`${tail}\nThe sources changed while the check ran, so the result belongs to neither state and was not recorded. Run it again.`.trim());
  if (ran.status !== 0 && !def.allowNonZero) throw new Error(`${tail}\nThe check failed (exit code ${ran.status}); nothing was recorded as a pass.`.trim());
  const outputs = {};
  for (const rel of def.outputs) {
    if (!outputHasContent(projectDir, rel)) throw new Error(`${tail}\nThe check left no ${rel}, or it is empty, so nothing was recorded.`.trim());
    outputs[rel] = outputHash(projectDir, rel);
    if (outputs[rel] === null) throw new Error(`${tail}\nThe result ${rel} cannot be hashed, so nothing was recorded.`.trim());
  }
  const rec = { kind, label, cwdBase: def.cwdBase, cwd: def.cwd, argv: def.argv, exitCode: ran.status, treeSha256: after, outputs, finishedAt: new Date().toISOString() };
  rec.sig = crypto.sign(null, Buffer.from(runText(folderName(projectDir), rec)), privateKey).toString('base64');
  fs.mkdirSync(path.dirname(runsFile(projectDir)), { recursive: true });
  fs.appendFileSync(runsFile(projectDir), `${JSON.stringify(rec)}\n`);
  return { rec, output: tail };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  const all = (f) => argv.flatMap((v, i) => (v === f && argv[i + 1] ? [argv[i + 1]] : []));
  try {
    const project = get('--project');
    if (argv[0] === 'status' && project) process.exit(required(project) ? 0 : 3);
    if (argv[0] === 'hash' && project && get('--kind')) { console.log(sourcesHash(project, get('--kind'))); process.exit(0); }
    if (argv[0] === 'record' && project && get('--kind') && get('--label')) {
      try {
        const r = recordRun(project, get('--kind'), get('--label'));
        if (r.output) console.log(r.output);
        console.log(`Studio recorded the run '${r.rec.kind}/${r.rec.label}' (exit code ${r.rec.exitCode}).`);
        process.exit(0);
      } catch (e) { console.error(String(e && e.message || e)); process.exit(1); }
    }
    if (argv[0] === 'verify' && project && get('--kind') && get('--label')) {
      const r = verifyRun(project, get('--kind'), get('--label'), all('--output'));
      if (r.ok) process.exit(0);
      console.error(r.reason || 'refused');
      process.exit(r.local ? 3 : 1);
    }
  } catch (e) { console.error(String(e && e.message || e)); process.exit(1); }
  console.error('usage: trusted_results.js status --project P | hash --project P --kind K | record --project P --kind K --label L | verify --project P --kind K --label L [--output REL]...');
  process.exit(2);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { verifyRun, required, sourcesHash, outputHash, hashTree, runDefinition, runText, recordSigned, runsFile, loadConfig, projectPathFromRepo, RUNS_FILE };
