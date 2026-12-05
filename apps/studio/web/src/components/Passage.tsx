import { memo, useEffect, useRef } from 'react';
import type { StageStatus, StageView } from '../../../shared/types';

const MARKER = 28;
/** The marker is drawn on a 28-unit grid and shown smaller, so the strip stays slim. */
const SHOWN = 20;
const SATISFIED: StageStatus[] = ['done', 'skipped'];

/** One saved version of a stage's document, as the version menu lists it. */
export interface StageVersion {
  version: number;
  path: string;
}

const WORD: Record<StageStatus, string> = {
  done: 'Done',
  skipped: 'Skipped',
  pending: 'Not started',
  active: 'In progress',
  waiting: 'Waiting for you',
  stale: 'Needs redoing',
  failed: 'Needs attention',
};

/** The first stage still needing work: where the project is on its course. */
export function fixIndex(stages: StageView[]): number {
  return stages.findIndex((s) => !SATISFIED.includes(s.status));
}

/** One shape per state, so nothing depends on colour alone. */
function Marker({ status, isFix }: { status: StageStatus; isFix: boolean }) {
  const c = MARKER / 2;
  const common = { fill: 'none', strokeWidth: 2, strokeLinecap: 'round' as const };
  return (
    <svg width={SHOWN} height={SHOWN} viewBox={`0 0 ${MARKER} ${MARKER}`} aria-hidden="true" className="block">
      <circle cx={c} cy={c} r="11" fill="var(--ground)" stroke="none" />
      {status === 'done' && (
        <>
          <circle cx={c} cy={c} r="8" fill="var(--course)" />
          <path d="M10.5 14.5l2.6 2.6 5-5.4" {...common} stroke="var(--course-ink)" />
        </>
      )}
      {status === 'skipped' && (
        <>
          <circle cx={c} cy={c} r="7" {...common} stroke="var(--haze)" />
          <path d="M11 14h6" {...common} stroke="var(--haze)" />
        </>
      )}
      {status === 'waiting' && (
        <>
          <circle cx={c} cy={c} r="11" {...common} stroke="var(--lantern)" />
          <circle cx={c} cy={c} r="6" {...common} stroke="var(--lantern)" />
        </>
      )}
      {status === 'stale' && <circle cx={c} cy={c} r="8" {...common} stroke="var(--lantern)" strokeDasharray="2.5 3" />}
      {status === 'failed' && (
        <>
          <circle cx={c} cy={c} r="9" {...common} stroke="var(--reef)" />
          <path d="M11 11l6 6M17 11l-6 6" {...common} stroke="var(--reef)" />
        </>
      )}
      {(status === 'pending' || status === 'active') && isFix && (
        <>
          <circle cx={c} cy={c} r="10" {...common} stroke="var(--course)" />
          <circle cx={c} cy={c} r="4" fill="var(--course)" />
        </>
      )}
      {status === 'pending' && !isFix && <circle cx={c} cy={c} r="6" {...common} stroke="var(--haze)" />}
      {status === 'active' && !isFix && <circle cx={c} cy={c} r="8" {...common} stroke="var(--course)" />}
    </svg>
  );
}

/**
 * The build as a passage plotted on a chart: one waypoint per stage, the course travelled drawn solid in black, the
 * leg ahead dashed, and the current waypoint ringed as the fix. It is an ordered list underneath, so it reads
 * the same without the drawing.
 */
function PassageView({ stages, onOpen, versionsFor, selectedPath, onPickVersion, openId, vertical = false }: {
  stages: StageView[];
  /** The stage whose outputs are on screen: it is drawn darker, so a reader sees where they are. */
  openId?: string | null;
  onOpen?: (stage: StageView) => void;
  /** Every saved version of a stage, newest first. A stage with two or more gets a menu; with one it shows the number only. */
  versionsFor?: (stage: StageView) => StageVersion[];
  /** The document open on screen, so the menu shows the version being read. */
  selectedPath?: string | null;
  onPickVersion?: (stage: StageView, path: string) => void;
  /** A column down the side of a wide screen instead of a strip across the top. The same buttons, words and version menus. */
  vertical?: boolean;
}) {
  const fix = fixIndex(stages);
  const count = stages.length;
  const x = (i: number) => `${((i + 0.5) / count) * 100}%`;
  const nav = useRef<HTMLElement>(null);

  // On a narrow screen the course scrolls sideways; keep the current waypoint in view.
  useEffect(() => {
    const el = nav.current;
    const here = el?.querySelector<HTMLElement>('[aria-current="step"]');
    if (el && here) el.scrollLeft = here.offsetLeft + here.offsetWidth / 2 - el.clientWidth / 2;
  }, [fix]);


  if (vertical) {
    return (
      <nav aria-label="Build progress" tabIndex={0} className="min-h-0 overflow-y-auto border-r border-rule bg-surface px-3 py-4">
        <p className="m-0 mb-3 px-2 text-small font-medium text-haze">{stages.filter((s) => SATISFIED.includes(s.status)).length} of {count} stages finished</p>
        <ol className="relative m-0 list-none p-0">
          {stages.map((stage, i) => {
            const isFix = i === fix;
            const open = stage.id === openId;
            const versions = versionsFor?.(stage) ?? [];
            const menu = versions.length >= 2 && onPickVersion !== undefined;
            const shownPath = versions.find((v) => v.path === selectedPath)?.path ?? versions.find((v) => v.version === stage.version)?.path ?? versions[0]?.path;
            return (
              <li key={stage.id} aria-current={isFix ? 'step' : undefined} className="relative">
                {i < count - 1 && (
                  <span aria-hidden="true" className={`absolute left-[19px] top-9 h-[calc(100%-1.25rem)] w-0.5 rounded-full ${SATISFIED.includes(stage.status) ? 'bg-course' : 'bg-rule'}`} />
                )}
                <button
                  type="button" onClick={() => onOpen?.(stage)} aria-pressed={open}
                  aria-label={`${stage.label}: ${stage.status === 'pending' ? WORD.pending : WORD[stage.status]}. Open what it produced.`}
                  className={`relative flex w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition-colors ${open ? 'bg-[color-mix(in_srgb,var(--course)_10%,var(--surface))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--course)_30%,var(--surface))]' : 'hover:bg-raised'}`}
                >
                  <span className="shrink-0"><Marker status={stage.status} isFix={isFix} /></span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-label ${isFix || open ? 'font-semibold' : 'font-medium'} text-ink`}>{stage.label}</span>
                    <span className={`block text-[0.7rem] leading-4 ${stage.status === 'waiting' ? 'text-lantern' : stage.status === 'failed' ? 'text-reef' : 'text-haze'}`}>
                      {stage.status === 'pending' ? (isFix ? 'Now' : <span className="sr-only">{WORD.pending}</span>) : WORD[stage.status]}
                      {stage.version !== null && !menu && <span className="ml-1 font-mono text-[0.7rem]">v{stage.version}</span>}
                    </span>
                  </span>
                </button>
                {menu && (
                  <select
                    aria-label={`Version of ${stage.label}`} value={shownPath} onChange={(e) => onPickVersion?.(stage, e.target.value)}
                    className="mb-1 ml-9 h-6 max-w-[calc(100%-2.25rem)] rounded-[6px] border border-control bg-surface px-1 font-mono text-[0.7rem] text-ink"
                  >
                    {versions.map((v) => (
                      <option key={v.path} value={v.path}>{`Version ${v.version}${v.version === stage.version ? ' (current)' : ''}`}</option>
                    ))}
                  </select>
                )}
                {stage.note && <span className="sr-only">{stage.note}</span>}
              </li>
            );
          })}
        </ol>
      </nav>
    );
  }

  return (
    <nav ref={nav} aria-label="Build progress" tabIndex={0} className="relative overflow-x-auto border-b border-rule bg-surface">
      <div className="relative mx-4 min-w-[640px]">
        <svg className="absolute inset-x-0 top-[6px] h-[20px] w-full" aria-hidden="true">
          {stages.slice(0, -1).map((stage, i) => (
            <g key={stage.id}>
              <line x1={x(i)} x2={x(i + 1)} y1="10" y2="10" stroke="var(--control)" strokeWidth="2" strokeDasharray="3 5" />
              <line
                x1={x(i)} x2={x(i + 1)} y1="10" y2="10" pathLength="1" className="course-leg"
                stroke="var(--course)" strokeWidth="2" strokeLinecap="round"
                style={{ strokeDashoffset: SATISFIED.includes(stage.status) ? 0 : 1 }}
              />
            </g>
          ))}
        </svg>
        <ol className="relative grid pb-1.5 pt-1" style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
          {stages.map((stage, i) => {
            const isFix = i === fix;
            const versions = versionsFor?.(stage) ?? [];
            const menu = versions.length >= 2 && onPickVersion !== undefined;
            const shownPath = versions.find((v) => v.path === selectedPath)?.path ?? versions.find((v) => v.version === stage.version)?.path ?? versions[0]?.path;
            return (
              <li key={stage.id} aria-current={isFix ? 'step' : undefined} className="flex flex-col items-center px-1 text-center">
                <button
                  type="button" onClick={() => onOpen?.(stage)} aria-pressed={stage.id === openId}
                  aria-label={`${stage.label}: ${stage.status === 'pending' ? WORD.pending : WORD[stage.status]}. Open what it produced.`}
                  className={`flex w-full flex-col items-center rounded-[10px] border-b-[3px] px-1 py-0.5 transition-colors ${stage.id === openId ? 'border-ink bg-[color-mix(in_srgb,var(--course)_12%,var(--surface))]' : 'border-transparent hover:bg-raised'}`}
                >
                  <Marker status={stage.status} isFix={isFix} />
                  <span className={`mt-0.5 text-small ${isFix || stage.id === openId ? 'font-semibold text-ink' : 'text-ink'}`}>{stage.label}</span>
                  <span className={`min-h-4 text-[0.7rem] leading-4 ${stage.status === 'waiting' ? 'text-lantern' : stage.status === 'failed' ? 'text-reef' : 'text-haze'}`}>
                    {stage.status === 'pending' ? (
                      isFix ? 'Now' : <span className="sr-only">{WORD.pending}</span>
                    ) : (
                      WORD[stage.status]
                    )}
                    {stage.version !== null && !menu && <span className="ml-1 font-mono text-[0.7rem]">v{stage.version}</span>}
                  </span>
                </button>
                {menu && (
                  <select
                    aria-label={`Version of ${stage.label}`} value={shownPath} onChange={(e) => onPickVersion?.(stage, e.target.value)}
                    className="mt-0.5 h-5 max-w-full rounded-[10px] border border-control bg-surface px-1 font-mono text-[0.7rem] text-ink"
                  >
                    {versions.map((v) => (
                      <option key={v.path} value={v.path}>{`Version ${v.version}${v.version === stage.version ? ' (current)' : ''}`}</option>
                    ))}
                  </select>
                )}
                {stage.note && <span className="sr-only">{stage.note}</span>}
              </li>
            );
          })}
        </ol>
      </div>
    </nav>
  );
}

export const Passage = memo(PassageView);
