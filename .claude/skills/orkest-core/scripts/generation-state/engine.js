#!/usr/bin/env node
/**
 * Generation State Engine — engine-aware stage gating, versioning and approval tracker.
 *
 * Every generated project moves through a fixed stage sequence, with an
 * explicit approval checkpoint at every document stage and a revision log for every code stage:
 *
 *   camunda:  implementation-plan -> bpmn -> backend-plan -> backend-implementation
 *             -> db-design -> db-implementation -> frontend-ui -> security
 *   (`security` is Stage 7b of the build pipeline; it can only be completed when .claude/skills/camunda-security-review/scripts/security_gate.py exits 0, which
 *   needs the code phase of Stage 8 to have passed. Studio shows it after its Code row and before Tests: `afterDerived`)
 *   migration: inventory-graph -> assessment -> models -> forms -> code-plan -> code-migration -> test-migration -> readiness
 *             (Camunda 7 to 8; `readiness` can only be completed when .claude/skills/migrate-pipeline/scripts/readiness.py reports READY)
 *   camunda projects also record the Camunda 8 version (.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json)
 *   pega-camunda8:  Pega to Camunda 8: the camunda engine under its own id (Studio starts it from the Pega tab)
 *   camunda7:       the camunda stage ids, built on Camunda 7 (Spring Boot embedded engine); BPMN lives under backend/src/main/resources
 *   pega-camunda7:  `mapping` (the Pega-to-Camunda 7 mapping matrix) replaces implementation-plan, then as camunda7
 *   camunda7 and pega-camunda7 record their Camunda 7 version (the `camunda7` block of camunda-versions.json); neither takes the agentic option
 *
 * Every state file carries a `schemaVersion`. A file without one is `legacy` and is converted only by the explicit `migrate-state`
 * command; every other command refuses it. Every state change is also appended to a hash-chained audit log (`audit` prints it).
 *
 * State lives inside the TARGET project (--project <dir>), never in this repository.
 * No npm dependencies: plain Node (fs/path).
 *
 * Usage:
 *   node .claude/skills/orkest-core/scripts/generation-state/engine.js <command> [options]
 * See README.md in this directory for the command reference.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolvePython, NOT_FOUND_TEXT } = require('../python-resolve.js');
const { CONTRACT_SCHEMA, CATEGORIES: CONTRACT_CATEGORIES, contractOf, contractSha256, diffContracts } = require('./model-contract.js');
const {
  PATHS,
  C7_MODEL_ROOT_PARTS,
  PERSISTENCE_STAGES,
  SECURITY_STAGE,
  BUILD_TAIL,
  BUILD_GATES,
  BUILD_AFTER_DERIVED,
  CAMUNDA_STAGES,
  TEMPORAL_STAGES,
  KOGITO_STAGES,
  CAMUNDA_INTERVIEW,
  CAMUNDA7_STAGES,
  PEGA_CAMUNDA7_STAGES,
  KOGITO_RUNTIMES,
  CAMUNDA_TABLE,
  CAMUNDA7_TABLE,
  MIGRATION_STAGES,
  MIGRATION_VERSIONS,
  LLM_PROVIDERS,
  TOOLS,
  CAMUNDA_MODELS,
  CAMUNDA7_MODELS,
  KOGITO_MODELS,
  ENGINES,
} = require('./engines.js');
const VERSIONS_DIR = 'versions';
// The state file layout version. A file without `schemaVersion` is legacy and is converted only by `migrate-state` (which is where a
// missing `engine` becomes this engine, explicitly and on record). No other command interprets a legacy file.
const CURRENT_SCHEMA_VERSION = 1;
const LEGACY_DEFAULT_ENGINE = 'camunda';
// Kept as an export only because Studio reads it (apps/studio/server/src/engines.ts); nothing in this file loads state through it any more.
const LEGACY_ENGINE = LEGACY_DEFAULT_ENGINE;
const STAGE_STATUSES = ['not_started', 'pending_approval', 'approved', 'in_progress', 'complete', 'stale', 'skipped'];
const SATISFIED_STATUSES = ['approved', 'complete', 'skipped'];
// Unless an engine says otherwise, only the database stages may be skipped (when has.persistence=false).
const DEFAULT_SKIPPABLE_STAGES = ['db-design', 'db-implementation'];
const skippableOf = (state) => ENGINES[engineOf(state)].skippable || DEFAULT_SKIPPABLE_STAGES;
const GENERIC_PROJECT_NAME = /^(workflow|project|application|app)(?:[-_ ]*(?:v)?\d+)?$/i;

const STATE_DIR = PATHS.stateDir;
const BACKUPS_DIR = 'backups';
const STATE_FILE = 'generation-state.json';
const ARTIFACTS_DIR = 'artifacts';

function slugify(value) {
  const slug = String(value || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return slug || 'project';
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

const REPEATABLE = new Set(['file', 'agentic-fallback']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      const value = next === undefined || next.startsWith('--') ? true : next;
      if (value !== true) i++;
      // --file (a document made of several files) and --agentic-fallback (the backup providers, in order) may be repeated;
      // every other option keeps its last value.
      args[key] = REPEATABLE.has(key) && key in args && value !== true ? [].concat(args[key], value) : value;
    } else {
      args._.push(tok);
    }
  }
  return args;
}

// ---- engine-aware stage helpers ----

const engineOf = (state) => state.engine;
const stagesOf = (state) => ENGINES[engineOf(state)].stages;

function stageInfo(state, stageId) {
  const stages = stagesOf(state);
  const idx = stages.findIndex((s) => s.id === stageId);
  if (idx === -1) {
    fail(`Unknown stage '${stageId}' for the ${engineOf(state)} engine. Valid stages: ${stages.map((s) => s.id).join(', ')}`);
  }
  return { idx, def: stages[idx] };
}

function isSatisfied(stageState) {
  return SATISFIED_STATUSES.includes(stageState.status);
}

// ---- signed approvals ----
// When Studio is installed it holds a private key (~/.orkest-studio/approval-key.pem, never in an agent's environment) and publishes the public
// half beside it. An approval is then valid only with Studio's signature over the stage, version, file hash, approver and time, so a person's
// "yes" has to pass through Studio's Approve button: the agent cannot write one with `approve --approved-by <name>`. Once a project has recorded
// a signed approval it stays in that mode. NOTHING in the state file decides whether signatures are required (the agent can write that file): the signed
// mode comes from Studio's own signed attestation of the project (<project>/.agents/studio-attestation.json) and from the presence of Studio's public key.
//   - a valid attestation: every approval needs Studio's signature (an older unsigned approval is reopened with `revoke-unsigned`, never accepted);
//   - a public key exists but no valid attestation (deleted, forged, copied): STRICT, every approval needs a signature, so deleting the attestation never helps;
//   - no public key anywhere: the check is off (a computer without Studio).
// This stops an agent that follows an injected instruction or invents an approval; it is not a sandbox, because an agent that can read the
// key file as the same operating-system user can still sign (Studio's guard refuses those reads).
// Where the key lives (a fixed system key wins over the environment) is defined once, in .claude/skills/orkest-core/scripts/signed_chat.js.
const signedChat = require('../signed_chat.js');
const approvalPubPath = () => signedChat.publicKeyFile();
// The central vault's signature on a production approval is checked offline against the public key Studio exported (.claude/skills/orkest-core/scripts/vault_trust.js).
const vaultTrust = require('../vault_trust.js');
// The register of the newest approval of each project and stage (.claude/skills/orkest-core/scripts/approval_heads.js): an older genuine approval cannot be set back after a newer one.
const approvalHeads = require('../approval_heads.js');
// The folder name is the project's identity (the state file's own slug is only checked against it), and the text is a JSON array so no field can move a boundary.
const folderSlug = (projectDir) => path.basename(path.resolve(projectDir));
// It also names the artifact path, its kind and the docs copy of the entry, the ENGINE (the state file's own `engine` picks the stage list and the model folders and is the agent's to write)
// and the upstream approvals this one stood on (stage, version, hash of every earlier document stage that was approved at signing time), so none of them can be edited or swapped afterwards.
// v3 text: no real v2 approval exists outside tests.
// v4 (a record with `seq`): the same facts, then the sequence number (the nonce), the hash of the previous approval's signature of the stage (the chain), the approver's role and the vault
// signature, always at the same four positions. A record without `seq` is the older v3 text, so deleting `seq` from a v4 record changes the signed text and the signature fails.
const approvalText = (projectDir, stageId, e, engine) => e.seq !== undefined
  ? JSON.stringify(['orkest-approval-v4', folderSlug(projectDir), stageId, e.version, e.sha256, e.approvedBy || '', e.approvedAt, e.path || '', e.kind || '', e.docs || '', engine || '', e.upstream || [], e.seq, e.prev || '', e.approverRole || '', e.vaultSig || ''])
  : JSON.stringify(['orkest-approval-v3', folderSlug(projectDir), stageId, e.version, e.sha256, e.approvedBy || '', e.approvedAt, e.path || '', e.kind || '', e.docs || '', engine || '', e.upstream || [], ...(e.vaultSig ? [e.vaultSig] : [])]);
const MAX_FUTURE_MS = 5 * 60 * 1000; // clock skew allowed between Studio's computer and this one
/** { on }: whether approvals of this project need Studio's signature. Every approval needs it: an unsigned approval is never grandfathered (`revoke-unsigned` reopens those). */
function signedMode(projectDir) {
  const att = signedChat.verifyAttestation(projectDir);
  if (att.ok) return { on: true, engine: att.engine };
  // A key (any attestation: deleted, forged or copied) means strict; so does an attestation file whose key has gone, which then blocks everything instead of switching the check off.
  return { on: signedChat.signedMode() || fs.existsSync(signedChat.attestationFile(projectDir)) };
}
// Studio's attestation names the engine; a state file that now names another one (the agent can write it) is refused, so the engine cannot be swapped to change which model folders count.
function enginePinProblem(state, projectDir) {
  const mode = signedMode(projectDir);
  if (mode.engine !== undefined && mode.engine !== engineOf(state)) return `Studio recorded this project as a '${mode.engine}' project, but its state file now says '${engineOf(state)}'`;
  return null;
}
// The earlier document stages this approval stands on, with the version and hash each had when the person signed. approvalProblem checks them again: when an upstream stage is approved
// again (a new version, so a new hash) the later stages go stale, and flipping one of them back to 'approved' by hand no longer opens anything.
function upstreamOf(state, idx) {
  const out = [];
  for (const d of stagesOf(state).slice(0, idx)) {
    if (d.kind !== 'document') continue;
    const s = state.stages[d.id];
    if (!s || s.status !== 'approved') continue;
    const ue = (s.versions || []).find((v) => v.version === s.currentVersion);
    if (ue && ue.sha256) out.push([d.id, ue.version, ue.sha256]);
  }
  return out;
}
function approvalPrivateKey(missing = 'Approvals are recorded by Studio when the person presses Approve. This command cannot approve on its own: press Approve in Studio.') {
  const crypto = require('crypto');
  const raw = process.env.ORKEST_APPROVAL_PRIVKEY;
  if (!raw) fail(missing);
  let priv;
  try { priv = crypto.createPrivateKey(Buffer.from(raw, 'base64').toString('utf-8')); } catch { fail('The approval key is not valid.'); }
  if (!fs.existsSync(approvalPubPath()) || crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }) !== fs.readFileSync(approvalPubPath(), 'utf-8')) fail('The approval key does not match the public key Studio published.');
  return priv;
}
function signApproval(state, projectDir, stageId, e) {
  return require('crypto').sign(null, Buffer.from(approvalText(projectDir, stageId, e, engineOf(state))), approvalPrivateKey()).toString('base64');
}
// ---- gap 2: a code stage is complete only when Studio recorded it ----
// A code stage has no person's approval, so its "complete" used to be one word in the state file, which the agent can write. Under Studio signatures it now needs a completion record that
// Studio signed AFTER the gate ran (engine.js complete / record-revision hold Studio's key only when Studio runs them), and the register of heads (approval_heads.js) must name it as the
// newest completion of the stage, so an older genuine one cannot be put back. The signature covers the project folder, stage, revision, sequence, chain, time, the gate and its file hash,
// the engine and the earlier stages it stands on (documents by version and hash, code stages by their own completion), so changing an upstream stage closes it too.
// Design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, section "Gap 2".
const completionText = (projectDir, stageId, c, engine) => JSON.stringify(['orkest-complete-v1', folderSlug(projectDir), stageId, c.revision, c.seq, c.prev || '', c.completedAt, c.gate || '', c.gateSha256 || '', c.inputSha256 || '', engine || '', c.upstream || []]);
const completionSigHash = (c) => approvalHeads.sha256Hex(c.sig);
const GATE_TRUST_FILE = path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'gate-trust.json');
const MAX_UPSTREAM = 200;
/**
 * The hash of the sources a stage's completion is bound to ('' when the stage is not bound). configuration/gate-trust.json `completionSources` maps a stage to a kind of
 * configuration/trusted-results.json (its roots and excluded folders are the ones the signed check runs use). The verifier compares with the CURRENT configuration, so deleting or
 * editing that file can only close a gate (a signed hash that no longer matches), never open one. Throws when the sources cannot be hashed (a link inside them).
 */
function inputHashOf(projectDir, stageId) {
  let kind = null;
  try {
    const map = JSON.parse(fs.readFileSync(GATE_TRUST_FILE, 'utf-8')).completionSources;
    if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, stageId) && typeof map[stageId] === 'string') kind = map[stageId];
  } catch { /* no binding is configured */ }
  return kind ? require('../trusted_results.js').sourcesHash(projectDir, kind) : '';
}
/** The configured gate of a code stage, as the engine's definition names it (never taken from the record). */
const gateOf = (state, stageId) => (ENGINES[engineOf(state)].completionGates || {})[stageId] || null;
const gateLabel = (gate) => (gate ? gate.script.join('/') : '');
/** Hash of the gate script's own file, kept in the signed record for the audit (it is not a check: the script lives in the repository the agent may edit). */
function gateFileSha(gate) {
  try { return require('crypto').createHash('sha256').update(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', ...gate.script))).digest('hex'); } catch { return ''; }
}
/** The earlier stages a completion stands on: approved documents as [id, version, file hash], completed code stages as [id, revision, hash of their completion signature]. */
function completionUpstreamOf(state, idx) {
  const out = [];
  for (const d of stagesOf(state).slice(0, idx)) {
    const s = state.stages[d.id];
    if (!s) continue;
    if (d.kind === 'document') {
      if (s.status !== 'approved') continue;
      const ue = (s.versions || []).find((v) => v.version === s.currentVersion);
      if (ue && ue.sha256) out.push([d.id, ue.version, ue.sha256]);
    } else if (s.completion && typeof s.completion.sig === 'string') out.push([d.id, s.completion.revision, completionSigHash(s.completion)]);
  }
  return out;
}
/** null when Studio recorded the current completion of this code stage and nothing it stands on has changed; else the plain reason. Fail closed on any doubt. */
function completionProblem(state, projectDir, stageId, st) {
  try {
    const c = st.completion;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return 'Studio did not record this completion';
    if (typeof c.sig !== 'string' || c.sig === '' || c.sig.length > 200) return 'the completion has no valid Studio signature';
    if (!Number.isSafeInteger(c.revision) || c.revision < 1 || !Number.isSafeInteger(c.seq) || c.seq < 1) return 'the completion record is not in the expected shape (its revision or sequence number)';
    if (typeof c.completedAt !== 'string' || (c.prev !== undefined && typeof c.prev !== 'string') || (c.gate !== undefined && typeof c.gate !== 'string')
      || (c.gateSha256 !== undefined && typeof c.gateSha256 !== 'string') || (c.inputSha256 !== undefined && typeof c.inputSha256 !== 'string') || !Array.isArray(c.upstream) || c.upstream.length > MAX_UPSTREAM) return 'the completion record is not in the expected shape';
    const crypto = require('crypto');
    if (!crypto.verify(null, Buffer.from(completionText(projectDir, stageId, c, engineOf(state))), crypto.createPublicKey(fs.readFileSync(approvalPubPath(), 'utf-8')), Buffer.from(c.sig, 'base64'))) return 'the Studio signature does not match the completion record';
    const when = Date.parse(c.completedAt);
    if (!Number.isFinite(when)) return 'the completion has no valid time';
    if (when > Date.now() + MAX_FUTURE_MS) return 'the completion is dated in the future';
    if ((c.gate || '') !== gateLabel(gateOf(state, stageId))) return 'the completion was recorded for another gate than the one this stage has';
    let inputNow;
    try { inputNow = inputHashOf(projectDir, stageId); } catch (e) { return `the sources this completion stands on cannot be checked (${String(e && e.message || e)})`; }
    if ((c.inputSha256 || '') !== inputNow) return 'the sources changed after Studio recorded this completion (or the binding configuration changed), so the stage must be completed again';
    if (c.revision !== (st.revisions || []).length) return 'the revision list does not match the completion (a revision was added or removed)';
    const reg = approvalHeads.load();
    if (reg.state === 'invalid') return `Studio's register of approvals cannot be trusted (${reg.reason})`;
    if (reg.state === 'absent') return "Studio's register of approvals is missing, so this completion cannot be checked";
    const head = reg.heads.get(approvalHeads.keyOf(folderSlug(projectDir), stageId));
    if (!head) return "Studio's register has no record of this completion";
    if (head.seq > c.seq) return `a newer completion of this stage (revision ${head.version}) was recorded by Studio, so this older one cannot stand again`;
    if (head.seq !== c.seq || head.version !== c.revision || head.sha256 !== approvalHeads.sha256Hex(completionText(projectDir, stageId, c, engineOf(state))) || head.sigHash !== completionSigHash(c)) return "Studio's register does not match this completion";
    for (const [upId, a, b] of c.upstream) {
      const up = state.stages[upId];
      if (!up) return `the earlier stage '${upId}' no longer exists`;
      const document = stagesOf(state).some((d) => d.id === upId && d.kind === 'document');
      const ue = document ? (up.versions || []).find((v) => v.version === up.currentVersion) : null;
      const now = document ? (ue && up.status === 'approved' ? [ue.version, ue.sha256] : null) : (up.completion && typeof up.completion.sig === 'string' ? [up.completion.revision, completionSigHash(up.completion)] : null);
      if (!now || now[0] !== a || now[1] !== b) return `the earlier stage '${upId}' is not what this completion was recorded on (it was approved or completed again, or changed), so this stage must be completed again`;
    }
    return null;
  } catch { return 'the completion could not be checked'; }
}
/** Signs the completion of `stageId` (its revision was just logged), records the head in Studio's register and returns the record. Only Studio's child process holds the key. */
function signCompletion(state, projectDir, stageId, idx, st, inputSha256) {
  const priv = approvalPrivateKey('Studio records the completion of a code stage when it runs this command; this process holds no Studio key.');
  const slug = folderSlug(projectDir);
  const reg = approvalHeads.load();
  if (reg.state === 'invalid') fail(`Studio's register of approvals cannot be trusted (${reg.reason}), so nothing was completed. Remove ${approvalHeads.registerFile()} and try again in Studio.`);
  const head = reg.state === 'ok' ? reg.heads.get(approvalHeads.keyOf(slug, stageId)) : undefined;
  const old = st.completion && typeof st.completion === 'object' ? st.completion : null;
  const gate = gateOf(state, stageId);
  const c = {
    revision: st.revisions.length,
    seq: 1 + Math.max(head ? head.seq : 0, old && Number.isSafeInteger(old.seq) ? old.seq : 0),
    prev: old && typeof old.sig === 'string' && old.sig ? completionSigHash(old) : '',
    completedAt: new Date().toISOString(),
    gate: gateLabel(gate),
    gateSha256: gate ? gateFileSha(gate) : '',
    inputSha256: inputSha256 || '',
    upstream: completionUpstreamOf(state, idx),
  };
  const text = completionText(projectDir, stageId, c, engineOf(state));
  c.sig = require('crypto').sign(null, Buffer.from(text), priv).toString('base64');
  try { approvalHeads.record({ slug, stage: stageId, version: c.revision, seq: c.seq, sha256: approvalHeads.sha256Hex(text), sigHash: completionSigHash(c), privateKey: priv }); } catch (e) { fail(String(e && e.message || e)); }
  return c;
}
/**
 * Runs the stage's gate (when it has one) and returns the hash of the sources it judged. The sources are hashed before and after: a change while the gate ran means the verdict is for
 * neither state, so nothing is recorded. Throws (fail) with a plain sentence.
 */
function runGateOver(projectDir, stageId, gate) {
  const bound = signedMode(projectDir).on;
  const hash = () => { try { return bound ? inputHashOf(projectDir, stageId) : ''; } catch (e) { return fail(`The sources of '${stageId}' cannot be hashed (${String(e && e.message || e)}), so its completion cannot be recorded.`); } };
  const before = hash();
  if (gate && !gatePasses(gate, projectDir)) return { passed: false, input: before };
  if (hash() !== before) fail(`The sources of '${stageId}' changed while its check ran, so the result belongs to neither state and nothing was recorded. Run it again.`);
  return { passed: true, input: before };
}
/**
 * Under Studio signatures the agent's `complete` / `record-revision` is handed to Studio (.claude/skills/orkest-core/scripts/studio_agent.js, through the agent route): Studio runs this same command with its key,
 * so the gate runs there and Studio signs the result. A process that already holds the key (Studio's child) does the work itself.
 */
function studioOwnsCompletion(projectDir) { return signedMode(projectDir).on && !process.env.ORKEST_APPROVAL_PRIVKEY; }
function handToStudio(action, args, projectDir, stageId) {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'studio_agent.js'), 'stage', action, '--project', path.resolve(projectDir), '--stage', stageId,
    ...(typeof args.summary === 'string' ? ['--summary', args.summary] : []), ...(typeof args.commit === 'string' ? ['--commit', args.commit] : [])], { encoding: 'utf-8' });
  process.stdout.write(r.stdout || '');
  process.stderr.write(r.stderr || '');
  process.exit(r.status === 0 ? 0 : 1);
}

// ---- skipping a stage needs a person ----
// A skippable stage (the database stages, an engine's `skippable` list) was skipped by one word in the state file, which the agent can write. Under Studio signatures a stage counts as
// skipped only when its state entry carries a skip record that Studio signed AFTER a person approved the skip in Studio (the route that runs `engine.js skip` with Studio's key and the
// person's name and role). The record binds the project folder, stage, a sequence number and chain (the register of heads, as for approvals and completions), the time, the person, their
// role, the reason the person saw, the engine and the earlier stages it stands on. The agent's own `skip` holds no key and is refused. Design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, "Skipping a stage".
const skipText = (projectDir, stageId, s, engine) => JSON.stringify(['orkest-skip-v1', folderSlug(projectDir), stageId, s.seq, s.prev || '', s.skippedAt, s.reason, s.skippedBy, s.skipperRole || '', engine || '', s.upstream || []]);
const skipSigHash = (s) => approvalHeads.sha256Hex(s.sig);
const MAX_SKIP_REASON = 500;
const MAX_SKIP_NAME = 200;
// eslint-disable-next-line no-control-regex -- the point is to refuse control characters
const SKIP_CONTROL = /[\u0000-\u001f\u007f]/;
const SKIP_ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
const plainText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max && !SKIP_CONTROL.test(v);
/** The earlier stages a skip stands on: skipped stages by their skip record, approved documents by version and file hash, completed code stages by their completion. */
function skipUpstreamOf(state, idx) {
  const out = [];
  for (const d of stagesOf(state).slice(0, idx)) {
    const s = state.stages[d.id];
    if (!s) continue;
    if (s.status === 'skipped') { if (s.skip && typeof s.skip.sig === 'string') out.push([d.id, s.skip.seq, skipSigHash(s.skip)]); continue; }
    if (d.kind === 'document') {
      if (s.status !== 'approved') continue;
      const ue = (s.versions || []).find((v) => v.version === s.currentVersion);
      if (ue && ue.sha256) out.push([d.id, ue.version, ue.sha256]);
    } else if (s.completion && typeof s.completion.sig === 'string') out.push([d.id, s.completion.revision, completionSigHash(s.completion)]);
  }
  return out;
}
/** What an earlier stage is now, in the same two-number form skipUpstreamOf records (null when it stands on nothing). */
function skipUpstreamNow(state, upId) {
  const up = state.stages[upId];
  if (!up) return null;
  if (up.status === 'skipped') return up.skip && typeof up.skip.sig === 'string' ? [up.skip.seq, skipSigHash(up.skip)] : null;
  if (stagesOf(state).some((d) => d.id === upId && d.kind === 'document')) {
    const ue = (up.versions || []).find((v) => v.version === up.currentVersion);
    return ue && up.status === 'approved' ? [ue.version, ue.sha256] : null;
  }
  return up.completion && typeof up.completion.sig === 'string' ? [up.completion.revision, completionSigHash(up.completion)] : null;
}
/** null when Studio recorded the current skip of this stage for a person and nothing it stands on has changed; else the plain reason. Fail closed on any doubt. */
function skipProblem(state, projectDir, stageId, st) {
  try {
    if (!skipAllowed(state, stageId)) return 'this stage cannot be skipped';
    const s = st.skip;
    if (!s || typeof s !== 'object' || Array.isArray(s)) return 'no person approved this skip in Studio, so it does not count';
    if (typeof s.sig !== 'string' || s.sig === '' || s.sig.length > 200) return 'the skip has no valid Studio signature';
    if (!Number.isSafeInteger(s.seq) || s.seq < 1) return 'the skip record is not in the expected shape (its sequence number)';
    if (typeof s.skippedAt !== 'string' || (s.prev !== undefined && typeof s.prev !== 'string') || !Array.isArray(s.upstream) || s.upstream.length > MAX_UPSTREAM
      || !plainText(s.reason, MAX_SKIP_REASON) || !plainText(s.skippedBy, MAX_SKIP_NAME) || (s.skipperRole !== undefined && (typeof s.skipperRole !== 'string' || !SKIP_ROLE.test(s.skipperRole)))) return 'the skip record is not in the expected shape';
    const crypto = require('crypto');
    if (!crypto.verify(null, Buffer.from(skipText(projectDir, stageId, s, engineOf(state))), crypto.createPublicKey(fs.readFileSync(approvalPubPath(), 'utf-8')), Buffer.from(s.sig, 'base64'))) return 'the Studio signature does not match the skip record';
    const when = Date.parse(s.skippedAt);
    if (!Number.isFinite(when)) return 'the skip has no valid time';
    if (when > Date.now() + MAX_FUTURE_MS) return 'the skip is dated in the future';
    if (st.skipReason !== s.reason) return 'the reason shown is not the reason the person approved';
    const reg = approvalHeads.load();
    if (reg.state === 'invalid') return `Studio's register of approvals cannot be trusted (${reg.reason})`;
    if (reg.state === 'absent') return "Studio's register of approvals is missing, so this skip cannot be checked";
    const head = reg.heads.get(approvalHeads.keyOf(folderSlug(projectDir), stageId));
    if (!head) return "Studio's register has no record of this skip";
    if (head.seq > s.seq) return 'a newer record of this stage was made in Studio, so this older skip cannot stand again';
    if (head.seq !== s.seq || head.version !== s.seq || head.sha256 !== approvalHeads.sha256Hex(skipText(projectDir, stageId, s, engineOf(state))) || head.sigHash !== skipSigHash(s)) return "Studio's register does not match this skip";
    for (const [upId, a, b] of s.upstream) {
      const now = skipUpstreamNow(state, upId);
      if (!now || now[0] !== a || now[1] !== b) return `the earlier stage '${upId}' is not what this skip was recorded on (it was approved, completed, skipped or changed again), so the skip must be approved again`;
    }
    return null;
  } catch { return 'the skip could not be checked'; }
}
/** Signs the skip of `stageId`, records the head in Studio's register and returns the record. Only Studio's child process holds the key. */
function signSkip(state, projectDir, stageId, idx, st, who) {
  const priv = approvalPrivateKey("A person approves skipping a stage in Studio, and Studio records it. This command cannot skip a stage on its own: ask the person to approve it in Studio.");
  const slug = folderSlug(projectDir);
  const reg = approvalHeads.load();
  if (reg.state === 'invalid') fail(`Studio's register of approvals cannot be trusted (${reg.reason}), so nothing was skipped. Remove ${approvalHeads.registerFile()} and skip again in Studio.`);
  const head = reg.state === 'ok' ? reg.heads.get(approvalHeads.keyOf(slug, stageId)) : undefined;
  let top = head ? head.seq : 0;
  for (const n of [st.skip && st.skip.seq, st.completion && st.completion.seq, ...(st.versions || []).map((v) => v.seq)]) if (Number.isSafeInteger(n) && n > top) top = n;
  const s = {
    seq: top + 1,
    prev: head ? head.sigHash : '',
    skippedAt: new Date().toISOString(),
    reason: who.reason,
    skippedBy: who.by,
    skipperRole: who.role,
    upstream: skipUpstreamOf(state, idx),
  };
  const text = skipText(projectDir, stageId, s, engineOf(state));
  s.sig = require('crypto').sign(null, Buffer.from(text), priv).toString('base64');
  try { approvalHeads.record({ slug, stage: stageId, version: s.seq, seq: s.seq, sha256: approvalHeads.sha256Hex(text), sigHash: skipSigHash(s), privateKey: priv }); } catch (e) { fail(String(e && e.message || e)); }
  return s;
}

/**
 * The central vault's part of an approval. null when it holds (or does not apply), else the plain reason.
 * - a verification file that is present but not valid: nothing production-class stands (fail closed);
 * - a record that carries a vault signature needs the verification file and a signature that checks offline (so removing the file never turns the check off);
 * - a stage Studio's file lists as production needs the vault signature.
 * With no verification file (no central vault) and no vault signature on the record nothing changes: local mode.
 */
function vaultProblem(projectDir, stageId, e) {
  const trust = vaultTrust.load();
  if (trust.state === 'invalid') return `${trust.reason}, so a production approval cannot be checked`;
  if (!e.vaultSig) return trust.state === 'central' && trust.productionStages.has(stageId) ? `the shared vault did not sign this production step ('${stageId}')` : null;
  if (trust.state !== 'central') return "this approval carries the shared vault's signature, but the vault's public key file is missing, so it cannot be checked";
  return vaultTrust.verifyApproval(trust, { slug: folderSlug(projectDir), stage: stageId, version: e.version, by: e.approvedBy || '', sha256: e.sha256 }, e.vaultSig) ? null : "the shared vault's signature does not match the approval";
}
/**
 * The register of heads (approval_heads.js): null when this approval is the newest Studio recorded for the stage, else the plain reason.
 * - a record with a sequence number needs a valid register whose head for this project and stage is exactly this approval (version, number, file hash, hash of its signature);
 * - a record made before sequence numbers stands only while the register has no head for the stage (the first new approval of the stage ends that);
 * - a register that is present but not valid closes everything (fail closed).
 */
function headsProblem(projectDir, stageId, e) {
  const reg = approvalHeads.load();
  if (reg.state === 'invalid') return `Studio's register of approvals cannot be trusted (${reg.reason})`;
  const head = reg.state === 'ok' ? reg.heads.get(approvalHeads.keyOf(folderSlug(projectDir), stageId)) : undefined;
  if (e.seq === undefined) return head ? `a newer approval of this stage (version ${head.version}) was recorded by Studio after this older one, so this one cannot stand again` : null;
  if (reg.state === 'absent') return "Studio's register of approvals is missing, so this approval cannot be checked";
  if (!head) return "Studio's register has no record of this approval";
  if (head.seq === e.seq && head.version === e.version && head.sha256 === e.sha256 && head.sigHash === approvalHeads.sha256Hex(e.approvalSig)) return null;
  return head.seq > e.seq ? `a newer approval of this stage (version ${head.version}) was recorded by Studio, so this older approval cannot stand again` : "Studio's register does not match this approval";
}
/** An approval stands when Studio signed exactly this folder, stage, version, file hash, approver and time, and the artifact on disk still has that hash. */
// The entry that counts is the CURRENT version's, and it must itself be 'approved': a stage status of 'approved' written by hand over a version nobody approved opens nothing.
// A model version also needs the live model files to be exactly the saved ones, and the plan copy people read (docs/) to be what was approved.
// Returns null when the approval stands, or the plain reason it does not.
// KNOWN LIMITS (they cannot be closed from inside the agent's shell, because nothing there shows that a newer approval ever existed):
//   - resurrecting an OLDER signed approval by editing status/currentVersion is closed by the register of heads (approval_heads.js, headsProblem): only the newest approval Studio recorded stands. What stays open is an agent that can write
//     Studio's own folder (it could put back an older genuine copy of the register): that is the same-user limit above;
//   - the audit chain is not keyed, and prune-versions --renumber, revoke-unsigned or a missing lock can only close gates (denial of service), never open one;
//   - an engine swap together with deleting the attestation lets Studio re-attest the swapped engine, but every existing approval is signed with the original engine, so none of them stands.
// A stage kept by the impact-based cascade (its model contract did not change) still names the old upstream hash: under signed approvals it must be approved again.
function approvalProblem(state, projectDir, stageId, st) {
  const e = (st.versions || []).find((v) => v.version === st.currentVersion);
  if (!e || e.status !== 'approved') return 'the current version was never approved';
  if (!e.sha256 || !fs.existsSync(approvalPubPath())) return 'no approval of the file on disk';
  if (state.projectSlug && state.projectSlug !== folderSlug(projectDir)) return 'the state names another project than this folder';
  const pin = enginePinProblem(state, projectDir);
  if (pin) return pin;
  try {
    const abs = path.join(projectDir, ...String(e.path).split('/'));
    if (hashArtifact(abs) !== e.sha256) return 'the file changed after it was approved';
    if (!e.approvalSig || typeof e.approvalSig !== 'string') return 'the approval has no Studio signature';
    if (e.seq !== undefined && !(Number.isSafeInteger(e.seq) && e.seq >= 1)) return 'the approval record is not in the expected shape (its sequence number)';
    const crypto = require('crypto');
    if (!crypto.verify(null, Buffer.from(approvalText(projectDir, stageId, e, engineOf(state))), crypto.createPublicKey(fs.readFileSync(approvalPubPath(), 'utf-8')), Buffer.from(e.approvalSig, 'base64'))) return 'the Studio signature does not match the record';
    const vault = vaultProblem(projectDir, stageId, e);
    if (vault) return vault;
    const when = Date.parse(e.approvedAt);
    if (!Number.isFinite(when)) return 'the approval has no valid time';
    if (when > Date.now() + MAX_FUTURE_MS) return 'the approval is dated in the future';
    const head = headsProblem(projectDir, stageId, e);
    if (head) return head;
    if (e.docs) {
      const docs = path.join(projectDir, ...String(e.docs).split('/'));
      // A copy that was recorded and is gone is a change too (deleting it must not open the gate).
      if (!fs.existsSync(docs)) return `the plan copy ${e.docs} is missing`;
      if (hashArtifact(docs) !== e.sha256) return `the plan copy ${e.docs} was edited after the approval`;
    }
    // The signed upstream approvals must still be the current ones (the signature above covers the list).
    for (const [upId, upVersion, upSha] of e.upstream || []) {
      const up = state.stages[upId];
      const ue = up && (up.versions || []).find((v) => v.version === up.currentVersion);
      if (!ue || ue.version !== upVersion || ue.sha256 !== upSha) return `the earlier stage '${upId}' is not the version this approval was given on (it was approved again or changed), so this stage must be approved again`;
    }
    // Whether this is a models stage comes from the engine's definition of the stage, never from the entry's own `kind` (the agent can delete or change that field).
    const cfg = modelConfig(state, stageId);
    if (cfg) {
      if (e.kind !== 'models') {
        // The one exception: an engine whose models stage was saved as a single file because no model files existed then (legacyWhenEmpty); no model file may exist now either.
        if (!(cfg.legacyWhenEmpty && liveModelFiles(projectDir, cfg).length === 0 && modelLinks(projectDir, cfg).length === 0)) return 'the saved model files cannot be checked (the record does not say it holds model files)';
      } else {
        const manifest = readManifestAt(path.join(abs, 'MANIFEST.json'));
        if (!manifest || !Array.isArray(manifest.files)) return 'the saved model files cannot be checked';
        // The manifest sits outside the bundle hash: it must agree with the saved files, which the hash covers (modelDrift also requires it to list exactly the saved files).
        for (const f of manifest.files) if (!fs.existsSync(path.join(abs, ...String(f.snapshot).split('/'))) || sha256(path.join(abs, ...String(f.snapshot).split('/'))) !== f.sha256) return `the record of the saved model ${f.path} does not match the saved file`;
        const drift = modelDrift(projectDir, cfg, manifest, abs);
        if (drift.length) return `the live model files changed after the approval: ${drift.join(', ')}`;
      }
    } else if (e.kind === 'models') return 'the saved model files cannot be checked';
    return null;
  } catch { return 'the approval could not be checked'; }
}
const approvalValid = (state, projectDir, stageId, st) => approvalProblem(state, projectDir, stageId, st) === null;

// A document stage in signed mode is satisfied only by a signed approval of the file on disk. 'complete' is for code stages; a document stage is
// 'skipped' only where the engine's own definition lets that stage be skipped (the database stages by default, an engine's `skippable` list, or a stage the
// engine gained after the project began, which loadState records as skipped itself).
function skipAllowed(state, stageId) {
  const eng = ENGINES[engineOf(state)];
  return skippableOf(state).includes(stageId) || (eng.lateStages || []).includes(stageId);
}

function blockingStage(state, idx, projectDir) {
  const pin = enginePinProblem(state, projectDir);
  if (pin) return { id: 'engine', status: pin };
  const stages = stagesOf(state);
  const mode = signedMode(projectDir);
  for (let i = 0; i < idx; i++) {
    const st = state.stages[stages[i].id];
    if (!isSatisfied(st)) return { id: stages[i].id, status: st.status };
    if (!mode.on) continue;
    if (st.status === 'skipped') {
      const why = skipProblem(state, projectDir, stages[i].id, st);
      if (why) return { id: stages[i].id, status: `skipped, but ${why}` };
      continue;
    }
    if (stages[i].kind === 'code') {
      if (st.status === 'complete') {
        const why = completionProblem(state, projectDir, stages[i].id, st);
        if (why) return { id: stages[i].id, status: `marked complete, but ${why}` };
      }
      continue;
    }
    if (st.status === 'complete') return { id: stages[i].id, status: 'marked complete, but a document stage is satisfied only by an approval' };
    if (st.status === 'skipped' && !skipAllowed(state, stages[i].id)) return { id: stages[i].id, status: 'skipped, but this stage cannot be skipped' };
    if (st.status === 'approved') {
      const why = approvalProblem(state, projectDir, stages[i].id, st);
      if (why) return { id: stages[i].id, status: `approved without a valid Studio signature for the file on disk (${why})` };
    }
  }
  return null;
}

// ---- impact-based staleness (model stage only) ----
// A downstream stage records, when it is approved or completed, the model version it was built on and the sha256 of that version's
// contract (`consumes`, see model-contract.js). When the model stage changes, the contract of that version is compared with the new one
// and a stage goes stale only if a category it consumes changed. Anything that cannot be decided (no record, a record that does not match
// the saved version, a partial or missing snapshot, a file that does not parse, an engine without a contract reader) falls back to
// marking the stage stale, exactly as before. No gate is weakened: this only ever keeps a stage that provably consumed nothing that changed.
const CONTRACT_ENGINES = new Set(['camunda', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
const CONTRACT_MODEL_STAGE = 'bpmn';
const STAGE_CONSUMES = {
  'backend-plan': CONTRACT_CATEGORIES,
  'backend-implementation': CONTRACT_CATEGORIES,
  'db-design': ['processes', 'variables', 'other'],
  'db-implementation': ['processes', 'variables', 'other'],
  'frontend-ui': ['processes', 'forms', 'variables', 'messages', 'other'],
  security: CONTRACT_CATEGORIES,
};
// A stage that is not listed (a new one) consumes everything.
const consumedCategories = (stageId) => STAGE_CONSUMES[stageId] || CONTRACT_CATEGORIES;

// The contract of one saved version of the model stage. Throws (with the reason) when it cannot be read with certainty.
function versionContract(projectDir, state, version) {
  const entry = state.stages[CONTRACT_MODEL_STAGE].versions.find((v) => v.version === version);
  if (!entry) throw new Error(`model version ${version} is not recorded`);
  if (entry.kind !== 'models') throw new Error(`model version ${version} has no saved model files`);
  const manifest = readManifest(projectDir, entry);
  if (!manifest) throw new Error(`the manifest of model version ${version} is missing`);
  if (manifest.partial === true) throw new Error(`model version ${version} was saved partially (${manifest.note || 'only the main process'})`);
  const files = manifest.files.map((f) => {
    const abs = path.join(projectDir, entry.path, ...f.snapshot.split('/'));
    if (!fs.existsSync(abs)) throw new Error(`${f.path} of model version ${version} is missing from its snapshot`);
    if (sha256(abs) !== f.sha256) throw new Error(`${f.path} of model version ${version} no longer matches its recorded hash`);
    return { path: f.path, text: fs.readFileSync(abs) };
  });
  const contract = contractOf(files);
  return { version, contract, sha: contractSha256(contract) };
}

// Called when a downstream stage is approved or completed: remembers which approved model version, and which contract, it was built on.
function recordConsumption(projectDir, state, stageId) {
  if (!CONTRACT_ENGINES.has(engineOf(state))) return;
  const stages = stagesOf(state);
  const modelIdx = stages.findIndex((s) => s.id === CONTRACT_MODEL_STAGE);
  const idx = stages.findIndex((s) => s.id === stageId);
  if (modelIdx === -1 || idx <= modelIdx) return;
  const st = state.stages[stageId];
  const model = state.stages[CONTRACT_MODEL_STAGE];
  const entry = model && model.versions.find((v) => v.status === 'approved');
  try {
    if (!entry) throw new Error('no approved model version');
    const c = versionContract(projectDir, state, entry.version);
    st.consumes = { stage: CONTRACT_MODEL_STAGE, version: entry.version, contractSchema: CONTRACT_SCHEMA, contractSha256: c.sha, recordedAt: new Date().toISOString() };
  } catch {
    delete st.consumes; // unknown: a later change marks this stage stale, as before
  }
}

const STALE_ALL_TEXT = (reasonStageId, version) => `Upstream stage '${reasonStageId}' changed to v${version}; this artifact needs regeneration and re-review before it can be relied on.`;

function cascadeStale(state, fromIdx, reasonStageId, version) {
  const stages = stagesOf(state);
  const marked = [];
  for (let i = fromIdx + 1; i < stages.length; i++) {
    const dst = state.stages[stages[i].id];
    if (dst.status === 'approved' || dst.status === 'complete') {
      dst.status = 'stale';
      dst.staleReason = STALE_ALL_TEXT(reasonStageId, version);
      marked.push(stages[i].id);
    }
  }
  return marked;
}

const AUDIT_ITEM_CAP = 200;
const SHOWN_ITEMS = 6;

// Impact-based cascade for a change of the model stage. Returns { marked, kept, mode, changed, fallback }.
function cascadeModelImpact(projectDir, state, fromIdx, reasonStageId, version) {
  const stages = stagesOf(state);
  const cache = new Map();
  const load = (v) => { if (!cache.has(v)) cache.set(v, versionContract(projectDir, state, v)); return cache.get(v); };
  let next = null;
  let nextWhy = null;
  try { next = load(version); } catch (e) { nextWhy = `the new model version cannot be compared (${e.message})`; }
  const marked = [];
  const kept = [];
  const fallback = [];
  const changedAll = {};
  for (let i = fromIdx + 1; i < stages.length; i++) {
    const id = stages[i].id;
    const dst = state.stages[id];
    if (dst.status !== 'approved' && dst.status !== 'complete') continue;
    const cons = dst.consumes;
    let why = nextWhy;
    let diff = null;
    if (!why) {
      if (!cons || cons.stage !== reasonStageId || cons.contractSchema !== CONTRACT_SCHEMA || !Number.isInteger(cons.version)) why = 'it has no record of the model contract it was built on';
      else {
        try {
          const prev = load(cons.version);
          if (prev.sha !== cons.contractSha256) throw new Error(`the recorded contract does not match saved model version ${cons.version}`);
          diff = diffContracts(prev.contract, next.contract);
        } catch (e) { why = e.message; }
      }
    }
    if (why) {
      dst.status = 'stale';
      dst.staleReason = `${STALE_ALL_TEXT(reasonStageId, version)} (What it consumed from the model could not be compared, so it is treated as affected: ${why}.)`;
      marked.push(id);
      fallback.push({ stage: id, why });
      continue;
    }
    const items = [];
    for (const cat of consumedCategories(id)) for (const it of diff[cat] || []) { items.push(it); (changedAll[cat] = changedAll[cat] || new Set()).add(it); }
    if (items.length === 0) {
      dst.consumes = { ...cons, version, contractSha256: next.sha, recordedAt: new Date().toISOString() };
      kept.push(id);
      continue;
    }
    const isStruct = (x) => x.slice(1).startsWith('struct:');
    const readable = items.filter((x) => !isStruct(x)).concat(items.filter(isStruct));
    const shown = readable.slice(0, SHOWN_ITEMS).join(', ');
    dst.status = 'stale';
    dst.staleReason = `Upstream stage '${reasonStageId}' changed to v${version} and what this stage consumed from it changed (${shown}${readable.length > SHOWN_ITEMS ? `, and ${readable.length - SHOWN_ITEMS} more` : ''}); update the files that use these items and re-review. + added, - removed, ~ changed.`;
    marked.push(id);
  }
  const changed = {};
  let budget = AUDIT_ITEM_CAP;
  for (const cat of Object.keys(changedAll)) { const arr = [...changedAll[cat]].sort().slice(0, Math.max(budget, 0)); budget -= arr.length; changed[cat] = arr; }
  const mode = fallback.length === 0 ? 'impact' : fallback.length === marked.length && kept.length === 0 ? 'all' : 'mixed';
  return { marked, kept, mode, changed, fallback };
}

// Marks downstream work stale and puts the cascade on the audit trail (it is part of who changed what).
// `impact: true` (a change of the model stage of an engine that has a contract reader) keeps the stages that consumed nothing that changed.
function cascade(projectDir, state, fromIdx, reasonStageId, version, { impact = false } = {}) {
  if (impact && CONTRACT_ENGINES.has(engineOf(state)) && reasonStageId === CONTRACT_MODEL_STAGE) {
    const r = cascadeModelImpact(projectDir, state, fromIdx, reasonStageId, version);
    if (r.marked.length || r.kept.length) {
      auditAppend(projectDir, {
        event: 'stale-cascade', stage: reasonStageId, version: String(version), staleStages: r.marked, keptStages: r.kept, mode: r.mode,
        reason: r.mode === 'impact' ? 'contract diff: only stages that consume a changed item were marked' : 'contract diff could not be computed for every stage: those were marked stale, as for any upstream change',
        changedItems: r.changed, ...(r.fallback.length ? { fallback: r.fallback } : {}),
      });
    }
    return;
  }
  const marked = cascadeStale(state, fromIdx, reasonStageId, version);
  if (marked.length) auditAppend(projectDir, { event: 'stale-cascade', stage: reasonStageId, version: String(version), staleStages: marked, mode: 'all', reason: 'upstream change, no contract diff applies' });
}

function failIfBlocked(state, idx, stageId, action, projectDir) {
  const blocker = blockingStage(state, idx, projectDir);
  if (blocker) {
    fail(`Stage '${blocker.id}' is not yet approved/complete (status: ${blocker.status}); '${stageId}' cannot ${action}.`);
  }
}

// ---- artifact validation (engine/stage specific) ----

const bpmnArtifactValidator = (resourcesDir) => (projectDir, filePath) => {
  if (path.extname(filePath).toLowerCase() !== '.bpmn') {
    fail("Stage 'bpmn' accepts only a deployable .bpmn XML file; Markdown is not a BPMN artifact");
  }
  const resolvedFile = path.resolve(filePath);
  const resourcesRoot = path.resolve(projectDir, ...resourcesDir);
  const relative = path.relative(resourcesRoot, resolvedFile);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    fail(`BPMN must be stored under ${resourcesRoot}; received ${resolvedFile}`);
  }
  const xml = fs.readFileSync(resolvedFile, 'utf-8').replace(/^\ufeff/, '');
  if (/```|^\s*#{1,6}\s/m.test(xml)) {
    fail("Stage 'bpmn' received Markdown/fenced content instead of raw BPMN XML");
  }
  if (!/^\s*(?:<\?xml[^>]*>\s*)?<[^>]*definitions\b/i.test(xml) || !/<[^>]*process\b/i.test(xml)) {
    fail("Stage 'bpmn' file must contain BPMN definitions and a process element");
  }
};

const ARTIFACT_VALIDATORS = {
  camunda: { bpmn: bpmnArtifactValidator([PATHS.resourcesDir]) },
  'pega-camunda8': { bpmn: bpmnArtifactValidator([PATHS.resourcesDir]) },
  // Camunda 7: the Spring Boot application auto-deploys every process on its classpath.
  camunda7: { bpmn: bpmnArtifactValidator(C7_MODEL_ROOT_PARTS) },
  'pega-camunda7': { bpmn: bpmnArtifactValidator(C7_MODEL_ROOT_PARTS) },
};

// ---- state persistence ----

const statePath = (projectDir) => path.join(projectDir, STATE_DIR, STATE_FILE);

function readStateFile(projectDir) {
  const p = statePath(projectDir);
  if (!fs.existsSync(p)) {
    fail(`No generation state found at ${p}. Run 'init --project ${projectDir} --engine <${Object.keys(ENGINES).join('|')}>' first.`);
  }
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    return fail(`${p} is not valid JSON (${e.message}).`);
  }
}

// Refuses a file this engine version does not understand. A legacy file (no schemaVersion) is never interpreted here.
function loadState(projectDir) {
  const p = statePath(projectDir);
  const state = readStateFile(projectDir);
  if (state.schemaVersion === undefined) {
    fail(`${p} is a legacy state file (it has no schemaVersion), so no command will read it as is. Convert it explicitly first: node .claude/skills/orkest-core/scripts/generation-state/engine.js migrate-state --project ${projectDir} [--dry-run]`);
  }
  if (!Number.isInteger(state.schemaVersion) || state.schemaVersion < 1) fail(`${p} has an invalid schemaVersion (${JSON.stringify(state.schemaVersion)}).`);
  if (state.schemaVersion > CURRENT_SCHEMA_VERSION) {
    fail(`${p} has schemaVersion ${state.schemaVersion}, newer than this engine understands (${CURRENT_SCHEMA_VERSION}). Update the Orkest-AI tools; the file is left untouched.`);
  }
  if (!ENGINES[state.engine]) fail(`Unknown engine '${state.engine}' in ${p}`);
  addLateStages(state, projectDir);
  return state;
}

// A stage the engine gained after this project was started (`lateStages`) is recorded as skipped, so the project carries on as it was
// and nothing is held up by work that did not exist when it began. Written to the file the next time the state is saved.
function addLateStages(state, projectDir) {
  const eng = ENGINES[state.engine];
  for (const id of eng.lateStages || []) {
    if (state.stages && !state.stages[id]) {
      const def = eng.stages.find((x) => x.id === id);
      // Under Studio's signatures a stage that is missing is never taken as skipped (deleting it would open the gate): it is re-created as not started and blocks.
      if (signedMode(projectDir).on) state.stages[id] = { kind: def.kind, status: 'not_started', currentVersion: 0, versions: [], revisions: [] };
      else state.stages[id] = { kind: def.kind, status: 'skipped', currentVersion: 0, versions: [], revisions: [], skipReason: 'This stage was added after the project was started.' };
    }
  }
}

// Why a state would be unsafe to use, as a list (empty when it validates). Used by migrate-state on its result.
function validateState(state) {
  const problems = [];
  const eng = ENGINES[state.engine];
  if (!eng) return [`unknown engine '${state.engine}'`];
  if (state.schemaVersion !== CURRENT_SCHEMA_VERSION) problems.push(`schemaVersion is ${state.schemaVersion}, expected ${CURRENT_SCHEMA_VERSION}`);
  if (!state.projectSlug) problems.push('projectSlug is missing');
  if (!state.stages || typeof state.stages !== 'object') return [...problems, 'stages is missing'];
  const ids = eng.stages.map((x) => x.id);
  for (const id of Object.keys(state.stages)) if (!ids.includes(id)) problems.push(`stage '${id}' does not exist for the ${state.engine} engine`);
  for (const def of eng.stages) {
    const st = state.stages[def.id];
    if (!st) { problems.push(`stage '${def.id}' is missing`); continue; }
    if (!STAGE_STATUSES.includes(st.status)) problems.push(`stage '${def.id}' has unknown status '${st.status}'`);
    if (st.kind !== def.kind) problems.push(`stage '${def.id}' has kind '${st.kind}', expected '${def.kind}'`);
    if (!Array.isArray(st.versions) || !Array.isArray(st.revisions)) problems.push(`stage '${def.id}' needs versions and revisions lists`);
  }
  return problems;
}

function saveState(projectDir, state) {
  state.schemaVersion = CURRENT_SCHEMA_VERSION;
  state.updatedAt = new Date().toISOString();
  const p = statePath(projectDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(state, null, 2) + '\n', 'utf-8');
}

function requireProject(args) {
  const p = args.project || (args._[1] && !args._[1].startsWith('-') ? args._[1] : null);
  if (!p) fail('--project <path> is required');
  return p;
}

function requireStage(args) {
  const s = args.stage || (args._[2] && !args._[2].startsWith('-') ? args._[2] : null);
  if (!s) fail('--stage <id> is required');
  return s;
}

function logRevision(st, summary, commit) {
  st.revisions.push({ revision: st.revisions.length + 1, at: new Date().toISOString(), summary, commit: commit || null });
}

// ---- audit trail: append-only, hash-chained (each line holds the hash of the line before it) ----

const AUDIT_FILE = 'audit-log.jsonl';
const auditPath = (projectDir) => path.join(projectDir, STATE_DIR, AUDIT_FILE);
const entryHash = (e) => require('crypto').createHash('sha256').update(JSON.stringify(e)).digest('hex');
const machineUser = () => { try { return require('os').userInfo().username; } catch { return 'unknown'; } };

function readAudit(projectDir) {
  const p = auditPath(projectDir);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Only ever appends; no command rewrites or deletes a line. Editing a line by hand breaks the chain, which `audit` reports.
function auditAppend(projectDir, fields) {
  const prior = readAudit(projectDir);
  const prev = prior.length ? prior[prior.length - 1].hash : null;
  const base = { seq: prior.length + 1, at: new Date().toISOString(), machineUser: machineUser(), ...fields, prevHash: prev };
  fs.mkdirSync(path.join(projectDir, STATE_DIR), { recursive: true });
  fs.appendFileSync(auditPath(projectDir), JSON.stringify({ ...base, hash: entryHash(base) }) + '\n', 'utf-8');
}

// Returns the problems in the chain (empty when intact).
function verifyAudit(entries) {
  const problems = [];
  entries.forEach((e, i) => {
    const { hash, ...base } = e;
    if (e.seq !== i + 1) problems.push(`line ${i + 1}: sequence number is ${e.seq}`);
    if (e.prevHash !== (i ? entries[i - 1].hash : null)) problems.push(`line ${i + 1}: does not follow the line before it`);
    if (hash !== entryHash(base)) problems.push(`line ${i + 1}: content does not match its hash (edited)`);
  });
  return problems;
}

// Who approves: --approved-by, else ORKEST_APPROVER. With neither, the approval is recorded as unattributed (the agent that runs `approve`
// after the person said yes in chat does not always know the name) unless ORKEST_REQUIRE_APPROVER=1 or --require-approver makes it a refusal.
function resolveApprover(args) {
  let by = args['approved-by'];
  let source = 'flag';
  if (by === undefined) { by = process.env.ORKEST_APPROVER; source = 'env'; }
  if (by === true) fail('--approved-by needs the name of the person who approved');
  if (by !== undefined && by !== '') {
    by = String(by).trim();
    if (by.length > 120 || !/[\p{L}\p{N}]/u.test(by)) fail('--approved-by must name a person (letters or digits, at most 120 characters)');
    return { by, source };
  }
  if (args['require-approver'] || process.env.ORKEST_REQUIRE_APPROVER === '1') fail('An approval must name the person who approved: give --approved-by "<name>" (or set ORKEST_APPROVER).');
  return { by: null, source: 'unattributed' };
}

// One hash for an artifact: the file, or for a bundle the files in it (not MANIFEST.json) by name and content.
function hashArtifact(abs) {
  if (!fs.statSync(abs).isDirectory()) return sha256(abs);
  const h = require('crypto').createHash('sha256');
  for (const f of walkFiles(abs)) if (f.rel !== 'MANIFEST.json') h.update(`${f.rel.split(path.sep).join('/')}\0${sha256(f.abs)}\n`);
  return h.digest('hex');
}

// ---- commands ----

// The version belongs to engines that declare `versions`; it must be one of them and is refused elsewhere. A build (camunda) REQUIRES it:
// the person chose it in Studio, so it is never replaced by the table's default. Only migration, which has its own target, keeps the default.
const VERSION_REQUIRED = new Set(['camunda', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
function resolveEngineVersion(args, engine) {
  const { versions, defaultVersion } = ENGINES[engine];
  if (!versions) {
    if (args['engine-version'] !== undefined) {
      const owners = Object.keys(ENGINES).filter((e) => ENGINES[e].versions).join(', ');
      fail(`--engine-version applies only to the ${owners} engine, not '${engine}'`);
    }
    return null;
  }
  const requested = args['engine-version'];
  if (requested === undefined) {
    if (VERSION_REQUIRED.has(engine)) fail(`--engine-version <${versions.join('|')}> is required for the ${engine} engine; use the Camunda version chosen for the project, none is assumed`);
    return defaultVersion;
  }
  if (!versions.includes(requested)) fail(`--engine-version <${versions.join('|')}> expected for the ${engine} engine`);
  return requested;
}

// State files written before versions existed read as the engine's default version.
const engineVersionOf = (state) => {
  const { defaultVersion } = ENGINES[engineOf(state)];
  return defaultVersion === undefined ? null : state.engineVersion || defaultVersion;
};

// The runtime belongs to engines that declare `runtimes` (Kogito: quarkus or spring-boot); it is refused elsewhere.
function resolveRuntime(args, engine) {
  const { runtimes } = ENGINES[engine];
  const given = args.runtime !== undefined || args['runtime-reason'] !== undefined;
  if (!runtimes) {
    if (given) fail(`--runtime applies only to the ${Object.keys(ENGINES).filter((e) => ENGINES[e].runtimes).join(', ')} engine, not '${engine}'`);
    return null;
  }
  if (args.runtime === undefined) {
    if (args['runtime-reason'] !== undefined) fail('--runtime-reason needs --runtime');
    return null;
  }
  if (!runtimes.includes(args.runtime)) fail(`--runtime <${runtimes.join('|')}> expected for the ${engine} engine`);
  const out = { runtime: args.runtime };
  if (typeof args['runtime-reason'] === 'string') out.runtimeReason = args['runtime-reason'];
  return out;
}

// ---- the agentic option: provider, model and the NAME of the secret that holds the key (never the key itself) ----

const AGENTIC_FLAGS = ['agentic', 'agentic-provider', 'agentic-model', 'agentic-secret-name', 'agentic-base-url', 'agentic-fallback', 'agentic-api-key'];
const MAX_AGENTIC_PROVIDERS = 4;
// A key pasted into the secret-name field: a well known key prefix, or a long unbroken run of letters and digits that mixes lower case and digits.
const looksLikeKey = (name) => /^(?:(?:sk|gsk|pk|rk|xai|ghp|gho)[-_][A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,})$/.test(name) || (/[A-Za-z0-9]{24,}/.test(name) && /\d/.test(name) && /[a-z]/.test(name));
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const versionParts = (v) => String(v).split('.').map(Number);
const versionBefore = (a, b) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
};

function validBaseUrl(value) {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

function resolveAgentic(args, engine, engineVersion) {
  const given = AGENTIC_FLAGS.filter((f) => args[f] !== undefined);
  const option = (ENGINES[engine].options || {}).agentic;
  if (!option) {
    if (given.length) {
      const owners = Object.keys(ENGINES).filter((e) => (ENGINES[e].options || {}).agentic).join(', ');
      fail(`--agentic options apply only to the ${owners} engine, not '${engine}'`);
    }
    return null;
  }
  if (args['agentic-api-key'] !== undefined) fail('An API key is never stored or passed here. Give --agentic-secret-name (the NAME of the environment variable that holds it) instead.');
  if (args.agentic === undefined) {
    if (given.length) fail('--agentic <yes|no> is required when other --agentic options are given');
    return null;
  }
  if (args.agentic !== 'yes' && args.agentic !== 'no') fail('--agentic <yes|no> expected');
  if (args.agentic === 'no') {
    if (given.length > 1) fail('--agentic-provider, --agentic-model, --agentic-secret-name and --agentic-base-url are allowed only with --agentic yes');
    return { enabled: false };
  }
  if (option.minVersion && engineVersion && versionBefore(engineVersion, option.minVersion)) {
    fail(`The AI Agent connector needs Camunda ${option.minVersion} or newer; this project is on ${engineVersion}. Choose a newer Camunda version or --agentic no.`);
  }
  return resolveProviders(args);
}

// The providers of an agentic workflow from --agentic-provider/-model/-secret-name/-base-url and any --agentic-fallback.
function resolveProviders(args) {
  const entry = providerEntry({ provider: args['agentic-provider'], model: args['agentic-model'], secretName: args['agentic-secret-name'], baseUrl: args['agentic-base-url'] }, {
    provider: `--agentic-provider <${LLM_PROVIDERS.map((p) => p.id).join('|')}> is required with --agentic yes`,
    model: '--agentic-model <model id> is required (letters, digits and . _ : / @ + - only, up to 200 characters)',
    secretName: '--agentic-secret-name must be an environment variable name: letters, digits and underscores, not starting with a digit',
    baseUrl: '--agentic-base-url must be an http(s) address without a user name, password or query',
  });
  const backups = [].concat(args['agentic-fallback'] === undefined ? [] : args['agentic-fallback']).map((spec, i) => fallbackEntry(spec, i + 1));
  const providers = [entry, ...backups];
  if (providers.length > MAX_AGENTIC_PROVIDERS) fail(`A workflow can use at most ${MAX_AGENTIC_PROVIDERS} model providers (the primary and ${MAX_AGENTIC_PROVIDERS - 1} backups); ${providers.length} were given`);
  const seen = new Set();
  for (const p of providers) {
    if (seen.has(p.secretName)) fail(`The secret name ${p.secretName} is already used by another provider; each provider needs its own environment variable`);
    seen.add(p.secretName);
  }
  // Entry 0 is the primary; provider, model, secretName and baseUrl stay as an alias of it for readers that predate backups.
  return { enabled: true, ...entry, providers };
}

// One provider, checked the same way for the primary and every backup. `messages` carries the wording for each failed field.
// Only names are kept: the secret name is an environment variable NAME, never a key.
function providerEntry(given, messages) {
  const provider = LLM_PROVIDERS.find((p) => p.id === given.provider);
  if (!provider) fail(messages.provider);
  const model = given.model;
  if (typeof model !== 'string' || !MODEL_ID.test(model)) fail(messages.model);
  const secretName = given.secretName === undefined ? provider.secretName : given.secretName;
  if (typeof secretName !== 'string' || !ENV_NAME.test(secretName)) fail(messages.secretName);
  if (looksLikeKey(secretName)) fail(`${messages.secretName.split(':')[0]}: that looks like a key, not a name. Give the NAME of an environment variable and keep the key in your environment.`);
  const result = { provider: provider.id, model, secretName };
  const baseUrl = given.baseUrl === undefined ? provider.baseUrl : given.baseUrl;
  if (baseUrl !== null) {
    if (typeof baseUrl !== 'string' || !validBaseUrl(baseUrl)) fail(messages.baseUrl);
    if (provider.camundaProvider === 'openai-compatible' || given.baseUrl !== undefined) result.baseUrl = baseUrl;
  }
  return result;
}

// --agentic-fallback provider:model:SECRET[:baseUrl]. A model id may hold a colon (llama3:8b), so the base URL is found by
// its scheme, the provider is the first field and the secret name the last one before the URL.
function fallbackEntry(spec, position) {
  const form = `--agentic-fallback ${position} must look like provider:model:SECRET_NAME[:base-url]`;
  if (typeof spec !== 'string') fail(form);
  const at = spec.search(/:https?:\/\//);
  const head = (at === -1 ? spec : spec.slice(0, at)).split(':');
  if (head.length < 3) fail(form);
  const given = { provider: head[0], model: head.slice(1, -1).join(':'), secretName: head[head.length - 1], baseUrl: at === -1 ? undefined : spec.slice(at + 1) };
  return providerEntry(given, {
    provider: `--agentic-fallback ${position}: the provider must be one of ${LLM_PROVIDERS.map((p) => p.id).join(', ')}`,
    model: `--agentic-fallback ${position}: the model id has characters that are not allowed (letters, digits and . _ : / @ + - only, up to 200 characters)`,
    secretName: `--agentic-fallback ${position}: the secret name must be an environment variable NAME (letters, digits and underscores, not starting with a digit), never a key`,
    baseUrl: `--agentic-fallback ${position}: the address must be http(s) without a user name, password or query`,
  });
}

// Changes the providers of a project that already uses an AI agent (Studio's "change for the next run"). Same rules as init.
function cmdSetAgentic(args) {
  const projectDir = requireProject(args);
  const state = loadState(projectDir);
  if (args['agentic-api-key'] !== undefined) fail('An API key is never stored or passed here. Give --agentic-secret-name (the NAME of the environment variable that holds it) instead.');
  if (!state.agentic || state.agentic.enabled !== true) fail('This project does not use an AI agent, so it has no model providers to change.');
  state.agentic = resolveProviders(args);
  state.updatedAt = new Date().toISOString();
  saveState(projectDir, state);
  console.log(`Model providers set: ${state.agentic.providers.map((p) => `${p.provider} (${p.secretName})`).join(', then ')}`);
}

// Changes only the display name of an existing project (Studio's Rename). The slug, the folder and every file name stay.
function cmdSetName(args) {
  const projectDir = requireProject(args);
  const state = loadState(projectDir);
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name) fail('--name "<new project name>" is required');
  if (name.length > 120) fail('The project name must be 120 characters or fewer.');
  if (!/[\p{L}\p{N}]/u.test(name)) fail('The project name needs at least one letter or digit.');
  state.projectName = name;
  saveState(projectDir, state);
  console.log(`Project name set: ${name} (slug stays ${state.projectSlug})`);
}

// Corrects the version recorded at `init` (for example when the versions table dropped it). Only while nothing depends on the
// version: every stage is not_started. The change is one line of the append-only audit chain; no other state value moves.
function cmdSetEngineVersion(args) {
  const projectDir = requireProject(args);
  const state = loadState(projectDir);
  const engine = engineOf(state);
  const { versions } = ENGINES[engine];
  if (!versions) fail(`The ${engine} engine records no version, so there is none to change.`);
  const requested = args['engine-version'];
  if (typeof requested !== 'string' || !requested) fail(`--engine-version <${versions.join('|')}> is required`);
  if (!versions.includes(requested)) fail(`--engine-version <${versions.join('|')}> expected for the ${engine} engine`);
  const from = engineVersionOf(state);
  if (from === requested && state.engineVersion === requested) {
    console.log(`Engine version is already ${requested}; nothing to do.`);
    return;
  }
  const started = Object.entries(state.stages).filter(([, st]) => st.status !== 'not_started').map(([id, st]) => `${id} (${st.status})`);
  if (started.length) fail(`The engine version cannot change: stages already started: ${started.join(', ')}. Something generated or approved may depend on version ${from}, so a project is only re-versioned while every stage is not_started.`);
  const option = (ENGINES[engine].options || {}).agentic;
  if (option && option.minVersion && state.agentic && state.agentic.enabled === true && versionBefore(requested, option.minVersion)) {
    fail(`The project uses an AI agent, which needs Camunda ${option.minVersion} or newer; ${requested} is older.`);
  }
  const approver = resolveApprover(args);
  if (args['dry-run'] === true) {
    console.log(`DRY RUN: engine version would change from ${from} to ${requested} (approved by ${approver.by || 'UNATTRIBUTED'}). Nothing was written.`);
    return;
  }
  state.engineVersion = requested;
  state.updatedAt = new Date().toISOString();
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'set-engine-version', from, to: requested, by: approver.by, approverSource: approver.source, detail: `engine version ${from} to ${requested}` });
  console.log(`Engine version set: ${from} to ${requested}`);
}

function cmdInit(args) {
  const projectDir = requireProject(args);
  const p = statePath(projectDir);
  if (fs.existsSync(p)) fail(`Generation state already exists at ${p}`);
  const engine = args.engine;
  if (!ENGINES[engine]) fail(`--engine <${Object.keys(ENGINES).join('|')}> is required`);
  if (!args.name || args.name === true) fail('--name <BRD project/application title> is required; never infer it from a folder name');
  const projectName = String(args.name).trim();
  if (GENERIC_PROJECT_NAME.test(projectName)) {
    fail(`'${projectName}' is a generic folder/sequence name, not a BRD project title`);
  }
  const engineVersion = resolveEngineVersion(args, engine);
  const agentic = resolveAgentic(args, engine, engineVersion);
  const runtime = resolveRuntime(args, engine);
  const canonicalSlug = slugify(projectName);
  const requestedSlug = args.slug ? slugify(args.slug) : canonicalSlug;
  if (requestedSlug !== canonicalSlug) {
    fail(`--slug '${requestedSlug}' does not match title-derived slug '${canonicalSlug}'`);
  }
  const directorySlug = slugify(path.basename(path.resolve(projectDir)));
  if (directorySlug !== canonicalSlug) {
    fail(`Project directory '${path.basename(path.resolve(projectDir))}' does not match title-derived slug '${canonicalSlug}'. Create/use 'projects/${canonicalSlug}/' instead.`);
  }
  const now = new Date().toISOString();
  const state = { schemaVersion: CURRENT_SCHEMA_VERSION, engine, projectName, projectSlug: canonicalSlug, createdAt: now, updatedAt: now, stages: {} };
  if (engineVersion) state.engineVersion = engineVersion;
  if (agentic) state.agentic = agentic;
  if (runtime) Object.assign(state, runtime);
  if (ENGINES[engine].interview) state.planInterview = { stage: ENGINES[engine].interview[0], stages: [...ENGINES[engine].interview] };
  // Signed mode is not recorded here: the state file is the agent's to write. Studio signs an attestation of the project (see "signed approvals").
  for (const s of ENGINES[engine].stages) {
    state.stages[s.id] = { kind: s.kind, status: 'not_started', currentVersion: 0, versions: [], revisions: [] };
  }
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'init', detail: `${engine} state created` });
  console.log(`Initialized ${engine} generation state for '${projectName}' at ${p}`);
}

function cmdCheckGate(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { idx } = stageInfo(state, stageId);
  const blocker = blockingStage(state, idx, projectDir);
  if (blocker) {
    console.log(`GATE CLOSED: '${stageId}' cannot proceed. Stage '${blocker.id}' is not yet approved/complete (status: ${blocker.status}).`);
    process.exit(1);
  }
  console.log(`GATE OPEN: '${stageId}' may proceed.`);
}

const sha256 = (file) => require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs, base));
    else out.push({ abs, rel: path.relative(base, abs) });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

// A document version is one file (--file) or several: --file repeated, or --bundle <dir> (a whole folder).
function collectInputFiles(args) {
  const files = [];
  if (args.bundle !== undefined) {
    if (args.bundle === true || !fs.existsSync(args.bundle) || !fs.statSync(args.bundle).isDirectory()) fail('--bundle must be an existing directory');
    files.push(...walkFiles(args.bundle));
    if (files.length === 0) fail(`Bundle directory is empty: ${args.bundle}`);
  }
  for (const f of [].concat(args.file === undefined ? [] : args.file)) {
    if (f === true || !fs.existsSync(f)) fail(`File not found: ${f}`);
    files.push({ abs: f, rel: path.basename(f) });
  }
  if (files.length === 0) fail('--file <path-to-content> (repeatable) or --bundle <dir> is required');
  return files;
}

// ---- model stages: a version is every model file of the engine's models folder, kept in versions/<stage>/v<N>/ ----

const modelConfig = (state, stageId) => (ENGINES[engineOf(state)].models || {})[stageId] || null;
const posix = (p) => p.split(path.sep).join('/');
const LEGACY_PARTIAL_NOTE = 'only the main process was saved';

// Every model file of the live models folder, sorted: abs path, path relative to the project and path relative to the models folder.
function liveModelFiles(projectDir, cfg) {
  const rootAbs = path.join(projectDir, ...cfg.root);
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && (!cfg.exts || cfg.exts.includes(path.extname(entry.name).toLowerCase()))) {
        out.push({ abs, rel: posix(path.relative(rootAbs, abs)), projectRel: posix(path.relative(projectDir, abs)) });
      }
    }
  };
  if (fs.existsSync(rootAbs) && fs.statSync(rootAbs).isDirectory()) walk(rootAbs);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

const versionDirRel = (stageId, version) => path.posix.join(VERSIONS_DIR, stageId, `v${version}`);
// Version numbers are never reused or renumbered, except by `prune-versions --renumber`: after a plain prune the list can have gaps, so the next number is the highest + 1.
const nextVersionNumber = (st) => st.versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;

// Copies the files into versions/<stage>/v<N>/ and writes MANIFEST.json. Returns the manifest and the folder.
function writeModelSnapshot(projectDir, state, stageId, version, files, extra = {}) {
  const slug = slugify(state.projectSlug || path.basename(path.resolve(projectDir)));
  const destRel = versionDirRel(stageId, version);
  const destAbs = path.join(projectDir, destRel);
  if (fs.existsSync(destAbs)) fail(`${destRel} already exists; a saved version is never overwritten. Nothing was changed.`);
  fs.mkdirSync(destAbs, { recursive: true });
  const entries = files.map((f) => {
    const target = path.join(destAbs, ...f.rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(f.abs, target);
    return { path: f.projectRel, snapshot: f.rel, sha256: sha256(target), bytes: fs.statSync(target).size };
  });
  const bundleSha256 = hashArtifact(destAbs);
  const manifest = { schemaVersion: 1, stage: stageId, version, name: `${slug}-${stageId}-v${version}`, createdAt: new Date().toISOString(), files: entries, bundleSha256, ...extra };
  fs.writeFileSync(path.join(destAbs, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  return { destRel, manifest };
}

const modelVersionFields = (destRel, manifest, mainFile) => ({
  kind: 'models', name: manifest.name, fileCount: manifest.files.length, bundleSha256: manifest.bundleSha256, manifest: path.posix.join(destRel, 'MANIFEST.json'),
  ...(mainFile ? { mainFile: path.posix.join(destRel, mainFile) } : {}),
});

// A plan or design document version is also kept where people read it: docs/<slug>-<stage>-v<N>.md. The engine owns that copy (it used
// to be left to the agent, which edited v1 in place and registered it again, so docs/ showed only v1, holding the latest text).
const docsRelOf = (state, projectDir, stageId, version) => `${PATHS.docsDir}/${slugify(state.projectSlug || path.basename(path.resolve(projectDir)))}-${stageId}-v${version}.md`;
const isMarkdown = (file) => path.extname(String(file)).toLowerCase() === '.md';

// Checks, before anything is written, that the docs copy of this version can be made. Returns {rel, abs, same, exists}.
function planDocsCopy(projectDir, state, stageId, version, srcAbs) {
  const rel = docsRelOf(state, projectDir, stageId, version);
  const abs = path.join(projectDir, ...rel.split('/'));
  const slug = slugify(state.projectSlug || path.basename(path.resolve(projectDir)));
  const given = path.resolve(srcAbs);
  const same = given === path.resolve(abs);
  const inDocs = path.dirname(given) === path.resolve(projectDir, PATHS.docsDir);
  const m = inDocs ? path.basename(given).match(new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-${stageId}-v(\\d+)\\.md$`)) : null;
  if (m && Number(m[1]) !== version) {
    fail(`${path.basename(given)} is the document of version ${m[1]}, not of the new version ${version}. Write the new text to ${rel} (never edit an earlier version's file in place) and register that file.`);
  }
  const exists = fs.existsSync(abs);
  if (exists && !same && sha256(abs) !== sha256(srcAbs)) {
    fail(`${rel} already exists with different content; it is not overwritten. Register ${rel} itself, or move it aside, then run new-version again. Nothing was changed.`);
  }
  return { rel, abs, same, exists };
}

const readManifestAt = (abs) => { try { return JSON.parse(fs.readFileSync(abs, 'utf-8')); } catch { return null; } };
const readManifest = (projectDir, entry) => readManifestAt(path.join(projectDir, entry.manifest || path.posix.join(entry.path, 'MANIFEST.json')));

// Every symbolic link or junction at or under the live models folder (liveModelFiles never follows them, so a link could hide a model file that is not in the saved version). Project-relative paths.
function modelLinks(projectDir, cfg) {
  const out = [];
  let cur = projectDir;
  for (const seg of cfg.root) {
    cur = path.join(cur, seg);
    let l;
    try { l = fs.lstatSync(cur); } catch { return out; }
    if (l.isSymbolicLink()) { out.push(posix(path.relative(projectDir, cur))); return out; }
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      let link = entry.isSymbolicLink();
      if (!link) { try { link = fs.lstatSync(abs).isSymbolicLink(); } catch { link = false; } }
      if (link) out.push(posix(path.relative(projectDir, abs)));
      else if (entry.isDirectory()) walk(abs);
    }
  };
  if (fs.statSync(cur).isDirectory()) walk(cur);
  return out;
}

// What differs between the live model files and the files of a saved version (relative to the models folder): changed, missing and new, and any link under the models folder.
// The expected files are the ones WALKED in the saved folder (the bytes the signed hash covers), and the manifest (outside the hash, so the agent can rewrite it) must list exactly those:
// deleting an approved model from the live folder and from the manifest changes nothing, the saved copy still says it was approved.
function modelDrift(projectDir, cfg, manifest, snapAbs) {
  const drift = [];
  if (!snapAbs || !fs.existsSync(snapAbs) || !fs.statSync(snapAbs).isDirectory()) return ['the saved model folder is missing'];
  const saved = new Map();
  for (const f of walkFiles(snapAbs)) if (f.rel !== 'MANIFEST.json') saved.set(posix(f.rel), sha256(f.abs));
  const listed = new Map((manifest.files || []).map((f) => [String(f.snapshot), f]));
  const labelOf = (rel) => (listed.get(rel) && listed.get(rel).path) || `${cfg.root.join('/')}/${rel}`;
  for (const rel of saved.keys()) if (!listed.has(rel)) drift.push(`${labelOf(rel)} (saved with the version, but missing from its record)`);
  for (const [rel, f] of listed) if (!saved.has(rel)) drift.push(`${f.path} (in the record, but not saved)`);
  const live = new Map(liveModelFiles(projectDir, cfg).map((f) => [f.rel, f]));
  for (const [rel, sha] of saved) {
    const l = live.get(rel);
    if (!l) drift.push(`${labelOf(rel)} (missing)`);
    else if (sha256(l.abs) !== sha) drift.push(`${labelOf(rel)} (changed)`);
    live.delete(rel);
  }
  for (const l of live.values()) drift.push(`${l.projectRel} (not in the saved version)`);
  for (const link of modelLinks(projectDir, cfg)) drift.push(`${link} (a link; model files must be real files in the models folder)`);
  return drift;
}

function cmdNewVersion(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { idx, def } = stageInfo(state, stageId);
  if (def.kind !== 'document') fail(`Stage '${stageId}' is a code stage; use 'start'/'complete'/'record-revision' instead.`);
  const cfg = modelConfig(state, stageId);
  const validate = (ARTIFACT_VALIDATORS[engineOf(state)] || {})[stageId];
  let modelFiles = null;
  let files = null;
  if (cfg) {
    if (args.bundle !== undefined) fail(`Stage '${stageId}' saves every model file by itself; --bundle is not accepted. Run new-version --stage ${stageId} (optionally --file <main process>).`);
    const given = [].concat(args.file === undefined ? [] : args.file);
    if (given.length > 1) fail(`Stage '${stageId}' takes exactly one --file (the main process); the other model files of ${cfg.root.join('/')}/ are saved with it automatically`);
    if (given.length === 1 && (given[0] === true || !fs.existsSync(given[0]))) fail(`File not found: ${given[0]}`);
    if (given.length === 1 && validate) validate(projectDir, given[0]);
    modelFiles = liveModelFiles(projectDir, cfg);
    // With --file only that file is validated (as before); without it every .bpmn that will be saved is.
    if (validate && given.length === 0) for (const f of modelFiles.filter((m) => m.rel.toLowerCase().endsWith('.bpmn'))) validate(projectDir, f.abs);
    if (modelFiles.length === 0) {
      if (cfg.legacyWhenEmpty && given.length === 1) { modelFiles = null; files = collectInputFiles(args); }
      else fail(`No model files found under ${cfg.root.join('/')}/ for stage '${stageId}'. Create them there first, then run new-version again.`);
    } else if (validate && !modelFiles.some((m) => m.rel.toLowerCase().endsWith('.bpmn'))) {
      fail(`Stage '${stageId}' needs at least one .bpmn under ${cfg.root.join('/')}/`);
    }
  } else {
    files = collectInputFiles(args);
    if (validate) {
      if (args.bundle !== undefined || files.length > 1) fail(`Stage '${stageId}' takes exactly one --file`);
      validate(projectDir, files[0].abs);
    }
  }
  const isBundle = !modelFiles && (args.bundle !== undefined || files.length > 1);
  requireInterview(state, projectDir, stageId);
  const st = state.stages[stageId];

  // A stage that has been unlocked once may receive new versions even if upstream is being revised.
  if (st.status === 'not_started') failIfBlocked(state, idx, stageId, 'start', projectDir);

  const version = nextVersionNumber(st);
  const slug = slugify(state.projectSlug || path.basename(path.resolve(projectDir)));
  const stem = `${slug}-${stageId}-v${version}`;
  let destRel;
  let extraFields = {};
  const docsPlan = !modelFiles && !isBundle && isMarkdown(files[0].abs) ? planDocsCopy(projectDir, state, stageId, version, files[0].abs) : null;
  if (modelFiles) {
    const given = args.file === undefined ? null : path.resolve(args.file);
    const main = (modelFiles.find((m) => path.resolve(m.abs) === given) || modelFiles.find((m) => m.rel.toLowerCase().endsWith('.bpmn')) || modelFiles[0]).rel;
    const snap = writeModelSnapshot(projectDir, state, stageId, version, modelFiles, args.note ? { note: args.note } : {});
    destRel = snap.destRel;
    extraFields = modelVersionFields(destRel, snap.manifest, main);
  } else if (isBundle) {
    destRel = path.posix.join(STATE_DIR, ARTIFACTS_DIR, stageId, stem);
    const destAbs = path.join(projectDir, destRel);
    fs.mkdirSync(destAbs, { recursive: true });
    const manifest = files.map((f) => {
      const target = path.join(destAbs, f.rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(f.abs, target);
      return { file: f.rel.split(path.sep).join('/'), sha256: sha256(target) };
    });
    fs.writeFileSync(path.join(destAbs, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    extraFields = { kind: 'bundle', files: manifest };
  } else {
    destRel = path.posix.join(STATE_DIR, ARTIFACTS_DIR, stageId, `${stem}${path.extname(files[0].abs) || '.md'}`);
    const destAbs = path.join(projectDir, destRel);
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    fs.copyFileSync(files[0].abs, destAbs);
    if (docsPlan) {
      if (!docsPlan.exists) { fs.mkdirSync(path.dirname(docsPlan.abs), { recursive: true }); fs.copyFileSync(files[0].abs, docsPlan.abs); }
      extraFields = { docs: docsPlan.rel };
    }
  }

  st.versions.forEach((v) => {
    if (v.status === 'pending_approval' || v.status === 'approved') v.status = 'superseded';
  });
  const sha = hashArtifact(path.join(projectDir, destRel));
  st.versions.push({ version, path: destRel, createdAt: new Date().toISOString(), status: 'pending_approval', note: args.note || null, sha256: sha, ...extraFields });
  st.currentVersion = version;
  st.status = 'pending_approval';
  delete st.staleReason;

  cascade(projectDir, state, idx, stageId, version, { impact: !!modelFiles });
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'new-version', stage: stageId, version: String(version), sha256: sha, path: destRel, ...(modelFiles ? { fileCount: modelFiles.length } : {}) });
  console.log(`Created ${stageId} v${version} at ${destRel} (status: pending_approval${modelFiles ? `, ${modelFiles.length} model file${modelFiles.length === 1 ? '' : 's'} saved` : ''}).`);
}

// The planning interview: the plan of a project that records the rule is registered only when every question was put to the person and answered
// (or put off by them, for a question that does not block). The ledger is written by .claude/skills/orkest-core/scripts/plan_interview.py.
// A rule recorded before later stages joined carries only {stage}; it holds that stage alone.
const interviewStagesOf = (rule) => (Array.isArray(rule.stages) ? rule.stages : [rule.stage]);

// The accept-all replies (configuration/interview-accept-all.json), squashed with the same rule as plan_interview.py; unreadable or malformed means none (fail closed).
function acceptAllPhrases() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'interview-accept-all.json'), 'utf-8'));
    if (!j || !Array.isArray(j.phrases)) return new Set();
    return new Set(j.phrases.filter((x) => typeof x === 'string').map((x) => signedChat.squash(x)).filter(Boolean));
  } catch { return new Set(); }
}

// True when a message Studio signed with this number is, as a WHOLE message, one of the phrases.
function signedMessageIsPhrase(chatFile, seq, phrases) {
  let pub;
  try { pub = require('crypto').createPublicKey(fs.readFileSync(signedChat.publicKeyFile(), 'utf-8')); } catch { return false; }
  const main = signedChat.readLines(chatFile);
  if (!Array.isArray(main)) return false;
  const archive = signedChat.readLines(path.join(path.dirname(chatFile), signedChat.ARCHIVE_NAME));
  for (const line of (Array.isArray(archive) ? [...main, ...archive] : main)) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    const ev = item && item.event;
    if (!ev || ev.type !== 'message' || ev.role !== 'user' || typeof ev.text !== 'string' || item.seq !== seq || typeof item.sig !== 'string') continue;
    let valid = false;
    try { valid = require('crypto').verify(null, Buffer.from(signedChat.chatText(path.basename(path.dirname(chatFile)), item.seq, ev.text)), pub, Buffer.from(item.sig, 'base64')); } catch { valid = false; }
    if (valid && phrases.has(signedChat.squash(ev.text))) return true;
  }
  return false;
}

// The same rules plan_interview.py enforces when an answer is recorded, checked again here because a hand-edited ledger skips that tool:
// a recommended answer is the recommendation itself; one message backs one question unless it is, as a whole, an accept-all reply; an accept-all
// reply stands only for recommended answers; a question put off needs the person's own reason, never an accept-all reply.
// seqOf(q) is the number of the signed message backing the question (signed mode), or null (grouped by the squashed quote instead).
function checkInterviewRules(ledger, stageId, seqOf, chatFile) {
  const squash = signedChat.squash;
  const phrases = acceptAllPhrases();
  const bad = (q, why) => fail(`Question ${q.id} of the planning interview for '${stageId}' cannot be accepted: ${why}`);
  const groups = new Map();
  for (const q of ledger.questions) {
    if (!q || (q.status !== 'answered' && q.status !== 'deferred')) continue;
    const quoteSq = squash(q.quote);
    const acc = phrases.has(quoteSq);
    if (q.answerSource === 'recommended' && squash(q.answer) !== squash(q.recommended)) bad(q, 'its source says it is the recommendation, but the answer is not the recommendation itself. If the person chose something else, the source is user and their own words.');
    if (q.status === 'deferred' && acc) bad(q, 'it was put off by quoting an accept-all reply; putting a question off needs the person\'s own reason.');
    if (!quoteSq) continue;
    // One signed message may back several questions when each one quotes its own sentence of it; the same words backing several is what is refused.
    const key = seqOf ? `seq:${seqOf(q)}|${quoteSq}` : `quote:${quoteSq}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(q);
  }
  for (const [key, qs] of groups) {
    const whole = (() => {
      if (!qs.some((q) => phrases.has(squash(q.quote)))) return false;
      return seqOf ? signedMessageIsPhrase(chatFile, Number(key.slice(4).split('|')[0]), phrases) : true;
    })();
    if (qs.some((q) => phrases.has(squash(q.quote))) && !whole) bad(qs[0], 'an accept-all reply must be the whole message of the person, and the signed message behind this one holds more than that.');
    if (qs.length > 1 && !whole) bad(qs[1], `one message of the person backs more than one question (${qs.map((q) => q.id).join(', ')}) and it is not an accept-all reply. Ask each question on its own and record the reply to it.`);
    if (whole) for (const q of qs) {
      if (q.status !== 'answered' || q.answerSource !== 'recommended') bad(q, 'it rests on an accept-all reply, which stands only for answers recorded with source recommended.');
      if (squash(q.answer) !== squash(q.recommended)) bad(q, 'it rests on an accept-all reply, so its answer must be the recommendation itself.');
    }
  }
}

// A Pega project: Studio makes the open points of the conversion report (a partly converted or not converted rule, an ambiguous reference, an untranslated
// condition, a service level left open) into candidate questions and writes their ids to plan-candidates-<stage>.json. The stage's ledger must name every
// one (a question's `check`, or its `covers` list), so none can be passed over. Without the file nothing is required; Studio recomputes the same list itself.
function requireCandidates(projectDir, stageId, ledger, how) {
  let file;
  try { file = JSON.parse(fs.readFileSync(path.join(projectDir, STATE_DIR, `plan-candidates-${stageId}.json`), 'utf-8')); } catch { return; }
  const wanted = file && Array.isArray(file.candidates) ? file.candidates.filter((c) => c && typeof c.id === 'string') : [];
  const named = new Set();
  for (const q of ledger.questions) {
    if (q && typeof q.check === 'string') named.add(q.check);
    if (q && Array.isArray(q.covers)) for (const c of q.covers) named.add(c);
  }
  const missing = wanted.filter((c) => !named.has(c.id));
  if (missing.length > 0) fail(`The planning interview for '${stageId}' does not cover ${missing.length} open point(s) of the Pega conversion report: ${missing.slice(0, 5).map((c) => `${c.id}${c.question ? ` (${String(c.question).slice(0, 80)})` : ''}`).join('; ')}${missing.length > 5 ? '; ...' : ''}. Put each to the person as a question that names its id in "check" (or in "covers"). ${how}`);
}

function requireInterview(state, projectDir, stageId) {
  const signed = signedMode(projectDir).on;
  const pin = enginePinProblem(state, projectDir);
  if (pin) fail(`${pin}, so the planning interview cannot be checked.`);
  let rule = state.planInterview;
  // Once Studio signs the person's messages, the recorded rule must not decide which stages are interviewed (editing it would skip the interview): the engine's own definition does.
  if (signed) { const own = (ENGINES[engineOf(state)] || {}).interview; rule = own ? { stage: own[0], stages: [...own] } : null; }
  if (!rule || !interviewStagesOf(rule).includes(stageId)) return;
  const file = path.join(projectDir, STATE_DIR, `plan-interview-${stageId}.json`);
  let ledger = null;
  try { ledger = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { /* not started */ }
  const how = `Ask the person each question one at a time, with its recommendation and the best practice behind it (.claude/standards/plan-interview.md), record each answer with .claude/skills/orkest-core/scripts/plan_interview.py, then run its complete command.`;
  if (!ledger) fail(`The planning interview for '${stageId}' has not been started, so the plan cannot be registered. ${how}`);
  if (typeof ledger !== 'object' || Array.isArray(ledger) || !Array.isArray(ledger.questions)) fail(`The planning interview record for '${stageId}' is not in the expected shape (it needs a list of questions), so the plan cannot be registered. ${how}`);
  // The ledger belongs to ONE stage: another stage's valid ledger copied here is not this stage's interview.
  if (ledger.stage !== stageId) fail(`The planning interview record in plan-interview-${stageId}.json is for the stage ${JSON.stringify(ledger.stage === undefined ? null : ledger.stage)}, not '${stageId}', so the plan cannot be registered. ${how}`);
  const open = ledger.questions.filter((q) => q && q.status === 'pending');
  if (open.length > 0) fail(`The planning interview for '${stageId}' still has ${open.length} open question(s): ${open.map((q) => q.id).join(', ')}. ${how}`);
  if (ledger.status !== 'complete') fail(`The planning interview for '${stageId}' was not completed. ${how}`);
  requireCandidates(projectDir, stageId, ledger, how);
  if (!signed) { checkInterviewRules(ledger, stageId, null, null); return; }
  // Studio is installed: every recorded answer must quote words the person typed in a message Studio signed, so an edited ledger cannot stand in for them.
  // The chat and the signature belong to the project FOLDER's name; a state file naming another project is refused.
  const slug = path.basename(path.resolve(projectDir));
  if (state.projectSlug && state.projectSlug !== slug) fail(`The project folder is '${slug}' but its state names '${state.projectSlug}', so the signed answers cannot be checked.`);
  const brdDir = process.env.BRD_DIR || PATHS.brdDir;
  if (!brdDir) fail('configuration/paths.json does not name the BRD folder, so the chat log cannot be found to check the planning interview answers.');
  const chatFileAbs = path.resolve(__dirname, '..', '..', '..', '..', '..', brdDir, slug, '.studio-chat.jsonl');
  // Only a question the person answered or put off counts: any other status (missing, 'waived', 'skipped') is refused by name.
  ledger.questions.forEach((q, i) => {
    const status = q && typeof q === 'object' ? q.status : undefined;
    if (status !== 'answered' && status !== 'deferred') fail(`Question ${q && q.id ? q.id : `number ${i + 1}`} of the planning interview for '${stageId}' cannot be accepted: its status is ${JSON.stringify(status === undefined ? null : status)}, and only 'answered' or 'deferred' counts. Put the question to the person in Studio and record what they typed there.`);
  });
  // An interview with no questions at all stands only with the person's own signed words agreeing that none were needed.
  if (ledger.questions.length === 0) {
    const r = signedChat.verifyQuote({ chatFile: chatFileAbs, slug, quote: ledger.noQuestionsQuote });
    if (!r.ok) fail(`The planning interview for '${stageId}' has no questions and no signed agreement that none were needed (${r.reason}). Ask the person in Studio whether any decision is open, then run: .claude/skills/orkest-core/scripts/plan_interview.py complete --reason <why> --quote "<their words>".`);
  }
  const seqs = new Map();
  for (const q of ledger.questions) {
    const r = signedChat.verifyQuote({ chatFile: chatFileAbs, slug, quote: q.quote });
    if (!r.ok) fail(`Question ${q.id} of the planning interview for '${stageId}' cannot be accepted: its quote is not inside a message Studio signed (${r.reason}). Put the question to the person in Studio and record only what they typed there.`);
    seqs.set(q, r.seq);
  }
  checkInterviewRules(ledger, stageId, (q) => seqs.get(q), chatFileAbs);
}

// A migration stage needs the receipt of its skill list (written by `migration_query.py stage-skills --receipt`). It shows the list
// was worked out, not that each skill was invoked.
function requireSkillReceipt(state, projectDir, stageId) {
  if (!(ENGINES[engineOf(state)].skillReceipts || []).includes(stageId)) return;
  if (fs.existsSync(path.join(projectDir, STATE_DIR, 'skill-receipts', `${stageId}.json`))) return;
  const slug = state.projectSlug;
  fail(`Stage '${stageId}' has no skill receipt. Run: python .claude/skills/c7-assessment/scripts/migration_query.py --inventory ${projectDir}/migration/${slug}-c7-inventory.json --bindings ${projectDir}/migration/${slug}-migration-bindings.json stage-skills --stage ${stageId} --receipt, invoke every skill it lists, then retry.`);
}

// The Stage 2 scenario run (.claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py) writes <slug>-scenario-run-report.json with the sha256 of every model file it ran.
// A report that matches exactly the files of the version being approved and says `fail` blocks the approval; `pass`, `not-run` (no executable
// scenario, or no runtime answered: the report says why) and no matching report are recorded in the audit line, never hidden.
function scenarioRunFor(projectDir, state, entry, manifest) {
  const file = path.join(projectDir, `${slugify(state.projectSlug || path.basename(path.resolve(projectDir)))}-scenario-run-report.json`);
  let report;
  try { report = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return { status: 'none-for-this-version' }; }
  const ran = report && report.files && typeof report.files === 'object' ? report.files : {};
  const saved = manifest.files || [];
  const same = saved.length > 0 && Object.keys(ran).length === saved.length && saved.every((f) => ran[f.path] === f.sha256);
  if (!same) return { status: 'none-for-this-version' };
  return { status: report.status, reason: report.reason };
}

function cmdApprove(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { idx, def } = stageInfo(state, stageId);
  if (def.kind !== 'document') fail(`Stage '${stageId}' is a code stage; use 'complete' instead.`);
  const st = state.stages[stageId];
  if (st.status === 'stale') {
    fail(`Stage '${stageId}' is stale (${st.staleReason}). Regenerate it with 'new-version' before approving.`);
  }
  failIfBlocked(state, idx, stageId, 'be approved', projectDir);
  requireSkillReceipt(state, projectDir, stageId);
  // The answers are checked again at approval time: a ledger edited after the plan was registered must not be approved.
  requireInterview(state, projectDir, stageId);
  const version = args.version ? Number(args.version) : st.currentVersion;
  if (!version) fail(`Stage '${stageId}' has no version to approve yet.`);
  const entry = st.versions.find((v) => v.version === version);
  if (!entry) fail(`Version ${version} not found for stage '${stageId}'.`);
  const artifactAbs = path.join(projectDir, entry.path);
  if (!fs.existsSync(artifactAbs)) fail(`The artifact of ${stageId} v${version} is missing: ${artifactAbs}`);
  const sha = hashArtifact(artifactAbs);
  // Studio passes the hash of the version the person was looking at: the file on disk (for a model stage, the saved bundle) must still be exactly that.
  if (args['expect-sha256'] !== undefined && String(args['expect-sha256']).trim().toLowerCase() !== sha) fail(`The ${stageId} v${version} on disk is not the version the person looked at: it changed after it was shown (sha256 ${sha} is not the expected ${String(args['expect-sha256']).trim().toLowerCase()}). Nothing was approved. Refresh the review and look at it again.`);
  if (entry.sha256 && entry.sha256 !== sha) fail(`The artifact of ${stageId} v${version} changed after it was registered (sha256 ${sha} is not the recorded ${entry.sha256}). Register it again with 'new-version' so the person approves what is on disk.`);
  // Whether this is a models stage comes from the engine's definition of the stage, never from the entry's own `kind`.
  const modelCfg = modelConfig(state, stageId);
  if (modelCfg && entry.kind !== 'models' && !(modelCfg.legacyWhenEmpty && liveModelFiles(projectDir, modelCfg).length === 0 && modelLinks(projectDir, modelCfg).length === 0)) {
    fail(`The record of ${stageId} v${version} does not say it holds model files, so the live model files cannot be checked. Run 'new-version --stage ${stageId}' again and approve that version.`);
  }
  if (entry.kind === 'models') {
    const cfg = modelCfg;
    const manifest = readManifest(projectDir, entry);
    if (!manifest) fail(`The manifest of ${stageId} v${version} is missing (${entry.manifest}); the saved files cannot be verified.`);
    if (cfg) {
      const drift = modelDrift(projectDir, cfg, manifest, artifactAbs);
      if (drift.length) {
        const latest = version === st.versions[st.versions.length - 1].version;
        fail(`The live model files no longer match ${stageId} v${version}, so approving it would not approve what is on disk. Differences:\n  - ${drift.join('\n  - ')}\n${latest ? `Run 'new-version --stage ${stageId}' again to save the current files as a new version, then approve that.` : `To approve this older version, run 'rollback --stage ${stageId} --version ${version}' (it restores its files as a new version), or save the current files with 'new-version --stage ${stageId}'.`}`);
      }
    }
  }
  let scenarioRun = null;
  if (stageId === CONTRACT_MODEL_STAGE && CONTRACT_ENGINES.has(engineOf(state)) && entry.kind === 'models') {
    scenarioRun = scenarioRunFor(projectDir, state, entry, readManifest(projectDir, entry));
    if (scenarioRun.status === 'fail') {
      fail(`The scenario run of these model files failed (${scenarioRun.reason}). Fix the model (or the scenario), run 'python .claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py --project ${projectDir}' until it passes, then register the files again with 'new-version' and approve that version. Nothing was approved.`);
    }
  }
  const approver = resolveApprover(args);
  // The role Studio verified for the person (it is signed with the approval). A plain lower-case name; which roles exist is configuration, not the engine's business.
  const roleArg = args['approver-role'];
  if (roleArg !== undefined && (roleArg === true || !/^[a-z][a-z0-9_-]{0,31}$/.test(String(roleArg)))) fail('--approver-role must be a plain role name (lower-case letters, digits, - or _). Nothing was approved.');

  // The person may pick any saved version, not only the newest: the chosen one becomes current and every other one is superseded.
  const previous = st.versions.find((v) => v.status === 'approved');
  const switched = previous && previous.version !== version;
  entry.status = 'approved';
  entry.approvedAt = new Date().toISOString();
  entry.approvedBy = approver.by;
  entry.approverSource = approver.source;
  // A re-approval starts clean: nothing of an earlier approval of this version (its vault signature, role, sequence) is carried into the new signed record.
  for (const k of ['vaultSig', 'approverRole', 'seq', 'prev', 'approvalSig']) delete entry[k];
  entry.sha256 = sha;
  // The shared vault's signature (production steps). Checked offline before anything is recorded; a signature that cannot be checked is refused, never kept.
  const vaultSignature = args['vault-signature'];
  const vault = vaultTrust.load();
  if (vault.state === 'invalid') fail(`${vault.reason}, so nothing can be approved until Studio exports it again.`);
  if (vaultSignature !== undefined) {
    if (vaultSignature === true || typeof vaultSignature !== 'string' || !vaultSignature.trim()) fail('--vault-signature needs the signature text.');
    if (vault.state !== 'central') fail("A vault signature was given, but Studio's vault key file is not in place, so it cannot be checked offline. Nothing was approved.");
    if (!vaultTrust.verifyApproval(vault, { slug: folderSlug(projectDir), stage: stageId, version, by: approver.by || '', sha256: sha }, vaultSignature.trim())) fail("The shared vault's signature is not valid for this stage, version, file and person. Nothing was approved.");
    entry.vaultSig = vaultSignature.trim();
  } else if (vault.state === 'central' && vault.productionStages.has(stageId)) {
    fail(`'${stageId}' is a production step: it is approved only with the shared vault's signature (--vault-signature, given by Studio). Nothing was approved.`);
  }
  let newHead = null;
  if (signedMode(projectDir).on) {
    if (!entry.approvedBy) fail('A signed approval names the person: Studio passes --approved-by.');
    if (state.projectSlug && state.projectSlug !== folderSlug(projectDir)) fail(`The project folder is '${folderSlug(projectDir)}' but its state names '${state.projectSlug}', so a signed approval cannot be given.`);
    entry.upstream = upstreamOf(state, idx);
    // The sequence number is one more than the highest ever recorded for this stage (the register and the state, whichever is higher) and the record names the hash of the signature before it.
    const reg = approvalHeads.load();
    if (reg.state === 'invalid') fail(`Studio's register of approvals cannot be trusted (${reg.reason}), so nothing was approved. Remove ${approvalHeads.registerFile()} and approve again in Studio.`);
    const head = reg.state === 'ok' ? reg.heads.get(approvalHeads.keyOf(folderSlug(projectDir), stageId)) : undefined;
    let top = head ? head.seq : 0;
    for (const v of st.versions) if (v !== entry && Number.isSafeInteger(v.seq) && v.seq > top) top = v.seq;
    entry.seq = top + 1;
    entry.prev = head ? head.sigHash : '';
    if (roleArg !== undefined) entry.approverRole = String(roleArg);
    entry.approvalSig = signApproval(state, projectDir, stageId, entry);
    newHead = { slug: folderSlug(projectDir), stage: stageId, version, seq: entry.seq, sha256: sha, sigHash: approvalHeads.sha256Hex(entry.approvalSig), privateKey: approvalPrivateKey() };
  } else if (entry.vaultSig) {
    fail("A vault signature needs Studio's signed approvals; Studio's key is not in place. Nothing was approved.");
  }
  st.versions.forEach((v) => {
    if (v.version !== version && (v.status === 'approved' || v.status === 'pending_approval')) v.status = 'superseded';
  });
  st.currentVersion = version;
  st.status = 'approved';
  delete st.staleReason;
  if (entry.kind === 'models') {
    // The folder's own record carries who approved it; the manifest is not part of the bundle hash.
    const mp = path.join(projectDir, entry.manifest);
    const m = readManifestAt(mp);
    if (m) fs.writeFileSync(mp, JSON.stringify({ ...m, approvedAt: entry.approvedAt, approvedBy: entry.approvedBy }, null, 2) + '\n', 'utf-8');
  }
  // Work built on another approved version of this stage is no longer known to match it.
  if (switched) cascade(projectDir, state, idx, stageId, version, { impact: entry.kind === 'models' });
  recordConsumption(projectDir, state, stageId);
  if (newHead) { try { approvalHeads.record(newHead); } catch (e) { fail(`${e && e.message ? e.message : "Studio's register of approvals could not be written"}. Nothing was approved.`); } }
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'approve', stage: stageId, version: String(version), sha256: sha, by: approver.by, approverSource: approver.source, ...(entry.kind === 'models' ? { fileCount: entry.fileCount } : {}), ...(scenarioRun ? { scenarioRun: scenarioRun.status } : {}) });
  console.log(`Approved ${stageId} v${version} (${approver.by ? `by ${approver.by}` : 'approver not recorded: pass --approved-by'}).`);
  if (scenarioRun) console.log(`Scenario run for these model files: ${scenarioRun.status === 'pass' ? 'passed' : scenarioRun.status === 'not-run' ? `NOT RUN (${scenarioRun.reason})` : 'no report for exactly these files: the scenarios were not executed against a runtime'}.`);
}

// revoke-unsigned --project P: under Studio's signatures, a document stage whose approval carries no valid Studio signature (it predates signing, or was written by hand)
// goes back to pending_approval, so Studio shows the normal Approve card again. A properly signed approval is not touched; running it twice changes nothing.
function cmdRevokeUnsigned(args) {
  const projectDir = requireProject(args);
  const state = loadState(projectDir);
  if (!signedMode(projectDir).on) { console.log('Studio signatures are not in force for this project. Nothing was changed.'); return; }
  if (!fs.existsSync(approvalPubPath())) fail("Studio's public key cannot be found, so no signature can be checked. Nothing was changed.");
  const crypto = require('crypto');
  const pub = crypto.createPublicKey(fs.readFileSync(approvalPubPath(), 'utf-8'));
  const stages = stagesOf(state);
  const revoked = [];
  stages.forEach((def, idx) => {
    const st = state.stages[def.id];
    if (st.status === 'skipped') {
      if (skipProblem(state, projectDir, def.id, st) === null) return;
      st.status = 'not_started';
      delete st.skipReason;
      delete st.skip;
      cascade(projectDir, state, idx, def.id, 'skip');
      revoked.push(def.id);
      return;
    }
    if (def.kind === 'code') {
      if (st.status !== 'complete' || completionProblem(state, projectDir, def.id, st) === null) return;
      st.status = 'stale';
      st.staleReason = 'marked complete without a completion Studio recorded';
      cascade(projectDir, state, idx, def.id, `r${(st.revisions || []).length}`);
      revoked.push(def.id);
      return;
    }
    if (def.kind !== 'document' || st.status !== 'approved') return;
    const e = (st.versions || []).find((v) => v.version === st.currentVersion);
    if (!e) return;
    let signed = false;
    try { signed = e.status === 'approved' && typeof e.approvalSig === 'string' && crypto.verify(null, Buffer.from(approvalText(projectDir, def.id, e, engineOf(state))), pub, Buffer.from(e.approvalSig, 'base64')); } catch { signed = false; }
    if (signed && vaultProblem(projectDir, def.id, e) === null && headsProblem(projectDir, def.id, e) === null) return;
    if (e.status === 'approved') e.status = 'pending_approval';
    st.status = 'pending_approval';
    cascade(projectDir, state, idx, def.id, e.version);
    revoked.push(def.id);
  });
  if (revoked.length === 0) { console.log('Every approval already carries a valid Studio signature. Nothing was changed.'); return; }
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'revoke-unsigned', detail: `approvals without a valid Studio signature reopened: ${revoked.join(', ')}`, stages: revoked });
  console.log(`Reopened for approval in Studio (no valid Studio signature): ${revoked.join(', ')}.`);
}

function cmdStart(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { idx, def } = stageInfo(state, stageId);
  if (def.kind !== 'code') fail(`Stage '${stageId}' is a document stage; use 'new-version' instead.`);
  failIfBlocked(state, idx, stageId, 'start', projectDir);
  state.stages[stageId].status = 'in_progress';
  saveState(projectDir, state);
  console.log(`Stage '${stageId}' started (status: in_progress).`);
}

// Runs a completion gate script with the one shared Python (.claude/skills/orkest-core/scripts/python-resolve.js); true only on exit 0.
function gatePasses(gate, projectDir) {
  const root = path.resolve(__dirname, '..', '..', '..', '..', '..');
  const script = path.resolve(root, ...gate.script);
  const python = resolvePython({ repoRoot: root });
  if (!python.file) return fail(`${NOT_FOUND_TEXT} (tried ${python.tried.join(', ')})`);
  // The gate (and every program it starts) never sees Studio's approval key: the key is for the engine process alone.
  const gateEnv = { ...process.env };
  delete gateEnv.ORKEST_APPROVAL_PRIVKEY;
  const r = spawnSync(python.file, [...python.args, script, '--project', path.resolve(projectDir)], { encoding: 'utf-8', env: gateEnv });
  if (r.error) return fail(`Python could not be started (${r.error.code || r.error.message}); set ORKEST_PYTHON to a Python 3 executable.`);
  process.stdout.write(r.stdout || '');
  process.stderr.write(r.stderr || '');
  return r.status === 0;
}

function cmdComplete(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { idx, def } = stageInfo(state, stageId);
  if (def.kind !== 'code') fail(`Stage '${stageId}' is a document stage; use 'approve' instead.`);
  if (studioOwnsCompletion(projectDir)) handToStudio('complete', args, projectDir, stageId);
  const st = state.stages[stageId];
  if (st.status !== 'in_progress') fail(`Stage '${stageId}' is '${st.status}'; run 'start' first (it re-checks the upstream gate).`);
  failIfBlocked(state, idx, stageId, 'complete', projectDir);
  requireSkillReceipt(state, projectDir, stageId);
  const gate = (ENGINES[engineOf(state)].completionGates || {})[stageId];
  const judged = runGateOver(projectDir, stageId, gate);
  if (gate && !judged.passed) {
    fail(`Stage '${stageId}' cannot complete: its evidence gate (${gate.script.join('/')}) did not pass (output above). Fix what it lists and retry.`);
  }
  st.status = 'complete';
  logRevision(st, args.summary || 'Initial implementation', args.commit);
  delete st.staleReason;
  if (signedMode(projectDir).on) st.completion = signCompletion(state, projectDir, stageId, idx, st, judged.input);
  recordConsumption(projectDir, state, stageId);
  cascade(projectDir, state, idx, stageId, `r${st.revisions.length}`);
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'complete', stage: stageId, revision: st.revisions.length, commit: args.commit || null, gate: gate ? gate.script.join('/') : null });
  console.log(`Stage '${stageId}' marked complete (revision ${st.revisions.length}).`);
}

function cmdRecordRevision(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  if (!args.summary || args.summary === true) fail('--summary "<what changed and why>" is required');
  const state = loadState(projectDir);
  const { idx, def } = stageInfo(state, stageId);
  if (def.kind !== 'code') fail(`Stage '${stageId}' is a document stage; use 'new-version' instead.`);
  if (studioOwnsCompletion(projectDir)) handToStudio('record-revision', args, projectDir, stageId);
  const st = state.stages[stageId];
  if (st.status !== 'complete' && st.status !== 'stale') {
    fail(`Stage '${stageId}' has not been completed yet; use 'start' + 'complete' first.`);
  }
  // Under Studio's signatures a revision is a completion again: the stage's gate runs again and Studio signs the result (without the gate, "record-revision" would be a way round it).
  const revisionGate = signedMode(projectDir).on ? gateOf(state, stageId) : null;
  const judged = runGateOver(projectDir, stageId, revisionGate);
  if (revisionGate && !judged.passed) fail(`Stage '${stageId}' cannot record a revision: its evidence gate (${revisionGate.script.join('/')}) did not pass (output above). Fix what it lists and retry.`);
  logRevision(st, args.summary, args.commit);
  st.status = 'complete';
  delete st.staleReason;
  if (signedMode(projectDir).on) st.completion = signCompletion(state, projectDir, stageId, idx, st, judged.input);
  recordConsumption(projectDir, state, stageId);
  cascade(projectDir, state, idx, stageId, `r${st.revisions.length}`);
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'record-revision', stage: stageId, revision: st.revisions.length, commit: args.commit || null });
  console.log(`Recorded revision ${st.revisions.length} for '${stageId}'.`);
}

/** The stages skipping `stageId` skips: the database design takes its implementation with it. Studio asks for this (exported below) so that its production-step rule covers the whole group, and keeps no stage list of its own. */
const skipTargets = (stageId) => (stageId === 'db-design' ? ['db-design', 'db-implementation'] : [stageId]);

function cmdSkip(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const reason = args.reason || 'Not applicable to this project';
  const state = loadState(projectDir);
  const { idx } = stageInfo(state, stageId);
  if (!skipAllowed(state, stageId)) {
    const skippable = [...new Set([...skippableOf(state), ...(ENGINES[engineOf(state)].lateStages || [])])];
    fail(`Stage '${stageId}' cannot be skipped. Skippable stages: ${skippable.join(', ')}`);
  }
  failIfBlocked(state, idx, stageId, 'be skipped yet', projectDir);
  if (stageId === 'db-implementation' && state.stages['db-design'].status !== 'skipped') {
    fail("'db-implementation' can only be skipped when 'db-design' is skipped.");
  }
  const toSkip = skipTargets(stageId);
  // Under Studio signatures a skip is a person's decision: Studio records it (with the person's name, role and reason) after the person approved it. Without Studio's key nothing is skipped.
  if (signedMode(projectDir).on) return skipAsStudio(args, state, projectDir, stageId, toSkip);
  for (const id of toSkip) {
    state.stages[id].status = 'skipped';
    state.stages[id].skipReason = reason;
  }
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'skip', stage: stageId, detail: reason, skipped: toSkip });
  console.log(`Stage(s) ${toSkip.join(', ')} skipped: ${reason}`);
}

/**
 * The signed skip. Only Studio's child process (it holds the key) gets this far: the agent's own call is refused in plain words and nothing is marked. The person's name and role come from
 * Studio's verified sign-in (--skipped-by, --skipper-role), the reason is the one the person gave; only a stage that has not been started (or is out of date) is skipped, never a finished one.
 */
function skipAsStudio(args, state, projectDir, stageId, toSkip) {
  if (!process.env.ORKEST_APPROVAL_PRIVKEY) {
    fail(`Skipping '${stageId}' needs a person's approval. This command cannot skip a stage on its own while Studio signs approvals. Tell the person in plain words which stage you want to skip and why, and let them approve skipping it in Studio; Studio records it. Do not try to skip it yourself or edit the state file. Nothing was skipped.`);
  }
  approvalPrivateKey();
  const by = args['skipped-by'];
  const role = args['skipper-role'];
  const reason = args.reason;
  if (!plainText(by, MAX_SKIP_NAME)) fail('A signed skip names the person: Studio passes --skipped-by (plain text, no line breaks). Nothing was skipped.');
  if (typeof role !== 'string' || !SKIP_ROLE.test(role)) fail('--skipper-role must be a plain role name (lower-case letters, digits, - or _). Nothing was skipped.');
  if (!plainText(reason, MAX_SKIP_REASON) || reason.startsWith('-')) fail(`A signed skip needs the person's reason: --reason is plain text of 1 to ${MAX_SKIP_REASON} characters, with no line breaks and not starting with a dash. Nothing was skipped.`);
  if (state.projectSlug && state.projectSlug !== folderSlug(projectDir)) fail(`The project folder is '${folderSlug(projectDir)}' but its state names '${state.projectSlug}', so a signed skip cannot be given.`);
  for (const id of toSkip) {
    const status = state.stages[id].status;
    if (status !== 'not_started' && status !== 'stale') fail(`Stage '${id}' is ${status}: only a stage that has not been started (or is out of date) can be skipped, never one that is under way or finished. Nothing was skipped.`);
  }
  const stages = stagesOf(state);
  for (const id of toSkip) {
    const st = state.stages[id];
    st.skip = signSkip(state, projectDir, id, stages.findIndex((d) => d.id === id), st, { by: by.trim(), role, reason: reason.trim() });
    st.status = 'skipped';
    st.skipReason = st.skip.reason;
  }
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'skip', stage: stageId, detail: reason.trim(), by: by.trim(), role, skipped: toSkip });
  console.log(`Stage(s) ${toSkip.join(', ')} skipped by ${by.trim()}: ${reason.trim()}`);
}

function cmdRollback(args) {
  // Re-open a stage: the selected version becomes current again (pending approval)
  // and every downstream stage that relied on the newer state is marked stale.
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { idx, def } = stageInfo(state, stageId);
  const st = state.stages[stageId];
  if (def.kind === 'document') {
    const target = args.version ? Number(args.version) : st.currentVersion - 1;
    const entry = st.versions.find((v) => v.version === target);
    if (!entry) fail(`Stage '${stageId}' has no v${target} to roll back to.`);
    const restoredPath = path.join(projectDir, entry.path);
    if (!fs.existsSync(restoredPath)) fail(`Artifact for v${target} is missing: ${restoredPath}`);
    // Re-register as a new version so history stays append-only.
    const version = nextVersionNumber(st);
    if (entry.kind === 'models') {
      const manifest = readManifest(projectDir, entry);
      const cfg = modelConfig(state, stageId);
      if (!manifest || !cfg) fail(`The manifest of v${target} is missing; it cannot be restored.`);
      const files = manifest.files.map((f) => ({ abs: path.join(restoredPath, ...f.snapshot.split('/')), rel: f.snapshot, projectRel: f.path }));
      const missing = files.filter((f) => !fs.existsSync(f.abs));
      if (missing.length) fail(`Files of v${target} are missing: ${missing.map((f) => f.projectRel).join(', ')}`);
      // The live copy becomes v<target> again; whatever it replaces or removes is kept in .agents/backups/ first.
      const backup = path.join(projectDir, STATE_DIR, BACKUPS_DIR, `rollback-${stageId}-v${version}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      const keep = (abs, projectRel) => { const to = path.join(backup, ...projectRel.split('/')); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(abs, to); };
      const wanted = new Set(files.map((f) => f.rel));
      for (const l of liveModelFiles(projectDir, cfg)) {
        if (!wanted.has(l.rel)) { keep(l.abs, l.projectRel); fs.rmSync(l.abs); }
      }
      for (const f of files) {
        const live = path.join(projectDir, ...f.projectRel.split('/'));
        if (fs.existsSync(live) && sha256(live) !== sha256(f.abs)) keep(live, f.projectRel);
        fs.mkdirSync(path.dirname(live), { recursive: true });
        fs.copyFileSync(f.abs, live);
      }
      const snap = writeModelSnapshot(projectDir, state, stageId, version, liveModelFiles(projectDir, cfg), { note: `rollback of v${target}` });
      st.versions.forEach((v) => { if (v.status === 'pending_approval' || v.status === 'approved') v.status = 'superseded'; });
      const main = entry.mainFile ? posix(path.relative(entry.path, entry.mainFile)) : null;
      st.versions.push({ version, path: snap.destRel, createdAt: new Date().toISOString(), status: 'pending_approval', note: `rollback of v${target}`, sha256: hashArtifact(path.join(projectDir, snap.destRel)), ...modelVersionFields(snap.destRel, snap.manifest, main) });
    } else {
      const destRel = entry.path.replace(/-v\d+(\.[^./]+)?$/, `-v${version}$1`);
      const docsPlan = !entry.kind && isMarkdown(restoredPath) ? planDocsCopy(projectDir, state, stageId, version, restoredPath) : null;
      st.versions.forEach((v) => { if (v.status === 'pending_approval' || v.status === 'approved') v.status = 'superseded'; });
      if (docsPlan && !docsPlan.exists) { fs.mkdirSync(path.dirname(docsPlan.abs), { recursive: true }); fs.copyFileSync(restoredPath, docsPlan.abs); }
      if (fs.statSync(restoredPath).isDirectory()) fs.cpSync(restoredPath, path.join(projectDir, destRel), { recursive: true });
      else fs.copyFileSync(restoredPath, path.join(projectDir, destRel));
      st.versions.push({ version, path: destRel, createdAt: new Date().toISOString(), status: 'pending_approval', note: `rollback of v${target}`, sha256: hashArtifact(path.join(projectDir, destRel)), ...(entry.kind ? { kind: entry.kind, files: entry.files } : {}), ...(docsPlan ? { docs: docsPlan.rel } : {}) });
    }
    st.currentVersion = version;
    st.status = 'pending_approval';
    cascade(projectDir, state, idx, stageId, version, { impact: entry.kind === 'models' });
    auditAppend(projectDir, { event: 'rollback', stage: stageId, version: String(version), detail: `content of v${target}` });
    console.log(`Rolled back ${stageId} to v${target} content as v${version} (pending_approval).`);
  } else {
    st.status = 'in_progress';
    logRevision(st, `rollback: ${args.summary || 'reopened'}`, args.commit);
    cascade(projectDir, state, idx, stageId, `r${st.revisions.length}`);
    auditAppend(projectDir, { event: 'rollback', stage: stageId, revision: st.revisions.length, commit: args.commit || null });
    console.log(`Re-opened code stage '${stageId}' (in_progress); revert code with git${args.commit ? ` to ${args.commit}` : ''}.`);
  }
  delete st.staleReason;
  saveState(projectDir, state);
}

// prune-versions --stage <id> --keep first,latest [--renumber] [--yes]: removes the middle saved versions of a document stage. Default is a dry run.
// Removed versions are MOVED (never deleted) to .agents/backups/pruned-<stage>-v<N>-<timestamp>/, their state entries are dropped and one
// `prune-versions` audit line records what was done. Without --renumber the kept numbers stay as they are; with --renumber the kept versions
// become v1, v2 ... (the original files of a renumbered version are first copied to .agents/backups/renumbered-<stage>-v<N>-<timestamp>/).
function cmdPruneVersions(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const renumber = args.renumber === true;
  const keepSpec = args.keep === undefined || args.keep === true ? '' : String(args.keep);
  if (keepSpec.split(',').map((s) => s.trim()).sort().join(',') !== 'first,latest') fail("prune-versions keeps the first and the latest version only: use --keep first,latest.");
  const state = loadState(projectDir);
  const { def } = stageInfo(state, stageId);
  if (def.kind !== 'document') fail(`Stage '${stageId}' is a code stage; it has no saved versions to prune.`);
  const st = state.stages[stageId];
  if (st.status === 'in_progress') fail(`Stage '${stageId}' is in progress; versions are pruned only when it is idle.`);
  const sorted = [...st.versions].sort((a, b) => a.version - b.version);
  if (sorted.length === 0) fail(`Stage '${stageId}' has no saved versions.`);
  const first = sorted[0].version;
  const latest = sorted[sorted.length - 1].version;
  const middle = sorted.filter((v) => v.version !== first && v.version !== latest);
  const keptEntries = sorted.filter((v) => v.version === first || v.version === latest);
  const kept = keptEntries.map((v) => v.version);
  // New numbers of the kept versions (only with --renumber): 1, 2, ... in order. Only a changed number is listed.
  const renumbers = renumber ? keptEntries.map((v, i) => ({ from: v.version, to: i + 1 })).filter((m) => m.from !== m.to) : [];
  const keptText = kept.map((n) => `v${n}`).join(' and ');
  if (middle.length === 0 && renumbers.length === 0) { console.log(`Nothing to remove: stage '${stageId}' holds only ${keptText}.`); return; }
  const approved = middle.find((v) => v.status === 'approved' || v.version === st.currentVersion && st.status === 'approved');
  if (approved) fail(`v${approved.version} of '${stageId}' is the approved version and is neither the first nor the latest, so it is not removed. Approve v${first} or v${latest} first (or keep it), then prune again. Nothing was changed.`);

  // Every place a version lives: its saved copy, its docs/ copy and its versions/<stage>/vN folder. A path a kept version also uses stays.
  const used = new Set(keptEntries.flatMap((v) => versionPaths(state, projectDir, stageId, v)));
  const onDisk = (rel) => fs.existsSync(path.join(projectDir, ...rel.split('/')));
  const plan = middle.map((v) => ({ entry: v, paths: versionPaths(state, projectDir, stageId, v).filter((p) => !used.has(p) && onDisk(p)) }));
  const removing = new Set(plan.flatMap((p) => p.paths));
  const renamePlan = renumbers.map((m) => {
    const entry = keptEntries.find((v) => v.version === m.from);
    const paths = versionPaths(state, projectDir, stageId, entry).filter(onDisk);
    return { ...m, entry, moves: paths.map((p) => ({ from: p, to: renumberedPath(stageId, p, m.from, m.to) })) };
  });
  for (const r of renamePlan) {
    for (const mv of r.moves) if (onDisk(mv.to) && !removing.has(mv.to)) fail(`Cannot renumber v${r.from} to v${r.to}: ${mv.to} already exists. Nothing was changed.`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = path.join(projectDir, STATE_DIR, BACKUPS_DIR);
  const backupOf = (kind, v) => path.join(backupRoot, `${kind}-${stageId}-v${v}-${stamp}`);
  const removedText = middle.map((v) => `v${v.version}`).join(', ');
  const renumberText = renamePlan.map((r) => `v${r.from} becomes v${r.to}`).join(', ');
  const finalKept = keptEntries.map((v) => `v${(renamePlan.find((r) => r.from === v.version) || { to: v.version }).to}`).join(' and ');
  if (args.yes !== true) {
    console.log(`Dry run: nothing was changed. Stage '${stageId}' would keep ${keptText}${middle.length ? ` and move ${removedText} to ${backupRoot}` : ''}${renamePlan.length ? `; ${renumberText}` : ''}.`);
    for (const p of plan) console.log(`  remove v${p.entry.version} (${p.entry.status}): ${p.paths.length ? p.paths.join(', ') : 'no files on disk'}`);
    for (const r of renamePlan) console.log(`  renumber v${r.from} -> v${r.to}: ${r.moves.map((m) => `${m.from} -> ${m.to}`).join(', ')}`);
    console.log('Run again with --yes to apply.');
    return;
  }
  const relocate = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try { fs.renameSync(from, to); } catch { fs.cpSync(from, to, { recursive: true }); fs.rmSync(from, { recursive: true, force: true }); }
  };
  for (const p of plan) {
    for (const rel of p.paths) relocate(path.join(projectDir, ...rel.split('/')), path.join(backupOf('pruned', p.entry.version), ...rel.split('/')));
  }
  const removed = new Set(middle.map((v) => v.version));
  st.versions = st.versions.filter((v) => !removed.has(v.version));
  const newNumber = new Map(renamePlan.map((r) => [r.from, r.to]));
  for (const r of renamePlan) {
    for (const mv of r.moves) {
      const from = path.join(projectDir, ...mv.from.split('/'));
      const keep = path.join(backupOf('renumbered', r.from), ...mv.from.split('/'));
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.cpSync(from, keep, { recursive: true });
      relocate(from, path.join(projectDir, ...mv.to.split('/')));
    }
    const e = r.entry;
    const re = (p) => (p ? renumberedPath(stageId, p, r.from, r.to) : p);
    const dirRel = versionDirRel(stageId, r.to);
    const mp = path.join(projectDir, ...dirRel.split('/'), 'MANIFEST.json');
    const m = readManifestAt(mp);
    if (m) fs.writeFileSync(mp, JSON.stringify({ ...m, version: r.to, ...(m.name ? { name: String(m.name).replace(/-v\d+$/, `-v${r.to}`) } : {}) }, null, 2) + '\n', 'utf-8');
    e.version = r.to;
    e.path = re(e.path);
    if (e.docs) e.docs = re(e.docs);
    if (e.manifest) e.manifest = re(e.manifest);
    if (e.mainFile) e.mainFile = re(e.mainFile);
    if (e.name) e.name = String(e.name).replace(/-v\d+$/, `-v${r.to}`);
    e.sha256 = hashArtifact(path.join(projectDir, ...e.path.split('/')));
  }
  st.versions.sort((a, b) => a.version - b.version);
  st.currentVersion = removed.has(st.currentVersion) ? (newNumber.get(latest) || latest) : (newNumber.get(st.currentVersion) || st.currentVersion);
  // Work built on a renumbered version of this stage keeps pointing at the same saved files.
  for (const other of Object.values(state.stages)) {
    if (other && other.consumes && other.consumes.stage === stageId && newNumber.has(other.consumes.version)) other.consumes.version = newNumber.get(other.consumes.version);
  }
  saveState(projectDir, state);
  const backups = [
    ...middle.map((v) => path.relative(projectDir, backupOf('pruned', v.version)).split(path.sep).join('/')),
    ...renamePlan.map((r) => path.relative(projectDir, backupOf('renumbered', r.from)).split(path.sep).join('/')),
  ];
  auditAppend(projectDir, {
    event: 'prune-versions', stage: stageId, removedVersions: middle.map((v) => v.version), keptVersions: kept,
    ...(renumber ? { renumbered: Object.fromEntries(renamePlan.map((r) => [`v${r.from}`, `v${r.to}`])) } : {}),
    backups, detail: `kept ${keptText}${middle.length ? `, moved ${removedText}` : ''}${renamePlan.length ? `; ${renumberText}` : ''}`,
  });
  console.log(`Kept ${keptText}${middle.length ? `, moved ${removedText} to ${backupRoot}` : ''}${renamePlan.length ? `; ${renumberText} (now ${finalKept}). Originals are in ${backupRoot}` : ''} (${backups.join(', ')}).`);
}

// The path of a version's file or folder after the version is renumbered: the versions/<stage>/vN folder, or a name ending in -vN[.ext].
function renumberedPath(stageId, rel, from, to) {
  const dir = versionDirRel(stageId, from);
  if (rel === dir) return versionDirRel(stageId, to);
  if (rel.startsWith(`${dir}/`)) return `${versionDirRel(stageId, to)}${rel.slice(dir.length)}`;
  return rel.replace(new RegExp(`-v${from}(\\.[^./]+)?$`), `-v${to}$1`);
}

// The project-relative files and folders that belong to one saved version.
function versionPaths(state, projectDir, stageId, entry) {
  const out = [entry.path];
  if (entry.docs) out.push(entry.docs);
  else if (!entry.kind && isMarkdown(entry.path)) out.push(docsRelOf(state, projectDir, stageId, entry.version));
  out.push(versionDirRel(stageId, entry.version));
  return [...new Set(out.filter(Boolean).map((p) => String(p).replace(/\\/g, '/')))];
}

// A saved version as a list of files, computed on read. A version saved before per-version folders existed holds only the main process
// of a model stage; it is reported as partial and nothing is invented.
function describeVersion(projectDir, state, stageId, entry) {
  const cfg = modelConfig(state, stageId);
  const base = { stage: stageId, version: entry.version, status: entry.status, createdAt: entry.createdAt, approvedAt: entry.approvedAt || null, approvedBy: entry.approvedBy || null, note: entry.note || null, path: entry.path };
  const fromManifest = (m, folderRel) => {
    const intact = m.files.every((f) => { const a = path.join(projectDir, folderRel, ...f.snapshot.split('/')); return fs.existsSync(a) && sha256(a) === f.sha256; });
    return { ...base, name: m.name, path: folderRel, partial: m.partial === true, ...(m.partial ? { partialNote: m.note } : {}), fileCount: m.files.length, bundleSha256: m.bundleSha256, intact, files: m.files };
  };
  if (entry.kind === 'models') {
    const m = readManifest(projectDir, entry);
    if (m) return fromManifest(m, entry.path);
  }
  const converted = path.join(projectDir, versionDirRel(stageId, entry.version), 'MANIFEST.json');
  const cm = !entry.kind ? readManifestAt(converted) : null;
  if (cm && Array.isArray(cm.files)) return fromManifest(cm, versionDirRel(stageId, entry.version));
  const slug = slugify(state.projectSlug || path.basename(path.resolve(projectDir)));
  const abs = path.join(projectDir, entry.path);
  const exists = fs.existsSync(abs);
  const name = `${slug}-${stageId}-v${entry.version}`;
  if (entry.kind === 'bundle') {
    return { ...base, name, partial: false, fileCount: (entry.files || []).length, bundleSha256: entry.sha256 || null, intact: exists && hashArtifact(abs) === entry.sha256, files: (entry.files || []).map((f) => ({ path: `${entry.path}/${f.file}`, snapshot: f.file, sha256: f.sha256 })) };
  }
  const file = exists ? { path: entry.path, snapshot: path.posix.basename(entry.path), role: 'snapshot', sha256: entry.sha256 || null, bytes: fs.statSync(abs).size } : null;
  const partial = cfg !== null;
  const out = { ...base, name, partial, ...(partial ? { partialNote: LEGACY_PARTIAL_NOTE } : {}), fileCount: file ? 1 : 0, bundleSha256: entry.sha256 || null, intact: exists && (!entry.sha256 || hashArtifact(abs) === entry.sha256), files: file ? [file] : [] };
  if (cfg === null && isMarkdown(entry.path)) {
    // A document version also has its copy in docs/; say whether it is there and whether it is this version's text.
    const docsRel = docsRelOf(state, projectDir, stageId, entry.version);
    const docsAbs = path.join(projectDir, ...docsRel.split('/'));
    const present = fs.existsSync(docsAbs);
    const dsha = present ? sha256(docsAbs) : null;
    out.docs = { path: docsRel, exists: present, matches: present && !!entry.sha256 && dsha === entry.sha256 };
    if (present) { out.files.push({ path: docsRel, snapshot: path.posix.basename(docsRel), role: 'docs', sha256: dsha, bytes: fs.statSync(docsAbs).size }); out.fileCount = out.files.length; }
  }
  return out;
}

function cmdShow(args) {
  const projectDir = requireProject(args);
  const stageId = requireStage(args);
  const state = loadState(projectDir);
  const { def } = stageInfo(state, stageId);
  if (def.kind !== 'document') fail(`Stage '${stageId}' is a code stage; it has no saved versions.`);
  const st = state.stages[stageId];
  const version = args.version && args.version !== true ? Number(args.version) : st.currentVersion;
  if (!version) fail(`Stage '${stageId}' has no version yet.`);
  const entry = st.versions.find((v) => v.version === version);
  if (!entry) fail(`Version ${version} not found for stage '${stageId}'. Saved versions: ${st.versions.map((v) => v.version).join(', ') || 'none'}.`);
  const d = describeVersion(projectDir, state, stageId, entry);
  if (args.json) { console.log(JSON.stringify(d, null, 2)); return; }
  console.log(`${d.name} (${d.status})${d.partial ? ` PARTIAL: ${d.partialNote}` : ''}`);
  console.log(`  folder/file: ${d.path}; ${d.fileCount} file${d.fileCount === 1 ? '' : 's'}; bundle sha256 ${d.bundleSha256}; intact: ${d.intact}`);
  for (const f of d.files) console.log(`  - ${f.snapshot}  ${f.sha256}${f.bytes !== undefined ? `  ${f.bytes} bytes` : ''}`);
}

// Brings versions saved before per-version folders up to the current layout, without inventing anything:
//  - a model stage version that is the legacy single file gets versions/<stage>/vN/ holding a COPY of that file, marked partial;
//  - a plan or design document version whose docs/<slug>-<stage>-vN.md is missing gets that copy from its .agents/artifacts file.
// Each saved file's hash is verified against the state first. The live files are never snapshotted; the state entry, hashes, approvals
// and audit lines stay as they are. A version with no recorded hash is converted only with --accept-unrecorded-hash, and says so.
function cmdConvertVersions(args) {
  const projectDir = requireProject(args);
  const dry = args['dry-run'] === true;
  const acceptUnrecorded = args['accept-unrecorded-hash'] === true;
  const state = loadState(projectDir);
  const results = [];
  const todo = [];
  for (const def of stagesOf(state)) {
    if (def.kind !== 'document') continue;
    const cfg = modelConfig(state, def.id);
    for (const entry of state.stages[def.id].versions) {
      const r = { stage: def.id, version: entry.version };
      results.push(r);
      const set = (result, reason, extra = {}) => Object.assign(r, { result, ...(reason ? { reason } : {}), ...extra });
      if (entry.kind) { set('skipped', `already saved as ${entry.kind}`); continue; }
      const abs = path.join(projectDir, ...String(entry.path || '').split('/'));
      if (!entry.path || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) { set('skipped', 'no snapshot file was saved for this version'); continue; }
      if (!cfg && !isMarkdown(entry.path)) { set('skipped', 'not a document with a docs copy'); continue; }
      let dest;
      let docsAbs = null;
      if (cfg) {
        dest = versionDirRel(def.id, entry.version);
        if (fs.existsSync(path.join(projectDir, ...dest.split('/')))) { set('skipped', `${dest} already exists`); continue; }
      } else {
        dest = docsRelOf(state, projectDir, def.id, entry.version);
        docsAbs = path.join(projectDir, ...dest.split('/'));
        if (fs.existsSync(docsAbs)) {
          if (sha256(docsAbs) === sha256(abs)) set('skipped', `${dest} already exists`);
          else set('refused', `${dest} exists with different content (it was edited after this version was saved); it is not overwritten and the saved text stays in ${entry.path}`, { conflict: true });
          continue;
        }
      }
      const actual = sha256(abs);
      let unverified = false;
      if (!entry.sha256) {
        if (!acceptUnrecorded) { set('refused', 'the state records no sha256 for it, so the file cannot be verified (--accept-unrecorded-hash converts it and records that it was not verified)'); continue; }
        unverified = true;
      } else if (actual !== entry.sha256) { set('refused', `the saved file's sha256 ${actual} is not the recorded ${entry.sha256}`); continue; }
      set(dry ? 'would convert' : 'converted', unverified ? 'hash not recorded in the state; not verified' : null, { folder: dest });
      todo.push({ entry, abs, cfg, r, docsAbs, unverified, actual });
    }
  }
  if (todo.length && !dry) {
    const approver = resolveApprover(args);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = path.join(projectDir, STATE_DIR, BACKUPS_DIR, `generation-state.${stamp}.json`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(statePath(projectDir), backup);
    const slug = slugify(state.projectSlug || path.basename(path.resolve(projectDir)));
    for (const { entry, abs, cfg, r, docsAbs, unverified, actual } of todo) {
      const stageId = r.stage;
      if (!cfg) {
        fs.mkdirSync(path.dirname(docsAbs), { recursive: true });
        fs.copyFileSync(abs, docsAbs);
        continue;
      }
      const destAbs = path.join(projectDir, ...r.folder.split('/'));
      const name = path.basename(abs);
      fs.mkdirSync(destAbs, { recursive: true });
      fs.copyFileSync(abs, path.join(destAbs, name));
      const file = { path: path.posix.join(...cfg.root, name), snapshot: name, sha256: actual, bytes: fs.statSync(abs).size };
      const manifest = {
        schemaVersion: 1, stage: stageId, version: entry.version, name: `${slug}-${stageId}-v${entry.version}`, createdAt: entry.createdAt, files: [file], bundleSha256: hashArtifact(destAbs),
        partial: true, note: 'Converted from a version saved before per-version snapshots existed: only the main process was saved.', convertedFrom: entry.path, convertedAt: new Date().toISOString(),
        ...(unverified ? { sha256Recorded: false, hashNote: 'The state recorded no sha256 for this version; the hash is of the file as found at conversion and could not be verified against the state.' } : {}),
        ...(entry.approvedAt ? { approvedAt: entry.approvedAt, approvedBy: entry.approvedBy || null } : {}),
      };
      fs.writeFileSync(path.join(destAbs, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    }
    auditAppend(projectDir, {
      event: 'convert-versions', by: approver.by, approverSource: approver.source, backup: posix(path.relative(projectDir, backup)),
      converted: todo.map(({ r, unverified }) => ({ stage: r.stage, version: r.version, kind: modelConfig(state, r.stage) ? 'model-folder' : 'docs-copy', ...(unverified ? { hashVerified: false } : {}) })),
      detail: `${todo.length} legacy version(s) converted`,
    });
  }
  for (const r of results) console.log(`  ${r.stage} v${r.version}: ${r.result}${r.folder ? ` -> ${r.folder}` : ''}${r.reason ? ` (${r.reason})` : ''}`);
  if (!results.length) console.log('  (no saved versions yet)');
  console.log(dry ? 'DRY RUN: nothing was written.' : `${todo.length} version(s) converted.`);
  if (results.some((r) => r.result === 'refused' && !r.conflict)) process.exit(1);
}

function interviewLine(projectDir, stageId) {
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(projectDir, STATE_DIR, `plan-interview-${stageId}.json`), 'utf-8'));
    const open = (ledger.questions || []).filter((q) => q.status === 'pending').length;
    return `${(ledger.questions || []).length - open} of ${(ledger.questions || []).length} answered, ${open} open, ${ledger.status}`;
  } catch {
    return 'not started';
  }
}

// A docs/<slug>-<anything>-vN.md that is byte-identical to the recorded document of a version of a stage is a second copy written by hand
// (the engine writes only docs/<slug>-<stage>-vN.md); Studio would list it as another version. Returns one sentence per such file.
function duplicateDocCopies(projectDir, state) {
  const docsDir = path.join(projectDir, PATHS.docsDir);
  let names;
  try { names = fs.readdirSync(docsDir); } catch { return []; }
  const slug = slugify(state.projectSlug || path.basename(path.resolve(projectDir)));
  const recordedDocs = new Set();
  const sentences = [];
  const versions = [];
  for (const s of stagesOf(state)) {
    for (const v of (state.stages[s.id] && state.stages[s.id].versions) || []) {
      if (!isMarkdown(v.path)) continue;
      recordedDocs.add(path.basename(v.docs || docsRelOf(state, projectDir, s.id, v.version)));
      versions.push({ stage: s.id, v });
    }
  }
  for (const { stage, v } of versions) {
    const own = path.basename(v.docs || docsRelOf(state, projectDir, stage, v.version));
    const snap = path.join(projectDir, ...String(v.path).split(/[\\/]/));
    let sha = v.sha256;
    try { sha = sha || sha256(snap); } catch { continue; }
    for (const name of names) {
      if (name === own || recordedDocs.has(name) || !name.startsWith(`${slug}-`) || !new RegExp(`-v${v.version}\\.md$`).test(name)) continue;
      try { if (sha256(path.join(docsDir, name)) !== sha) continue; } catch { continue; }
      sentences.push(`${PATHS.docsDir}/${name} is a duplicate copy of the stage document ${PATHS.docsDir}/${own} (stage ${stage}, version ${v.version}); the engine keeps only ${own}, so remove the extra file.`);
    }
  }
  return [...new Set(sentences)];
}

function cmdStatus(args) {
  const projectDir = requireProject(args);
  const state = loadState(projectDir);
  const duplicates = duplicateDocCopies(projectDir, state);
  if (args.json) {
    const version = engineVersionOf(state);
    const out = version ? { ...state, engineVersion: version } : state;
    console.log(JSON.stringify(duplicates.length ? { ...out, warnings: duplicates } : out, null, 2));
    return;
  }
  console.log(`=== Generation State: ${state.projectName} (${state.projectSlug}, ${engineOf(state)}) ===`);
  if (engineVersionOf(state)) console.log(`  engine version: ${engineVersionOf(state)}`);
  if (state.agentic) {
    const a = state.agentic;
    console.log(`  agentic: ${a.enabled ? `yes (provider ${a.provider}, model ${a.model}, secret name ${a.secretName})` : 'no'}`);
    (a.providers || []).slice(1).forEach((p, i) => console.log(`  backup ${i + 1}: provider ${p.provider}, model ${p.model}, secret name ${p.secretName}`));
  }
  if (state.planInterview) {
    // A stage skipped for no persistence needs no interview, so it is not listed.
    const shown = interviewStagesOf(state.planInterview).filter((id) => state.stages[id] && state.stages[id].status !== 'skipped');
    const many = shown.length > 1;
    for (const id of shown) console.log(`  planning interview${many ? ` (${id})` : ''}: ${interviewLine(projectDir, id)}`);
  }
  for (const s of stagesOf(state)) {
    const st = state.stages[s.id];
    let detail = st.status;
    if (st.status === 'approved') detail += ` (v${st.currentVersion})`;
    if (st.status === 'complete') detail += ` (${st.revisions.length} revs)`;
    if (st.status === 'skipped') detail += ` (${st.skipReason})`;
    if (st.status === 'stale') detail += ` (STALE: ${st.staleReason})`;
    console.log(`  - ${s.id.padEnd(24)}: ${detail}`);
  }
  for (const w of duplicates) console.log(`  WARNING: ${w}`);
}

// The one place a legacy state file (no schemaVersion) is converted. Every assumption is written into the file (`migrations`).
function cmdMigrateState(args) {
  const projectDir = requireProject(args);
  const p = statePath(projectDir);
  const dry = args['dry-run'] === true;
  const raw = readStateFile(projectDir);
  if (raw.schemaVersion !== undefined) {
    if (!Number.isInteger(raw.schemaVersion) || raw.schemaVersion > CURRENT_SCHEMA_VERSION || raw.schemaVersion < 1) {
      fail(`${p} has schemaVersion ${JSON.stringify(raw.schemaVersion)}, which this engine cannot migrate (it understands up to ${CURRENT_SCHEMA_VERSION}). The file is left untouched.`);
    }
    console.log(`${p} is already at schemaVersion ${raw.schemaVersion}; nothing to do.`);
    return;
  }
  const state = JSON.parse(JSON.stringify(raw));
  const changes = [];
  const record = { from: 'legacy', to: CURRENT_SCHEMA_VERSION, at: new Date().toISOString(), changes };
  if (state.engine === undefined) {
    state.engine = LEGACY_DEFAULT_ENGINE;
    changes.push(`engine was not recorded; set to '${LEGACY_DEFAULT_ENGINE}' (state files written before engines existed describe Camunda projects)`);
  }
  const eng = ENGINES[state.engine];
  if (!eng) fail(`Unknown engine '${state.engine}' in ${p}; refusing to migrate. The file is left untouched.`);
  if (eng.versions && !state.engineVersion) {
    state.engineVersion = eng.defaultVersion;
    changes.push(`engineVersion was not recorded; set to the table default ${eng.defaultVersion}`);
  }
  if (!state.stages || typeof state.stages !== 'object') fail(`${p} has no stages; refusing to migrate.`);
  for (const def of eng.stages) {
    if (!state.stages[def.id]) {
      state.stages[def.id] = { kind: def.kind, status: 'not_started', currentVersion: 0, versions: [], revisions: [] };
      changes.push(`stage '${def.id}' did not exist yet; added as not_started`);
    }
  }
  state.schemaVersion = CURRENT_SCHEMA_VERSION;
  state.migrations = [...(state.migrations || []), record];
  const problems = validateState(state);
  if (problems.length) fail(`Migration refused, the result would not validate: ${problems.join('; ')}. The file is left untouched.`);
  const report = changes.length ? changes.map((c) => `  - ${c}`).join('\n') : '  - no value changed; schemaVersion added';
  if (dry) {
    console.log(`DRY RUN: ${p} would be migrated from legacy to schemaVersion ${CURRENT_SCHEMA_VERSION}. Nothing was written.\n${report}`);
    return;
  }
  const stamp = record.at.replace(/[:.]/g, '-');
  const backup = path.join(projectDir, STATE_DIR, BACKUPS_DIR, `generation-state.${stamp}.json`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(p, backup);
  record.backup = path.relative(projectDir, backup).split(path.sep).join('/');
  saveState(projectDir, state);
  auditAppend(projectDir, { event: 'migrate-state', detail: `legacy to schemaVersion ${CURRENT_SCHEMA_VERSION}`, backup: record.backup, changes });
  console.log(`Migrated ${p} from legacy to schemaVersion ${CURRENT_SCHEMA_VERSION}. Backup: ${backup}\n${report}`);
}

function cmdAudit(args) {
  const projectDir = requireProject(args);
  const state = loadState(projectDir);
  const entries = readAudit(projectDir);
  const problems = verifyAudit(entries);
  const approvals = entries.filter((e) => e.event === 'approve');
  const unattributed = approvals.filter((e) => !e.by).length;
  if (args.json) {
    console.log(JSON.stringify({ project: state.projectSlug, engine: state.engine, chainIntact: problems.length === 0, problems, unattributedApprovals: unattributed, entries }, null, 2));
  } else {
    console.log(`=== Audit trail: ${state.projectName} (${state.projectSlug}) ===`);
    if (!entries.length) console.log('  (no entries: this project predates the audit trail)');
    for (const e of entries) {
      const bits = [e.stage && `stage ${e.stage}`, e.version && `v${e.version}`, e.revision && `rev ${e.revision}`, e.event === 'approve' && `by ${e.by || 'UNATTRIBUTED'}`,
        e.sha256 && `sha256 ${e.sha256}`, e.staleStages && `stale: ${e.staleStages.join(', ') || 'none'}`, e.keptStages && e.keptStages.length > 0 && `kept: ${e.keptStages.join(', ')}`, e.mode && `mode ${e.mode}`, e.detail].filter(Boolean);
      console.log(`  ${String(e.seq).padStart(3)}  ${e.at}  ${e.event.padEnd(15)} ${bits.join('; ')}  [machine user ${e.machineUser}]`);
    }
    console.log(`  chain: ${problems.length ? `BROKEN (${problems.join('; ')})` : 'intact'}; approvals: ${approvals.length}, unattributed: ${unattributed}`);
  }
  if (problems.length) process.exit(1);
}

const COMMANDS = {
  'migrate-state': cmdMigrateState,
  audit: cmdAudit,
  init: cmdInit,
  'set-agentic': cmdSetAgentic,
  'set-name': cmdSetName,
  'set-engine-version': cmdSetEngineVersion,
  'check-gate': cmdCheckGate,
  'new-version': cmdNewVersion,
  approve: cmdApprove,
  'revoke-unsigned': cmdRevokeUnsigned,
  start: cmdStart,
  complete: cmdComplete,
  'record-revision': cmdRecordRevision,
  skip: cmdSkip,
  rollback: cmdRollback,
  'prune-versions': cmdPruneVersions,
  show: cmdShow,
  'convert-versions': cmdConvertVersions,
  status: cmdStatus,
};

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd) {
    console.log(`Usage: engine.js <${Object.keys(COMMANDS).join('|')}> [options]`);
    process.exit(1);
  }
  if (!COMMANDS[cmd]) fail(`Unknown command '${cmd}'`);
  COMMANDS[cmd](args);
}

if (require.main === module) main();

module.exports = { slugify, VERSIONS_DIR, ENGINES, LEGACY_ENGINE, LLM_PROVIDERS, CURRENT_SCHEMA_VERSION, skipTargets };
