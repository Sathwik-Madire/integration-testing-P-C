import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  afterDerivedFor, buildEngineIds, buildStageId, commandFor, defaultVersionFor, documentStageIds, engineIds, engineLabel, engineOptions, graphViewFor, isEngine, isEngineChoice,
  LEGACY_ENGINE, ownsPipeline, pipelineSkillFor, runtimeFamilyOf, stageDocumentTitle, stageLabel, stagesFor, versionsFor,
} from '../src/engines.js';
import { buildApproval, buildStages, UNKNOWN_ENGINE_STAGE, type GenerationState } from '../src/stages.js';
import { stage } from './helpers.js';

const generation = createRequire(import.meta.url)('../../../../.claude/skills/orkest-core/scripts/generation-state/engine.js') as {
  ENGINES: Record<string, { stages: { id: string; kind: string }[]; afterDerived?: Record<string, string> }>;
  LEGACY_ENGINE: string;
};
const inputs = { validation: undefined, lastRunSucceeded: false } as const;
const DERIVED = ['validation', 'tests', 'live-check'];

describe('engine registry', () => {
  it('lists exactly the engines the state engine defines', () => {
    expect(engineIds).toEqual(Object.keys(generation.ENGINES));
    expect(engineIds).toEqual(['camunda', 'migration', 'temporal', 'kogito', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
    expect(LEGACY_ENGINE).toBe(generation.LEGACY_ENGINE);
  });

  it('shows the same stage ids as engine.js for every engine (one source, not two copies)', () => {
    for (const id of engineIds) {
      const shown = buildStages({ state: null, engine: id, ...inputs }).map((s) => s.id);
      // An engine with its own pipeline is checked by its own gates, so Studio adds no code, test or live-run rows to it.
      // A stage the engine declares as shown after a derived row (`afterDerived`) moves right behind that row.
      const own = generation.ENGINES[id].stages.map((s) => s.id);
      const after: Record<string, string> = generation.ENGINES[id].afterDerived ?? {};
      const expected = ownsPipeline(id) ? own : [
        ...own.filter((stage) => after[stage] === undefined),
        ...DERIVED.flatMap((row) => [row, ...own.filter((stage) => after[stage] === row)]),
      ];
      expect(shown, id).toEqual(expected);
    }
  });

  it('labels an engine by its title-cased id, so a new engine needs no entry', () => {
    expect(engineLabel('camunda')).toBe('Camunda 8');
    expect(engineLabel('newengine')).toBe('Newengine');
    expect(engineLabel('camunda7')).toBe('Camunda 7');
    // With every engine shown the list is every engine that builds from a document (and the migration); by default Camunda 8, its migration and Camunda 7 are.
    expect(engineOptions(null, { ORKEST_ENGINES: 'all' }).map((e) => e.label)).toEqual(['Camunda 8', 'Migration', 'Temporal', 'Kogito', 'Camunda 8', 'Camunda 7', 'Camunda 7']);
    expect(engineOptions(null, {}).map((e) => e.label)).toEqual(['Camunda 8', 'Migration', 'Camunda 8', 'Camunda 7', 'Camunda 7']);
  });

  it('derives the command from the engine id', () => {
    expect(commandFor('camunda')).toBe('build-camunda-e2e');
    expect(commandFor('auto')).toBe('build-e2e');
    expect(commandFor('camunda7')).toBe('build-camunda7-e2e');
    expect(pipelineSkillFor('camunda7')).toBe('camunda7-e2e-pipeline');
  });

  it('knows engines and choices, and nothing else', () => {
    expect(isEngine('camunda')).toBe(true);
    expect(isEngine('auto')).toBe(false);
    expect(isEngine('toString')).toBe(false);
    expect(isEngine(7)).toBe(false);
    expect(isEngineChoice('auto')).toBe(true);
    expect(isEngineChoice('nope')).toBe(false);
  });

  it('derives stage labels from the stage id, whichever engine owns it', () => {
    expect(stageLabel('bpmn')).toBe('Process design');
    expect(stageLabel('security')).toBe('Security');
    expect(stagesFor('camunda')!.at(-1)).toMatchObject({ id: 'security', kind: 'code', label: 'Security' });
    expect(afterDerivedFor('camunda')).toEqual({ security: 'validation' });
    expect(afterDerivedFor('migration')).toEqual({});
    expect(afterDerivedFor('not-an-engine')).toEqual({});
    expect(stagesFor('migration')!.some((s) => s.id === 'security')).toBe(false);
    expect(stageLabel('some-new-stage')).toBe('Some new stage');
    expect(stageDocumentTitle('bpmn')).toBe('Process diagram');
    expect(stageDocumentTitle('backend-plan')).toBe('Build plan document');
    expect(documentStageIds).toEqual(expect.arrayContaining(['bpmn', 'backend-plan']));
  });

  it('finds each engine\'s build stage, and has no viewer for an engine without one', () => {
    expect(buildStageId('camunda')).toBe('backend-implementation');
    expect(buildStageId('unregistered')).toBeNull();
    expect(graphViewFor('camunda')?.html('x')).toBe('x-requirements-graph.html');
    expect(graphViewFor('camunda')?.script).toEqual(['.claude', 'skills', 'view-process', 'scripts', 'viewer', 'serve.js']);
    expect(graphViewFor('camunda7')?.html('x')).toBe('x-requirements-graph.html');
    expect(graphViewFor('migration')).toBeNull();
  });

  it('reports an unregistered engine explicitly instead of falling back to another', () => {
    expect(stagesFor('ghost')).toBeNull();
    const rows = buildStages({ state: null, engine: 'ghost', ...inputs });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: UNKNOWN_ENGINE_STAGE, status: 'failed' });
    expect(rows[0].note).toContain('ghost');
    const fromState = { engine: 'ghost', projectName: 'X', stages: { bpmn: stage('pending_approval', 1) } } as unknown as GenerationState;
    expect(buildStages({ state: fromState, engine: null, ...inputs })[0].id).toBe(UNKNOWN_ENGINE_STAGE);
    expect(buildApproval(fromState, 'ghost')).toBeNull();
  });
});

describe('camunda7 engine', () => {
  it('is a requirements-based build with the camunda stage ids, one version and no agentic option', () => {
    expect(isEngine('camunda7')).toBe(true);
    expect(stagesFor('camunda7')!.map((s) => s.id)).toEqual(stagesFor('camunda')!.map((s) => s.id));
    expect(versionsFor('camunda7')).toEqual(['7.24.0']);
    expect(defaultVersionFor('camunda7')).toBe('7.24.0');
    expect(buildStageId('camunda7')).toBe('backend-implementation');
    expect(afterDerivedFor('camunda7')).toEqual({ security: 'validation' });
    expect(ownsPipeline('camunda7')).toBe(false);
    expect(engineOptions(null, { ORKEST_ENGINES: 'camunda7' })[0].agentic).toBeNull();
  });
});

describe('migration engine', () => {
  it('is registered from the state engine with its own stage sequence and the table versions that have a migration stack', () => {
    expect(engineIds).toContain('migration');
    expect(stagesFor('migration')!.map((s) => s.id)).toEqual(
      ['inventory-graph', 'assessment', 'models', 'forms', 'code-plan', 'code-migration', 'test-migration', 'readiness']);
    expect(versionsFor('migration')).toEqual(['8.8', '8.9', '8.10']);
    expect(defaultVersionFor('migration')).toBe('8.9');
    expect(engineLabel('migration')).toBe('Migration');
  });

  it('runs through /migrate-c7-to-c8 and the migrate-pipeline skill, never through the router', () => {
    expect(commandFor('migration')).toBe('migrate-c7-to-c8');
    expect(pipelineSkillFor('migration')).toBe('migrate-pipeline');
    expect(pipelineSkillFor('camunda')).toBe('camunda-e2e-pipeline');
    expect(pipelineSkillFor('auto')).toBe('build-e2e');
    expect(buildEngineIds).not.toContain('migration');
    expect(buildEngineIds).toEqual(['camunda', 'temporal', 'kogito', 'camunda7']);
    // The Pega engines start from the Pega tab (`startsFrom` in the state engine): they are never offered a requirements document.
    expect(buildEngineIds).not.toContain('pega-camunda7');
    expect(buildEngineIds).not.toContain('pega-camunda8');
  });

  it('reads the state of a migration project like any other, and has no backend build stage', () => {
    const state = { engine: 'migration', projectName: 'Loan', stages: { assessment: stage('pending_approval', 1) } } as unknown as GenerationState;
    const rows = buildStages({ state, engine: null, ...inputs });
    expect(rows[0]).toMatchObject({ id: 'inventory-graph', label: 'Graph' });
    expect(rows.find((r) => r.id === 'assessment')).toMatchObject({ label: 'Assessment', status: 'waiting', version: 1 });
    expect(buildApproval(state, null)).toMatchObject({ stageId: 'assessment', documentTitle: 'Assessment document' });
    expect(buildStageId('migration')).toBeNull();
  });
});

describe('runtimeFamilyOf: the local runtime an engine runs against comes from its requirements', () => {
  it('is Camunda 8 Run for the Camunda 8 engines and the migration, Camunda 7 Run for the Camunda 7 engines, none for the others', () => {
    expect(['camunda', 'pega-camunda8', 'migration'].map(runtimeFamilyOf)).toEqual(['c8', 'c8', 'c8']);
    expect(['camunda7', 'pega-camunda7'].map(runtimeFamilyOf)).toEqual(['c7', 'c7']);
    expect(['temporal', 'kogito', 'nope', null, undefined].map((id) => runtimeFamilyOf(id))).toEqual([null, null, null, null, null]);
  });
});

