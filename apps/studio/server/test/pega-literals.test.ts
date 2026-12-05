import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PEGA_ROWS } from '../../shared/pega-rows.js';
import { engineIds, stagesFor } from '../src/engines.js';

/**
 * The Pega code paths hold no engine id and no stage id as a literal: engines, their stages, labels, versions, commands and skills come from the registry
 * (.claude/skills/orkest-core/scripts/generation-state/engine.js through server/src/engines.ts and GET /api/config), and the rows Studio itself shows come from shared/pega-rows.ts.
 * This test reads the source of those paths and fails on a quoted literal equal to an engine id, a registry stage id or one of Studio's Pega row ids.
 */
const STUDIO = path.resolve(__dirname, '..', '..');
const PATHS = [
  'server/src/pega-stages.ts', 'server/src/pega-build.ts', 'server/src/pega-plan-import.ts', 'server/src/pega-migrate.ts', 'server/src/routes-pega.ts', 'server/src/pega-interview.ts',
  'server/src/pega-chat.ts', 'server/src/pega-edge.ts', 'server/src/snapshot.ts',
  'web/src/components/PegaPage.tsx', 'web/src/components/PegaWorkspace.tsx', 'web/src/components/PegaBuildPanel.tsx', 'web/src/components/PegaNextStep.tsx',
  'web/src/components/PegaHistory.tsx', 'web/src/components/PegaEdgePanel.tsx', 'web/src/components/BuildOptionsDialog.tsx', 'web/src/components/ProjectsPage.tsx',
  'web/src/hooks/usePegaProject.ts', 'web/src/lib/phase.ts', 'web/src/lib/pegaCoverage.ts',
];
/**
 * The allow-list, explicit and small. Not scanned: server/src/engines.ts (its label and BUILT_ON tables are the one place Studio names engines), shared/pega-rows.ts
 * (the one table of Pega row ids) and every test. Per line: a few words equal an id without being one (`graph` is the folder the Pega service writes its graph to,
 * and an output tab of the plate); they are not a stage or an engine.
 */
const LINE_ALLOW = [/path\.join\(/, /graph_results/, /kind === 'graph'/, /kind: 'graph' \| 'plan'/, /tabs\.push\(/, /o\.kind === /, /TabId =/, /summary\.engine === 'migration'/, /relay\(/, /call\(known\(/];

/** Files that also hold stage ids that are not Pega's (Studio's derived rows and the tab each registry stage opens) are checked for the engine ids and Pega row ids only. */
const PEGA_IDS_ONLY = new Set(['web/src/lib/phase.ts']);

const ids = (pegaOnly = false): string[] => {
  const all = new Set<string>([...engineIds, PEGA_ROWS.graph.id, PEGA_ROWS.plan.id, PEGA_ROWS.build.id, PEGA_ROWS.historyGraph.id, PEGA_ROWS.historyPlan.id]);
  if (!pegaOnly) for (const e of engineIds) for (const s of stagesFor(e) ?? []) all.add(s.id);
  return [...all];
};

describe('Pega code paths hold no engine or stage id literal', () => {
  const everything = ids();
  it('knows what to look for', () => {
    expect(everything).toEqual(expect.arrayContaining(['pega-camunda8', 'pega-camunda7', 'implementation-plan', 'mapping', 'bpmn', 'camunda-build', 'pega-graph']));
  });

  for (const rel of PATHS) {
    it(rel, () => {
      const lines = fs.readFileSync(path.join(STUDIO, rel), 'utf-8').split(/\r?\n/);
      const found: string[] = [];
      const known = PEGA_IDS_ONLY.has(rel) ? ids(true) : everything;
      lines.forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line) || LINE_ALLOW.some((re) => re.test(line))) return;
        for (const m of line.matchAll(/(['"`])([A-Za-z0-9-]+)\1/g)) if (known.includes(m[2])) found.push(`${rel}:${i + 1}: ${m[0]}`);
      });
      expect(found).toEqual([]);
    });
  }

  it('the files it scans exist (a rename must not silently turn the guard off)', () => {
    for (const rel of PATHS) expect(fs.existsSync(path.join(STUDIO, rel)), rel).toBe(true);
  });
});
