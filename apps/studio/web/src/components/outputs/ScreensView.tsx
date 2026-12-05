import type { AppSummary } from '../../../../shared/types';
import { LiveScreens } from './LiveScreens';

/**
 * The running screens first, each with its address and the real page shown in place; then, quieter, the screens and
 * interface parts the build says it made, by readable name. Only mounted while the Screens tab is selected, so the
 * previews stop loading the moment another tab is opened.
 */
export function ScreensView({ slug, app }: { slug: string; app: AppSummary | null }) {
  const screens = app?.screens ?? [];
  return (
    <div className="py-2 text-plate-ink">
      <LiveScreens slug={slug} />
      {screens.length > 0 && (
        <section aria-labelledby="built-screens" className="mt-10">
          <h3 id="built-screens" className="m-0 text-label font-semibold text-plate-haze">{screens.length === 1 ? '1 screen or part built' : `${screens.length} screens and parts built`}</h3>
          <ul aria-label="Built screens and parts" className="m-0 mt-2 grid list-none grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-6 gap-y-1 p-0 text-label text-plate-haze">
            {screens.map((name) => (
              <li key={name} className="border-b border-plate-rule py-1.5">{name}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
