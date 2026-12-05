// @ts-expect-error jsdom ships no type declarations here; it is used only to parse XML.
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildConversionReport, pegaConversionReport, reportMarkdown } from '../src/pega-conversion-report.js';
import { humanize, pegaItemDetail } from '../src/pega-detail.js';
import { resolvePegaTarget } from '../src/pega-target.js';
import { extractElement, limitXml, parseCsv, renderXml, xmlName } from '../src/pega-xml.js';
import { FLOW_RULE, makeProject, TABLE_RULE, WF_ID } from './pega-detail-fixture.js';

const dirs: string[] = [];
/** The selected target of these projects: Camunda 8.9 (the version the Pega to Camunda 8 engine offers). */
const C8 = resolvePegaTarget('/nowhere', { engine: 'pega-camunda8', engineVersion: '8.9' });
const project = (withXml = true) => { const d = makeProject(withXml); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** True when the text parses as XML. */
const wellFormed = (xml: string): boolean => {
  const { window } = new JSDOM('');
  const doc = new window.DOMParser().parseFromString(xml, 'application/xml');
  return doc.getElementsByTagName('parsererror').length === 0;
};

describe('renderXml', () => {
  it('writes a record as well-formed XML with the documented mapping', () => {
    const xml = renderXml('pegaRule', { a: 'x < y & "z"', n: 3, ok: true, none: null, empty: '', list: ['p', { q: 1 }], 'odd key': 1, '1st': 2, ctl: 'a\u0001b' }, 'from -- test');
    expect(wellFormed(xml)).toBe(true);
    expect(xml).toContain('<a>x &lt; y &amp; "z"</a>');
    expect(xml).toContain('<n type="number">3</n>');
    expect(xml).toContain('<ok type="boolean">true</ok>');
    expect(xml).toContain('<none null="true"/>');
    expect(xml).toContain('<item index="1">p</item>');
    expect(xml).toContain('<item index="2">');
    expect(xml).toContain('<odd_key name="odd key"');
    expect(xml).toContain('<_1st name="1st"');
    expect(xml).toContain('<ctl>ab</ctl>');
    expect(xml).not.toContain('from -- test');
    expect(renderXml('r', { a: 1 })).toBe(renderXml('r', { a: 1 }));
  });
  it('keeps names valid and reports the original', () => {
    expect(xmlName('pyLabel')).toEqual({ name: 'pyLabel' });
    expect(xmlName('a b')).toEqual({ name: 'a_b', original: 'a b' });
  });
  it('cuts a long document at a line, never inside one', () => {
    const cut = limitXml('aaaa\nbbbb\ncccc\n', 7);
    expect(cut).toEqual({ text: 'aaaa\n', truncated: true, totalChars: 15 });
    expect(limitXml('short\n').truncated).toBe(false);
  });
  it('takes one shape out of a flow, with its indentation made relative', () => {
    const xml = '<r>\n  <pyShapes>\n    <A1 x="1">\n      <b>1</b>\n    </A1>\n    <U1 null="true"/>\n  </pyShapes>\n</r>\n';
    expect(extractElement(xml, 'pyShapes', 'A1')).toBe('<A1 x="1">\n  <b>1</b>\n</A1>\n');
    expect(extractElement(xml, 'pyShapes', 'U1')).toBe('<U1 null="true"/>\n');
    expect(extractElement(xml, 'pyShapes', 'Z9')).toBeNull();
  });
  it('reads quoted CSV fields', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\n')).toEqual([['a', 'b'], ['x, y', 'say "hi"']]);
  });
});

describe('the plain-English describer', () => {
  it('describes a workflow from its graph: steps in order, who does what, decisions, the BPMN it became', () => {
    const d = pegaItemDetail(project(), `wf:${WF_ID}`, C8);
    expect(d).toMatchObject({ kind: 'workflow', title: 'Review' });
    expect(d).not.toHaveProperty('status');
    const text = JSON.stringify(d.english);
    expect(text).toContain('It has 4 steps and 3 connections');
    expect(text).toContain('Task for a person \\"Review\\": when the person chooses \\"Submit\\", it goes to \\"[Decision]\\"');
    expect(text).toContain('routed to a workbasket (Reviewers@acme)');
    expect(text).toContain('chooses between 1 way');
    expect(d.related.map((r) => r.relation)).toContain('Step');
    expect(d.xml.source).toBe('export-xml');
    expect(d.xml.text).toBe(fs.readFileSync(`${dirs[0]}/pega-to-camunda/output/xml/other/Rule-Obj-Flow/review.xml`, 'utf-8'));
  });
  it('describes a step with where it sits and who does it, and takes its XML shape from the flow', () => {
    const d = pegaItemDetail(project(), `step:${WF_ID}|Assignment1`, C8);
    const text = JSON.stringify(d.english);
    expect(text).toContain('a task for a person called \\"Review\\"');
    expect(text).toContain('It is reached from \\"Start\\"');
    expect(text).not.toContain('What it becomes');
    expect(d.xml).toMatchObject({ source: 'export-xml-excerpt' });
    expect(d.xml.text).toMatch(/^<Assignment1 /);
    expect(d.xml.text).toContain('<pyRouteTo pegaType="@Z:sTN:">Workbasket</pyRouteTo>');
    expect(d.parent).toMatchObject({ id: `wf:${WF_ID}` });
  });
  it('falls back to the step as the graph records it, as well-formed XML, when the flow has no shape for it', () => {
    const d = pegaItemDetail(project(), `step:${WF_ID}|__START__`, C8);
    expect(d.xml.source).toBe('rendered-record');
    expect(wellFormed(d.xml.text)).toBe(true);
    expect(JSON.stringify(d.english)).toContain('start');
  });
  it('describes a rule: kind, Camunda target with its reasons, what it uses and where it is used, flagging an ambiguous reference', () => {
    const d = pegaItemDetail(project(), `rule:${TABLE_RULE}`, C8);
    expect(d).toMatchObject({ kind: 'rule', title: 'PICKACTION' });
    expect(d).not.toHaveProperty('status');
    const text = JSON.stringify(d.english);
    expect(text).toContain('matches 2 rules; a person must choose');
    expect(text).toContain('Rows: list references could not be resolved');
    expect(text).toContain('The flow \\"REVIEW_FLOW\\" (class ACME-WORK-CLAIM) tests it.');
    expect(text).toContain('Pick action');
  });
  it('renders the decoded record as well-formed XML when the project has no xml folder, and says so', () => {
    const d = pegaItemDetail(project(false), `rule:${FLOW_RULE}`, C8);
    expect(d.xml.source).toBe('rendered-record');
    expect(d.xml.note).toMatch(/Rebuild the graph/);
    expect(wellFormed(d.xml.text)).toBe(true);
    expect(d.xml.text).toContain('a &lt; b &amp; "c"');
  });
  it('never follows a manifest entry out of the xml folder', () => {
    const d = pegaItemDetail(project(), `rule:${TABLE_RULE}`, C8);
    expect(d.xml.text).not.toContain('secret');
    expect(d.xml.source).toBe('rendered-record');
  });
  it('refuses ids that are not in the graph', () => {
    const dir = project();
    for (const id of ['wf:nope', `step:${WF_ID}|Missing`, 'rule:../../etc/passwd', 'file:x', '', 'x'.repeat(2000)]) expect(() => pegaItemDetail(dir, id, C8)).toThrow(/not in the graph/);
  });
  it('humanizes Pega property names', () => {
    expect(humanize('pyStartActivity')).toBe('Start activity');
    expect(humanize('pxCreateDateTime')).toBe('Create date time');
  });
});

describe('the conversion report', () => {
  it('counts what the export holds and lists the open questions, with no conversion verdict', () => {
    const r = buildConversionReport(project(), C8, new Date('2026-01-01T00:00:00Z'));
    expect(r.counts).toMatchObject({ workflows: 1, steps: 4, connections: 3, rulesInExport: 10, rulesModelled: 2, recordsInExport: 12, recordsDecoded: 11 });
    expect(JSON.stringify(r)).not.toMatch(/"(status|statusLabel|converted|partial|notConverted|packages|reason)"/);
    expect(r.groups.map((g) => g.kind).sort()).toEqual(['decision_table', 'flow']);
    expect(r.openQuestions.join('\n')).toMatch(/could not be decoded/);
    expect(r.openQuestions.join('\n')).toMatch(/service-level rules/);
  });
  it('lists a flow that has no rule record, as unclear in the export', () => {
    const dir = project();
    const f = `${dir}/pega-to-camunda/output/graph/graph_results.json`;
    const g = JSON.parse(fs.readFileSync(f, 'utf-8'));
    g.workflows[0].rule_id = 'rule:GONE';
    fs.writeFileSync(f, JSON.stringify(g));
    const r = buildConversionReport(dir, C8);
    expect(r.rows.some((x) => /no rule record/.test(x.openPoints.join(' ')))).toBe(true);
  });
  it('writes the Markdown report under docs/ with the project name and rewrites it when an input is newer or its text differs', () => {
    const dir = project();
    const first = pegaConversionReport(dir, 'demo', C8);
    expect(first.markdownFile).toBe('docs/demo-pega-conversion-report.md');
    const file = `${dir}/docs/demo-pega-conversion-report.md`;
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).toContain('# Conversion report:');
    expect(text).not.toMatch(/Converted|Not converted|Partly/);
    expect(text).toMatch(/\| Flow \| REVIEW_FLOW \|/);
    expect(text).toBe(reportMarkdown({ ...first, markdownFile: null }));
    // Same text and newer than every input: the file is left alone (its modified time does not move).
    const t = new Date(Date.now() + 60_000);
    fs.utimesSync(file, t, t);
    pegaConversionReport(dir, 'demo', C8);
    expect(fs.statSync(file).mtimeMs).toBe(t.getTime());
    // Different text, even in a newer file: it is rewritten, so a changed target is never left in the old words.
    fs.writeFileSync(file, 'old words');
    fs.utimesSync(file, t, t);
    pegaConversionReport(dir, 'demo', C8);
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });
  it('says plainly that there is no graph yet', () => {
    expect(() => buildConversionReport(`${project()}/nothing`, C8)).toThrow(/No graph yet/);
  });
});
