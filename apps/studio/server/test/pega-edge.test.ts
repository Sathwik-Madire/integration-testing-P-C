import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildEdgeDetail } from '../src/pega-edge.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** A made-up Pega project (a loan application, nothing like any real export) written the way the service writes its output. */
function project(opts: { docs?: string; withRules?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-edge-'));
  dirs.push(dir);
  const out = path.join(dir, 'pega-to-camunda', 'output');
  const put = (rel: string, data: unknown) => { const f = path.join(out, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(data)); };
  const node = (id: string, type: string, name?: string, original: object = {}) => ({ id, name: id, ...(name ? { display_name: name } : {}), type, original });
  put('graph/graph_results.json', {
    workflows: [{
      id: 'workflow:0:LOANFLOW', flow_name: 'LOANFLOW', display_name: 'Loan', class_name: 'ACME-LOAN-WORK', ruleset: 'Acme:01-01-01',
      nodes: [node('__START__', 'start', 'Start'), node('Assign1', 'assignment', 'Review Loan', { object_type: 'Data-MO-Activity-Assignment' }), node('Decide1', 'decision', 'Amount Check'), node('__END__', 'end', 'End')],
      edges: [
        { id: 'T1', from: '__START__', to: 'Assign1', relationship: 'transition', confidence: 1, status: 'verified', evidence_type: 'decoded_flow_page' },
        { id: 'T2', from: 'Assign1', to: 'Decide1', condition: { type: 'Action', when: 'ApproveLoan', label: 'Approve' }, relationship: 'transition', confidence: 0.8, status: 'inferred' },
        { from: 'Decide1', to: '__END__', relationship: 'transition' },
      ],
      rule_refs: [{ rule_id: 'rule:RULE-OBJ-FLOWACTION ACME-LOAN-WORK APPROVELOAN #1 GMT', type: 'uses_flow_action', status: 'resolved', evidence: 'pyCaption Approve' }],
    }],
  });
  if (opts.withRules !== false) {
    const rec = (kind: string, key: string, name: string, cls: string, properties: object) => ({ rule_kind: kind, instance_key: key, rule_name: name, class_name: cls, ruleset: 'Acme:01-01-01', properties, audit: { created: 'C1', updated: 'U1', updated_by: 'Some.One', label: name } });
    put('analysis/analysis_results.json', { inventory: { records: [
      rec('flow_action', 'RULE-OBJ-FLOWACTION ACME-LOAN-WORK APPROVELOAN #1 GMT', 'APPROVELOAN', 'ACME-LOAN-WORK', {
        pyLabel: 'Approve', pyUsedAs: 'LOCALANDCONNECTOR', pyVisible: 'ALWAYS', pySubmitLabel: 'Done', pyCancelLabel: 'Back',
        pySourceStream: ['<% tools.putSaveValue("FlowActionValidate", "ALWAYS"); %>'],
      }),
      rec('flow_action', 'RULE-OBJ-FLOWACTION OTHER-CLASS APPROVELOAN #2 GMT', 'APPROVELOAN', 'OTHER-CLASS', { pyLabel: 'Wrong class' }),
      rec('', 'RULE-HTML-SECTION ACME-LOAN-WORK APPROVELOAN #1 GMT', 'APPROVELOAN', 'ACME-LOAN-WORK', { pyLabel: 'Approve screen', pyCells: ['.Applicant', '.pySectionBody', '.LoanAmount', '.Rating', '.pyRegions'] }),
      rec('property', 'RULE-OBJ-PROPERTY ACME-LOAN-WORK APPLICANT #1 GMT', 'APPLICANT', 'ACME-LOAN-WORK', { pyLabel: 'Applicant name', pyStringType: 'Text', pyEditValidate: 'NameCheck' }),
      rec('property', 'RULE-OBJ-PROPERTY ACME-LOAN-WORK LOANAMOUNT #1 GMT', 'LOANAMOUNT', 'ACME-LOAN-WORK', { pyLabel: 'Loan amount', pyPropertyMode: 'Decimal' }),
      rec('property', 'RULE-OBJ-PROPERTY ACME-LOAN-WORK RATING #1 GMT', 'RATING', 'ACME-LOAN-WORK', { pyLabel: 'Rating', pyStringType: 'Text', pyStandardValue: 'Low', pyLocalizedValue: ['Medium', 'High', '20251114T100735.185 G', 'MT', 'pyCaption High', 'PYCAPTION!HIGH', 'ACME-LOAN-WORK', 'RuleReference', '@baseclass'] }),
    ] } });
    put('graph/rules/index.json', { rules: [{ id: 'rule:RULE-OBJ-FLOWACTION ACME-LOAN-WORK APPROVELOAN #1 GMT', readiness: { conversion: 'partial', target: 'form', reasons: ['Flow actions become form definitions.'] } }] });
  }
  if (opts.docs !== undefined) {
    const d = path.join(dir, 'pega-to-camunda', 'context', 'docs');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'policy.md'), opts.docs);
  }
  const s = path.join(dir, 'pega-to-camunda', 'context', 'screens');
  fs.mkdirSync(s, { recursive: true });
  fs.writeFileSync(path.join(s, 'shot.png'), 'x');
  return dir;
}

describe('the detail of one connection', () => {
  it('names both ends, what fires it, and says in one sentence what it does', () => {
    const d = buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'T2')!;
    expect(d.from).toEqual({ id: 'Assign1', label: 'Review Loan', type: 'assignment', objectType: 'Data-MO-Activity-Assignment' });
    expect(d.to).toMatchObject({ id: 'Decide1', label: 'Amount Check', type: 'decision' });
    expect(d.trigger).toEqual({ kind: 'Action', name: 'ApproveLoan', label: 'Approve' });
    expect(d.summary).toBe('When Review Loan is completed with the action "Approve", the process goes to Amount Check.');
    expect(d.edge).toMatchObject({ id: 'T2', status: 'inferred', confidence: 0.8 });
    expect(d.workflow).toEqual({ id: 'workflow:0:LOANFLOW', name: 'Loan', className: 'ACME-LOAN-WORK', ruleset: 'Acme:01-01-01' });
  });

  it("follows the trigger to its flow action, taking the one in the flow's own class, with its buttons and behaviour", () => {
    const a = buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'T2')!.flowAction!;
    expect(a).toMatchObject({ name: 'APPROVELOAN', label: 'Approve', className: 'ACME-LOAN-WORK', usedAs: 'LOCALANDCONNECTOR', visible: 'ALWAYS', updatedBy: 'Some.One' });
    expect(a.buttons).toEqual({ submit: 'Done', cancel: 'Back' });
    expect(a.behaviour).toEqual({ FlowActionValidate: 'ALWAYS' });
    expect(a).not.toHaveProperty('conversion');
  });

  it("lists the screen's fields with type, validation and real choices, leaving out Pega's own names and markers", () => {
    const s = buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'T2')!.screen!;
    expect(s).toMatchObject({ section: 'APPROVELOAN', label: 'Approve screen' });
    expect(s.fields.map((f) => f.property)).toEqual(['Applicant', 'LoanAmount', 'Rating']);
    expect(s.fields[0]).toEqual({ property: 'Applicant', label: 'Applicant name', type: 'Text', validation: 'NameCheck' });
    expect(s.fields[1]).toEqual({ property: 'LoanAmount', label: 'Loan amount', type: 'Decimal' });
    expect(s.fields[2].choices).toEqual(['Low', 'Medium', 'High']);
  });

  it('shows passages of the documentation that mention the connection, the step or a field, and lists the pictures', () => {
    const dir = project({ docs: '# Policy\n\nLoans are checked.\nThe officer must Approve any Loan amount under 5000 after the review.\nA filler line.\nUnrelated text about parking.\n' });
    const d = buildEdgeDetail(dir, 'workflow:0:LOANFLOW', 'T2')!;
    expect(d.documentation).toHaveLength(1);
    expect(d.documentation[0].file).toBe('policy.md');
    expect(d.documentation[0].text).toContain('must Approve any Loan amount under 5000');
    expect(d.documentation[0].text).not.toContain('parking.');
    expect(d.screenPictures).toEqual(['shot.png']);
    expect(d.notes).toEqual([]);
  });

  it('says plainly what is missing instead of leaving it blank', () => {
    expect(buildEdgeDetail(project({ docs: 'Nothing relevant here.' }), 'workflow:0:LOANFLOW', 'T2')!.notes).toEqual(['No passage of the documentation you added mentions this connection by name.']);
    expect(buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'T2')!.notes).toEqual(['No documentation was added to this project, so nothing from it can be shown here.']);
    const bare = buildEdgeDetail(project({ withRules: false }), 'workflow:0:LOANFLOW', 'T2')!;
    expect(bare.flowAction).toBeUndefined();
    expect(bare.notes[0]).toContain('decoded rules of the export are not available');
  });

  it('describes a connection with no trigger, and finds an edge that has no id by its ends', () => {
    const plain = buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'T1')!;
    expect(plain.trigger).toBeNull();
    expect(plain.summary).toBe('When Start finishes, the process goes straight on to Review Loan.');
    expect(plain.notes[0]).toContain('no trigger');
    expect(buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'Decide1>__END__')!.to.label).toBe('End');
  });

  it('is null for a workflow or connection that is not in the graph, and for a project with no graph', () => {
    expect(buildEdgeDetail(project(), 'workflow:9:NONE', 'T1')).toBeNull();
    expect(buildEdgeDetail(project(), 'workflow:0:LOANFLOW', 'nope')).toBeNull();
    expect(buildEdgeDetail(fs.mkdtempSync(path.join(os.tmpdir(), 'pega-empty-')), 'w', 'e')).toBeNull();
  });
});
