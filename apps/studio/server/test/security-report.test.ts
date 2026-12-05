import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NOT_RUN_VERDICT, readSecurityReport } from '../src/security-report.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-security-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (text: string) => {
  fs.mkdirSync(path.join(dir, 'security'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'security', 'summary.json'), text);
};

const summary = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1, name: 'Shop', checkedAt: '2026-10-25T09:30:00Z', state: 'blocked',
  verdict: 'Not ready to release: one problem must be fixed first.', counts: { critical: 0, high: 1, medium: 0, low: 0, harmless: 2, excepted: 0 },
  countsText: 'Found one problem: one high.',
  findings: [{
    title: 'A password, key or secret is written in the files', severity: 'High', blocking: true, status: 'confirmed', statusWord: 'Confirmed by review',
    where: 'In a settings file', whyItMatters: 'Anyone can use it.', howToFix: 'Move it.',
    details: { rule: 'JW-06', cwe: 'CWE-798', file: 'a/b.yml', line: 3, evidence: 'password: x', detectedBy: 'scan_config', confidence: 'high', reviewerNotes: ['n'] },
  }],
  notChecked: [{ what: 'A deeper pattern search of the code', why: 'The program for it is not installed on this computer.' }],
  acceptedRisks: [{ what: 'There is no login.', why: 'Owner decision.', condition: 'Run it on your own computer.' }],
  details: { rules: ['JW-06'], published: ['security/findings.json'], tools: { ran: ['scan_java'], skipped: [{ tool: 'semgrep', reason: 'not installed' }] }, engines: ['camunda'], mergeNotes: [], reviewerSummary: 's', reviewerNotChecked: [], gate: {} },
  ...over,
});

describe('readSecurityReport', () => {
  it('says the review has not been run when the project has no summary', () => {
    expect(readSecurityReport(dir)).toMatchObject({ state: 'not-run', verdict: NOT_RUN_VERDICT, findings: [], notChecked: [], acceptedRisks: [] });
  });

  it('serves a published summary as written', () => {
    put(JSON.stringify(summary()));
    const report = readSecurityReport(dir);
    expect(report.state).toBe('blocked');
    expect(report.verdict).toBe('Not ready to release: one problem must be fixed first.');
    expect(report.findings[0]).toMatchObject({ title: 'A password, key or secret is written in the files', blocking: true, where: 'In a settings file' });
    expect(report.findings[0].details).toMatchObject({ rule: 'JW-06', file: 'a/b.yml', line: 3 });
    expect(report.acceptedRisks).toHaveLength(1);
    expect(report.details.tools.skipped).toEqual([{ tool: 'semgrep', reason: 'not installed' }]);
  });

  it.each(['', '{ torn', '[]', 'null', '"text"', JSON.stringify({ schemaVersion: 2 }), JSON.stringify({ ...summary(), state: 'weird' })])(
    'treats %j as not run instead of crashing', (text) => {
      put(text);
      expect(readSecurityReport(dir).state).toBe('not-run');
    });

  it('drops malformed entries and keeps the sound ones', () => {
    put(JSON.stringify(summary({ findings: [null, 7, { title: 3 }, summary().findings[0]], notChecked: [{ what: 1 }, { what: 'x', why: 'y' }], acceptedRisks: 'no' })));
    const report = readSecurityReport(dir);
    expect(report.findings).toHaveLength(1);
    expect(report.notChecked).toEqual([{ what: 'x', why: 'y' }]);
    expect(report.acceptedRisks).toEqual([]);
  });

  it('refuses a summary that is far too large', () => {
    put(JSON.stringify(summary({ countsText: 'x'.repeat(3 * 1024 * 1024) })));
    expect(readSecurityReport(dir).state).toBe('not-run');
  });

  it('does not follow a link out of the project folder', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-outside-'));
    fs.writeFileSync(path.join(outside, 'summary.json'), JSON.stringify(summary()));
    try {
      fs.symlinkSync(outside, path.join(dir, 'security'), 'junction');
    } catch {
      return; // links not allowed on this machine
    }
    expect(readSecurityReport(dir).state).toBe('not-run');
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('readSecurityReport: which checks ran', () => {
  const withTools = (tools: unknown) => summary({ details: { ...summary().details, tools } });

  it('carries what each check looked at, and the checks that stopped', () => {
    put(JSON.stringify(withTools({ ran: ['a'], details: [{ id: 'a', what: 'Looks at settings files' }, { id: 'b' }, 4], skipped: [], failed: [{ tool: 'c', error: 'boom' }] })));
    const tools = readSecurityReport(dir).details.tools;
    expect(tools.details).toEqual([{ id: 'a', what: 'Looks at settings files' }]);
    expect(tools.failed).toEqual([{ tool: 'c', error: 'boom' }]);
  });

  it('reads an older summary without them as empty lists', () => {
    put(JSON.stringify(summary()));
    const tools = readSecurityReport(dir).details.tools;
    expect(tools.details).toEqual([]);
    expect(tools.failed).toEqual([]);
  });
});
