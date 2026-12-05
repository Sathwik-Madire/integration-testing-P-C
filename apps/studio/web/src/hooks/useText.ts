import { useEffect, useState } from 'react';
import { api } from '../api/client';

export type Loaded = { state: 'loading' } | { state: 'ready'; text: string } | { state: 'error'; message: string };

/** Loads one document from a project. Re-runs when the path changes and ignores answers that arrive late. */
export function useText(slug: string, path: string): Loaded {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  useEffect(() => {
    let current = true;
    setLoaded({ state: 'loading' });
    api.text(slug, path).then(
      (text) => current && setLoaded({ state: 'ready', text }),
      (e: unknown) => current && setLoaded({ state: 'error', message: e instanceof Error ? e.message : 'That document is not available yet.' }),
    );
    return () => {
      current = false;
    };
  }, [slug, path]);
  return loaded;
}
