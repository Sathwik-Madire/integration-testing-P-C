import { lazy, Suspense } from 'react';
import { Skeleton } from './Empty';

const DiagramCanvas = lazy(() => import('./DiagramCanvas'));

/** `tall` is for a page of its own, where the diagram takes the window below the buttons. */
export function DiagramView({ slug, path, tall = false }: { slug: string; path: string; tall?: boolean }) {
  return (
    <Suspense fallback={<Skeleton />}>
      <DiagramCanvas slug={slug} path={path} tall={tall} />
    </Suspense>
  );
}
