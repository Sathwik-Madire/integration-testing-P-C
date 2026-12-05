import type { ApprovalRequest, Engine, StageView } from '../../shared/types.js';
import { inPegaPhase, type ProjectMeta, type ProjectStore } from './projects.js';
import { pegaHistoryRows, pegaStages } from './pega-stages.js';
import { stateIssueOf, type StateIssue } from './state-migrate.js';
import { testsOutcome } from './tests-report.js';
import { buildApproval, buildStages, readGenerationState, stateIssueRow, readTestsPhase, readValidation } from './stages.js';

export interface Snapshot {
  meta: ProjectMeta;
  engine: Engine | null;
  stages: StageView[];
  approval: ApprovalRequest | null;
  /** Set when the generation state cannot be used as it is (not yet converted, or from a newer version); the project then needs attention. */
  stateIssue?: StateIssue;
}

/** Everything derived from disk for one project: the pipeline's state file plus Studio's own record. */
export function projectSnapshot(store: ProjectStore, slug: string): Snapshot {
  const meta = store.get(slug);
  const dir = store.projectPath(slug);
  // A Pega to Camunda project has its own rows (graph, plan, hand-over) until its plan is handed over to Camunda; from then on it is a Camunda build.
  if (inPegaPhase(meta)) return { meta, engine: null, stages: pegaStages(dir, meta.engine), approval: null };
  const state = readGenerationState(dir);
  // A state that is not at a current schemaVersion is never interpreted here (engine.js refuses it too): the project shows one failed row with the reason until it is converted.
  const stateIssue = stateIssueOf(dir);
  if (stateIssue) return { meta, engine: state?.engine ?? meta.engine, stages: [stateIssueRow(stateIssue)], approval: null, stateIssue };
  const engine = state ? (state.engine ?? meta.engine) : meta.engine;
  // The Tests row fails when either the results or the graph check's test-execution direction say so.
  const tests = readTestsPhase(dir, slug) === false ? false : testsOutcome(dir, slug);
  const stages = buildStages({ state, engine, validation: readValidation(dir, slug), tests, lastRunSucceeded: meta.lastRunSucceeded });
  // A handed-over Pega project keeps its two Pega steps in front, as done history.
  return { meta, engine, stages: meta.pegaHandedOver ? [...pegaHistoryRows(engine), ...stages] : stages, approval: buildApproval(state, engine) };
}
