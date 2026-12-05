import fs from 'node:fs';
import path from 'node:path';
import type { VerificationReport } from '../../shared/types.js';
import { LAYOUT } from './config.js';

/**
 * The static and dynamic testing of a migration, read from `migration/<slug>-verification.json` (written by .claude/skills/c7-test-to-cpt/scripts/verification.py) and the
 * numbered reports it leaves in docs/. Studio only reads them; running the checks is the agent's job.
 */
export function readVerification(projectDir: string, slug: string): VerificationReport {
  const docs = path.join(projectDir, LAYOUT.docs);
  let reports: VerificationReport['reports'] = [];
  try {
    reports = fs.readdirSync(docs)
      .flatMap((name) => {
        const m = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-verification-report-v(\\d+)\\.md$`).exec(name);
        return m ? [{ n: Number(m[1]), name }] : [];
      })
      .sort((a, b) => b.n - a.n)
      .map((r) => ({ label: `Verification report, version ${r.n}`, path: `${LAYOUT.docs}/${r.name}` }));
  } catch {
    reports = [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(projectDir, 'migration', `${slug}-verification.json`), 'utf-8')) as Record<string, unknown>;
    if (typeof raw !== 'object' || raw === null || typeof raw.static !== 'object' || typeof raw.dynamic !== 'object') return { available: false, reports };
    return {
      available: true,
      generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : undefined,
      static: raw.static as VerificationReport['static'],
      dynamic: raw.dynamic as VerificationReport['dynamic'],
      testsCreated: Array.isArray(raw.testsCreated) ? (raw.testsCreated as VerificationReport['testsCreated']) : [],
      reports,
    };
  } catch {
    return { available: false, reports };
  }
}
