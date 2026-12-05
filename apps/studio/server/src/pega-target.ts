import { HttpError } from './errors.js';
import { defaultVersionFor, engineLabel, isEngine, versionShapeOf, versionsFor } from './engines.js';
import { readGenerationState } from './stages.js';
import type { Engine } from '../../shared/types.js';

/**
 * The Camunda target of a Pega project: the engine and version the person selected, and nothing else. It is the single source of what the conversion report,
 * the item detail and the plan questions say a Pega rule becomes. Read from the project's generation state when it exists (`engine.js init` wrote it), else from
 * the project record Studio keeps before the hand-over; the engine registry says which versions exist and how they are written. Nothing here knows an engine id.
 */
export interface PegaTarget {
  engine: Engine;
  /** The engine's name for a person ("Camunda 8" or "Camunda 7"). */
  engineName: string;
  /** The recorded version, or the registry's default when none is recorded yet (`versionSelected` says which). */
  version: string;
  versionSelected: boolean;
  /** How the engine writes versions: `minor` (8.9) is the Camunda 8 shape, `full` (7.24.0) the Camunda 7 shape. */
  shape: 'minor' | 'full';
  /** "Camunda 8.9" or "Camunda 7.24.0": what every sentence about a target names. */
  label: string;
}

/** What the project record holds before the hand-over (its engine is the target chosen at creation; the version is set when the build starts). */
export interface PegaTargetRecord { engine?: string | null; engineVersion?: string | null }

/** The names of the Camunda concepts a Pega rule becomes, for one engine shape. One table per shape; a wrong shape cannot leak into the other's text. */
export interface TargetVocab {
  expression: string;
  worker: string;
  form: string;
  /** Per Pega readiness target (`bpmn`, `dmn`, ...): the phrase a person reads. */
  targets: Record<string, string>;
  /** Per Pega step type: what it becomes. */
  steps: Record<string, string>;
}

const COMMON_TARGETS = { bpmn: 'a BPMN process', dmn: 'a DMN decision table', 'bpmn-timer': 'a BPMN timer or due date', review: 'nothing automatic: a person decides what replaces it', 'react-ui': 'a React screen', db: 'a database table' };
const COMMON_STEPS = {
  start: 'a start event', end: 'an end event', decision: 'an exclusive gateway, one outgoing line per condition', subprocess: 'a call activity that starts the sub-process',
  wait: 'an intermediate catch event that waits for a message or a timer', timer: 'a timer event',
};
const VOCAB: Record<'minor' | 'full', TargetVocab> = {
  minor: {
    expression: 'FEEL expression', worker: 'job worker', form: 'Camunda form',
    targets: { ...COMMON_TARGETS, feel: 'a FEEL expression', worker: 'job-worker code', form: 'a Camunda form' },
    steps: { ...COMMON_STEPS, assignment: 'a user task, with a form for the screen the person fills in', activity: 'a service task, run by a job worker', utility: 'a service task, run by a job worker', connector: 'a service task that calls the other system through a connector', screenflow: 'a user task' },
  },
  full: {
    expression: 'JUEL expression', worker: 'JavaDelegate or external-task worker', form: 'Camunda form',
    targets: { ...COMMON_TARGETS, feel: 'a JUEL expression', worker: 'a JavaDelegate or an external-task worker', form: 'a Camunda form' },
    steps: { ...COMMON_STEPS, assignment: 'a user task, with a form for the screen the person fills in', activity: 'a service task, run by a JavaDelegate or an external-task worker', utility: 'a service task, run by a JavaDelegate or an external-task worker', connector: 'a service task that calls the other system through a JavaDelegate or an external-task worker', screenflow: 'a user task' },
  },
};

export const vocabOf = (t: PegaTarget): TargetVocab => VOCAB[t.shape];

/** The wording the Pega service wrote for the other family, in the words of this target (the service's reasons name FEEL and job workers). */
export function adaptText(text: string, t: PegaTarget): string {
  if (t.shape === 'minor') return text;
  return text.replace(/\bFEEL\b/g, 'JUEL').replace(/\bjob[- ]workers?\b/gi, (m) => (/s$/i.test(m) ? 'external-task workers' : 'external-task worker'));
}

/**
 * Resolves the target. Refuses (409) when no engine was selected, when the selected engine has no versions registered for it, or when the recorded version is one
 * the engine does not offer: a report is never made for a version nobody selected.
 */
export function resolvePegaTarget(projectDir: string, record: PegaTargetRecord = {}): PegaTarget {
  const state = readGenerationState(projectDir);
  const engine = state?.engine ?? record.engine ?? null;
  if (engine === null || !isEngine(engine)) throw new HttpError('No target was selected for this Pega project, so its report cannot name what the rules become. Choose the target the project is built for first.', 409);
  const shape = versionShapeOf(engine);
  if (shape === null) throw new HttpError(`${engineLabel(engine)} has no registered versions; the report needs the version the project is built for.`, 409);
  const recorded = state?.engineVersion ?? record.engineVersion ?? null;
  const offered = versionsFor(engine);
  if (recorded !== null && !offered.includes(recorded)) throw new HttpError(`${engineLabel(engine)} ${recorded} is not a version this project can be built for (${offered.join(', ')}). The report is made only for the selected version.`, 409);
  const version = recorded ?? defaultVersionFor(engine);
  if (version === null) throw new HttpError(`No ${engineLabel(engine)} version is selected for this project.`, 409);
  return { engine, engineName: engineLabel(engine), version, versionSelected: recorded !== null, shape, label: `${engineLabel(engine).split(' ')[0]} ${version}` };
}
