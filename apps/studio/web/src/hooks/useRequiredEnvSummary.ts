import { useEffect, useState } from 'react';
import { api } from '../api/client';

export interface RequiredEnvSummary {
  /** The project declares at least one setting it needs from the person. */
  has: boolean;
  /** Needed settings (not optional) that are not set yet. */
  waiting: number;
}

/** What the Settings button shows: whether this project needs settings from the person, and how many still need a value. Names and counts only, never a value. */
export function useRequiredEnvSummary(slug: string, refreshKey?: unknown): RequiredEnvSummary {
  const [state, setState] = useState<RequiredEnvSummary>({ has: false, waiting: 0 });
  useEffect(() => {
    let current = true;
    Promise.resolve()
      .then(() => api.requiredEnv(slug))
      .then(
        (v) => current && setState({ has: v.variables.length > 0, waiting: v.variables.filter((x) => !x.present && !x.optional).length }),
        () => current && setState({ has: false, waiting: 0 }),
      );
    return () => { current = false; };
  }, [slug, refreshKey]);
  return state;
}
