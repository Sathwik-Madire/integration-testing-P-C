import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';

export interface ConnectorSummary {
  /** The project has connector steps at all (Camunda 7 and plain builds do not). */
  has: boolean;
  /** Steps still waiting for the person's choice, one that no longer fits included. */
  waiting: number;
  /** What the project's kind calls this screen and one choice in it ("Connectors" / "connector", "Activities" / "activity"). */
  label: string;
  noun: string;
  refresh: () => void;
}

/** How many connector choices wait for the person, asked again when `refreshKey` changes. Failure reads as "no connector steps". */
export function useConnectorSummary(slug: string, refreshKey?: unknown): ConnectorSummary {
  const [state, setState] = useState({ has: false, waiting: 0, label: 'Connectors', noun: 'connector' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    Promise.resolve()
      .then(() => api.connectorChoices(slug))
      .then(
        (v) => current && setState({ has: v.steps.length > 0, waiting: v.steps.filter((s) => !v.choices[s.connectorNodeId] || v.problems?.[s.connectorNodeId]).length, label: v.profile?.label ?? 'Connectors', noun: v.profile?.noun ?? 'connector' }),
        () => current && setState((c) => ({ ...c, has: false, waiting: 0 })),
      );
    return () => { current = false; };
  }, [slug, refreshKey, tick]);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  return { ...state, refresh };
}
