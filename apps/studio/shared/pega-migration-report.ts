/** The Pega migration report as .claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py writes it (schemaVersion 1) and Studio serves it. */
export type MigrationStatus = 'migrated' | 'difference' | 'yet_to_migrate' | 'not_migrated' | 'decision';

export interface MigrationCounts { found: number; migrated: number; difference: number; yet_to_migrate: number; not_migrated: number; decision: number }
export interface CamundaElement { id: string; type: string; name: string; file: string; detail: string; /** The element in plain words, e.g. "A task for the group 'checker'". Absent in older reports. */ plain?: string; /** How the model carries the step out: external-task, delegate, class, connect, mail, job-worker or expression. */ implementation?: string | null }
/** What a Pega item will become in Camunda, in plain words. `source` is the mapping when it names the construct, otherwise what that kind of item generally becomes. */
export interface WillBecome { text: string; source: string; moves: boolean }
export interface MigratedItem {
  willBecome?: WillBecome;
  pegaId: string; name: string; status: MigrationStatus; statusWord: string; reason: string; camunda: CamundaElement | null;
  /** The mapping's own wording when the plain `reason` differs from it (bracket tags, Pega rule names). Shown under Technical details. */
  reasonOriginal?: string;
  /** One plain line when the plan and the process model name different ways of carrying the step out. */
  implementationNote?: string;
  pegaType?: string; how?: string; evidence?: string; scenario?: { id: string; status: string } | null;
}
export interface MigratedConnection { reasonOriginal?: string; pegaId: string; from: string; to: string; /** Each end in words (a step's name, or its plain kind), never its id. Absent in older reports. */ fromLabel?: string; toLabel?: string; when: string; status: MigrationStatus; statusWord: string; reason: string; camunda: CamundaElement | null }
export interface MigratedWorkflow {
  willBecome?: WillBecome;
  reasonOriginal?: string;
  pegaId: string; name: string; isSystemFlow: boolean; status: MigrationStatus; statusWord: string; reason: string; camunda: CamundaElement | null;
  steps: MigratedItem[]; connections: MigratedConnection[];
}
export interface OperationalItem {
  workflow: string; pegaId: string; step: string; statusKey: MigrationStatus; status: string;
  sla: { status: string; text: string; values: Record<string, string> };
  routing: { status: string; text: string }; timer: { status: string; text: string };
  camundaElement: string | null; camundaCarries: string; camundaAssignedTo: string | null;
  supplied: { id: string; kind: string; provenance: string; source: string; quote: string; needsReview: boolean }[];
}
export interface ServiceLevelRule {
  name: string; source: 'export' | 'supplied'; goal: string | null; deadline: string | null; lateAfter: string | null; urgency: string | null;
  plain: string; usedBy: string[]; appliesToCase: boolean; usage: string; needsReview: boolean;
}
/** The deadline that applies to the whole case (operational_facts.case_service_levels), in words. */
export interface CaseLevelDeadline {
  ruleName: string; plain: string; goal: string | null; deadline: string | null; lateAfter: string | null; urgency: string | null; stagesNever: boolean; followText: string;
  camunda: { state: 'built' | 'not_built'; text: string };
  /** Set only when a person supplied the confirmation; `differs` names the values that disagree with the export. */
  confirmed: { by: string; source: string; quote: string; differs: string[] } | null;
  needsReview: boolean;
}
/** One level that carries a service level (operational.serviceLevels.levels). `plain` already names the rule, its times and any unknowns in words. */
export interface ServiceLevelEntry {
  level: 'case' | 'stage' | 'process' | 'assignment'; levelName: string; name: string; plain: string;
  /** 'never', 'ambiguous', 'referenced_not_in_export', 'not_named' or a linked rule's status; null when absent. */
  status?: string | null; camundaPlan: string; needsReview: boolean;
}
/** Every level found in the export; `precedence` is the generator's own wording and is never rewritten. */
export interface ServiceLevels { levels: ServiceLevelEntry[]; levelsFound: string[]; precedence: string }
/** One kind of thing the export holds that is not carried over by itself. */
export interface CatalogueGroup { key: string; title: string; count: number; names: string[]; namesMore: number; status: 'found' | 'none_found' | 'unknown'; becomes: string }
export interface ScenarioItem {
  id: string; description: string; kind: string | null; status: 'passed' | 'failed' | 'not_run'; seconds: number | null;
  expectedCount: number; executedCount: number | null; problems: string[]; incidents: string[]; why: string;
}
export interface PegaMigrationReport {
  schemaVersion: 1; slug: string; state: 'ready' | 'no-graph' | 'no-matrix';
  /** 'preview' while no Camunda model exists; absent in older reports. */
  phase?: 'preview' | 'results'; target: string | null; title: string; camundaVersionSelected: string | null;
  verdict: string;
  summary: { workflows: MigrationCounts; steps: MigrationCounts; decisions: MigrationCounts; connectors: MigrationCounts; conditions: MigrationCounts; dataTables: { found: number; tracked: boolean } };
  workflows: MigratedWorkflow[];
  operational: { caseLevel?: CaseLevelDeadline[]; serviceLevels?: ServiceLevels; statement: string; statementOriginal?: string; counts: Record<string, number>; items: OperationalItem[]; suppliedFacts: number; serviceLevelRules?: ServiceLevelRule[]; serviceLevelRulesStatement?: string };
  performance: {
    runtime: { family: string | null; selectedVersion: string | null; ranOnVersion: string | null };
    scenarios: { state: 'ran' | 'stale' | 'not_run'; reason: string; ranAt: string | null; items: ScenarioItem[]; counts: { passed: number; failed: number; not_run: number; total: number } };
    unitTests: { state: 'ran' | 'stale' | 'not_run'; reason: string; passed: number; failed: number; skipped: number; total: number; source: string };
  };
  exportCatalogue?: { available: boolean; groups: CatalogueGroup[] };
  notMoved?: { text: string }[];
  needs: { kind: string; text: string }[];
  needsTruncated?: number;
  problems?: string[];
  inputs: Record<string, { path: string | null; sha256: string | null }>;
  inputsDigest: string;
  technical: { generator: string; engine: string | null; camundaVersion: string | null; files: Record<string, string>; processes: string[]; modelFiles: string[]; notes: string[] };
}
