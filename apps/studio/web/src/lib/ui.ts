/** Shared control styles, so every button and field looks and behaves the same everywhere. Controls are 44px tall on a phone, 34px from `sm` up. */
export const primary =
  'h-11 sm:h-[34px] rounded-full bg-course shadow-[0_1px_0_rgb(255_255_255/0.2)_inset,0_4px_12px_-4px_rgb(194_101_10/0.5)] px-4 text-label font-semibold text-course-ink transition-colors hover:bg-course-hover active:scale-[0.97] disabled:cursor-not-allowed disabled:bg-raised disabled:text-haze';

export const secondary =
  'h-11 sm:h-[34px] rounded-full border border-control px-4 text-label text-ink transition hover:border-ink hover:bg-surface active:scale-[0.97] disabled:cursor-not-allowed disabled:text-haze';

export const field =
  'block w-full min-h-11 sm:min-h-0 rounded-[10px] border border-control bg-surface px-3 py-2 text-body text-ink transition placeholder:text-haze focus:border-course focus:outline-none focus:ring-[3px] focus:ring-course/20';

/**
 * Every page fills the width it is given: 16px gutters on a phone, widening to 64px on a large screen. Pages never
 * centre or cap themselves; only running text carries a measure (`max-w-prose`).
 */
export const pageShell = 'mx-auto w-full max-w-[1320px] px-4 py-6 sm:px-6 sm:py-8 lg:px-10 2xl:px-16';

/** A form beside its help on wide screens, stacked on narrow ones. The help column is a fixed share, never a fixed width. */
export const formWithHelp = 'grid items-start gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]';
