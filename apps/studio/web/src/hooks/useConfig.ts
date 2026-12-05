import { useCallback } from 'react';
import type { AgentOption, EngineOption } from '../../../shared/types';
import { PEGA_START } from '../../../shared/pega-rows';
import { api } from '../api/client';
import { useCachedQuery } from '../state/query';

const NONE_ENGINES: EngineOption[] = [];
const NONE_AGENTS: AgentOption[] = [];
export const CONFIG_KEY = 'config';

/** The engines and coding agents Studio offers, read from the server so the web app holds no list or names of its own. The last answer is kept, so a page opens with it. */
export function useConfig() {
  const { data: config, refreshing, refresh } = useCachedQuery(CONFIG_KEY, api.config);
  const engines = config?.engines ?? NONE_ENGINES;
  const agents = config?.agents ?? NONE_AGENTS;
  // Undefined until the server has answered; null once it says no agent has been chosen.
  const selectedAgent = config ? config.selectedAgent : undefined;

  /** The display name of an engine; its id until the list has loaded. */
  const engineName = useCallback((id: string) => engines.find((e) => e.id === id)?.label ?? id, [engines]);
  /** What to call the chosen coding agent; a generic phrase until one is chosen. */
  const agentName = agents.find((a) => a.id === selectedAgent)?.label ?? 'your coding agent';
  /**
   * True when a shown engine brings this feature (Camunda: hub, connectors, c8run, versions). Until the list has loaded nothing
   * is claimed, so a Camunda-only screen never flashes up under another engine.
   */
  const has = useCallback((capability: string) => engines.some((e) => (e.capabilities ?? []).includes(capability)), [engines]);
  /** True when the engine is shown under the server's setting (ORKEST_ENGINES). */
  const hasEngine = useCallback((id: string) => engines.some((e) => e.id === id), [engines]);
  /** The engines a requirements document is built with (the migration has its own page). */
  const buildEngines = engines.filter((e) => !e.ownPage && !e.startsFrom);
  /** The engines a Pega project can be built on (they start from the Pega tab, not from a document). */
  const pegaTargets = engines.filter((e) => e.startsFrom === PEGA_START);
  return { engines, buildEngines, pegaTargets, agents, selectedAgent, engineName, agentName, has, hasEngine, updating: refreshing, refresh };
}
