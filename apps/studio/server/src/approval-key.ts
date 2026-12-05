import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { LAYOUT } from './config.js';
import { NO_ACTOR_MESSAGE } from './auth/actor.js';
import { readGenerationState } from './stages.js';

/**
 * The person's "yes" must pass through Studio. Studio holds a private key in its own folder (never in an agent's environment) and publishes the public half;
 * once the public key exists, `engine.js approve` accepts only an approval signed with the private key (.claude/skills/orkest-core/scripts/generation-state/engine.js, "signed approvals").
 * An agent that is told to approve, or invents an approval, can no longer record one. This is not a sandbox: an agent running as the same operating-system user
 * could still read the key file, so the guard refuses commands that name it.
 */
const PRIVATE = 'approval-key.pem';
const PUBLIC = 'approval-key.pub.pem';

/** The icacls arguments that leave a file readable and writable by one user only: inheritance removed, every other grant replaced. Pure, so it can be tested without Windows. */
export function privateKeyAclArgs(file: string, user: string): string[] {
  return [file, '/inheritance:r', '/grant:r', `${user}:(R,W)`];
}

export interface KeyFileOptions {
  platform?: NodeJS.Platform;
  /** Replaced in tests; execFileSync otherwise (an argument array, no shell). */
  run?: (file: string, args: string[]) => unknown;
  warn?: (text: string) => void;
  user?: string;
}

/** The current user's account name, which icacls resolves on this computer. */
const currentUser = (): string => os.userInfo().username;

/**
 * On Windows the mode 0o600 does nothing, so the key file's access list is narrowed to the current user (best effort: a failure is only a warning and never prints the key).
 * This does not stop a program running as the same user: the protected environment (the sandbox) is the real boundary.
 */
export function restrictKeyFile(file: string, { platform = process.platform, run = (f, a) => execFileSync(f, a, { stdio: 'ignore', windowsHide: true, timeout: 15_000 }), warn = (t) => console.warn(t), user = currentUser() }: KeyFileOptions = {}): void {
  if (platform !== 'win32') return;
  try {
    run('icacls', privateKeyAclArgs(file, user));
  } catch {
    warn('Studio could not limit access to its approval key file to your Windows account. Approvals still work, but other programs on this computer may be able to read the file.');
  }
}

/** Makes the key pair once. Called when Studio starts. */
export function ensureApprovalKey(studioDir: string, options: KeyFileOptions = {}): void {
  if (fs.existsSync(path.join(studioDir, PRIVATE)) && fs.existsSync(path.join(studioDir, PUBLIC))) return;
  fs.mkdirSync(studioDir, { recursive: true });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(studioDir, PRIVATE), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  restrictKeyFile(path.join(studioDir, PRIVATE), options);
  fs.writeFileSync(path.join(studioDir, PUBLIC), publicKey.export({ type: 'spki', format: 'pem' }));
}

export const approvalKeyReady = (studioDir: string): boolean => fs.existsSync(path.join(studioDir, PRIVATE)) && fs.existsSync(path.join(studioDir, PUBLIC));

/** `sha256`: the hash of the version the person was shown (the card sends it); the engine refuses to approve anything else. Required: an approval that names no version the person looked at is refused. */
export interface ApprovalInput {
  repoRoot: string; projectDir: string; stage: string; version: number; by: string; studioDir: string; sha256?: string | null;
  /** The role Studio verified for the person ('admin' or 'developer'); signed with the approval. */
  role?: string | null;
  /** The shared vault's signature of a production approval; the engine checks it offline against the exported vault key before it records anything. */
  vaultSignature?: string | null;
}

/** Why an approval cannot be recorded for this hash and person, checked before anything is signed or run; null when both are acceptable. */
export function checkApprovalInput(input: { sha256?: string | null; by?: string | null }): string | null {
  if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(input.sha256)) return 'Refresh the page: the approval must name the version you looked at.';
  // Under the verified signed-in person's name, or not at all: there is no fallback to a computer user name or a typed name.
  if (!input.by?.trim()) return NO_ACTOR_MESSAGE;
  return null;
}

/** Records the approval the person just gave, signed. Returns null on success, or the engine's own refusal. */
export function recordSignedApproval(input: ApprovalInput): string | null {
  const invalid = checkApprovalInput(input);
  if (invalid) return invalid;
  const by = input.by.trim();
  if (typeof input.sha256 !== 'string') return 'Refresh the page: the approval must name the version you looked at.';
  const key = fs.readFileSync(path.join(input.studioDir, PRIVATE), 'utf-8');
  try {
    execFileSync(process.execPath, [path.join(input.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), 'approve', '--project', input.projectDir, '--stage', input.stage, '--version', String(input.version), '--approved-by', by, '--expect-sha256', input.sha256.toLowerCase(), ...(input.role ? ['--approver-role', input.role] : []), ...(input.vaultSignature ? ['--vault-signature', input.vaultSignature] : [])], {
      cwd: input.repoRoot,
      env: { ...process.env, ORKEST_STUDIO_HOME: input.studioDir, ORKEST_APPROVAL_PRIVKEY: Buffer.from(key).toString('base64') },
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 60_000,
    });
    return null;
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return `${e.stderr ?? ''}${e.stdout ?? ''}`.trim().split('\n').slice(-3).join(' ') || e.message || 'The approval could not be recorded.';
  }
}

export type StageAction = 'complete' | 'record-revision';
export interface StageCompletionInput {
  repoRoot: string; projectDir: string; studioDir: string; action: StageAction; stage: string; summary?: string | null; commit?: string | null;
  /** How long the engine may run (its gate included), in milliseconds; from configuration/gate-trust.json. */
  timeoutMs: number;
}
/** What the engine said, at most this many characters of the end of it (the gate's list of what to fix is at the end). */
const STAGE_OUTPUT_LIMIT = 6000;

/**
 * Runs one of the repository's Node tools as Studio: with Studio's key in the child's environment (and the agent secret removed), no shell, a time limit. Resolves with the tool's own
 * words (the end of them); `ok` is true only when it exited 0. The tools that take the key never hand it to what they run (the engine strips it from its gate, trusted_results.js from its check).
 */
function runAsStudio(input: { repoRoot: string; studioDir: string; args: string[]; timeoutMs: number; noKey: string }): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    let key: string;
    try {
      key = fs.readFileSync(path.join(input.studioDir, PRIVATE), 'utf-8');
    } catch {
      resolve({ ok: false, output: input.noKey });
      return;
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ORKEST_STUDIO_HOME: input.studioDir, ORKEST_APPROVAL_PRIVKEY: Buffer.from(key).toString('base64') };
    delete env.ORKEST_AGENT_SECRET;
    execFile(process.execPath, input.args, { cwd: input.repoRoot, env, encoding: 'utf-8', timeout: input.timeoutMs, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const text = `${stdout ?? ''}${stderr ?? ''}`.trim();
      const tail = text.length > STAGE_OUTPUT_LIMIT ? text.slice(-STAGE_OUTPUT_LIMIT) : text;
      if (!error) return resolve({ ok: true, output: tail });
      const e = error as NodeJS.ErrnoException & { killed?: boolean };
      resolve({ ok: false, output: e.killed ? `${tail}\nStudio stopped the check because it took too long, so nothing was recorded.`.trim() : tail || 'The tool refused and said nothing.' });
    });
  });
}

/**
 * Records the completion of a code stage as Studio: runs `engine.js complete` (or `record-revision`) with Studio's key, so the stage's gate runs here and Studio signs the result
 * (.claude/skills/orkest-core/scripts/generation-state/engine.js, "gap 2"). The coding agent asks for this through the agent route; it never holds the key.
 */
export function recordStageCompletion(input: StageCompletionInput): Promise<{ ok: boolean; output: string }> {
  const args = [path.join(input.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), input.action, '--project', input.projectDir, '--stage', input.stage];
  if (input.summary) args.push('--summary', input.summary);
  if (input.commit) args.push('--commit', input.commit);
  return runAsStudio({ repoRoot: input.repoRoot, studioDir: input.studioDir, args, timeoutMs: input.timeoutMs, noKey: 'Studio has no approval key on this computer, so it cannot record the completion.' });
}

export interface StageSkipInput {
  repoRoot: string; projectDir: string; studioDir: string; stage: string;
  /** The reason the person gave, already checked (plain text). */
  reason: string;
  /** The signed-in person's verified name and the role Studio verified for them; both are signed into the skip record. */
  by: string; role: string;
  timeoutMs: number;
}
/**
 * Records a skip that a person approved, as Studio: runs `engine.js skip` with Studio's key, the person's name and role and their reason, so the skip record is signed by Studio
 * (.claude/skills/orkest-core/scripts/generation-state/engine.js, "Skipping a stage"). The coding agent cannot do this: its own `skip` holds no key and is refused.
 */
export function recordStageSkip(input: StageSkipInput): Promise<{ ok: boolean; output: string }> {
  const args = [path.join(input.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), 'skip', '--project', input.projectDir, '--stage', input.stage,
    '--reason', input.reason, '--skipped-by', input.by, '--skipper-role', input.role];
  return runAsStudio({ repoRoot: input.repoRoot, studioDir: input.studioDir, args, timeoutMs: input.timeoutMs, noKey: 'Studio has no approval key on this computer, so it cannot record the skip.' });
}

export interface TrustedRunInput { repoRoot: string; projectDir: string; studioDir: string; kind: string; label: string; timeoutMs: number }
/**
 * Runs a configured check as Studio and signs the result (.claude/skills/orkest-core/scripts/trusted_results.js `record`; the command, folder and results are fixed in configuration/trusted-results.json,
 * never taken from the request). A gate that needs the check (the migration readiness gate) then accepts that signed run and no result file the agent wrote.
 */
export function recordTrustedRun(input: TrustedRunInput): Promise<{ ok: boolean; output: string }> {
  const args = [path.join(input.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'trusted_results.js'), 'record', '--project', input.projectDir, '--kind', input.kind, '--label', input.label];
  return runAsStudio({ repoRoot: input.repoRoot, studioDir: input.studioDir, args, timeoutMs: input.timeoutMs, noKey: 'Studio has no approval key on this computer, so it cannot record the run.' });
}

let cachedKey: { file: string; mtimeMs: number; key: crypto.KeyObject } | null = null;

/**
 * Signs a message the person typed, over the JSON array `["orkest-chat-v2", <project>, <number>, <text>]` (the same text .claude/skills/orkest-core/scripts/signed_chat.js checks), so the planning
 * interview can show that a quoted answer was typed by the person. Returns null when Studio has no key yet.
 */
export function signChat(studioDir: string, slug: string, seq: number, text: string): string | null {
  const file = path.join(studioDir, PRIVATE);
  try {
    // The cache follows the file: a key that was replaced or removed is never used from memory.
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (!cachedKey || cachedKey.file !== file || cachedKey.mtimeMs !== mtimeMs) cachedKey = { file, mtimeMs, key: crypto.createPrivateKey(fs.readFileSync(file, 'utf-8')) };
  } catch {
    cachedKey = null;
    return null;
  }
  return crypto.sign(null, Buffer.from(JSON.stringify(['orkest-chat-v2', slug, seq, text])), cachedKey.key).toString('base64');
}

/** Signs a text with Studio's approval key (for the files Studio itself publishes beside its public key, such as the vault key export). null when Studio has no key yet. */
export function signWithApprovalKey(studioDir: string, text: string): string | null {
  try {
    return crypto.sign(null, Buffer.from(text), crypto.createPrivateKey(fs.readFileSync(path.join(studioDir, PRIVATE), 'utf-8'))).toString('base64');
  } catch {
    return null;
  }
}

/** True when `sig` is Studio's signature of `text` (checked with the public key beside the private one). */
export function verifyWithApprovalKey(studioDir: string, text: string, sig: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(text), crypto.createPublicKey(fs.readFileSync(path.join(studioDir, PUBLIC), 'utf-8')), Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

const ATTESTATION = 'studio-attestation.json';

interface Attestation { schema: number; slug: string; signedFrom: string; engine: string; sig: string }
/** The engine is signed too: the state file's own `engine` picks the stage list and the model folders and is the agent's to write (.claude/skills/orkest-core/scripts/signed_chat.js checks the same text). */
const attestationText = (slug: string, signedFrom: string, engine: string) => JSON.stringify(['orkest-attest-v3', slug, signedFrom, engine]);
const attestationPath = (projectDir: string) => path.join(projectDir, LAYOUT.state, ATTESTATION);

/** True when the project holds an attestation that Studio's key signed for exactly this folder name. */
export function attestationValid(studioDir: string, projectDir: string): boolean {
  try {
    const att = JSON.parse(fs.readFileSync(attestationPath(projectDir), 'utf-8')) as Attestation;
    if (att.schema !== 1 || att.slug !== path.basename(path.resolve(projectDir)) || typeof att.engine !== 'string' || !att.engine) return false;
    const pub = crypto.createPublicKey(fs.readFileSync(path.join(studioDir, PUBLIC), 'utf-8'));
    return crypto.verify(null, Buffer.from(attestationText(att.slug, att.signedFrom, att.engine)), pub, Buffer.from(att.sig, 'base64'));
  } catch {
    return false;
  }
}

/**
 * Studio's signed statement that this project is under signed approvals from now on (the state file is the agent's to write, so it cannot say so itself).
 * Never replaces a valid one. Nothing is grandfathered: an approval without Studio's signature never stands, so a lost or forged attestation is simply replaced.
 * (An approval that predates signing is reopened by `engine.js revoke-unsigned`, see `revokeUnsignedApprovals`.)
 * Returns true when a valid attestation is in place afterwards.
 */
export function writeAttestation(studioDir: string, projectDir: string): boolean {
  if (!approvalKeyReady(studioDir)) return false;
  if (attestationValid(studioDir, projectDir)) return true;
  const state = readGenerationState(projectDir);
  if (!state) return false;
  // The engine comes from the project's generation state as it is when Studio signs.
  const engine = typeof state.engine === 'string' ? state.engine : '';
  if (!engine) return false;
  const slug = path.basename(path.resolve(projectDir));
  const signedFrom = new Date().toISOString();
  const key = crypto.createPrivateKey(fs.readFileSync(path.join(studioDir, PRIVATE), 'utf-8'));
  const sig = crypto.sign(null, Buffer.from(attestationText(slug, signedFrom, engine)), key).toString('base64');
  const body: Attestation = { schema: 1, slug, signedFrom, engine, sig };
  fs.mkdirSync(path.dirname(attestationPath(projectDir)), { recursive: true });
  fs.writeFileSync(attestationPath(projectDir), JSON.stringify(body, null, 2) + '\n');
  return true;
}

/**
 * Reopens, for the person's Approve button, every approval of the project that carries no valid Studio signature (`engine.js revoke-unsigned`; the engine decides which).
 * Runs with the public key only: it signs nothing. Returns null when it ran, or the engine's own refusal.
 */
export function revokeUnsignedApprovals(repoRoot: string, projectDir: string, studioDir: string): string | null {
  try {
    execFileSync(process.execPath, [path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js'), 'revoke-unsigned', '--project', projectDir], {
      cwd: repoRoot,
      env: { ...process.env, ORKEST_STUDIO_HOME: studioDir },
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 60_000,
    });
    return null;
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return `${e.stderr ?? ''}${e.stdout ?? ''}`.trim().split('\n').slice(-3).join(' ') || e.message || 'The unsigned approvals could not be reopened.';
  }
}
