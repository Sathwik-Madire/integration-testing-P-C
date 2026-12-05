import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  activeEngineIds, baseEngineOf, buildEngineIds, commandFor, engineOptions, firstStageOf, graphViewFor, importsPegaPlan, isEngine, isOnEngine, modelFolderFor, pegaTargetIds, PEGA_START,
  pipelineSkillFor, startElsewhereBases, startsFromOf, versionsFor,
} from '../src/engines.js';

const versionTable = createRequire(import.meta.url)('../../../../.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json') as { pegaTargetVersions: string[] };
const generation = createRequire(import.meta.url)('../../../../.claude/skills/orkest-core/scripts/generation-state/engine.js') as { ENGINES: Record<string, { startsFrom?: string }> };

describe('the engines that start from the Pega tab', () => {
  it('each one is built on a registered engine that builds from documents (a new Pega engine fails here until Studio maps it)', () => {
    expect(pegaTargetIds).toEqual(Object.keys(generation.ENGINES).filter((id) => generation.ENGINES[id].startsFrom === PEGA_START));
    expect(pegaTargetIds.length).toBeGreaterThan(0);
    for (const id of pegaTargetIds) {
      const base = startElsewhereBases[id];
      expect(base, `${id} has no entry in BUILT_ON`).not.toBe('');
      expect(isEngine(base)).toBe(true);
      expect(startsFromOf(base)).toBeNull();
      expect(buildEngineIds).toContain(base);
      expect(baseEngineOf(id)).toBe(base);
    }
  });

  it('are served by the config data, labelled for a person, with only their own versions and options', () => {
    const options = engineOptions(null, {});
    const targets = options.filter((e) => e.startsFrom === PEGA_START);
    expect(targets.map((e) => e.id)).toEqual(['pega-camunda8', 'pega-camunda7']);
    expect(targets.map((e) => e.label)).toEqual(['Camunda 8', 'Camunda 7']);
    const [first, second] = targets;
    // A Pega migration is validated for the versions of `pegaTargetVersions` only (camunda-versions.json), a subset of the Camunda 8 versions.
    expect(first.versions.map((v) => v.id)).toEqual(versionsFor('pega-camunda8'));
    expect(first.versions.map((v) => v.id)).toEqual(versionTable.pegaTargetVersions);
    expect(first.agentic).not.toBeNull();
    expect(second.versions.map((v) => v.id)).toEqual(versionsFor('camunda7'));
    expect(second.agentic).toBeNull();
    // Every other engine says it does not start elsewhere, so the New project page can tell them apart.
    for (const e of options.filter((o) => o.startsFrom === null)) expect(buildEngineIds.includes(e.id) || e.ownPage).toBe(true);
  });

  it('use their own command and pipeline skill, from the same rule as every engine', () => {
    expect(commandFor('pega-camunda8')).toBe('build-pega-camunda8-e2e');
    expect(commandFor('pega-camunda7')).toBe('build-pega-camunda7-e2e');
    expect(pipelineSkillFor('pega-camunda8')).toBe('pega-camunda8-e2e-pipeline');
    expect(pipelineSkillFor('pega-camunda7')).toBe('pega-camunda7-e2e-pipeline');
  });

  it('follow the engine they are built on for its tools; the migration stays tied to Camunda 8, and a Pega Camunda 8 project is a Camunda 8 project for that purpose', () => {
    expect(graphViewFor('pega-camunda8')).toEqual(graphViewFor('camunda'));
    expect(graphViewFor('pega-camunda7')).toEqual(graphViewFor('camunda7'));
    expect(modelFolderFor('pega-camunda7')).toBe(modelFolderFor('camunda7'));
    expect(modelFolderFor('pega-camunda8')).toBe(modelFolderFor('camunda'));
    expect(isOnEngine('pega-camunda8', 'camunda')).toBe(true);
    expect(isOnEngine('pega-camunda7', 'camunda')).toBe(false);
    expect(baseEngineOf('temporal')).toBe('temporal');
    // The migration is shown with Camunda 8, and so is its Pega engine; with only Camunda 7 neither is, and the Camunda 7 Pega engine is.
    expect(activeEngineIds({ ORKEST_ENGINES: 'camunda' })).toEqual(expect.arrayContaining(['migration', 'pega-camunda8']));
    expect(activeEngineIds({ ORKEST_ENGINES: 'camunda' })).not.toContain('pega-camunda7');
    expect(activeEngineIds({ ORKEST_ENGINES: 'camunda7' })).toEqual(['camunda7', 'pega-camunda7']);
  });

  it('register the approved Pega plan only when their first stage is the plan itself', () => {
    expect(importsPegaPlan('pega-camunda8')).toBe(true);
    expect(importsPegaPlan('pega-camunda7')).toBe(false);
    expect(firstStageOf('pega-camunda7')).toMatchObject({ id: 'mapping', label: 'Mapping' });
  });
});
