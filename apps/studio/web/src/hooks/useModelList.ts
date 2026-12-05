import { useEffect, useRef, useState } from 'react';
import type { KeyState, ModelInfo, ModelList } from '../../../shared/types';

/** A typed key is looked up only once it is this long, and a moment after the last keystroke. */
const MIN_KEY = 8;
export const TYPED_KEY_WAIT_MS = 600;

export type FetchModels = (provider: string, apiKey: string, baseUrl?: string, secretName?: string) => Promise<ModelList>;

interface Options {
  provider: string;
  /** A provider on this computer (Ollama) needs no key and is listed as soon as it is shown. */
  local: boolean;
  /** Where the key's name stands in Studio's own environment; a key that is there is read by its name, never typed. */
  state: KeyState | undefined;
  secretName: string;
  /** What the key field holds while no key is set; it is used for the lookup only and kept nowhere else. */
  typedKey: string;
  baseUrl?: string;
  fetchModels: FetchModels;
}

export interface ModelListState {
  models: ModelInfo[];
  loading: boolean;
  error: string | null;
}

/**
 * The models a provider offers, listed on their own, never on a click: a key already set on this computer is read by the server
 * by its name; a typed key is used after a short pause; a provider on this computer is listed at once. A key set but not yet
 * seen by Studio (restart needed) cannot be used, so nothing is listed. Late answers are ignored, and a list of one provider is
 * never shown for another.
 */
export function useModelList({ provider, local, state, secretName, typedKey, baseUrl, fetchModels }: Options): ModelListState {
  const [result, setResult] = useState<{ provider: string; models: ModelInfo[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The lookup is the caller's; asking again only because the caller made a new function would list twice.
  const lookup = useRef(fetchModels);
  lookup.current = fetchModels;

  const key = typedKey.trim();
  const byName = !local && state === 'found';
  const typed = !local && !byName && state !== 'restart' && key.length >= MIN_KEY;
  const wanted = local || byName || typed;
  const apiKey = typed ? key : '';

  useEffect(() => {
    setError(null);
    if (!wanted) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    const timer = setTimeout(() => {
      lookup.current(provider, apiKey, local ? baseUrl : undefined, byName ? secretName : undefined).then(
        (list) => {
          if (!current) return;
          setResult({ provider, models: list.models });
          setLoading(false);
        },
        (e: unknown) => {
          if (!current) return;
          setResult(null);
          setError(e instanceof Error ? e.message : 'Could not list the models.');
          setLoading(false);
        },
      );
    }, typed ? TYPED_KEY_WAIT_MS : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [provider, local, wanted, byName, apiKey, secretName, baseUrl]);

  return { models: result?.provider === provider ? result.models : [], loading, error };
}
