import fs from 'node:fs';
import path from 'node:path';
import type { PegaConversionReport, PegaReportRow } from '../../shared/types.js';
import { LAYOUT, PEGA_OUTPUT as O } from './config.js';
import { HttpError } from './errors.js';
import { kindLabel, loadPegaFiles, outputDir, readCached } from './pega-detail.js';
import type { PegaTarget } from './pega-target.js';

/**
 * The report of a Pega project's export: what the export holds (workflows, steps, connections, rules by kind, records) and what in it is still unclear
 * (references that match several rules, flows whose steps could not be read, records that could not be decoded). It says nothing about whether anything
 * is or is not converted: it is counted only from the graph and the coverage report the Pega to Camunda service wrote from the export.
 *
 * It is also written as Markdown to `projects/<slug>/docs/<slug>-pega-conversion-report.md`. That file is derived, so it is rewritten whenever an input is
 * newer and carries no version number.
 */
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function buildConversionReport(projectDir: string, target: PegaTarget, now: Date = new Date()): PegaConversionReport {
  const files = loadPegaFiles(projectDir);
  const { graph, out } = files;
  const project = isObj(graph.project) ? graph.project : {};
  const application = str(project.application_name) || str(project.display_name) || 'Pega application';
  const sources = ['graph/graph_results.json'];
  if (files.rules.length > 0) sources.push('graph/rules/index.json');

  const rows: PegaReportRow[] = files.rules.map((r) => {
    const metrics = isObj(r.metrics) ? r.metrics : {};
    const open = num(metrics.ambiguous_out) > 0 ? [`${plural(num(metrics.ambiguous_out), 'reference')} match more than one rule and need a choice`] : [];
    return { id: str(r.id), name: str(r.name), kind: str(r.kind), kindLabel: kindLabel(str(r.kind)), className: str(r.class_name), openPoints: open };
  });
  const known = new Set(rows.map((r) => r.id));
  const workflows = arr(graph.workflows);
  for (const w of workflows) {
    if (known.has(str(w.rule_id))) continue;
    rows.push({ id: `wf:${str(w.id)}`, name: str(w.display_name) || str(w.flow_name), kind: 'flow', kindLabel: kindLabel('flow'), className: str(w.class_name), openPoints: ['The graph names this flow, but the export holds no rule record for it'] });
  }
  rows.sort((a, b) => a.kindLabel.localeCompare(b.kindLabel) || a.name.localeCompare(b.name));

  const groupMap = new Map<string, PegaConversionReport['groups'][number]>();
  for (const r of rows) {
    const g = groupMap.get(r.kind) ?? { kind: r.kind, label: r.kindLabel, total: 0 };
    g.total++;
    groupMap.set(r.kind, g);
  }

  const coverage = readCached<Json>(path.join(out, O.coverage));
  if (coverage) sources.push('coverage_report.json');
  const ops = isObj(graph.operational_facts) ? graph.operational_facts : null;
  const questions: string[] = [];
  const ambiguous = rows.reduce((n, r) => n + r.openPoints.filter((p) => /match more than one rule/.test(p)).length, 0);
  if (ambiguous > 0) questions.push(`${plural(ambiguous, 'rule has references', 'rules have references')} that match more than one rule. A person must choose the rule each one means.`);
  for (const w of workflows) if (arr(w.nodes).length === 0 && !w.is_system_flow) questions.push(`The steps of the flow "${str(w.display_name) || str(w.flow_name)}" could not be read from the export, so nothing is known about them yet.`);
  const undecoded = Array.isArray(coverage?.undecoded) ? coverage!.undecoded as unknown[] : [];
  if (undecoded.length > 0) questions.push(`${plural(undecoded.length, 'record')} in the export could not be decoded (for example "${str(isObj(undecoded[0]) ? undecoded[0].instance_key : '')}"). Check whether anything the application needs is in them.`);
  if (ops && num(ops.sla_rule_count) > 0 && ops.sla_stated_in_export === true && ops.sla_used_by_steps === false) questions.push('The export holds service-level rules, but no step uses them directly. A person must confirm which deadlines apply.');
  if (arr(ops?.case_service_levels).some((c) => !str((isObj(c.rule) ? c.rule : {}).goal))) questions.push('The case-level service level states no goal or deadline in the export. A person must supply the times.');

  return {
    schemaVersion: 1,
    title: `Conversion report: ${application}`,
    application,
    target: { engine: target.engine, engineName: target.engineName, version: target.version, versionSelected: target.versionSelected, label: target.label },
    generatedAt: now.toISOString(),
    sources,
    counts: {
      workflows: workflows.length, steps: num(graph.total_nodes), connections: num(graph.total_edges), rulesInExport: num(graph.rule_count), rulesModelled: rows.length,
      recordsInExport: num(graph.total_pega_records), recordsDecoded: num(graph.decoded_record_count),
    },
    rows,
    groups: [...groupMap.values()].sort((a, b) => b.total - a.total || a.label.localeCompare(b.label)),
    openQuestions: questions,
    markdownFile: null,
  };
}

/** The same report as Markdown, for the file under docs/. */
export function reportMarkdown(r: PegaConversionReport): string {
  const c = r.counts;
  const out: string[] = [
    `# ${r.title}`, '',
    'Counted from the graph built from the Pega export. Nothing here is estimated or invented, and nothing says what is or is not converted. This file is rewritten when the graph changes.', '',
    '## Summary', '',
    `- Workflows: ${c.workflows}, with ${c.steps} steps and ${c.connections} connections`,
    `- Rules in the export: ${c.rulesInExport}; listed below: ${c.rulesModelled}`,
    `- Records in the export: ${c.recordsInExport}; decoded: ${c.recordsDecoded}`, '',
    '## By kind', '', '| Kind | Total |', '|---|---|',
    ...r.groups.map((g) => `| ${cell(g.label)} | ${g.total} |`), '',
    '## Every item', '', '| Kind | Name | Class | Unclear in the export |', '|---|---|---|---|',
    ...r.rows.map((x) => `| ${cell(x.kindLabel)} | ${cell(x.name)} | ${cell(x.className)} | ${cell(x.openPoints.join('; '))} |`), '',
  ];
  out.push('## Open questions', '', ...(r.openQuestions.length ? r.openQuestions.map((q) => `- ${q}`) : ['- None recorded.']), '', `Built from: ${r.sources.join(', ')}.`, '');
  return out.join('\n');
}

const newest = (files: string[]): number => files.reduce((m, f) => { try { return Math.max(m, fs.statSync(f).mtimeMs); } catch { return m; } }, 0);

/** Builds the report, and (re)writes the Markdown file under docs/ when it is missing or older than an input. */
export function pegaConversionReport(projectDir: string, slug: string, target: PegaTarget): PegaConversionReport {
  const report = buildConversionReport(projectDir, target);
  const out = outputDir(projectDir);
  const file = path.join(projectDir, LAYOUT.docs, `${slug}-pega-conversion-report.md`);
  const inputs = [path.join(out, O.graph, O.graphFile), path.join(out, O.graph, O.rules, O.ruleIndex), path.join(out, O.coverage)];
  try {
    // Rewritten when an input is newer, or when the text differs (a changed text is never left stale).
    const text = reportMarkdown(report);
    let stale = true;
    try { stale = fs.statSync(file).mtimeMs < newest(inputs) || fs.readFileSync(file, 'utf-8') !== text; } catch { /* not written yet */ }
    if (stale) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf-8'); }
    return { ...report, markdownFile: `${LAYOUT.docs}/${slug}-pega-conversion-report.md` };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return report; // the screen still gets the report when the file cannot be written
  }
}
