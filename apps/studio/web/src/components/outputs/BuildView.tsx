import { useEffect, useState } from 'react';
import type { AppSummary, BuildMap as BuildMapData } from '../../../../shared/types';
import { api } from '../../api/client';
import { BuildMap } from './BuildMap';
import { Empty, Skeleton } from './Empty';

/** The map read from the project, kept while a newer one loads; null until the first answer, and after a failure. */
function useBuildMap(slug: string, app: AppSummary | null): { map: BuildMapData | null; settled: boolean } {
  const [state, setState] = useState<{ slug: string; map: BuildMapData | null } | null>(null);
  useEffect(() => {
    let current = true;
    api.buildMap(slug).then(
      (map) => current && setState({ slug, map }),
      () => current && setState({ slug, map: null }),
    );
    return () => {
      current = false;
    };
  }, [slug, app]);
  return state?.slug === slug ? { map: state.map, settled: true } : { map: null, settled: false };
}

/** What the backend build contains, by kind: its workflows, activities, workers. */
function BuiltByKind({ app, heading }: { app: AppSummary | null; heading?: string }) {
  const groups = app?.build ?? [];
  if (groups.length === 0) return null;
  return (
    <div className="text-plate-ink">
      {heading && <h2 className="m-0 mb-3 text-section font-semibold">{heading}</h2>}
      {groups.map((group, index) => (
        <section key={group.heading} aria-labelledby={`build-${index}`} className={index === 0 ? '' : 'mt-5'}>
          <h3 id={`build-${index}`} className="m-0 text-section font-semibold">{group.heading} <span className="font-normal text-plate-haze">({group.items.length})</span></h3>
          <ul className="m-0 mt-2 grid list-none grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-1 p-0">
            {group.items.map((name) => (
              <li key={name} className="border-b border-plate-rule py-1.5">{name}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/**
 * The build stage: the process diagram with a card for each implemented step when the project has a diagram, and what
 * was built listed by kind otherwise (and, quietly, below the map).
 */
export function BuildView({ slug, app, initialSelectedId, onInitialSelectedHandled }: { slug: string; app: AppSummary | null; initialSelectedId?: string | null; onInitialSelectedHandled?: () => void }) {
  const { map, settled } = useBuildMap(slug, app);
  const hasGroups = (app?.build ?? []).length > 0;
  if (!settled) return <Skeleton />;
  if (map?.diagramPath) {
    return (
      <div className="space-y-8 py-2 text-plate-ink">
        <BuildMap slug={slug} map={map} initialSelectedId={initialSelectedId} onInitialSelectedHandled={onInitialSelectedHandled} />
        {hasGroups && <BuiltByKind app={app} heading="Everything built, by kind" />}
      </div>
    );
  }
  if (!hasGroups) {
    return <Empty title="What was built appears here.">The workflows and the steps behind them are listed once the build is finished.</Empty>;
  }
  return <div className="py-2"><BuiltByKind app={app} /></div>;
}
