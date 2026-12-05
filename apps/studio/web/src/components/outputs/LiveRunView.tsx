import { ExternalLink, RefreshCw } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { LiveBackend } from '../../../../shared/types';
import { useLive } from '../../hooks/useLive';
import { action, CopyButton, Status } from './LiveScreens';
import { RuntimeControl } from './RuntimeControl';

/** Where a step is run, in words a person can follow: the project folder, or a folder inside it. */
const folderWords = (cwd: string): string => (cwd === '.' ? 'In the project folder' : `In the ${cwd} folder of the project`);

interface Step {
  key: string;
  name: string;
  where: string;
  command: string;
}

/** The program that has to run first leads; the backend's own steps follow in the order they were written. */
function stepsOf(backend: LiveBackend): Step[] {
  return [
    ...backend.prerequisites.map((p) => ({ key: `needs|${p.name}|${p.command}`, name: p.name, where: 'In any folder', command: p.command })),
    ...backend.start.map((s) => ({ key: `start|${s.cwd}|${s.command}`, name: s.name, where: folderWords(s.cwd), command: s.command })),
  ];
}

function StartSteps({ steps }: { steps: Step[] }) {
  return (
    <ol aria-label="Steps to start the backend" className="m-0 mt-3 grid max-w-prose list-none gap-4 p-0">
      {steps.map((step, index) => (
        <li key={step.key} className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3">
          <span aria-hidden="true" className="pt-px text-section font-semibold leading-6 text-plate-course">{index + 1}</span>
          <div className="min-w-0">
            <p className="m-0 flex flex-wrap items-baseline gap-x-2">
              <span className="font-semibold">{step.name}</span>
              <span className="text-small text-plate-haze">{step.where}</span>
            </p>
            <div className="mt-1.5 flex items-start gap-2 rounded-[10px] bg-plate-rule px-3 py-2">
              <code className="min-w-0 flex-1 select-all font-mono text-[0.78rem] leading-5 [overflow-wrap:anywhere]">{step.command}</code>
              <CopyButton text={step.command} label={`Copy the command for ${step.name}`} done={`Command for ${step.name} copied`} className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-small hover:bg-plate active:bg-plate" />
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

/**
 * The Live run page: only the backend, where it answers and how a person can start it. The screens are on the Screens page.
 * The backend's own steps are only text and no output of any process is read. The local Camunda runtime the engine needs is the one thing started and
 * stopped from here (see RuntimeControl), through Studio.
 */
export function LiveRunView({ slug }: { slug: string }) {
  const { live, checking, failed, check } = useLive(slug);
  const addressId = useId();
  const startId = useId();
  const seen = useRef<'up' | 'down' | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const backend = live?.available ? live.backend : null;
  const status = backend?.status ?? null;

  useEffect(() => {
    if (status === null) return;
    if (seen.current && seen.current !== status) setAnnouncement(status === 'up' ? 'The backend is running.' : 'The backend is not running.');
    seen.current = status;
  }, [status]);

  const steps = backend ? stepsOf(backend) : [];
  return (
    <div className="py-2 text-plate-ink">
      <p role="status" className="sr-only">{announcement}</p>
      <RuntimeControl slug={slug} />

      {live === null ? (
        <p className="m-0 text-plate-haze">{failed ? 'Studio could not check just now.' : 'Checking the backend.'}</p>
      ) : !backend ? (
        <p className="m-0 text-plate-haze">
          {live.available || live.problems === 0
            ? 'The backend address and how to start it appear once the backend is built.'
            : 'The list of addresses the build wrote could not be used. Ask for it to be written again.'}
        </p>
      ) : (
        <div className="grid items-start gap-x-12 @3xl:grid-cols-2">
          <section aria-labelledby={addressId}>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <h2 id={addressId} className="m-0 text-section font-semibold">Backend address</h2>
              <button type="button" onClick={() => void check()} disabled={checking} className={`${action} disabled:cursor-wait disabled:text-plate-haze`}>
                <RefreshCw size={14} aria-hidden="true" className={checking ? 'animate-spin motion-reduce:animate-none' : ''} />
                Check again
              </button>
            </div>
            {failed && <p className="m-0 mt-2 text-reef">Studio could not check just now. The last answer is shown.</p>}
            {backend.baseUrl ? (
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5">
                <a href={backend.baseUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 break-all text-section font-semibold text-plate-course underline underline-offset-4">
                  {backend.baseUrl}
                  <ExternalLink size={14} aria-hidden="true" className="shrink-0" />
                </a>
                {backend.status && <Status status={backend.status} downLabel="Not running" />}
                <CopyButton text={backend.baseUrl} label="Copy the backend address" done="Backend address copied" />
              </div>
            ) : (
              <p className="m-0 mt-3 text-plate-haze">This backend has no web address. It works in the background.</p>
            )}
          </section>

          <section aria-labelledby={startId} className="mt-8 @3xl:mt-0">
            <h2 id={startId} className="m-0 text-section font-semibold">To start the backend</h2>
            {backend.note && <p className="m-0 mt-2 text-reef">{backend.note}</p>}
            {steps.length > 0 ? <StartSteps steps={steps} /> : !backend.note && <p className="m-0 mt-2 text-plate-haze">No start command was written for this backend.</p>}
          </section>

          <p className="m-0 mt-8 border-t border-plate-rule pt-3 text-plate-haze @3xl:col-span-2">The screens are on the Screens page.</p>
        </div>
      )}
    </div>
  );
}
