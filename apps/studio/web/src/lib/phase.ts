import { coverageFails } from './pegaCoverage';
import { PEGA_HISTORY_IDS } from '../../../shared/pega-rows';
import type { ApprovalRequest, ProjectDetail, StageView, TestsReport } from '../../../shared/types';

export type TabId = 'documents' | 'diagram' | 'decisions' | 'graph' | 'build' | 'screens' | 'live' | 'code' | 'tests' | 'data' | 'security' | 'migration' | 'verification' | 'pega-migration';

/**
 * The stages after the build, in the order the stepper shows them: the code (state id `validation`: its static gates), the security
 * review of that code, the tests (their results), and the local run (where it runs).
 */
export const CODE_STAGE = 'validation';
export const TESTS_STAGE = 'tests';
export const LIVE_STAGE = 'live-check';
/** A migration's own stages that hold code: the migrated application, and the tests that were migrated with it. Their ids exist only in the migration engine. */
const MIGRATION_CODE_STAGES = ['code-migration', 'test-migration'];
/** True for the stage that opens on the code files: the Code stage of a build, and the code stages of a migration. */
export const isCodeStage = (stageId: string | null): boolean => stageId === CODE_STAGE || (stageId !== null && MIGRATION_CODE_STAGES.includes(stageId));
/** The security review of the finished code (Stage 7b), shown after Code and before Tests; its one tab shows the review in plain words. */
export const SECURITY_STAGE = 'security';
/** The two database stages every engine shares; both show the data model, also when skipped. */
export const DATA_DESIGN_STAGE = 'db-design';
export const DATA_BUILD_STAGE = 'db-implementation';

/**
 * The output tabs worth showing. For one phase: only what that phase produced (its documents, diagram or the
 * requirements graph), the generated code (Code stage) or the backend's address (Live run). With no phase chosen: everything the project has so far.
 */
export function tabsFor(detail: ProjectDetail, approval: ApprovalRequest | null, stageId: string | null): TabId[] {
  // A migration shows the graph of the Camunda 7 project with the Assessment (the stage that reads it), its tests tab, and its report only at the end.
  if (detail.summary.engine === 'migration') {
    const stages = detail.stages;
    const tabs: TabId[] = [];
    if (stageId === null || stageId === stages[0]?.id) tabs.push('graph');
    tabs.push('verification', ...stageTabs(detail, approval, stageId));
    if (showsPegaReport(stages, stageId)) tabs.push('migration');
    return tabs;
  }
  const tabs = stageTabs(detail, approval, stageId);
  // A Pega project that became a Camunda build shows what was carried over from Pega only at the end: on the project's last stage, or on the overview once every stage is finished.
  if (isPegaBuild(detail) && showsPegaReport(detail.stages, stageId)) return [...tabs, 'pega-migration'];
  return tabs;
}

/** True on the last stage row the engine lists (read from the stages, never a fixed id), and on the overview once every stage is done or skipped. */
export function showsPegaReport(stages: StageView[], stageId: string | null): boolean {
  const last = stages[stages.length - 1];
  if (!last) return false;
  if (stageId !== null) return stageId === last.id;
  return stages.every((s) => s.status === 'done' || s.status === 'skipped');
}

const isPegaBuild = (detail: ProjectDetail): boolean => detail.summary.pega !== true && (detail.summary.engine ?? '').startsWith('pega-');

function stageTabs(detail: ProjectDetail, approval: ApprovalRequest | null, stageId: string | null): TabId[] {
  // The security stage has one tab: the review, in plain words.
  if (stageId === SECURITY_STAGE) return ['security'];
  // The tests stage has one tab: the results and the test files.
  if (stageId === TESTS_STAGE) return ['tests'];
  // The live run has one tab: where the backend answers and how to start it. The screens stay with the frontend stage.
  if (stageId === LIVE_STAGE) return ['live'];
  // The data build stage has one tab: the data model, or where the data lives when there is no database.
  if (stageId === DATA_BUILD_STAGE) return ['data'];
  const outputs = stageId === null ? detail.outputs : detail.outputs.filter((o) => o.stageId === stageId);
  const draft = approval && (stageId === null || approval.stageId === stageId) ? approval.documentPath : null;
  const tabs: TabId[] = [];
  // The code stage opens on the files themselves, whether or not any exist yet; it has no other tab.
  if (isCodeStage(stageId)) tabs.push('code');
  // The data design stage leads with the tables and keeps its document after them.
  if (stageId === DATA_DESIGN_STAGE) tabs.push('data');
  if (outputs.some((o) => o.kind === 'document') || draft?.endsWith('.md')) tabs.push('documents');
  if (outputs.some((o) => o.kind === 'diagram') || draft?.endsWith('.bpmn')) tabs.push('diagram');
  if (outputs.some((o) => o.kind === 'decision')) tabs.push('decisions');
  if (outputs.some((o) => o.kind === 'graph')) tabs.push('graph');
  if (outputs.some((o) => o.kind === 'build')) tabs.push('build');
  if (outputs.some((o) => o.kind === 'screens')) tabs.push('screens');
  return tabs;
}

/** What to say when a phase has nothing to open. */
export function nothingToShow(stage: StageView | undefined): string {
  if (!stage) return 'Plans, designs and the finished application appear here as they are produced.';
  // The two Pega steps kept as history after the hand-over hold nothing to open here; their own note says what they were.
  if (PEGA_HISTORY_IDS.includes(stage.id)) return `${stage.note ?? stage.label}.`;
  if (stage.status === 'skipped') return `${stage.label} was skipped${stage.note ? `: ${stage.note.replace(/\.$/, '').toLowerCase()}` : ''}.`;
  if (stage.status === 'pending') return `${stage.label} has not started yet.`;
  return `${stage.label} has nothing to open yet.`;
}

/**
 * The stages with the Tests row following the live results: the stepper changes the moment a run writes a failure,
 * without waiting for the next pipeline event. Same rule as the server's: done when results exist and none failed.
 * A Tests row that waits for the security review (`blocked`) is left alone: its results do not count yet.
 */
export function withTestResults(stages: StageView[], report: TestsReport | null): StageView[] {
  if (report === null) return stages;
  const { passed, failed, skipped } = report.summary;
  const failing = failed > 0 || report.scenarios.some((s) => s.status === 'failed') || (report.pegaCoverage !== undefined && coverageFails(report.pegaCoverage));
  if (!failing && passed + skipped === 0) return stages;
  return stages.map((s) => (s.id !== TESTS_STAGE || s.blocked ? s : { ...s, status: failing ? 'failed' : 'done', note: failing ? 'Some tests are failing' : null }));
}
