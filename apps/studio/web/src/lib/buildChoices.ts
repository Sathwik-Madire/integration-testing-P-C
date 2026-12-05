import type { AgenticChoice, AgenticProvider, EngineOption, ProjectChoices } from '../../../shared/types';
import { blankProvider, MAX_PROVIDERS, problemWith, saveBlocker } from '../components/ModelProviders';

/**
 * What the New project page keeps while it is open. Names and choices only, so it may be mirrored to sessionStorage: a provider
 * row holds the NAME of the environment variable as `envVar` (the store refuses to write anything called a secret) and never a key.
 */
export interface BuildDraft {
  /** The engine chosen when more than one is shown (ORKEST_ENGINES); empty means the first one. */
  engineId?: string;
  version: string;
  agent: boolean;
  rows: DraftRow[];
}
export interface DraftRow {
  provider: string;
  model: string;
  envVar: string;
  baseUrl?: string;
}

export const EMPTY_DRAFT: BuildDraft = { version: '', agent: false, rows: [] };

export const toProvider = (row: DraftRow): AgenticProvider => ({ provider: row.provider, model: row.model, secretName: row.envVar, ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}) });
export const toRow = (p: AgenticProvider): DraftRow => ({ provider: p.provider, model: p.model, envVar: p.secretName, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) });

const versionBefore = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
};

/** The draft read against the registry: only values the build engine really offers survive, so nothing stale is sent. */
export interface BuildView {
  /** Every engine a requirements document can be built with under the current setting; a picker is shown only when there are two or more. */
  engines: EngineOption[];
  engine: EngineOption | null;
  version: string | null;
  /** The engine declares the agentic question. */
  asksAgent: boolean;
  /** Why Yes is not available, in plain words; null when it is. */
  agentBlocked: string | null;
  agent: boolean;
  providers: AgenticProvider[];
  /** What stops Create, in plain words; null when the choices are complete. */
  reason: string | null;
}

export function viewOf(draft: BuildDraft, engines: EngineOption[]): BuildView {
  // The engines a requirements document is built with (the migration has its own page). With one shown there is nothing to choose;
  // with several the person's pick counts, and the first is used until they pick.
  const buildable = engines.filter((e) => !e.ownPage && !e.startsFrom);
  const engine = buildable.find((e) => e.id === draft.engineId) ?? buildable[0] ?? null;
  const version = engine && engine.versions.length > 0 ? (engine.versions.some((v) => v.id === draft.version) ? draft.version : engine.defaultVersion) : null;
  const option = engine?.agentic ?? null;
  const agentBlocked = engine && option?.minVersion && version && versionBefore(version, option.minVersion) ? `The AI agent needs ${engine.label} ${option.minVersion} or newer. Choose a newer ${engine.label} version to turn it on.` : null;
  const agent = option !== null && draft.agent && agentBlocked === null;
  const providers = agent ? draft.rows.slice(0, MAX_PROVIDERS).map(toProvider) : [];
  const problems = providers.map((p) => problemWith(p, providers, []));
  const reason = engine === null ? 'Studio has not loaded its options yet.' : engine.versions.length > 0 && version === null ? `Choose the ${engine.label} version to build for.` : agent ? (providers.length === 0 ? 'Choose a model for the main provider first.' : saveBlocker(providers, problems)) : null;
  return { engines: buildable, engine, version, asksAgent: option !== null, agentBlocked, agent, providers, reason };
}

/** What goes to the server with Create; null while the choices are incomplete. */
export function choicesOf(view: BuildView): ProjectChoices | null {
  if (view.engine === null || view.reason !== null) return null;
  const choices: ProjectChoices = { engine: view.engine.id };
  if (view.version !== null) choices.engineVersion = view.version;
  if (view.asksAgent) {
    if (!view.agent) choices.agentic = { enabled: false };
    else {
      const [main] = view.providers;
      const yes: AgenticChoice = { enabled: true, provider: main.provider, model: main.model, secretName: main.secretName, ...(main.baseUrl ? { baseUrl: main.baseUrl } : {}) };
      // The main provider stays first; its flat fields are the alias of entry 0.
      if (view.providers.length > 1) yes.providers = view.providers;
      choices.agentic = yes;
    }
  }
  return choices;
}

/** A first main provider for a Yes: the first provider that needs a key. */
export function firstRow(engine: EngineOption): DraftRow[] {
  const options = engine.agentic?.providers ?? [];
  const first = options.find((o) => !o.local) ?? options[0];
  return first ? [toRow(blankProvider(first, []))] : [];
}

/** True while the one row is the untouched starting row, so the saved defaults may replace it. */
export const untouched = (rows: DraftRow[], engine: EngineOption): boolean => rows.length === 1 && rows[0].model === '' && JSON.stringify(rows) === JSON.stringify(firstRow(engine));

/** The saved default list as rows, keeping only providers the engine offers. */
export function defaultRows(saved: AgenticProvider[], engine: EngineOption): DraftRow[] {
  const known = new Set((engine.agentic?.providers ?? []).map((o) => o.id));
  return saved.filter((p) => known.has(p.provider)).slice(0, MAX_PROVIDERS).map(toRow);
}
