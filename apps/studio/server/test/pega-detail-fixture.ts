import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A small project folder shaped like the output of the Pega to Camunda service, cut down and made anonymous from the Payment-Exception sample:
 * one flow (start, a task for a person, a decision, an end), two rules (the flow and a decision table with an ambiguous reference) and the flow's XML.
 */
export const FLOW_RULE = 'rule:RULE-OBJ-FLOW ACME-WORK-CLAIM REVIEW_FLOW #20260101T080000.000 GMT';
export const TABLE_RULE = 'rule:RULE-DECLARE-DECISIONTABLE ACME-DATA-X PICKACTION #20190719T083939.625 GMT';
export const WF_ID = 'workflow:1:REVIEW_FLOW';

export const FLOW_XML = `<?xml version="1.0" encoding="UTF-8"?>
<pegaRule class="Rule-Obj-Flow" instanceKey="RULE-OBJ-FLOW ACME-WORK-CLAIM REVIEW_FLOW #20260101T080000.000 GMT" decodeStatus="decoded">
  <pyStartActivity pegaType="@Z:sTN:">Start1</pyStartActivity>
  <pyModelProcess pegaType="@Z:S*N:">
    <pyShapes pegaType="@Z:G*N:">
      <Assignment1 pegaType="@Z:S*N:">
        <pyMOName pegaType="@Z:sTN:">Review</pyMOName>
        <pyRouteTo pegaType="@Z:sTN:">Workbasket</pyRouteTo>
      </Assignment1>
      <Utility1 pegaType="@Z:S?N:" null="true"/>
    </pyShapes>
  </pyModelProcess>
</pegaRule>
`;

export function makeProject(withXml = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-detail-'));
  const out = path.join(dir, 'pega-to-camunda', 'output');
  const write = (rel: string, body: unknown) => { const f = path.join(out, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body)); };
  write('graph/graph_results.json', {
    workflow_count: 1, total_nodes: 4, total_edges: 3, rule_count: 10, total_pega_records: 12, decoded_record_count: 11,
    workflows: [{
      id: WF_ID, flow_name: 'REVIEW_FLOW', display_name: 'Review', class_name: 'ACME-WORK-CLAIM', rule_id: FLOW_RULE, is_system_flow: false,
      topology: { source: 'decoded_flow_pages', status: 'decoded_from_evidence' },
      nodes: [
        { id: '__START__', type: 'start', display_name: 'Start', confidence: 1, status: 'verified' },
        { id: 'Assignment1', type: 'assignment', display_name: 'Review', confidence: 1, status: 'verified', evidence_type: 'decoded_flow_page', original: { object_type: 'Data-MO-Activity-Assignment' }, routing: { route_to: 'Workbasket', work_basket: 'Reviewers@acme' }, sla: { status: 'not_set_on_step', note: 'No service level of its own.' } },
        { id: 'Decision1', type: 'decision', display_name: '[Decision]', confidence: 1, status: 'verified' },
        { id: '__END__', type: 'end', display_name: 'End', confidence: 1, status: 'verified' },
      ],
      edges: [
        { id: 't1', from: '__START__', to: 'Assignment1', condition: null },
        { id: 't2', from: 'Assignment1', to: 'Decision1', condition: { type: 'Action', label: 'Submit' } },
        { id: 't3', from: 'Decision1', to: '__END__', condition: { type: 'When', when: 'Valid', label: 'Valid' } },
      ],
      rule_refs: [{ rule_id: TABLE_RULE, type: 'uses_when', status: 'resolved', evidence: 'x' }],
    }],
    operational_facts: { sla_rule_count: 1, sla_stated_in_export: true, sla_used_by_steps: false, case_service_levels: [] },
  });
  write('graph/rules/index.json', {
    rules: [
      { id: FLOW_RULE, kind: 'flow', name: 'REVIEW_FLOW', class_name: 'ACME-WORK-CLAIM', ruleset: 'Acme:01-01-01', detail_file: 'flow.json', readiness: { conversion: 'auto', target: 'bpmn', complexity: 40, band: 'medium', reasons: ['Flow shapes and connectors map structurally to BPMN.'] }, metrics: { ambiguous_out: 0 } },
      { id: TABLE_RULE, kind: 'decision_table', name: 'PICKACTION', class_name: 'ACME-DATA-X', ruleset: 'Acme:01-01-01', detail_file: 'table.json', summary: { rows: 0, columns: 0 }, migration: { review: [{ part: 'rows', source: 'list references could not be resolved' }] }, readiness: { conversion: 'partial', target: 'dmn', complexity: 52, band: 'medium', reasons: ['Decision tables map to DMN decision tables.'] }, metrics: { ambiguous_out: 1 } },
    ],
  });
  write('graph/rules/flow.json', { id: FLOW_RULE, uses: [{ type: 'uses_when', status: 'resolved', target: { id: TABLE_RULE, name: 'PICKACTION', kind: 'decision_table' } }], used_by: [] });
  write('graph/rules/table.json', { id: TABLE_RULE, uses: [{ type: 'references', status: 'ambiguous', evidence: 'x: OTHER', candidates: ['a', 'b'] }], used_by: [{ id: FLOW_RULE, name: 'REVIEW_FLOW', kind: 'flow', class_name: 'ACME-WORK-CLAIM', type: 'uses_when' }] });
  write('graph/migration/manifest.json', { flows: [{ rule_id: FLOW_RULE, bpmn: 'bpmn/review.bpmn', report: { nodes: 4, edges: 3, needs_translation: [{ source: 'Valid', from: 'Decision1', to: '__END__' }], warnings: [] } }], skipped: [{ rule_id: TABLE_RULE, reason: 'rows could not be reconstructed' }] });
  write('coverage_report.json', { undecoded: [{ instance_key: 'HISTORY-RULE X', reason: 'record not found' }] });
  write('conversions/summary.json', { kinds: { dmn: { title: 'Decisions (DMN)', status: 'review', files: 3, issues: 2, summary: { selected: 4 } } } });
  write('analysis/analysis_results.json', { inventory: { records: [
    { instance_key: FLOW_RULE.slice(5), rule_kind: 'flow', class_name: 'RULE-OBJ-FLOW', rule_name: 'REVIEW_FLOW', properties: { pyLabel: 'Review claims', pyDescription: 'a < b & "c"', pxCreateDateTime: '20260101T080000.000 GMT', 'odd key': 1, nested: { list: ['x', null, true] } } },
    { instance_key: TABLE_RULE.slice(5), rule_kind: 'decision_table', class_name: 'RULE-DECLARE-DECISIONTABLE', rule_name: 'PICKACTION', properties: { pyLabel: 'Pick action' } },
  ] } });
  if (withXml) {
    write('xml/manifest.csv', `file,status,reasons,classification,class,instanceKey\n"other/Rule-Obj-Flow/review.xml",decoded,,other,Rule-Obj-Flow,"${FLOW_RULE.slice(5)}"\n"../../outside.xml",decoded,,other,X,"${TABLE_RULE.slice(5)}"\n`);
    write('xml/other/Rule-Obj-Flow/review.xml', FLOW_XML);
    fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'outside.xml'), '<secret/>');
  }
  return dir;
}
