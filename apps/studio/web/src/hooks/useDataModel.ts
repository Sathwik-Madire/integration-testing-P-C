import { useEffect, useState } from 'react';
import type { DataModel } from '../../../shared/types';
import { api } from '../api/client';

export type LoadedModel = { state: 'loading' } | { state: 'ready'; model: DataModel } | { state: 'error'; message: string };

/** Loads the data model of a project. `design` asks for the designed tables; the build view takes the migrations when there are any. */
export function useDataModel(slug: string, source?: 'design'): LoadedModel {
  const [loaded, setLoaded] = useState<LoadedModel>({ state: 'loading' });
  useEffect(() => {
    let current = true;
    setLoaded({ state: 'loading' });
    api.dataModel(slug, source).then(
      (model) => current && setLoaded({ state: 'ready', model }),
      (e: unknown) => current && setLoaded({ state: 'error', message: e instanceof Error ? e.message : 'The data model is not available yet.' }),
    );
    return () => {
      current = false;
    };
  }, [slug, source]);
  return loaded;
}
