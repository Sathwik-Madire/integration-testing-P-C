import fs from 'node:fs';
import path from 'node:path';
import type { SecurityFinding, SecurityReport, SecurityState } from '../../shared/types.js';

// Studio never runs the security scan. This module only reads `security/summary.json`, which the stage's gate
// (.claude/skills/camunda-security-review/scripts/security_gate.py) leaves in the project after rendering the scan into plain language.

const MAX_BYTES = 2 * 1024 * 1024;
const SCHEMA_VERSION = 1;
const STATES: readonly SecurityState[] = ['not-run', 'untriaged', 'blocked', 'passed', 'incomplete'];
const SEVERITIES: readonly SecurityFinding['severity'][] = ['Critical', 'High', 'Medium', 'Low'];
export const NOT_RUN_VERDICT = 'The security review has not been run yet.';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.flatMap((v) => (record(v) ? [record(v)!] : [])) : []);

const notRun = (): SecurityReport => ({
  state: 'not-run', verdict: NOT_RUN_VERDICT, checkedAt: null, countsText: '',
  counts: { critical: 0, high: 0, medium: 0, low: 0, harmless: 0, excepted: 0 },
  findings: [], notChecked: [], acceptedRisks: [],
  details: { rules: [], published: [], tools: { ran: [], details: [], skipped: [], failed: [] }, engines: [], mergeNotes: [], reviewerSummary: '' },
});

function finding(raw: Record<string, unknown>): SecurityFinding | null {
  const severity = SEVERITIES.find((s) => s === raw.severity);
  if (typeof raw.title !== 'string' || raw.title === '' || !severity) return null;
  const d = record(raw.details) ?? {};
  return {
    title: raw.title, severity, blocking: raw.blocking === true, statusWord: text(raw.statusWord), where: text(raw.where),
    whyItMatters: text(raw.whyItMatters), howToFix: text(raw.howToFix),
    details: { rule: text(d.rule), cwe: text(d.cwe), file: text(d.file), line: count(d.line), evidence: text(d.evidence), detectedBy: text(d.detectedBy), confidence: text(d.confidence), reviewerNotes: texts(d.reviewerNotes) },
  };
}

/** The project's security review; a project with no (or an unreadable) summary reads as "not run yet". */
export function readSecurityReport(projectDir: string): SecurityReport {
  const folder = path.join(projectDir, 'security');
  const file = path.join(folder, 'summary.json');
  let raw: unknown;
  try {
    // A link could lead out of the project folder: neither the folder nor the file may be one.
    if (fs.lstatSync(folder).isSymbolicLink()) return notRun();
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return notRun();
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return notRun();
  }
  const doc = record(raw);
  const state = STATES.find((s) => s === doc?.state);
  if (!doc || doc.schemaVersion !== SCHEMA_VERSION || !state) return notRun();
  const counts = record(doc.counts) ?? {};
  const details = record(doc.details) ?? {};
  const tools = record(details.tools) ?? {};
  return {
    state, verdict: text(doc.verdict) || NOT_RUN_VERDICT, checkedAt: text(doc.checkedAt) || null, countsText: text(doc.countsText),
    counts: { critical: count(counts.critical), high: count(counts.high), medium: count(counts.medium), low: count(counts.low), harmless: count(counts.harmless), excepted: count(counts.excepted) },
    findings: records(doc.findings).flatMap((f) => finding(f) ?? []),
    notChecked: records(doc.notChecked).flatMap((i) => (text(i.what) && text(i.why) ? [{ what: text(i.what), why: text(i.why) }] : [])),
    acceptedRisks: records(doc.acceptedRisks).flatMap((i) => (text(i.what) ? [{ what: text(i.what), why: text(i.why), condition: text(i.condition) }] : [])),
    details: {
      rules: texts(details.rules), published: texts(details.published), engines: texts(details.engines), mergeNotes: texts(details.mergeNotes),
      reviewerSummary: text(details.reviewerSummary),
      tools: {
        ran: texts(tools.ran),
        details: records(tools.details).flatMap((d) => (text(d.what) ? [{ id: text(d.id), what: text(d.what) }] : [])),
        skipped: records(tools.skipped).map((s) => ({ tool: text(s.tool), reason: text(s.reason) })),
        failed: records(tools.failed).map((f) => ({ tool: text(f.tool), error: text(f.error) })),
      },
    },
  };
}
