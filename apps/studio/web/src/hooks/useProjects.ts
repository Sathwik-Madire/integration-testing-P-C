import { api } from '../api/client';
import { useCachedQuery } from '../state/query';

const POLL_MS = 4000;
export const PROJECTS_KEY = 'projects';

/** The projects list: the last one seen is shown at once on every visit and refreshed in the background. */
export function useProjects() {
  const { data, error, refreshing, refresh } = useCachedQuery(PROJECTS_KEY, api.projects, { pollMs: POLL_MS });
  return { projects: data ?? null, error, refreshing, refresh };
}
