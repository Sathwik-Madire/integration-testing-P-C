import { ExternalLink, Play, RotateCw, Square } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { RuntimeInfo } from '../../../../shared/types';
import { api, ApiError } from '../../api/client';
import { action, Status } from './LiveScreens';

/** How often the status is asked again while the tab is in view. */
export const RUNTIME_RECHECK_MS = 10_000;

type Action = 'start' | 'stop' | 'restart';
const DOING: Record<Action, string> = { start: 'Starting', stop: 'Stopping', restart: 'Restarting' };
const DONE_SLOW = 'This can take up to three minutes. Keep this page open.';

/**
 * Start, stop and restart of the local Camunda runtime the project's engine needs (Camunda 8 Run or Camunda 7 Run), with what runs now and
 * whether it is the version the project needs. Studio does it on this computer; nothing is shown for an engine that needs no runtime,
 * and nothing at all when Studio cannot say (the Live run page works without it). Buttons are disabled while an action runs.
 */
export function RuntimeControl({ slug, intervalMs = RUNTIME_RECHECK_MS }: { slug: string; intervalMs?: number }) {
  const [info, setInfo] = useState<RuntimeInfo | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const latest = useRef(0);
  const headingId = useId();

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api.runtime(slug);
      if (mine === latest.current) setInfo(next);
    } catch {
      /* The last answer stays; an action reports its own failure. */
    }
  }, [slug]);

  useEffect(() => {
    setInfo(null);
    setOutcome(null);
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, intervalMs);
    return () => {
      latest.current++;
      clearInterval(timer);
    };
  }, [slug, refresh, intervalMs]);

  const run = async (what: Action) => {
    setBusy(what);
    setOutcome(null);
    try {
      const result = await api.runtimeAction(slug, what);
      setOutcome({ ok: what === 'stop' || result.ready, text: result.message });
    } catch (error) {
      setOutcome({ ok: false, text: error instanceof ApiError ? error.message : 'Studio could not do that. Try again.' });
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  if (info === null || !info.available) return null;
  const startable = info.install !== null;
  const disabled = busy !== null;
  const problem = info.runningMismatch ? `${info.label} ${info.runningVersion ?? ''} is running, but this project needs ${info.wanted}. ${startable ? 'Restart it to run the right version.' : (info.problem ?? '')}`.replace(/\s+/g, ' ').trim() : info.problem;

  return (
    <section aria-labelledby={headingId} className="mb-8 border-b border-plate-rule pb-6">
      <h2 id={headingId} className="m-0 text-section font-semibold">{info.label} on this computer</h2>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <Status status={info.running ? 'up' : 'down'} downLabel="Not running" />
        {info.running && info.runningVersion && <span className="text-label text-plate-haze">Version {info.runningVersion}</span>}
        {info.running && info.url && (
          <a href={info.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 break-all text-label font-semibold text-plate-course underline underline-offset-4">
            {info.url}
            <ExternalLink size={14} aria-hidden="true" className="shrink-0" />
          </a>
        )}
      </div>
      {info.wanted && <p className="m-0 mt-2 text-small text-plate-haze">This project needs {info.label} {info.wanted}{info.installedVersions.length > 0 ? `. Installed: ${info.installedVersions.join(', ')}.` : '.'}</p>}
      {problem && <p className="m-0 mt-2 text-reef">{problem}</p>}
      {!info.running && info.otherRunning && !info.problem && (
        <p className="m-0 mt-2 text-plate-haze">{info.otherRunning.label}{info.otherRunning.version ? ` ${info.otherRunning.version}` : ''} is using port {info.port}. Starting {info.label} stops it first, because both use the same port.</p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void run('start')} disabled={disabled || info.running || !startable} className={`${action} disabled:cursor-not-allowed disabled:text-plate-haze`}>
          <Play size={14} aria-hidden="true" />
          Start
        </button>
        <button type="button" onClick={() => void run('stop')} disabled={disabled || !info.running} className={`${action} disabled:cursor-not-allowed disabled:text-plate-haze`}>
          <Square size={14} aria-hidden="true" />
          Stop
        </button>
        <button type="button" onClick={() => void run('restart')} disabled={disabled || !startable} className={`${action} disabled:cursor-not-allowed disabled:text-plate-haze`}>
          <RotateCw size={14} aria-hidden="true" className={busy === 'restart' ? 'animate-spin motion-reduce:animate-none' : ''} />
          Restart
        </button>
      </div>

      <p role="status" className="m-0 mt-3 min-h-[1.25rem] text-label">
        {busy ? <span className="text-plate-haze">{DOING[busy]} {info.label}. {DONE_SLOW}</span> : outcome && <span className={outcome.ok ? 'text-buoy' : 'text-reef'}>{outcome.text}</span>}
      </p>
    </section>
  );
}
