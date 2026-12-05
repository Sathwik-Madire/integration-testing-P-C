import fs from 'node:fs';
import path from 'node:path';
import type { MigrationBuckets, MigrationLine, MigrationReport, MigrationStageReport, MigrationStageState } from '../../shared/types.js';
import { READABLE_REPORTS } from './artifacts.js';
import { readGenerationState, type GenerationState } from './stages.js';
import { LAYOUT } from './config.js';

/**
 * The migration told step by step, for a business reader. Everything is read from the files the migration tools already wrote
 * (inventory, bindings, gate and evidence files, the outcome report); Studio computes only counts and sentences from them, never
 * runs a command and never reads a secret. A file that is missing or damaged simply leaves its step "not started".
 */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function readJson(file: string): Json | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

function readJsonl(file: string): Json[] {
  try {
    return fs.readFileSync(file, 'utf-8').split('\n').flatMap((line) => {
      try {
        const rec = JSON.parse(line);
        return typeof rec === 'object' && rec !== null ? [rec as Json] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const count = (items: Json[], key: string, value: string) => items.filter((i) => i[key] === value).length;
const line = (tone: MigrationLine['tone'], text: string): MigrationLine => ({ tone, text });

/** The checks the readiness gate asks for, with the words a person uses for them. */
const READINESS_CHECKS: [string, string][] = [
  ['quality_gate', 'Model quality gate'],
  ['bpmnlint', 'Process lint'],
  ['parity', 'C7 and C8 parity check'],
  ['code_gate', 'Code gate (compile and start)'],
  ['dead_code', 'Leftover code check'],
  ['cpt', 'Process tests'],
  ['runtime', 'Run on a live cluster'],
];


function newestDoc(dir: string, slug: string, kind: string): string | null {
  try {
    const pattern = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-${kind}-v(\\d+)\\.md$`);
    const hits = fs.readdirSync(path.join(dir, LAYOUT.docs)).flatMap((name) => {
      const m = pattern.exec(name);
      return m ? [{ name, version: Number(m[1]) }] : [];
    });
    hits.sort((a, b) => b.version - a.version);
    return hits[0] ? `${LAYOUT.docs}/${hits[0].name}` : null;
  } catch {
    return null;
  }
}

function stateOf(state: GenerationState | null, stageId: string, started: boolean): MigrationStageState {
  const status = state?.stages[stageId]?.status;
  if (status === 'approved' || status === 'complete' || status === 'skipped') return 'done';
  if (status === 'pending_approval') return 'waiting';
  if (status === 'stale') return 'attention';
  if (status === 'in_progress') return 'working';
  return started ? 'working' : 'not-started';
}

function stage(id: string, label: string, purpose: string, state: MigrationStageState, headline: string, extra: Partial<MigrationStageReport> = {}): MigrationStageReport {
  return { id, label, purpose, state, headline, metrics: [], lines: [], buckets: null, files: [], ...extra };
}

/** The folder a migration keeps its own files in (inventory, bindings, step results), inside the project folder: the one place that names it. */
export const migrationDir = (projectDir: string): string => path.join(projectDir, 'migration');

/** `chosen`: the node ids of delegates the person has already answered in Studio (its signed record), so the report counts them before the answers are applied to the project. */
export function buildMigrationReport(projectDir: string, slug: string, extra: { chosen?: string[] } = {}): MigrationReport {
  const m = migrationDir(projectDir);
  const inv = readJson(path.join(m, `${slug}-c7-inventory.json`));
  const bind = readJson(path.join(m, `${slug}-migration-bindings.json`)) ?? {};
  const intake = readJson(path.join(m, `${slug}-intake.json`));
  const gate = readJson(path.join(m, `${slug}-quality-gate.json`));
  const runtime = readJson(path.join(m, `${slug}-runtime-evidence.json`));
  const outcome = readJson(path.join(m, `${slug}-outcome-report.json`));
  const dataState = readJson(path.join(m, `${slug}-data-migration-state.json`));
  const dataResult = readJson(path.join(m, `${slug}-data-migration-result.json`));
  const deployResult = readJson(path.join(m, `${slug}-deployment-result.json`));
  const parity = readJsonl(path.join(m, `${slug}-parity-report.jsonl`));
  const state = readGenerationState(projectDir);
  const evidenceDir = path.join(projectDir, '.camunda-migration', 'validation');
  const evidence = (id: string) => readJson(path.join(evidenceDir, `${id}.json`));

  const summary: Json = inv?.summary ?? {};
  const nodes: Json = summary.nodeCounts ?? {};
  const bySeverity: Json = summary.findingsBySeverity ?? {};
  const elementMappings = arr(bind.elementMappings);
  const jobTypes = arr(bind.jobTypeBindings);
  const classes = arr(bind.classBindings);
  const forms = arr(bind.formBindings);
  const decisions = arr(bind.decisionBindings);
  const scenarios = arr(bind.testScenarios);
  const openItems = arr(bind.openItems);
  const resolutions = arr(bind.findingResolutions);
  const delegateDecisions = arr(bind.delegateDecisions);
  const analysis = arr(readJson(path.join(m, `${slug}-delegate-analysis.json`))?.delegates);
  const stages: MigrationStageReport[] = [];

  // 1. Understand the solution
  if (inv) {
    const blockers = Number(bySeverity.BLOCKER ?? 0);
    const tasks = Number(bySeverity.TASK ?? 0);
    const review = Number(bySeverity.REVIEW ?? 0);
    const info = Number(bySeverity.INFO ?? 0);
    const total = blockers + tasks + review + info;
    const d = intake?.discovered ?? {};
    const doc = newestDoc(projectDir, slug, 'assessment');
    stages.push(stage('assessment', 'Understand the solution', 'Reads every file of the Camunda 7 project and lists what will convert easily and what needs a decision.',
      state?.stages.assessment ? stateOf(state, 'assessment', true) : 'working',
      `${plural(Number(summary.flowElementCount ?? 0), 'process step')} across ${plural(arr(summary.processes).length || Number(nodes.process ?? 0), 'process', 'processes')} read; ${plural(total, 'finding')} recorded${blockers ? `, ${blockers} needs your decision first` : ''}.`,
      {
        metrics: [
          { label: 'Processes', value: String(nodes.process ?? 0) },
          { label: 'Process steps', value: String(summary.flowElementCount ?? 0) },
          { label: 'Decision tables', value: String(nodes.decision ?? 0) },
          { label: 'Java classes', value: String(nodes.javaClass ?? 0) },
          { label: 'Forms', value: String(Number(nodes.form ?? 0) + Number(nodes.htmlForm ?? 0)) },
          { label: 'Existing tests', value: String(nodes.test ?? 0) },
        ],
        lines: [
          ...(blockers ? [line('bad', `${plural(blockers, 'blocker')}: cannot continue without a decision from you`)] : []),
          ...(tasks ? [line('warn', `${plural(tasks, 'task')}: manual work needed before the solution runs`)] : []),
          ...(review ? [line('quiet', `${plural(review, 'item')} converted automatically; worth a quick look`)] : []),
          ...(info ? [line('good', `${plural(info, 'note')}: nothing to do`)] : []),
          ...(d.dbVendor ? [line('quiet', `Database in use: ${String(d.dbVendor)}; history level: ${String(d.historyLevel ?? 'unknown')}`)] : []),
        ],
        files: doc ? [{ label: 'Assessment document', path: doc }] : [],
      }));
  } else {
    stages.push(stage('assessment', 'Understand the solution', 'Reads every file of the Camunda 7 project and lists what will convert easily and what needs a decision.', 'not-started', 'Waiting for the first scan of the Camunda 7 project.'));
  }

  // 2. Processes and decision tables
  {
    const converted = count(elementMappings, 'status', 'converted');
    const review = count(elementMappings, 'status', 'converted-review');
    const manual = count(elementMappings, 'status', 'manual');
    const blocked = count(elementMappings, 'status', 'blocked');
    const removed = count(elementMappings, 'status', 'removed');
    const pending = count(elementMappings, 'status', 'pending');
    const closed = new Set(resolutions.filter((r) => ['superseded', 'no-action', 'fixed', 'accepted-risk'].includes(r.verdict)).map((r) => r.findingId));
    const found = [...arr(inv?.findings), ...arr(readJson(path.join(m, 'converter', 'findings.json'))?.findings)];
    const unresolved = found.filter((f) => (f.severity === 'TASK' || f.severity === 'BLOCKER') && !closed.has(f.id)).length;
    const files = (() => {
      try {
        return fs.readdirSync(path.join(projectDir, LAYOUT.resources)).filter((n) => /\.(bpmn|dmn)$/.test(n)).sort();
      } catch {
        return [];
      }
    })();
    const started = elementMappings.length > 0 || files.length > 0;
    const buckets: MigrationBuckets = { converted, partial: review + manual, notConverted: blocked };
    stages.push(stage('models', 'Convert processes and decision tables', 'Turns each Camunda 7 process and decision table into Camunda 8, keeping every step id and name.',
      stateOf(state, 'models', started),
      started ? `${converted + review + manual + blocked + removed} of ${elementMappings.length} process steps handled; ${files.length} Camunda 8 model file${files.length === 1 ? '' : 's'} written.` : 'Not converted yet.',
      {
        metrics: [
          { label: 'Converted cleanly', value: String(converted) },
          { label: 'Converted, please review', value: String(review) },
          { label: 'Needs manual work', value: String(manual) },
          { label: 'Blocked', value: String(blocked) },
          { label: 'Decision tables converted', value: String(decisions.length) },
        ],
        lines: started ? [
          ...(gate ? [line(gate.passed ? 'good' : 'bad', gate.passed ? `Quality gate passed (${plural(Number(gate.warnings ?? 0), 'warning')})` : `Quality gate found ${plural(Number(gate.errors ?? 0), 'error')}`)] : [line('quiet', 'Quality gate has not run yet')]),
          line(unresolved === 0 ? 'good' : 'warn', unresolved === 0 ? 'Every task and blocker has an answer recorded' : `${plural(unresolved, 'task or blocker')} still without an answer`),
          ...(pending ? [line('warn', `${plural(pending, 'step')} not converted yet`)] : []),
          ...(removed ? [line('quiet', `${plural(removed, 'Camunda 7-only setting')} dropped on purpose (C8 does not use them)`)] : []),
        ] : [],
        buckets: started ? buckets : null,
        files: files.map((n) => ({ label: n, path: `${LAYOUT.resources}/${n}` })),
      }));
  }

  // 3. Forms
  {
    const decided = forms.filter((f) => f.decision && f.decision !== 'pending').length;
    const accepted = forms.filter((f) => f.accepted === true).length;
    const skipped = state?.stages.forms?.status === 'skipped';
    stages.push(stage('forms', 'Convert user-task forms', 'Rebuilds Camunda 7 forms as Camunda 8 forms; embedded HTML forms need your decision.',
      stateOf(state, 'forms', forms.length > 0),
      skipped ? 'No forms in this solution.' : forms.length ? `${decided} of ${forms.length} forms decided, ${accepted} accepted.` : Number(nodes.form ?? 0) + Number(nodes.htmlForm ?? 0) ? 'Forms found; not converted yet.' : 'No forms found.',
      {
        metrics: forms.length ? [{ label: 'Forms', value: String(forms.length) }, { label: 'Decided', value: String(decided) }, { label: 'Accepted', value: String(accepted) }] : [],
        lines: forms.filter((f) => f.decision === 'pending').map((f) => line('bad', `${String(f.owner)}: ${String(f.surface)} form needs your decision`)),
        buckets: forms.length ? { converted: accepted, partial: Math.max(decided - accepted, 0), notConverted: forms.length - decided } : null,
        files: (() => {
          try {
            return fs.readdirSync(path.join(projectDir, LAYOUT.resources)).filter((n) => n.endsWith('.form')).sort().map((n) => ({ label: n.replace(/\.form$/, ''), path: `${LAYOUT.resources}/${n}` }));
          } catch {
            return [];
          }
        })(),
      }));
  }

  // 4. Java delegates, listeners and engine calls
  {
    const implemented = count(jobTypes, 'status', 'implemented');
    const stubs = count(jobTypes, 'status', 'stub');
    const connectors = count(jobTypes, 'status', 'connector');
    const planned = count(jobTypes, 'status', 'planned');
    const ported = count(classes, 'disposition', 'ported');
    const retired = count(classes, 'disposition', 'retired');
    const manualClasses = count(classes, 'disposition', 'manual');
    const pendingClasses = count(classes, 'disposition', 'pending');
    const total = jobTypes.length;
    const codeGate = evidence('code_gate');
    const started = total > 0 || classes.length > 0 || analysis.length > 0;
    const asked = analysis.filter((a) => a.choiceRequired === true);
    const viaWorker = count(delegateDecisions, 'decision', 'worker');
    const viaConnector = count(delegateDecisions, 'decision', 'connector');
    const viaCustom = count(delegateDecisions, 'decision', 'custom');
    const viaAdapter = count(delegateDecisions, 'decision', 'adapter');
    const byAgent = count(delegateDecisions, 'decision', 'agent');
    stages.push(stage('code', 'Convert Java delegates to workers or connectors', 'Each Camunda 7 Java delegate becomes a Camunda 8 job worker or a connector, with the same behavior.',
      stateOf(state, 'code-migration', started),
      total ? `${implemented + connectors} of ${plural(total, 'job type')} converted${stubs ? `; ${stubs} are placeholders waiting for business logic` : ''}.` : asked.length ? (delegateDecisions.length ? `${plural(delegateDecisions.length, 'delegate')} decided: ${viaWorker} job worker, ${viaConnector} connector, ${viaCustom} custom connector${viaAdapter ? `, ${viaAdapter} interim adapter` : ''}.` : `${plural(asked.length, 'delegate')} waiting for your decision: job worker, connector or custom connector.`) : (Number(nodes.javaClass ?? 0) ? `${plural(Number(nodes.javaClass), 'Java class', 'Java classes')} found; not converted yet.` : 'No Java code in this solution.'),
      {
        metrics: asked.length ? [
          { label: 'Clean', value: String(count(asked, 'class', 'clean')) },
          { label: 'Needs refactoring', value: String(count(asked, 'class', 'needs-refactor')) },
          { label: 'Needs redesign', value: String(count(asked, 'class', 'needs-redesign')) },
          { label: 'Decided', value: `${asked.filter((a) => delegateDecisions.some((d) => d.c7Class === a.c7Class) || (extra.chosen ?? []).includes(String(a.nodeId))).length}/${asked.length}` },
          ...(total ? [{ label: 'Job workers written', value: String(implemented) }, { label: 'Placeholders (stubs)', value: String(stubs) }] : []),
        ] : total ? [
          { label: 'Job workers written', value: String(implemented) },
          { label: 'Connectors', value: String(connectors) },
          { label: 'Placeholders (stubs)', value: String(stubs) },
          { label: 'Other classes handled', value: String(ported + retired) },
        ] : [],
        lines: [
          ...analysis.filter((a) => a.choiceRequired === true && a.class === 'needs-redesign').map((a) => line('bad', `${String(a.simpleName)} needs a redesign before it can move (${String((a.reasons ?? [])[0] ?? 'engine dependence')})`)),
          ...(viaAdapter ? [line('warn', `${plural(viaAdapter, 'delegate')} on the interim Camunda 7 Adapter: counted as partial, with a removal still to plan`)] : []),
          ...(byAgent ? [line('quiet', `${plural(byAgent, 'delegate')} left to the agent's best-practice choice`)] : []),
          ...jobTypes.filter((j) => j.status === 'stub').slice(0, 6).map((j) => line('warn', `${String(j.jobType)} is a placeholder: business logic still has to be written`)),
          ...(planned ? [line('quiet', `${plural(planned, 'job type')} planned, not written yet`)] : []),
          ...(manualClasses ? [line('warn', `${plural(manualClasses, 'class', 'classes')} marked for manual rework`)] : []),
          ...(pendingClasses ? [line('warn', `${plural(pendingClasses, 'class', 'classes')} still without a decision`)] : []),
          ...(codeGate ? [line(codeGate.exitCode === 0 ? 'good' : 'bad', codeGate.exitCode === 0 ? 'The migrated application compiles and starts' : 'The migrated application does not compile or start yet')] : []),
        ],
        buckets: total ? { converted: Math.max(implemented + connectors - viaAdapter, 0), partial: stubs + planned + viaAdapter, notConverted: 0 } : null,
      }));
  }

  // 5. Secrets and settings: which names are needed and where the person keeps them. Names and places only, never a value.
  {
    const planned = arr(readJson(path.join(m, `${slug}-secrets-plan.json`))?.secrets);
    const saved = (readJson(path.join(m, `${slug}-secrets-references.json`))?.references ?? {}) as Json;
    const answered = planned.filter((s) => saved[String(s.name)]);
    const waiting = planned.filter((s) => s.required !== false && !saved[String(s.name)]);
    const d = intake?.discovered ?? {};
    const manifest = fs.existsSync(path.join(projectDir, LAYOUT.docs, `${slug}-secrets-manifest.md`)) ? [{ label: 'Secrets manifest (names only)', path: `${LAYOUT.docs}/${slug}-secrets-manifest.md` }] : [];
    stages.push(stage('secrets', 'Secrets and settings', 'Records where the connection details live (never the values), so the migrated application, the data migration and the deployment can find them.',
      planned.length === 0 ? (intake ? 'waiting' : 'not-started') : waiting.length > 0 ? 'waiting' : 'done',
      planned.length === 0 ? 'Not worked out yet: it depends on whether data is migrated and where the result is deployed.' : waiting.length > 0 ? `${waiting.length} of ${plural(planned.length, 'name')} still need to be placed: say where each one lives.` : `All ${plural(planned.length, 'name')} have a place recorded; values are never shown.`,
      {
        metrics: planned.length ? [{ label: 'Names needed', value: String(planned.length) }, { label: 'Place recorded', value: String(answered.length) }, { label: 'Secrets', value: String(planned.filter((s) => s.kind === 'secret').length) }] : [],
        lines: [
          ...waiting.slice(0, 8).map((s) => line('warn', `${String(s.name)}: where does it live?`)),
          line('quiet', 'Secret values are never shown here, written into models or printed in reports'),
          ...(d.jdbcUrlMasked ? [line('quiet', `Camunda 7 database: ${String(d.jdbcUrlMasked)}`)] : []),
        ],
        files: manifest,
      }));
  }

  // 6. Tests
  {
    const cpt = evidence('cpt');
    stages.push(stage('tests', 'Tests', 'Ports the Camunda 7 tests and adds one test for every path through each process.',
      stateOf(state, 'test-migration', scenarios.length > 0),
      scenarios.length ? `${plural(scenarios.length, 'business scenario')} defined${cpt ? (cpt.exitCode === 0 ? '; the process tests pass' : '; the process tests fail') : '; process tests not run yet'}.` : 'No test scenarios yet.',
      {
        metrics: scenarios.length ? [{ label: 'Scenarios', value: String(scenarios.length) }, { label: 'Existing C7 tests', value: String(nodes.test ?? 0) }] : [],
        lines: [...(cpt ? [line(cpt.exitCode === 0 ? 'good' : 'bad', cpt.exitCode === 0 ? 'Process test suite is green' : 'Process test suite has failures')] : [])],
      }));
  }

  // 7. Compare and run
  {
    const results = arr(runtime?.results);
    const passed = results.filter((r) => r.status === 'passed').length;
    const errors = parity.filter((r) => r.level === 'ERROR').length;
    const ok = parity.filter((r) => r.level === 'PASS').length;
    const started = parity.length > 0 || results.length > 0;
    stages.push(stage('verify', 'Compare and run', 'Checks that nothing from Camunda 7 was lost, then runs every scenario on a live Camunda 8 cluster.',
      !started ? 'not-started' : errors > 0 || passed < results.length ? 'attention' : 'done',
      started ? `${parity.length ? `${ok} of ${parity.length} comparison checks pass` : 'Comparison not run'}${results.length ? `; ${passed} of ${results.length} scenarios pass on the live cluster` : '; live run not done'}.` : 'Not run yet.',
      {
        metrics: [...(parity.length ? [{ label: 'Comparison checks passing', value: `${ok}/${parity.length}` }] : []), ...(results.length ? [{ label: 'Live scenarios passing', value: `${passed}/${results.length}` }] : [])],
        lines: [
          ...parity.filter((r) => r.level === 'ERROR').slice(0, 5).map((r) => line('bad', `${String(r.name ?? 'Check')}: ${String(r.detail ?? 'failed')}`.slice(0, 220))),
          ...results.filter((r) => r.status !== 'passed').slice(0, 5).map((r) => line('bad', `Scenario ${String(r.scenarioId)} did not pass`)),
        ],
      }));
  }

  // 8. Readiness
  {
    const rows = READINESS_CHECKS.map(([id, label]) => ({ label, ev: evidence(id) }));
    const green = rows.filter((r) => r.ev && r.ev.exitCode === 0).length;
    const failing = rows.filter((r) => r.ev && r.ev.exitCode !== 0).length;
    stages.push(stage('readiness', 'Readiness check', 'Records the result of every check; the migration is only called ready when all of them pass.',
      stateOf(state, 'readiness', green + failing > 0),
      `${green} of ${rows.length} checks recorded as passing${failing ? `, ${failing} failing` : ''}.`,
      {
        metrics: [{ label: 'Checks passing', value: `${green}/${rows.length}` }],
        lines: rows.map((r) => line(!r.ev ? 'quiet' : r.ev.exitCode === 0 ? 'good' : 'bad', `${r.label}: ${!r.ev ? 'not run' : r.ev.exitCode === 0 ? 'passed' : 'failed'}`)),
      }));
  }

  // 9. Running data and history
  {
    const recs = arr(dataResult?.reconciliations);
    const migrated = recs.reduce((n, r) => n + Number(r.migrated ?? 0), 0);
    const expected = recs.reduce((n, r) => n + Number(r.expectedC7 ?? 0), 0);
    stages.push(stage('data', 'Running instances and history', 'Moves live process instances and history to Camunda 8 with the official Data Migrator, only after your approval.',
      dataResult ? 'done' : dataState ? 'waiting' : 'not-started',
      dataResult ? `${migrated} of ${expected} instances migrated and counted on both sides.` : dataState ? 'Prepared; waiting for your approval to run.' : 'Offered at the end of the migration; nothing has been moved.',
      { lines: recs.map((r) => line(r.verdict === 'match' ? 'good' : r.verdict === 'mismatch' ? 'bad' : 'warn', `${String(r.stage)}: ${String(r.verdict)} (${String(r.migrated)} migrated, ${String(r.skipped)} skipped)`)) }));
  }

  // 10. Deployment
  stages.push(stage('deploy', 'Deployment', 'Publishes the converted models to the Camunda 8 cluster you choose, only after you type the approval.',
    deployResult ? 'done' : 'not-started',
    deployResult ? 'Deployed to the cluster you approved.' : 'Not deployed. This is only done when you ask for it.',
    {}));

  // 11. Final outcome
  const finalTotals: MigrationBuckets & { final: boolean } = outcome
    ? { converted: Number(outcome.full ?? 0), partial: Number(outcome.partial ?? 0), notConverted: Number(outcome.notConverted ?? 0), final: true }
    : { converted: count(elementMappings, 'status', 'converted'), partial: count(elementMappings, 'status', 'converted-review') + count(elementMappings, 'status', 'manual'), notConverted: count(elementMappings, 'status', 'blocked'), final: false };
  stages.push(stage('outcome', 'Final report', 'One report of what is fully converted, what is partly converted and what is not, with what to review first.',
    outcome ? 'done' : 'not-started',
    outcome ? String(outcome.verdict ?? 'Report written.') : 'Written at the end of the migration.',
    {
      buckets: outcome ? { converted: finalTotals.converted, partial: finalTotals.partial, notConverted: finalTotals.notConverted } : null,
      files: READABLE_REPORTS.filter((f) => fs.existsSync(path.join(projectDir, f))).map((f) => ({ label: f.replace(/_/g, ' ').replace('.md', ''), path: f })),
    }));

  const tracked = [inv && path.join(m, `${slug}-c7-inventory.json`), path.join(m, `${slug}-migration-bindings.json`), path.join(m, `${slug}-outcome-report.json`)].filter((f): f is string => typeof f === 'string');
  const times = tracked.flatMap((f) => { try { return [fs.statSync(f).mtimeMs]; } catch { return []; } });

  return {
    updatedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
    solution: inv ? {
      name: state?.projectName ?? slug,
      target: typeof bind.meta?.target === 'string' ? bind.meta.target : state?.engineVersion ?? null,
      processes: Number(nodes.process ?? 0),
      elements: Number(summary.flowElementCount ?? 0),
      decisions: Number(nodes.decision ?? 0),
      javaClasses: Number(nodes.javaClass ?? 0),
    } : null,
    totals: finalTotals,
    outcome: outcome ? { verdict: String(outcome.verdict ?? ''), confidence: String(outcome.confidence ?? ''), openItems: Number(outcome.openItems ?? openItems.length), stubs: Number(outcome.stubs ?? 0) } : null,
    stages,
  };
}
