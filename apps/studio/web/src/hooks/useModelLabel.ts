import { useCallback } from 'react';
import type { AgentModelList } from '../../../shared/types';
import { api } from '../api/client';
import { useCachedQuery } from '../state/query';

/** Turns a model id (or alias) into the coding agent's own display name, from the catalog Settings uses. Falls back to the id itself. */
export function modelLabelFrom(catalog: AgentModelList | undefined, id: string): string {
  const models = catalog?.models ?? [];
  const byId = models.find((m) => m.id === id);
  if (byId) return byId.label;
  const byResolved = models.filter((m) => m.resolved === id).at(-1);
  return byResolved ? byResolved.label : id;
}

/** `agentId` null or undefined means the catalog is unknown: ids are then shown as they are. One request per agent, then cached. */
export function useModelLabel(agentId: string | null | undefined): (id: string) => string {
  const { data } = useCachedQuery<AgentModelList>(agentId ? `agent-models:${agentId}` : null, async () => api.agentModels(agentId as string));
  return useCallback((id: string) => modelLabelFrom(data, id), [data]);
}
