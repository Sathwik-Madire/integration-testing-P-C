import type { CheckPhase } from '../../shared/types.js';

/**
 * The one table of plain names for the numbered checks of each engine's `graph_check.py`, written from the title each script
 * gives its checks. A check that is not here reads "Check <id>". `phase: 'tests'` marks the check that runs after the security
 * review; `optional` a check that only applies to some projects, so it is listed only when it found something.
 */
export interface CheckName {
  id: string;
  name: string;
  phase?: CheckPhase;
  optional?: boolean;
  /** The detail of a problem is a question to answer, not a way to fix it. */
  question?: boolean;
}

const CAMUNDA: CheckName[] = [
  { id: '1', name: 'The requirement files have not changed since they were read' },
  { id: '2', name: 'Every step from the requirements is in the process' },
  { id: '3', name: 'Every connector is set up as planned' },
  { id: '3d', name: 'Every password or key the process uses is listed under Environment variables', optional: true },
  { id: '3e', name: 'Every connector works with the Camunda version of this project', optional: true },
  { id: '4', name: 'Every worker is planned and written' },
  { id: '5', name: 'Everything in the process is accounted for in the design' },
  { id: '6', name: 'The decision tables match the design' },
  { id: '7', name: 'The task forms match their tasks' },
  { id: '8', name: 'Every path through the process has a test scenario' },
  { id: '8', name: 'The test scenarios were run and passed', phase: 'tests' },
  { id: '9', name: 'The process follows the governance rules' },
  { id: '9b', name: 'The AI model has a backup provider', optional: true },
  { id: '10', name: 'No blocking questions are left open', question: true },
];

const NAMES: Record<string, CheckName[]> = { camunda: CAMUNDA };

/** The known checks of an engine, in the order they run; none for an engine this table does not know. */
export const checkNamesFor = (engine: string | null): CheckName[] => (engine !== null && Object.hasOwn(NAMES, engine) ? NAMES[engine] : []);
