import type { CheckGroup, CheckOutcome, CheckProblem, ChecksReport, ChecksSeverity } from '../../../shared/types';

/** The words the automatic checks are shown in. Everything here is plain language; machine names never pass through. */

export const SEVERITY_WORD: Record<ChecksSeverity, string> = { serious: 'Serious', fix: 'Needs fixing', look: 'Worth a look' };
export const OUTCOME_WORD: Record<CheckOutcome, string> = { passed: 'Passed', problems: 'Found problems', 'could-not-run': 'Could not run' };

export const NOT_RUN_VERDICT = 'The automatic checks have not been run yet.';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type VerdictTone = 'good' | 'bad' | 'quiet';

/** One sentence that answers "is it fine?": "All 9 checks passed." or "3 of 9 checks found problems: 32 problems in total, 7 serious." */
export function verdictOf(report: ChecksReport): { text: string; tone: VerdictTone } {
  if (report.state === 'not-run') return { text: NOT_RUN_VERDICT, tone: 'quiet' };
  const total = report.checks.length;
  const failing = report.checks.filter((c) => c.outcome === 'problems').length;
  const unrun = report.checks.filter((c) => c.outcome === 'could-not-run').length;
  if (failing === 0 && unrun === 0) {
    const looks = report.problemCount;
    const base = total === 1 ? 'The check passed.' : `All ${total} checks passed.`;
    return { text: looks > 0 ? `${base} ${looks === 1 ? 'One thing is' : `${looks} things are`} worth a look.` : base, tone: 'good' };
  }
  const parts: string[] = [];
  if (failing > 0) {
    const serious = report.seriousCount > 0 ? `, ${report.seriousCount} serious` : '';
    parts.push(`${failing} of ${total} ${total === 1 ? 'check' : 'checks'} found problems: ${plural(report.problemCount, 'problem', 'problems')} in total${serious}.`);
  }
  if (unrun > 0) parts.push(`${plural(unrun, 'check', 'checks')} could not run.`);
  return { text: parts.join(' '), tone: 'bad' };
}

/** "Code phase" until the tests have run too. */
export const phaseText = (report: ChecksReport): string => (report.phases.includes('tests') ? 'Code and test phases' : 'Code phase');

/** Failures first: a check with problems, then one that could not run, then those that passed; each keeps the order the engine runs them. */
export function checkRowsInOrder(report: ChecksReport): ChecksReport['checks'] {
  const rank: Record<CheckOutcome, number> = { problems: 0, 'could-not-run': 1, passed: 2 };
  return report.checks.map((c, i) => ({ c, i })).sort((a, b) => rank[a.c.outcome] - rank[b.c.outcome] || a.i - b.i).map(({ c }) => c);
}

/** What a row says beside its result: "Found 6 problems", "Passed, 2 worth a look". */
export function resultText(row: ChecksReport['checks'][number]): string {
  if (row.outcome === 'could-not-run') return OUTCOME_WORD[row.outcome];
  if (row.outcome === 'problems') return `Found ${plural(row.problems, 'problem', 'problems')}`;
  return row.notes > 0 ? `Passed, ${row.notes} worth a look` : 'Passed';
}

/** A group's own count line: "6 problems, 6 serious". */
export function groupCount(group: CheckGroup): string {
  return `${plural(group.problems.length, 'problem', 'problems')}${group.serious > 0 ? `, ${group.serious} serious` : ''}`;
}

const MAX_KINDS_IN_PROMPT = 10;

/** The sentence placed in the message box. It names the kinds of problem and how many of each; it sends nothing. */
export function fixPrompt(report: ChecksReport): string {
  const kinds = report.groups.slice(0, MAX_KINDS_IN_PROMPT).map((g) => `${g.title} (${g.problems.length})`);
  const more = report.groups.length - kinds.length;
  const serious = report.seriousCount > 0 ? `, ${report.seriousCount} serious` : '';
  const list = kinds.join('; ') + (more > 0 ? `; and ${plural(more, 'more kind', 'more kinds')}` : '');
  return `Please fix the problems the automatic checks found (${plural(report.problemCount, 'problem', 'problems')} in total${serious}): ${list}. Explain each fix briefly, then run the checks again.`;
}

const describe = (p: CheckProblem) =>
  `- ${SEVERITY_WORD[p.severity]}: ${p.title}${p.where ? ` (${p.where})` : ''}${p.whatIsWrong && p.whatIsWrong !== p.title ? `. ${p.whatIsWrong}` : ''}${p.howToFix ? `. To fix: ${p.howToFix}` : ''}`;

/** A plain-text list of what was found, to paste anywhere. */
export function plainList(report: ChecksReport, verdict: string): string {
  const lines = [verdict, ''];
  for (const group of report.groups) {
    lines.push(`${group.title} (${groupCount(group)})`, ...group.problems.map(describe), '');
  }
  for (const item of report.notChecked) lines.push(`Not checked: ${item.what}. ${item.why}`);
  return lines.join('\n').trimEnd();
}
