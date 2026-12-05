import { describe, expect, it } from 'vitest';
import { camundaSide, connectionName, endpointLabel, generatedDifference, readableName, workflowNames, isPlain, movedExplanation, movedTitle, pegaStepName, plainReason, resultSentence, tileSentence } from './pegaMigrationPlain';
import type { PegaMigrationReport } from '../../../../shared/pega-migration-report';

describe('plain wording of the Pega migration report', () => {
  it('removes plan tags and explains four-eyes and Pega rule names, without changing the rest', () => {
    expect(plainReason('Needs the four-eyes principle [plan decision Q2] with pxApproval')).toBe('Needs the rule that the checker must be a different person than the maker with a standard Pega rule');
    expect(plainReason('Only when ticked [plan decision Q2]')).toBe('Only when ticked');
    expect(plainReason('Runs as a sub-flow')).toBe('Runs as a separate flow');
    expect(plainReason(undefined)).toBe('');
  });

  it('puts the reason into a sentence that says what happened', () => {
    expect(resultSentence('migrated', '')).toBe('');
    expect(resultSentence('difference', 'Only when ticked [plan decision Q2]')).toBe('What is different: Only when ticked');
    expect(resultSentence('not_migrated', 'Platform start-up flow')).toBe('Not carried over: Platform start-up flow');
    expect(resultSentence('decision', 'Which team checks it?')).toBe('Needs your decision: Which team checks it?');
    expect(resultSentence('difference', '', { pegaType: 'start' })).toBe("What is different: Pega's stage start has no matching shape in Camunda; the task starts from the previous step instead.");
    expect(resultSentence('difference', 'Flow_A_B', { pegaType: 'assignment', camundaPlain: 'A user task for the group payment-checker' })).toBe("What is different: Pega's task for a person becomes a user task for the group payment-checker.");
  });

  it('names placeholder steps by their kind', () => {
    expect(pegaStepName('[Utility]', 'utility')).toEqual({ text: 'Automatic step (no name in Pega)', kindIncluded: true });
    expect(pegaStepName('Review', 'assignment')).toEqual({ text: 'Review', kindIncluded: false });
  });

  it('says what is true on the Camunda side', () => {
    expect(camundaSide(null, 'yet_to_migrate', false).text).toBe('Not built yet. It will be built in the Process design stage.');
    expect(camundaSide(null, 'yet_to_migrate', true).text).toBe('Planned but missing in the process');
    expect(camundaSide(null, 'not_migrated', true).text).toBe('Not carried over');
    expect(camundaSide({ id: 'a', type: 'User task', name: 'Review', file: 'f', detail: '', plain: 'A task for a person' }, 'migrated', true).text).toBe('A task for a person');
  });

  it('writes a count as a sentence', () => {
    const c = { found: 5, migrated: 0, difference: 5, yet_to_migrate: 0, not_migrated: 0, decision: 0 };
    expect(tileSentence('Workflows', 'x', c)).toBe('Workflows: 5 in Pega. All 5 are planned in Camunda; 5 are changed (each says what is different).');
    expect(tileSentence('Decisions', 'Pega steps that choose a path using a rule.', { ...c, found: 0, difference: 0 })).toBe('Decisions: Pega steps that choose a path using a rule. This project has none.');
  });
});

describe('plain wording is generated from patterns, not from one sample', () => {
  const refs = ['(plan decision Q5)', 'plan decision Q4', '(conflict C2)', '(assumption A4)', ' Q2', ' A4', ' C2'];
  const ids = ['Flow_Checker_Reject', 'ServiceTask_SendRejectionNotice', 'EndEvent_RejectedByChecker', 'Gateway_2k9x', 'UserTask_ReviewOrder'];
  const jargon = ['incoming flow', 'listener', 'delegate', 'gateway', 'sub-flow', 'outgoing flow', 'service task'];
  const raws = refs.flatMap((r) => ids.flatMap((i) => jargon.map((j) => `The ${j} runs ${i} ${r} when the approval rule body is not in the export.`)));
  it.each(raws)('cleans %s', (raw) => {
    const out = plainReason(raw);
    expect(out).not.toMatch(/\b[A-Za-z]+_[A-Za-z0-9_]+/);
    expect(out).not.toMatch(/\b[QAC]\d+\b|plan decision|assumption|conflict/);
    expect(out).not.toMatch(/\b(?:listener|delegate|gateway|sub-?flow|incoming flow|outgoing flow|service task)\b/i);
    expect(isPlain(out)).toBe(true);
  });
  it('turns an element id into its words and drops a hash-like one', () => {
    expect(plainReason('Sent by ServiceTask_SendRejectionNotice.')).toBe('Sent by \u201csend rejection notice\u201d.');
    expect(plainReason('Joined at Gateway_0x4k2.')).toBe('Joined at.');
  });
  it('writes a sentence for every kind of Pega item when the wording is empty', () => {
    for (const kind of ['start', 'end', 'assignment', 'decision', 'subprocess', 'utility', 'workflow', 'condition', 'unknown']) expect(isPlain(generatedDifference(kind, 'An automatic step done by code'))).toBe(true);
  });
  it('titles the report by what it is', () => {
    const r = { title: 'Migration to Camunda 7', camundaVersionSelected: '7.24.0' } as PegaMigrationReport;
    expect(movedTitle(r)).toBe('What was moved from Pega to Camunda 7.24.0');
    expect(movedExplanation(r)).toMatch(/exactly what is different/);
    expect(movedTitle({ ...r, camundaVersionSelected: null })).toBe('What was moved from Pega to Camunda 7');
  });
});

describe('real-world reason texts read as whole sentences (generic wording, no personal data)', () => {
  const REAL_REASONS = [
    'A Pega stage start has no element; entering the task is the incoming flow.',
    'The mail activity body is not in the export; plan decision Q5 sends a short notice to the e-mail in the payment record. The same delegate also sends the rejection notice (ServiceTask_SendRejectionNotice); wording is supplied by the business (assumption A4).',
    'The single Pega end becomes two end events with the case status set (statuses Resolved-Completed and Resolved-Rejected); the rejected end is EndEvent_RejectedByChecker.',
    'The Pega standard approval becomes a user task plus Approve/Reject gateway (conflict C2; the approval rule body is not in the export). A four-eyes listener refuses the maker as checker (plan decision Q2).',
    "Routing 'Current operator' becomes candidate group claim-intake (plan decision Q2); merged with the second Claim Intake flow's task (conflict C1); due and follow-up dates come from the case-wide deadline.",
    'Merged with CLAIMINTAKE into one Claim Intake path (plan); neither source says which is live.',
    'Plan decision Q7 and interview decision 1: an external task worker that stays switched off until an AI provider address and key are supplied.',
    "A named person's e-mail is not put in the model; the task goes to candidate group claim-intake (plan decision Q2, conflict C7). Merged with the other Claim Intake flow's task.",
    'A Pega stage start has no element. The payment look-up (ServiceTask_LookupPayment) is new (plan section 4.1, element 4).',
    'The target stage is not in the export (conflict C3); the plan decision Q3 ends the case as Resolved-Rejected.',
    'A stage change becomes a flow back to the task. Interview decision 4 limits the loop to 3 returns; after that the case ends Resolved-Rejected.',
    'The approval becomes a choice between paths (; the approval rule body is not in the export)',
    'the task goes to candidate group claim-intake (,)',
    'A the rule that the checker must be a different person than the maker listener refuses the maker as checker',
  ];
  const HOLES = ['(;', '(,', '()', ' ,', ';;', 'A the', 'the the', 'the ends', 'interview decision', 'plan section', '(plan'];
  const PATTERNS = [/element \d/, /(?<![A-Za-z0-9_])[A-Z]{8,}(?![A-Za-z0-9_])/, /^(?:and|but) /i, /\b[A-Za-z]+_[A-Za-z0-9_]+/, /\b[QAC]\d+\b/];
  const ctx = { pegaType: 'assignment', camundaPlain: "A user task for the group 'x'" };

  it.each(REAL_REASONS)('%s', (raw) => {
    const out = resultSentence('difference', raw, ctx).replace(/^What is different: /, '');
    for (const hole of HOLES) expect(out.toLowerCase()).not.toContain(hole.toLowerCase());
    for (const pattern of PATTERNS) expect(out).not.toMatch(pattern);
    for (const sentence of out.split(/(?<=[.!?])\s+/)) expect(/^[a-z]/.test(sentence)).toBe(false);
    expect(isPlain(out)).toBe(true);
  });

  it('cleans stray punctuation, conjunctions, pointers and all-caps names exactly', () => {
    expect(plainReason('choice between paths (; the approval rule body is not in the export)')).toBe('Choice between paths (the approval rule body is not in the export)');
    expect(plainReason('the task goes to candidate group claim-intake (,)')).toBe('The task goes to candidate group claim-intake');
    expect(plainReason('Plan decision Q7 and interview decision 1: an external task worker.')).toBe('An external task worker.');
    expect(plainReason('and the form is filled manually')).toBe('The form is filled manually');
    expect(plainReason('the plan decision Q3 ends the case')).toBe('The design ends the case');
    expect(plainReason('It is new (plan section 4.1, element 4).')).toBe('It is new.');
    expect(plainReason('A four-eyes listener refuses the maker.')).toBe('The automatic check that the checker is a different person than the maker refuses the maker.');
    expect(plainReason('Merged with CLAIMINTAKE into one path.', workflowNames(['Claim Intake (Paymentapplication)']))).toBe('Merged with Claim Intake into one path.');
    expect(plainReason('Sent to UNKNOWNRULE today.')).toBe('Sent to Unknownrule today.');
  });

  it('writes a workflow difference from the names, and a step difference from the kinds', () => {
    expect(generatedDifference('workflow', undefined, { name: 'Claim Intake', camundaName: 'Refund case', shared: true })).toBe('The Pega flow “Claim Intake” becomes part of the single Camunda process “Refund case” (all the Pega flows are one process).');
    expect(generatedDifference('assignment', "A user task for the group 'x'")).toBe("Pega's task for a person becomes a user task for the group 'x'.");
  });
});

describe('conditions and steps are named by their display names or plain kinds, never by an id', () => {
  const step = (id: string, name: string, pegaType: string) => ({ pegaId: `w:0:F/${id}`, name, pegaType, status: 'difference' as const, statusWord: 'Changed', reason: '', camunda: null });
  const flow = (steps: ReturnType<typeof step>[], connections: PegaMigrationReport['workflows'][number]['connections'] = []): PegaMigrationReport['workflows'][number] =>
    ({ pegaId: 'w:0:F', name: 'Flow', isSystemFlow: false, status: 'difference', statusWord: 'Changed', reason: '', camunda: null, steps, connections });
  const conn = (from: string, to: string, when = ''): PegaMigrationReport['workflows'][number]['connections'][number] => ({ pegaId: `w:0:F/${from}-${to}`, from, to, when, status: 'difference', statusWord: 'Changed', reason: '', camunda: null });
  const IDS = ['Decision1', 'Utility2', 'ASSIGNMENT63', 'MakerReview', 'CheckerDecision', '__END__', '[Utility]', 'Flow_Done'];
  const ID_LIKE = [/\b[A-Za-z]+\d+\b/, /__\w+__/, /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/, /\b(?:[A-Z][a-z0-9]+){2,}\b/];

  it.each(IDS)('%s is not a readable name', (name) => expect(readableName(name)).toBe(false));
  it.each(['Start', 'Maker Review', 'Approve/Reject', 'Change to a specific stage'])('%s is a readable name', (name) => expect(readableName(name)).toBe(true));

  it('names each end by name, or by kind and position, and the two ends of the flow', () => {
    const w = flow([step('__START__', 'Start', 'start'), step('D1', 'Decision1', 'decision'), step('D2', 'Decision2', 'decision'), step('A', 'Maker Review', 'assignment'), step('U', '[Utility]', 'activity'), step('__END__', 'End', 'end')]);
    expect(endpointLabel(w, '__END__')).toBe('the end of the flow');
    expect(endpointLabel(w, '__START__')).toBe('the start of the flow');
    expect(endpointLabel(w, 'A')).toBe('“Maker Review”');
    expect([endpointLabel(w, 'D1'), endpointLabel(w, 'D2')]).toEqual(['the first decision', 'the second decision']);
    expect(endpointLabel(w, 'U')).toBe('the automatic step');
    expect(endpointLabel(w, 'nowhere')).toBe('another step');
  });

  it.each(IDS.flatMap((a) => IDS.map((b) => [a, b] as const)))('a condition between %s and %s shows no id', (a, b) => {
    const w = flow([step('S1', a, 'decision'), step('S2', b, 'assignment')]);
    const text = connectionName(w, conn('S1', 'S2', a));
    for (const pattern of ID_LIKE) expect(text.replace(/“[^”]*”/g, '')).not.toMatch(pattern);
    expect(text.startsWith('From ')).toBe(true);
  });

  it('uses the labels the report carries, and shows when only for a readable condition', () => {
    const w = flow([step('A', 'Review', 'assignment')]);
    expect(connectionName(w, { ...conn('A', '__END__'), fromLabel: '“Review”', toLabel: 'the end of the flow' })).toBe('From “Review” to the end of the flow');
    expect(connectionName(w, conn('A', '__END__', 'Amount is over 100'))).toBe('From “Review” to the end of the flow, when Amount is over 100');
    expect(connectionName(w, conn('A', '__END__', 'MakerReview'))).toBe('From “Review” to the end of the flow');
  });

  it('names an unnamed step by its kind in lists', () => {
    expect(pegaStepName('Decision1', 'decision')).toEqual({ text: 'Decision (no name in Pega)', kindIncluded: true });
    expect(pegaStepName('Review', 'assignment')).toEqual({ text: 'Review', kindIncluded: false });
  });
});

describe('variable and counter names stay out of the prose', () => {
  it.each([
    'limits the loop to 3 returns (counter returnCount); after that it ends', 'the value is kept in (variable approval_state) for later', 'a flag in (field ClaimStatusCode) is set',
    'it reads (property .DueDate) first', 'the action MakerReview is the Submit button',
  ])('%s', (raw) => {
    const out = plainReason(raw);
    expect(out).not.toMatch(/\b[a-z]+(?:[A-Z][a-z0-9]+)+\b|\b(?:[A-Z][a-z0-9]+){2,}\b|\w+_\w+|\((?:counter|variable|field|property)/);
    expect(isPlain(out)).toBe(true);
  });
  it('keeps ordinary business words', () => {
    expect(plainReason('Approve/Reject ends as Resolved-Rejected')).toBe('Approve/Reject ends as Resolved-Rejected');
  });
});
