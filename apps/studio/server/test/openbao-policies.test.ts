import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SKILLS_KEY_SECRET } from '../src/skills-key.js';
import { RESERVED_SECRET_NAMES } from '../src/openbao/reserved.js';

// The least-privilege matrix of deploy/openbao/policies (pentest PT-06, audit DEPL-01). The HCL is read by a small matcher that follows OpenBao's rule: the
// most specific path wins (an exact path beats a glob, the longer glob beats the shorter); `deny` beats everything.
const DIR = path.resolve(__dirname, '../../../../deploy/openbao/policies');

function stanzas(file: string): Map<string, string[]> {
  const text = fs.readFileSync(path.join(DIR, file), 'utf-8').replace(/#.*$/gm, '');
  const out = new Map<string, string[]>();
  for (const m of text.matchAll(/path\s+"([^"]+)"\s*\{\s*capabilities\s*=\s*\[([^\]]*)\]\s*\}/g)) out.set(m[1]!, [...m[2]!.matchAll(/"([a-z]+)"/g)].map((c) => c[1]!));
  return out;
}

function can(file: string, requestPath: string): string[] {
  const rules = stanzas(file);
  let best: { len: number; exact: boolean; caps: string[] } | null = null;
  for (const [pattern, caps] of rules) {
    const glob = pattern.endsWith('*');
    const base = glob ? pattern.slice(0, -1) : pattern;
    const hit = glob ? requestPath.startsWith(base) : requestPath === pattern;
    if (!hit) continue;
    const candidate = { len: base.length, exact: !glob, caps };
    if (best === null || candidate.exact && !best.exact || (candidate.exact === best.exact && candidate.len > best.len)) best = candidate;
  }
  return best === null || best.caps.includes('deny') ? [] : best.caps;
}

const SKILLS = `orkest-ai/data/${SKILLS_KEY_SECRET}`;

describe('policy matrix: the desktop skills key', () => {
  it('developer: create and read on the one path, never update, patch, delete or list', () => {
    const caps = can('orkest-developer.hcl', SKILLS);
    expect(caps.sort()).toEqual(['create', 'read']);
    expect(can('orkest-developer.hcl', `orkest-ai/delete/${SKILLS_KEY_SECRET}`)).toEqual([]);
    expect(can('orkest-developer.hcl', `orkest-ai/destroy/${SKILLS_KEY_SECRET}`)).toEqual([]);
    expect(can('orkest-developer.hcl', `orkest-ai/metadata/${SKILLS_KEY_SECRET}`)).toEqual([]);
  });
  it('admin: read, create, update and patch; never delete, undelete or destroy it', () => {
    expect(can('orkest-admin.hcl', SKILLS).sort()).toEqual(['create', 'patch', 'read', 'update']);
    for (const verb of ['delete', 'undelete', 'destroy']) expect(can('orkest-admin.hcl', `orkest-ai/${verb}/${SKILLS_KEY_SECRET}`)).toEqual([]);
  });
});

describe('policy matrix: everything else', () => {
  it('developer reads project and shared secrets but cannot write, delete or list the mount', () => {
    expect(can('orkest-developer.hcl', 'orkest-ai/data/shop')).toEqual(['read']);
    expect(can('orkest-developer.hcl', 'orkest-ai/data/shared')).toEqual(['read']);
    expect(can('orkest-developer.hcl', 'orkest-ai/metadata/')).toEqual([]);
    expect(can('orkest-developer.hcl', 'orkest-ai/metadata/shop')).toEqual([]);
  });
  it('developer cannot read platform secrets (approvals, platform) and cannot sign', () => {
    for (const name of RESERVED_SECRET_NAMES) {
      if (name === SKILLS_KEY_SECRET) continue;
      expect(can('orkest-developer.hcl', `orkest-ai/data/${name}`), name).toEqual([]);
    }
    expect(can('orkest-developer.hcl', 'transit/sign/orkest-approvals')).toEqual([]);
    expect(can('orkest-developer.hcl', 'transit/verify/orkest-approvals')).toEqual(['update']);
  });
  it('admin keeps full control of project secrets and signs approvals', () => {
    expect(can('orkest-admin.hcl', 'orkest-ai/data/shop').sort()).toEqual(['create', 'delete', 'list', 'patch', 'read', 'update']);
    expect(can('orkest-admin.hcl', 'transit/sign/orkest-approvals')).toEqual(['update']);
  });
  it('the backup job reads no secret', () => {
    expect(can('orkest-backup.hcl', 'orkest-ai/data/shop')).toEqual([]);
    expect(can('orkest-backup.hcl', SKILLS)).toEqual([]);
  });
});
