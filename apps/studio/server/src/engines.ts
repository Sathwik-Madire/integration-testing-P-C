import { createRequire } from 'node:module';
import { PEGA_ROWS, PEGA_START } from '../../shared/pega-rows.js';
import type { AgenticOptionInfo, ConnectorFamily, Engine, EngineChoice, EngineOption, ProviderOption } from '../../shared/types.js';

interface StateStage { id: string; kind: string }
interface EngineDefinition { connectorProfile?: string; bootstrap?: boolean; builtOn?: string; versionShape?: 'minor' | 'full'; models?: Record<string, { root: string[]; exts?: string[] }>; startsFrom?: string; capabilities?: string[]; requiresEngine?: string; stages: StateStage[]; afterDerived?: Record<string, string>; requirements?: Requirement[]; versions?: string[]; defaultVersion?: string; options?: { agentic?: { minVersion?: string } } }

/** One thing an engine needs on the computer, as the state engine declares it; the doctor reads this and holds no list of its own. */
export type Detection =
  | { kind: 'command'; command: string; args: string[]; minVersion?: string; repoPaths?: string[]; pathVariable?: string }
  /** A local Camunda Run distribution; `family` is `c8` (Camunda 8 Run) or `c7` (Camunda 7 Run). */
  | { kind: 'camunda-run'; family: 'c8' | 'c7' };
export interface Requirement {
  id: string; label: string; why: string; fix: string | null;
  /** required blocks a build, recommended needs a look, optional is information only. */
  level: 'required' | 'recommended' | 'optional';
  detect: Detection;
}

/** One provider of .claude/skills/orkest-core/scripts/llm-providers.json, the single source of the agentic option's providers. */
export interface LlmProvider {
  id: string; label: string; secretName: string; modelsUrl: string; auth: 'bearer' | 'x-goog-api-key' | 'anthropic' | 'none';
  local: boolean; camundaProvider: string; baseUrl: string | null;
}

const require = createRequire(import.meta.url);
// The state engine owns which engines exist and their stage ids; Studio adds only how to show them.
const generation = require('../../../../.claude/skills/orkest-core/scripts/generation-state/engine.js') as {
  ENGINES: Record<string, EngineDefinition>;
  LEGACY_ENGINE: string;
  VERSIONS_DIR: string;
  CURRENT_SCHEMA_VERSION: number;
  LLM_PROVIDERS: LlmProvider[];
  skipTargets: (stageId: string) => string[];
};

const DEFINITIONS = generation.ENGINES;
/** The stages that skipping this stage skips, as the state engine decides (it is the one place that knows). */
export const skipTargetsOf = (stageId: string): string[] => generation.skipTargets(stageId);
/** The folder that holds the saved versions of the model stages, as the state engine names it. */
export const VERSIONS_DIR: string = generation.VERSIONS_DIR;

/**
 * The engine of the first pipeline, the one a project record or a pre-engine preview names when nothing else is chosen. Studio no longer reads a state file
 * with no engine as this engine: that file is legacy and is converted by `engine.js migrate-state` first (state-migrate.ts).
 */
export const LEGACY_ENGINE: Engine = generation.LEGACY_ENGINE;
/** The state file layout version the engine writes and understands (`schemaVersion`). */
export const CURRENT_STATE_SCHEMA_VERSION: number = generation.CURRENT_SCHEMA_VERSION;
export const AUTO: EngineChoice = 'auto';
export const engineIds: Engine[] = Object.keys(DEFINITIONS);

export const isEngine = (value: unknown): value is Engine => typeof value === 'string' && Object.hasOwn(DEFINITIONS, value);
export const isEngineChoice = (value: unknown): value is EngineChoice => value === AUTO || isEngine(value);

/** Raises the first character and leaves the rest alone; the one rule for naming something nobody described. */
export const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Names that title-casing the id would get wrong. */
const ENGINE_LABELS: Record<string, string> = { camunda: 'Camunda 8', camunda7: 'Camunda 7', 'pega-camunda8': 'Camunda 8', 'pega-camunda7': 'Camunda 7' };

/** The name shown to a person. An engine nobody described gets its id, title-cased. */
export const engineLabel = (id: Engine): string => ENGINE_LABELS[id] ?? titleCase(id);

/**
 * Engines that do not build from a requirements document keep their own command and pipeline skill. The router
 * (`auto`) never picks one of them: a person starts a migration on purpose.
 */
const OWN_PIPELINES: Record<string, { command: string; skill: string }> = {
  migration: { command: 'migrate-c7-to-c8', skill: 'migrate-pipeline' },
};
const hasOwnPipeline = (id: string) => Object.hasOwn(OWN_PIPELINES, id);

/** True for an engine that has its own page and command instead of the build chat (the Camunda 7 to 8 migration). */
export const ownsPipeline = hasOwnPipeline;

/** Slash command that runs the pipeline for a choice. `auto` uses the router skill. */
export const commandFor = (choice: EngineChoice): string =>
  choice === AUTO ? 'build-e2e' : hasOwnPipeline(choice) ? OWN_PIPELINES[choice].command : `build-${choice}-e2e`;

/** The pipeline skill an agent without slash commands is pointed at. */
export const pipelineSkillFor = (choice: EngineChoice): string =>
  choice === AUTO ? 'build-e2e' : hasOwnPipeline(choice) ? OWN_PIPELINES[choice].skill : `${choice}-e2e-pipeline`;

/** The engines the state engine says start somewhere other than a requirements document (the Pega engines start from the Pega tab). */
const startsElsewhere = (id: string) => Object.hasOwn(DEFINITIONS, id) && DEFINITIONS[id].startsFrom !== undefined;

/** Where an engine's build starts when it is not a requirements document (`pega`), as the state engine declares it; null for any other engine. */
export const startsFromOf = (id: string): string | null => (Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].startsFrom ?? null : null);

/**
 * The engine whose tools, models and runtime a start-elsewhere engine uses, which is Studio's knowledge and not the state engine's: a Pega project built on
 * Camunda 8 is a Camunda 8 project from the hand-over on. Anything keyed by engine (the graph page, the model folder, the check names, the live run, the version
 * rules, whether the engine is shown) looks the engine up through this. `engines.test.ts` fails when an engine that starts elsewhere has no entry here.
 */
const builtOn = (id: string): string | undefined => (Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].builtOn : undefined);
export const baseEngineOf = (id: string): string => builtOn(id) ?? id;
/** True when the engine (or the engine it is built on) is the given one: `isOnEngine('pega-camunda8', 'camunda')`. */
export const isOnEngine = (id: string | null | undefined, base: string): boolean => id != null && baseEngineOf(id) === base;
/** The engines an engine that starts elsewhere cannot do without; every one of them must be registered and build from documents. */
export const startElsewhereBases: Record<string, string> = Object.fromEntries(engineIds.filter(startsElsewhere).map((id) => [id, builtOn(id) ?? '']));

/** The engines the router can hand a requirements document to, and the New project page lists. */
export const buildEngineIds: Engine[] = engineIds.filter((id) => !hasOwnPipeline(id) && !startsElsewhere(id));

/** How an engine's version is written, as the state engine declares it: `minor` (8.9) or `full` (7.24.0); null for an engine without versions. */
export const versionShapeOf = (id: string | null | undefined): 'minor' | 'full' | null => (id != null && Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].versionShape ?? null : null);

/** True when the engine's own folder-and-record is all `engine.js init` needs, so Studio can make the generation state before the first run; judged on the engine it is built on. */
export const bootstrapsOn = (id: string): boolean => builtOn(id) === undefined ? DEFINITIONS[id]?.bootstrap === true : DEFINITIONS[baseEngineOf(id)]?.bootstrap === true;


/** The versions an engine can be built for, as the state engine lists them (Camunda 8.6 to 8.10). Empty for an engine with one version. */
export const versionsFor = (id: Engine): string[] => (Object.hasOwn(DEFINITIONS, id) ? [...(DEFINITIONS[id].versions ?? [])] : []);

/** The version the state engine records when none is given; null for an engine without versions. */
export const defaultVersionFor = (id: Engine): string | null => (Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].defaultVersion ?? null : null);

/**
 * The engine whose version Settings keeps for each shape: the build engine (not an engine built on another, not one with its own page) that has versions of that shape.
 * `minor` is Camunda 8, `full` is Camunda 7; read from the registry, so no id is written here.
 */
const settingsEngine = (shape: 'minor' | 'full'): Engine => {
  const found = buildEngineIds.find((id) => versionShapeOf(id) === shape && versionsFor(id).length > 0);
  if (found === undefined) throw new Error(`No build engine declares versionShape '${shape}' in .claude/skills/orkest-core/scripts/generation-state/engine.js.`);
  return found;
};
export const SETTINGS_ENGINES = { minor: settingsEngine('minor'), full: settingsEngine('full') } as const;

/** What the engine needs on this computer, in the order it declares it; null when the engine is not registered. */
export const requirementsFor = (id: string): Requirement[] | null =>
  Object.hasOwn(DEFINITIONS, id) ? [...(DEFINITIONS[id].requirements ?? [])] : null;

/**
 * The local Camunda runtime an engine runs against (`c8` Camunda 8 Run, `c7` Camunda 7 Run), as the engine's requirements declare it; null for an engine
 * that needs none (Temporal, Kogito). An engine that starts elsewhere has the one of the engine it is built on, because it declares the same requirement.
 */
export const runtimeFamilyOf = (id: string | null | undefined): 'c8' | 'c7' | null => {
  const need = id == null ? undefined : requirementsFor(id)?.find((r) => r.detect.kind === 'camunda-run');
  return need?.detect.kind === 'camunda-run' ? need.detect.family : null;
};

/** The providers the agentic option offers, as the state engine lists them. */
export const llmProviders: LlmProvider[] = generation.LLM_PROVIDERS;
export const providerById = (id: unknown): LlmProvider | undefined => llmProviders.find((p) => p.id === id);

/** The agentic option of an engine: null when it has none; `minVersion` is null when every version supports it. */
export const agenticFor = (id: Engine): AgenticOptionInfo | null => {
  const option = Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].options?.agentic : undefined;
  if (!option) return null;
  const providers: ProviderOption[] = llmProviders.map((p) => ({ id: p.id, label: p.label, secretName: p.secretName, local: p.local, openaiCompatible: p.camundaProvider === 'openai-compatible', baseUrl: p.baseUrl }));
  return { minVersion: option.minVersion ?? null, providers };
};

/** Where an engine's requirements-graph page comes from. Engines with no entry have no standalone page. */
export interface GraphView { script: string[]; html: (slug: string) => string }
const GRAPH_VIEWS: Record<string, GraphView> = {
  camunda: { script: ['.claude', 'skills', 'view-process', 'scripts', 'viewer', 'serve.js'], html: (slug) => `${slug}-requirements-graph.html` },
  // The same requirements graph and the same viewer (stage 1 of the Camunda 7 pipeline runs it).
  camunda7: { script: ['.claude', 'skills', 'view-process', 'scripts', 'viewer', 'serve.js'], html: (slug) => `${slug}-requirements-graph.html` },
};
export const graphViewFor = (id: Engine): GraphView | null => GRAPH_VIEWS[baseEngineOf(id)] ?? null;

/**
 * Where an engine keeps its deployable models (BPMN, DMN, forms), relative to the project folder. Camunda 8 keeps them in resources/;
 * Camunda 7 deploys from the Spring Boot backend's classpath, so they are under backend/src/main/resources (in processes/, dmn/, forms/).
 */
export const DEFAULT_MODEL_FOLDER = 'resources';
/** The model folders of an engine as the state engine declares them (`models`); an engine built on another (Pega to Camunda 8) uses its base's. */
const modelRootsOf = (id: string): string[] => {
  const own = Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].models : undefined;
  const models = own ?? (baseEngineOf(id) !== id && Object.hasOwn(DEFINITIONS, baseEngineOf(id)) ? DEFINITIONS[baseEngineOf(id)].models : undefined);
  return [...new Set(Object.values(models ?? {}).map((m) => m.root.join('/')))];
};
export const modelFolderFor = (id: Engine | null): string => (id !== null ? modelRootsOf(id)[0] : undefined) ?? DEFAULT_MODEL_FOLDER;
/** Every folder a person may open model files from, whichever engine owns them. */
export const modelFolders: string[] = [...new Set([DEFAULT_MODEL_FOLDER, ...engineIds.flatMap(modelRootsOf)])];

/**
 * The folder (relative to the project) whose model files a stage saves with every version, as the state engine declares it (`models`);
 * null for a stage that saves no models. The saved copies live in versions/<stage>/v<N>/.
 */
export const modelRootFor = (id: Engine, stageId: string): string | null => {
  const own = Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].models : undefined;
  const base = baseEngineOf(id);
  const models = own ?? (base !== id && Object.hasOwn(DEFINITIONS, base) ? DEFINITIONS[base].models : undefined);
  const root = models?.[stageId]?.root;
  return root && root.length > 0 ? root.join('/') : null;
};

/** The stages whose versions save model files, as the state engine declares it (`models`); an engine built on another (Pega to Camunda 8) uses its base's. */
export const modelStagesOf = (id: Engine): string[] => {
  const own = Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id].models : undefined;
  const base = baseEngineOf(id);
  const models = own ?? (base !== id && Object.hasOwn(DEFINITIONS, base) ? DEFINITIONS[base].models : undefined);
  return Object.keys(models ?? {});
};

/** What a person sees for a stage id, whichever engine owns it. Unlisted ids are shown as their own words. */
interface StageDisplay { label: string; documentTitle?: string; build?: true }
const STAGE_DISPLAY: Record<string, StageDisplay> = {
  'implementation-plan': { label: 'Plan' },
  // The Pega to Camunda 7 pipeline's first stage: the matrix that maps every Pega workflow, step and edge.
  mapping: { label: 'Mapping', documentTitle: 'Pega mapping matrix' },
  bpmn: { label: 'Process design', documentTitle: 'Process diagram' },
  'backend-plan': { label: 'Build plan' },
  'backend-implementation': { label: 'Build', build: true },
  'db-design': { label: 'Data design' },
  'db-implementation': { label: 'Data build' },
  'frontend-ui': { label: 'Screens' },
  security: { label: 'Security' },
  // The Camunda 7 to 8 migration's stages.
  'inventory-graph': { label: 'Graph' },
  assessment: { label: 'Assessment' },
  models: { label: 'Process models' },
  forms: { label: 'Forms' },
  'code-plan': { label: 'Code plan' },
  'code-migration': { label: 'Code migration' },
  'test-migration': { label: 'Test migration' },
  readiness: { label: 'Readiness' },
};

export const stageLabel = (id: string): string => STAGE_DISPLAY[id]?.label ?? titleCase(id.replace(/-/g, ' '));
export const stageDocumentTitle = (id: string): string => STAGE_DISPLAY[id]?.documentTitle ?? `${stageLabel(id)} document`;

/**
 * Engine stages that are shown after a row Studio derives (stage id to derived row id), as the state engine declares it: the
 * security review is tracked as the engine's last stage but shown after Code and before Tests. Empty for most engines.
 */
export const afterDerivedFor = (id: Engine): Record<string, string> => (Object.hasOwn(DEFINITIONS, id) ? { ...(DEFINITIONS[id].afterDerived ?? {}) } : {});

export interface StageDefinition { id: string; kind: string; label: string; build: boolean }

/** The engine's pipeline stages in order, or null when the engine is not registered. */
export function stagesFor(id: Engine): StageDefinition[] | null {
  const definition = Object.hasOwn(DEFINITIONS, id) ? DEFINITIONS[id] : undefined;
  return definition ? definition.stages.map((s) => ({ id: s.id, kind: s.kind, label: stageLabel(s.id), build: STAGE_DISPLAY[s.id]?.build === true })) : null;
}

/** Every stage that produces a written document, across all engines (used to recognise `docs/<slug>-<stage>-vN.md`). */
export const documentStageIds: string[] = [...new Set(Object.values(DEFINITIONS).flatMap((d) => d.stages.filter((s) => s.kind === 'document').map((s) => s.id)))];

/** The state-file id of the engine's backend build stage, if it has one. */
export const buildStageId = (id: Engine): string | null => stagesFor(id)?.find((s) => s.build)?.id ?? null;

/** The environment variable (in `.env`) that says which engines Studio shows. */
export const ACTIVE_ENGINES_VARIABLE = 'ORKEST_ENGINES';
/** What Studio shows when the variable is not set: the two Camunda engines (Camunda 8, and Camunda 7 on its embedded engine). */
const DEFAULT_ACTIVE = 'camunda,camunda7';

/**
 * The engines Studio shows, from ORKEST_ENGINES: `camunda`, `camunda7`, `temporal`, `kogito`, a comma-separated mix of them, or `all`.
 * An engine that depends on another (the Camunda 7 to 8 migration needs Camunda) is shown whenever the one it needs is.
 * This only decides what the screens show; the skills, tools and pipelines of every engine stay where they are.
 * Throws a plain sentence for a name that is not an engine, so a typo is found at start-up and not as an empty screen.
 */
export function activeEngineIds(env: NodeJS.ProcessEnv = process.env): Engine[] {
  const raw = (env[ACTIVE_ENGINES_VARIABLE] ?? '').trim().toLowerCase() || DEFAULT_ACTIVE;
  const named = raw === 'all' ? buildEngineIds : [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  const unknown = named.filter((id) => !buildEngineIds.includes(id));
  if (unknown.length > 0 || named.length === 0) {
    throw new Error(`${ACTIVE_ENGINES_VARIABLE} lists '${unknown.join(', ') || raw}', which is not an engine. Use ${buildEngineIds.join(', ')}, a comma-separated mix of them, or all. Fix it in .env or remove it.`);
  }
  const chosen = engineIds.filter((id) => named.includes(id));
  const dependents = engineIds.filter((id) => !chosen.includes(id) && chosen.includes(DEFINITIONS[id].requiresEngine ?? ''));
  const shown = engineIds.filter((id) => chosen.includes(id) || dependents.includes(id));
  // An engine that starts elsewhere (the Pega engines) is shown whenever the engine it is built on is: it is that engine under another door.
  return engineIds.filter((id) => shown.includes(id) || (startsElsewhere(id) && shown.includes(baseEngineOf(id)) && baseEngineOf(id) !== id));
}

/** True when the engine is shown under the current setting; a project made with no engine yet belongs to whichever is shown. */
export const isActiveEngine = (id: Engine | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean => id == null || activeEngineIds(env).includes(id);

/** The Studio features an engine brings (see `capabilities` in the state engine). */
export const capabilitiesFor = (id: Engine): string[] => (Object.hasOwn(DEFINITIONS, id) ? [...(DEFINITIONS[id].capabilities ?? [])] : []);

/** The connector profile of the engine that has Camunda 8 connectors (Orkest templates, Hub, built-in, Marketplace), as the registry declares it. */
export const CAMUNDA8_PROFILE = 'camunda8';
export const isCamunda8Profile = (profile: string): boolean => profile === CAMUNDA8_PROFILE;

/**
 * Which set of connector options an engine's connector choices offer: the `connectorProfile` the registry declares for it. A project with no engine yet (or one
 * the registry does not know) has the legacy engine's.
 */
export function connectorFamilyOf(id: string | null | undefined): ConnectorFamily {
  const own = id != null && Object.hasOwn(DEFINITIONS, id) ? id : LEGACY_ENGINE;
  return DEFINITIONS[own].connectorProfile ?? DEFINITIONS[LEGACY_ENGINE].connectorProfile ?? CAMUNDA8_PROFILE;
}

/** Engines a person may pick between, with their labels (the body of GET /api/config). Only the engines the setting shows. */
/** What Settings chose for new projects: the Camunda 8 version, and the Camunda 7 one when it was chosen. */
export interface PreferredVersions { camundaVersion: string | null; camunda7Version?: string | null }

export const engineOptions = (preferred: string | null | PreferredVersions = null, env: NodeJS.ProcessEnv = process.env): EngineOption[] =>
  activeEngineIds(env).map((id) => {
    const versions = versionsFor(id);
    const preferredVersion = typeof preferred === 'object' && preferred !== null ? (versionShapeOf(id) === 'full' ? preferred.camunda7Version ?? null : preferred.camundaVersion) : preferred;
    return {
      id, label: engineLabel(id), capabilities: capabilitiesFor(id),
      versions: versions.map((version) => ({ id: version, label: version })),
      // Only a version the person chose in Settings is offered up front; no registry default is substituted (the migration, which has its own page and no setting, keeps the registry's).
      defaultVersion: versions.length === 0 ? null : preferredVersion !== null && versions.includes(preferredVersion) ? preferredVersion : hasOwnPipeline(id) ? defaultVersionFor(id) : null,
      ownPage: hasOwnPipeline(id),
      startsFrom: startsFromOf(id),
      agentic: agenticFor(id),
    };
  });

export { PEGA_START };
/** Those engines, in registry order. */
export const pegaTargetIds: Engine[] = engineIds.filter((id) => startsFromOf(id) === PEGA_START);

/** The Pega engine that is built on the engine old state files describe (the one a handed-over Pega project was recorded as before the Pega engines existed); undefined when none is. */
export const pegaEngineOnLegacy: Engine | undefined = pegaTargetIds.find((id) => baseEngineOf(id) === LEGACY_ENGINE);

/**
 * True when the engine's first stage is the Pega plan itself: Studio then registers the approved Pega plan as that stage's approved version 1. An engine whose
 * first stage is something else (the Pega to Camunda 7 mapping matrix) keeps the plan as source data and its first stage is written by the agent.
 */
export const importsPegaPlan = (id: Engine): boolean => stagesFor(id)?.[0]?.id === PEGA_ROWS.plan.id;

/** The id and label of the engine's first stage; what a hand-over from Pega starts with. */
export const firstStageOf = (id: Engine): StageDefinition | null => stagesFor(id)?.[0] ?? null;
