/**
 * The rows Studio itself shows for a Pega project, written once. Before the hand-over they are the project's three steps; after it, `historyGraph` and
 * `historyPlan` stay in front of the engine's own stages. These are Studio's ids, not the engine's: the engine's stage ids and labels come from the registry
 * (.claude/skills/orkest-core/scripts/generation-state/engine.js through GET /api/config). `plan.id` is also the id of the registry stage that an engine whose first stage is the
 * Pega plan carries (see `importsPegaPlan` in server/src/engines.ts). Code under Pega paths takes these ids from here and never writes them out.
 */
export const PEGA_ROWS = {
  graph: { id: 'graph', label: 'Graph' },
  plan: { id: 'implementation-plan', label: 'Implementation plan' },
  build: { id: 'camunda-build' },
  historyGraph: { id: 'pega-graph', label: 'Pega graph' },
  historyPlan: { id: 'pega-plan', label: 'Pega plan' },
} as const;

/** The two history rows as ids, for a check of "is this one of them". */
export const PEGA_HISTORY_IDS: readonly string[] = [PEGA_ROWS.historyGraph.id, PEGA_ROWS.historyPlan.id];

/** The `startsFrom` value the state engine gives the engines whose build starts from the Pega tab. */
export const PEGA_START = 'pega';

/**
 * The readable mapping matrix a Pega to Camunda 8 build writes in its process design stage (state stage `bpmn`), beside the BPMN: `docs/<slug>` + this suffix.
 * It has no version of its own and no approval of its own; it is shown with the process design and stays after that stage is approved.
 */
export const PEGA_MATRIX_DOC_SUFFIX = '-pega-mapping-matrix.md';
export const PEGA_MATRIX_TITLE = 'Mapping matrix (Pega to Camunda)';
