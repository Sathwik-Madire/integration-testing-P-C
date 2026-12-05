import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { approvalKeyReady, attestationValid, ensureApprovalKey, privateKeyAclArgs, recordSignedApproval, revokeUnsignedApprovals, writeAttestation } from '../src/approval-key.js';
import { judge } from '../src/guard.js';

describe('Studio approval key', () => {
  it('is made once and kept', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-key-'));
    expect(approvalKeyReady(dir)).toBe(false);
    ensureApprovalKey(dir);
    const first = fs.readFileSync(path.join(dir, 'approval-key.pem'), 'utf-8');
    ensureApprovalKey(dir);
    expect(approvalKeyReady(dir)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'approval-key.pem'), 'utf-8')).toBe(first);
  });

  it('is out of an agent\'s reach: the guard refuses commands that name the key', () => {
    expect(judge('cat ~/.orkest-studio/approval-key.pem').allow).toBe(false);
    expect(judge('echo $ORKEST_APPROVAL_PRIVKEY').allow).toBe(false);
  });
});

describe('the key file on Windows', () => {
  const made = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-key-acl-'));

  it('is limited to the current user with icacls, given as an argument list', () => {
    expect(privateKeyAclArgs('C:\\Users\\me\\key.pem', 'PC\\me')).toEqual(['C:\\Users\\me\\key.pem', '/inheritance:r', '/grant:r', 'PC\\me:(R,W)']);
  });

  it('runs icacls on the private key only, once, on win32', () => {
    const dir = made();
    const calls: [string, string[]][] = [];
    ensureApprovalKey(dir, { platform: 'win32', user: 'PC\\me', run: (f, a) => void calls.push([f, a]) });
    expect(calls).toEqual([['icacls', privateKeyAclArgs(path.join(dir, 'approval-key.pem'), 'PC\\me')]]);
    ensureApprovalKey(dir, { platform: 'win32', user: 'PC\\me', run: (f, a) => void calls.push([f, a]) });
    expect(calls).toHaveLength(1);
  });

  it('does no access-list work on Linux or macOS', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const calls: unknown[] = [];
      ensureApprovalKey(made(), { platform, run: (...a) => void calls.push(a) });
      expect(calls).toEqual([]);
    }
  });

  it('only warns when icacls fails, in plain words, and never prints the key', () => {
    const dir = made();
    const warned: string[] = [];
    expect(() => ensureApprovalKey(dir, { platform: 'win32', user: 'PC\\me', run: () => { throw new Error('boom'); }, warn: (t) => void warned.push(t) })).not.toThrow();
    expect(approvalKeyReady(dir)).toBe(true);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/could not limit access/);
    expect(warned[0]).not.toContain(fs.readFileSync(path.join(dir, 'approval-key.pem'), 'utf-8').split('\n')[1]!);
  });
});

describe('project attestation', () => {
  const require = createRequire(import.meta.url);
  const signedChat = require('../../../../.claude/skills/orkest-core/scripts/signed_chat.js') as { verifyAttestation: (projectDir: string) => { ok: boolean; signedFrom?: string } };
  const keep = process.env.ORKEST_STUDIO_HOME;
  afterEach(() => {
    if (keep === undefined) delete process.env.ORKEST_STUDIO_HOME;
    else process.env.ORKEST_STUDIO_HOME = keep;
  });
  function project(state: unknown = { schemaVersion: 1, engine: 'camunda', stages: {} }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-attest-'));
    const studio = path.join(root, 'studio');
    ensureApprovalKey(studio);
    process.env.ORKEST_STUDIO_HOME = studio;
    const dir = path.join(root, 'loan');
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    if (state) fs.writeFileSync(path.join(dir, '.agents', 'generation-state.json'), JSON.stringify(state));
    return { studio, dir, file: path.join(dir, '.agents', 'studio-attestation.json') };
  }

  it('writes an attestation the engine side verifies, and never replaces a valid one', () => {
    const { studio, dir, file } = project();
    expect(writeAttestation(studio, dir)).toBe(true);
    expect(attestationValid(studio, dir)).toBe(true);
    expect(signedChat.verifyAttestation(dir)).toMatchObject({ ok: true });
    const first = fs.readFileSync(file, 'utf-8');
    expect(writeAttestation(studio, dir)).toBe(true);
    expect(fs.readFileSync(file, 'utf-8')).toBe(first);
  });

  it('does nothing without Studio\'s key or without a generation state', () => {
    const { studio, dir, file } = project(null);
    expect(writeAttestation(studio, dir)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(writeAttestation(path.join(studio, 'nowhere'), dir)).toBe(false);
  });

  it('grandfathers nothing: an attestation has no list, and a lost one is simply replaced', () => {
    const state = { schemaVersion: 1, engine: 'camunda', stages: { 'implementation-plan': { kind: 'document', status: 'approved', versions: [{ version: 1, status: 'approved', sha256: 'abc' }] }, bpmn: { kind: 'document', status: 'not_started', versions: [] } } };
    const { studio, dir, file } = project(state);
    expect(writeAttestation(studio, dir)).toBe(true);
    const body = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    expect(body.legacy).toBeUndefined();
    expect(Object.keys(body).sort()).toEqual(['engine', 'schema', 'sig', 'signedFrom', 'slug']);
    expect(body.engine).toBe('camunda');
    expect(signedChat.verifyAttestation(dir).ok).toBe(true);
    // The old four-part attestation (with a legacy list) is not valid any more.
    const key = crypto.createPrivateKey(fs.readFileSync(path.join(studio, 'approval-key.pem'), 'utf-8'));
    const old = JSON.stringify(['orkest-attest-v2', 'loan', body.signedFrom, ['implementation-plan@abc']]);
    fs.writeFileSync(file, JSON.stringify({ ...body, legacy: ['implementation-plan@abc'], sig: crypto.sign(null, Buffer.from(old), key).toString('base64') }));
    expect(signedChat.verifyAttestation(dir).ok).toBe(false);
    fs.rmSync(file);
    expect(writeAttestation(studio, dir)).toBe(true);
    expect(signedChat.verifyAttestation(dir).ok).toBe(true);
  });

  it('signs the engine too (round 4): the text is v3, the engine comes from the state, and a v2 or engine-less attestation is refused', () => {
    const { studio, dir, file } = project({ schemaVersion: 1, engine: 'kogito', stages: {} });
    expect(writeAttestation(studio, dir)).toBe(true);
    expect(signedChat.verifyAttestation(dir)).toMatchObject({ ok: true, engine: 'kogito' });
    const good = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const key = crypto.createPrivateKey(fs.readFileSync(path.join(studio, 'approval-key.pem'), 'utf-8'));
    const v2 = crypto.sign(null, Buffer.from(JSON.stringify(['orkest-attest-v2', 'loan', good.signedFrom])), key).toString('base64');
    fs.writeFileSync(file, JSON.stringify({ ...good, sig: v2 }));
    expect(signedChat.verifyAttestation(dir).ok).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...good, engine: 'camunda' }));
    expect(signedChat.verifyAttestation(dir).ok).toBe(false);
    expect(attestationValid(studio, dir)).toBe(false);
    const { engine: _drop, ...noEngine } = good;
    fs.writeFileSync(file, JSON.stringify(noEngine));
    expect(signedChat.verifyAttestation(dir).ok).toBe(false);
    // A state with no engine cannot be attested.
    const bare = project({ schemaVersion: 1, stages: {} });
    expect(writeAttestation(bare.studio, bare.dir)).toBe(false);
  });

  it('revokeUnsignedApprovals reopens an unsigned approval through the engine and does nothing the second time', () => {
    const { studio, dir, file } = project(null);
    const repoRoot = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
    const engine = path.join(repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
    const run = (...a: string[]) => execFileSync(process.execPath, [engine, ...a, '--project', dir], { encoding: 'utf-8', env: { ...process.env, ORKEST_STUDIO_HOME: studio } });
    run('init', '--engine', 'camunda', '--name', 'Loan', '--engine-version', '8.9');
    const stateFile = path.join(dir, '.agents', 'generation-state.json');
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    fs.writeFileSync(path.join(dir, 'plan.md'), 'plan');
    const sha = crypto.createHash('sha256').update('plan').digest('hex');
    s.stages['implementation-plan'] = { ...s.stages['implementation-plan'], status: 'approved', currentVersion: 1, versions: [{ version: 1, path: 'plan.md', status: 'approved', sha256: sha, approvedBy: 'Old', approvedAt: '2024-01-01T00:00:00.000Z' }] };
    fs.writeFileSync(stateFile, JSON.stringify(s));
    expect(writeAttestation(studio, dir)).toBe(true);
    expect(revokeUnsignedApprovals(repoRoot, dir, studio)).toBeNull();
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    expect(after.stages['implementation-plan'].status).toBe('pending_approval');
    expect(after.stages['implementation-plan'].currentVersion).toBe(1);
    const text = fs.readFileSync(stateFile, 'utf-8');
    expect(revokeUnsignedApprovals(repoRoot, dir, studio)).toBeNull();
    expect(fs.readFileSync(stateFile, 'utf-8')).toBe(text);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('replaces a forged or copied attestation, which the engine side refuses', () => {
    const { studio, dir, file } = project();
    expect(writeAttestation(studio, dir)).toBe(true);
    const good = JSON.parse(fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(file, JSON.stringify({ ...good, signedFrom: '1999-01-01T00:00:00.000Z' }));
    expect(attestationValid(studio, dir)).toBe(false);
    expect(signedChat.verifyAttestation(dir).ok).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ ...good, slug: 'other' }));
    expect(signedChat.verifyAttestation(dir).ok).toBe(false);
    expect(writeAttestation(studio, dir)).toBe(true);
    expect(signedChat.verifyAttestation(dir).ok).toBe(true);
  });
});

describe('recordSignedApproval (round 4): the click is bound to the version the person saw', () => {
  function fakeRepo() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-approve-'));
    const studio = path.join(root, 'studio');
    ensureApprovalKey(studio);
    const log = path.join(root, 'argv.json');
    const engine = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
    fs.mkdirSync(path.dirname(engine), { recursive: true });
    fs.writeFileSync(engine, `require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`);
    return { root, studio, log };
  }
  const sha = 'a'.repeat(64);

  it('passes the hash it was given to the engine as --expect-sha256', () => {
    const { root, studio, log } = fakeRepo();
    const refusal = recordSignedApproval({ repoRoot: root, projectDir: path.join(root, 'loan'), stage: 'implementation-plan', version: 2, by: 'Alice', studioDir: studio, sha256: sha.toUpperCase() });
    expect(refusal).toBeNull();
    const argv = JSON.parse(fs.readFileSync(log, 'utf-8')) as string[];
    expect(argv.slice(argv.indexOf('--expect-sha256'))).toEqual(['--expect-sha256', sha]);
    expect(argv).toContain('--approved-by');
  });

  it('refuses, without running the engine, when the click names no version it looked at', () => {
    const { root, studio, log } = fakeRepo();
    for (const bad of [undefined, null, '', 'not-a-hash', 'a'.repeat(63)]) {
      const refusal = recordSignedApproval({ repoRoot: root, projectDir: path.join(root, 'loan'), stage: 'implementation-plan', version: 2, by: 'Alice', studioDir: studio, sha256: bad as string | null | undefined });
      expect(refusal).toBe('Refresh the page: the approval must name the version you looked at.');
    }
    expect(fs.existsSync(log)).toBe(false);
  });
});

describe('system installers', () => {
  it('are refused to the agent, while project libraries are still a permission it can ask for', () => {
    for (const cmd of ['apt install nmap', 'apt-get install -y curl', 'winget install Git.Git', 'brew install node', 'sudo apt install x']) expect(judge(cmd).allow, cmd).toBe(false);
  });
});
