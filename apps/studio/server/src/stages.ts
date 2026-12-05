import fs from 'node:fs';
import path from 'node:path';
import type { ApprovalRequest, CheckResult, Engine, StageStatus, StageView } from '../../shared/types.js';
import { LEGACY_ENGINE, afterDerivedFor, buildStageId as engineBuildStageId, ownsPipeline, stageDocumentTitle, stagesFor } from './engines.js';
import { LAYOUT } from './config.js';

/**
 * Rows Studio derives itself after the engine's own stages: the static gates of the code, the test results and the local run.
 * An engine stage can be declared to show after one of them (the security review, after Code): see `afterDerived` in engine.js.
 */
const DERIVED_STAGES = [
  { id: 'validation', label: 'Code' },
  { id: 'tests', label: 'Tests' },
  { id: 'live-check', label: 'Live run' },
] as const;

/** Shown instead of stages when a project names an engine this Studio does not know. */
export const UNKNOWN_ENGINE_STAGE = 'unknown-engine';

export interface StateVersion { version: number; path: string; createdAt: string; status: string; name?: string; approvedAt?: string; approvedBy?: string | null; bundleSha256?: string; sha256?: string }
export interface StateStage {
  status: string;
  currentVersion: number;
  versions: StateVersion[];
  skipReason?: string;
}
export interface GenerationState {
  engine?: Engine;
  /** The Camunda version a Camunda project records; absent in older state files and in other engines. */
  engineVersion?: string;
  projectName: string;
  stages: Record<string, StateStage>;
}

/** The state-file id of the backend build stage for an engine. */
export const buildStageId = engineBuildStageId;

export function readGenerationState(projectDir: string): GenerationState | null {
  const file = path.join(projectDir, LAYOUT.state, 'generation-state.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // A damaged or half-written file is treated as "no state yet", never as a crash.
    const usable = typeof parsed === 'object' && parsed !== null && typeof parsed.stages === 'object' && parsed.stages !== null;
    return usable ? (parsed as GenerationState) : null;
  } catch {
    return null;
  }
}

/** Writes a new display name into the state file (what `engine.js set-name` does); the slug and everything else stay. A project with no state yet has nothing to change. */
export function renameInState(projectDir: string, name: string): void {
  const file = path.join(projectDir, LAYOUT.state, 'generation-state.json');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...parsed, projectName: name, updatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf-8');
  fs.renameSync(temp, file);
}

/** The stage ids the state file does not record (validation) or that every engine shares (the frontend). */
export const VALIDATION_STAGE = 'validation';
export const UI_STAGE = 'frontend-ui';

const CHECK_STATUS: Record<string, CheckResult['status']> = { PASS: 'pass', WARN: 'warn', ERROR: 'fail' };
/** Camunda's graph check writes one record per problem (`level`) instead of one per check (`status`). */
const LEVEL_STATUS: Record<string, CheckResult['status']> = { WARNING: 'warn', ERROR: 'fail' };

/** Stage 8 runs in two phases around the security review; each leaves its own report in the project folder. */
export const codeReportName = (slug: string) => `${slug}-graph-check-report.jsonl`;
export const testsReportName = (slug: string) => `${slug}-graph-check-tests-report.jsonl`;

/** "STEP COVERAGE" becomes "Step coverage"; one- and two-letter capitals ("AI", "UI") stay as acronyms. */
const sentenceCase = (text: string) => {
  const words = text.trim().split(/\s+/).map((word) => (/^[A-Z]{1,2}$/.test(word) ? word : word.toLowerCase()));
  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
};

function readReport(projectDir: string, file: string): CheckResult[] | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(projectDir, file), 'utf-8');
  } catch {
    return null;
  }
  const checks: CheckResult[] = [];
  for (const line of text.split('\n')) {
    try {
      const record = JSON.parse(line);
      if (typeof record?.name === 'string') {
        checks.push({ name: sentenceCase(record.name), status: CHECK_STATUS[record.status] ?? 'warn', detail: String(record.detail ?? '') });
      } else if (typeof record?.level === 'string' && typeof record?.message === 'string') {
        checks.push({ name: `Check ${record.check ?? '?'}`, status: LEVEL_STATUS[record.level] ?? 'warn', detail: record.message });
      }
    } catch {
      // A line that is not a record is skipped.
    }
  }
  return checks;
}

/** The code phase of the quality gate (one JSON record per line, written by every engine's graph_check). `null` before it has run. */
export const readChecks = (projectDir: string, slug: string): CheckResult[] | null => readReport(projectDir, codeReportName(slug));

const outcomeOf = (checks: CheckResult[] | null): boolean | undefined => (checks === null ? undefined : !checks.some((c) => c.status === 'fail'));

/** True when the code phase's report exists and records no failure (the Code row). `undefined` when there is no report yet. */
export const readValidation = (projectDir: string, slug: string): boolean | undefined => outcomeOf(readChecks(projectDir, slug));

/** The tests phase's report (the test-execution direction): true when it records no failure, `undefined` when that phase has not run. */
export const readTestsPhase = (projectDir: string, slug: string): boolean | undefined => outcomeOf(readReport(projectDir, testsReportName(slug)));

const FROM_STATE: Record<string, StageStatus> = {
  not_started: 'pending',
  in_progress: 'active',
  pending_approval: 'waiting',
  approved: 'done',
  complete: 'done',
  skipped: 'skipped',
  stale: 'stale',
};

const SATISFIED: StageStatus[] = ['done', 'skipped'];

export interface StageInputs {
  state: GenerationState | null;
  engine: Engine | null;
  /** Result of the validation report: true passed, false failed, undefined not run. */
  validation: boolean | undefined;
  /** Result of the test runs: true when results exist and none failed, false when any failed, undefined when none exist. */
  tests?: boolean | undefined;
  /** True when the latest run finished successfully. */
  lastRunSucceeded: boolean;
}

/**
 * The engine whose stages describe a project. Before any engine is chosen the legacy engine's stages are shown as
 * a preview of the nine steps; a named engine that is not registered yields null, never a substitute.
 */
function engineFor(engine: Engine | null, state: GenerationState | null): Engine | null {
  const named = engine ?? state?.engine ?? null;
  if (named === null) return LEGACY_ENGINE;
  return stagesFor(named) ? named : null;
}

/** Shown instead of stages while the generation state needs converting or is from a newer version. */
export const STATE_ISSUE_STAGE = 'state-needs-attention';
export const stateIssueRow = (issue: { kind: string; reason: string }): StageView => ({
  id: STATE_ISSUE_STAGE,
  label: issue.kind === 'needs-migration' ? 'Needs migration' : 'Needs attention',
  status: 'failed',
  version: null,
  note: issue.reason,
});

const unknownEngineRow = (engine: Engine | null, state: GenerationState | null): StageView => ({
  id: UNKNOWN_ENGINE_STAGE,
  label: 'Unknown engine',
  status: 'failed',
  version: null,
  note: `This project uses the engine "${engine ?? state?.engine}", which this Studio does not know.`,
});

export function buildStages({ state, engine, validation, tests, lastRunSucceeded }: StageInputs): StageView[] {
  const eng = engineFor(engine, state);
  if (eng === null) return [unknownEngineRow(engine, state)];
  const afterDerived = afterDerivedFor(eng);
  const placedAfter = (id: string) => DERIVED_STAGES.some((d) => d.id === afterDerived[id]);
  const all: StageView[] = stagesFor(eng)!.map((def) => {
    const st = state?.stages[def.id];
    const status = st ? (FROM_STATE[st.status] ?? 'pending') : 'pending';
    let note: string | null = null;
    if (status === 'skipped') note = st?.skipReason === 'no-persistence' ? 'No database needed' : (st?.skipReason ?? null);
    if (status === 'stale') note = 'Redo needed: an earlier stage changed';
    return { id: def.id, label: def.label, status, version: st && st.currentVersion > 0 ? st.currentVersion : null, note };
  });
  // An engine with its own pipeline (the migration) is checked by its own gates, not by Studio's code, test and live-run rows.
  if (ownsPipeline(eng)) return all;
  // The stages shown later (Security) do not hold Code back: Code starts when everything else of the engine is done.
  const views = all.filter((v) => !placedAfter(v.id));
  const moved = all.filter((v) => placedAfter(v.id));
  const last = views[views.length - 1];
  const upstreamDone = views.every((v) => SATISFIED.includes(v.status));
  const derived = DERIVED_STAGES.map((d): StageView => ({ id: d.id, label: d.label, status: 'pending', version: null, note: null }));
  const [checks, testsRow, live] = derived;
  // A check report written while an earlier stage was still being built (the agent runs graph_check during process design) says nothing about Code yet.
  const checked = state !== null && !upstreamDone ? undefined : validation;
  if (checked === true) checks.status = 'done';
  else if (checked === false) {
    checks.status = 'failed';
    checks.note = 'Some requirements are not covered yet';
  } else if (upstreamDone && last.status === 'done') checks.status = 'active';
  // A moved stage waits for the derived row it follows, and is asked for again when that row fails after the stage had passed.
  // The rows after it wait while it is not satisfied, except for an older project whose state file has no record of it at all.
  const unmet: StageView[] = [];
  for (const m of moved) {
    const anchor = derived.find((d) => d.id === afterDerived[m.id])!;
    if (m.status === 'pending' && anchor.status !== 'done') m.note = `Waiting for the ${anchor.label.toLowerCase()} check`;
    else if (m.status === 'pending' && state !== null && state.stages[m.id] === undefined) m.note = 'Not run yet';
    else if (m.status === 'done' && anchor.status === 'failed') {
      m.status = 'stale';
      m.note = `Redo needed: the ${anchor.label.toLowerCase()} check fails again`;
    }
    if (state?.stages[m.id] !== undefined && !SATISFIED.includes(m.status)) unmet.push(m);
  }
  const waiting = unmet.length > 0 ? `Waiting for the ${unmet[0].label.toLowerCase()} review` : null;
  if (tests === true) testsRow.status = 'done';
  else if (tests === false) {
    testsRow.status = 'failed';
    testsRow.note = 'Some tests are failing';
  }
  if (checks.status === 'done' && lastRunSucceeded) live.status = 'done';
  if (waiting !== null) {
    for (const row of [testsRow, live]) Object.assign(row, { status: 'pending', note: waiting, blocked: true });
  }
  // Each moved stage goes right after the derived row it names; the rows that follow keep their order.
  const out = [...views];
  for (const row of derived) {
    out.push(row);
    out.push(...moved.filter((m) => afterDerived[m.id] === row.id));
  }
  return out;
}

/** The first stage that still needs work: the "fix" shown on the passage. */
export function currentStage(stages: StageView[]): StageView | null {
  return stages.find((s) => !SATISFIED.includes(s.status)) ?? null;
}

export function progress(stages: StageView[]): { done: number; total: number } {
  return { done: stages.filter((s) => SATISFIED.includes(s.status)).length, total: stages.length };
}

export function buildApproval(state: GenerationState | null, engine: Engine | null): ApprovalRequest | null {
  if (!state) return null;
  const eng = engineFor(engine, state);
  const defs = eng === null ? null : stagesFor(eng);
  if (!defs) return null;
  for (const def of defs) {
    const st = state.stages[def.id];
    if (st?.status === 'pending_approval' && st.currentVersion > 0) {
      const entry = st.versions.find((v) => v.version === st.currentVersion);
      return {
        stageId: def.id,
        stageLabel: def.label,
        version: st.currentVersion,
        documentTitle: stageDocumentTitle(def.id),
        documentPath: entry?.path ?? null,
        versions: [...st.versions].sort((a, b) => b.version - a.version).map((v) => ({ version: v.version, path: v.path, createdAt: v.createdAt, status: v.status, sha256: v.sha256 ?? null })),
      };
    }
  }
  return null;
}
