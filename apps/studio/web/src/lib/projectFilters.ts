import type { EngineOption, ProjectSummary } from '../../../shared/types';

/** One filter pill's id: everything, a build engine's own id, Pega projects, or the migration from Camunda 7 to 8. */
export type ProjectFilter = string;
export const ALL = 'all';
export const FROM_PEGA = 'from-pega';
export const MIGRATION = 'migration';

/**
 * Which pill a project belongs to. A project that started from Pega stays a Pega project after its plan is handed over to Camunda 7 or 8, so
 * the Pega pill always lists it; the migration is the engine with its own page; every other project belongs to the engine that builds it.
 */
export function kindOf(p: ProjectSummary, ownPage: string[]): ProjectFilter {
  if (p.pega === true || p.pegaOrigin === true) return FROM_PEGA;
  if (p.engine !== null && ownPage.includes(p.engine)) return MIGRATION;
  return p.engine ?? 'none';
}

export const matches = (p: ProjectSummary, filter: ProjectFilter, ownPage: string[]): boolean => filter === ALL || kindOf(p, ownPage) === filter;

/**
 * The pills, each named for what its projects are: one per engine that builds from a document ("Camunda 8 End to End", "Camunda 7 End to End"),
 * "Pega to Camunda" (shown when a Pega target is offered or a Pega project exists), and the migration, shown only while it is offered.
 */
export function filtersFor(
  buildEngines: Pick<EngineOption, 'id' | 'label'>[],
  hasPegaTargets: boolean,
  hasMigration: boolean,
  projects: ProjectSummary[] = [],
): { id: ProjectFilter; label: string }[] {
  const pega = hasPegaTargets || projects.some((p) => p.pega === true || p.pegaOrigin === true);
  return [
    { id: ALL, label: 'All' },
    ...buildEngines.map((e) => ({ id: e.id, label: `${e.label} End to End` })),
    ...(pega ? [{ id: FROM_PEGA, label: 'Pega to Camunda' }] : []),
    ...(hasMigration ? [{ id: MIGRATION, label: 'Camunda 7 to 8 migration' }] : []),
  ];
}
