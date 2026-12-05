import { Check, CircleAlert, CircleCheck, CircleDashed, Copy, ExternalLink, Eye, EyeOff, RefreshCw, RotateCw } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { LiveInfo, LiveLink } from '../../../../shared/types';
import { useCopy } from '../../hooks/useCopy';
import { useLive } from '../../hooks/useLive';

type Available = Extract<LiveInfo, { available: true }>;

export const action = 'inline-flex h-8 items-center gap-1.5 rounded-full border border-plate-rule px-3 text-label text-plate-ink transition-colors hover:bg-plate-rule active:bg-plate-rule';

/** Status is a mark and a word together, never colour alone. An address worked out from the code that does not answer is only expected. */
export function Status({ status, expected = false, downLabel = 'Not running right now' }: { status: 'up' | 'down'; expected?: boolean; downLabel?: string }) {
  if (status === 'down' && expected) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-label text-plate-haze">
        <CircleDashed size={16} aria-hidden="true" />
        Expected address
      </span>
    );
  }
  return status === 'up' ? (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-label text-buoy">
      <CircleCheck size={16} aria-hidden="true" />
      Running
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-label text-reef">
      <CircleAlert size={16} aria-hidden="true" />
      {downLabel}
    </span>
  );
}

export function CopyButton({ text, label, done, className = action }: { text: string; label: string; done: string; className?: string }) {
  const [copied, copy] = useCopy(text);
  return (
    <button type="button" aria-label={copied ? done : label} className={className} onClick={copy}>
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function OpenLink({ name, url }: { name: string; url: string }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name} in a new tab`} className={action}>
      Open in new tab
      <ExternalLink size={14} aria-hidden="true" />
    </a>
  );
}

/** The name, status, description and address of one link with the buttons to open or copy it; `children` follow beneath. */
function Row({ link, compact, quiet, expected = false, children }: { link: LiveLink; compact: boolean; quiet: boolean; expected?: boolean; children?: ReactNode }) {
  return (
    <li className={`border-b border-plate-rule ${children ? 'py-4' : 'py-3'}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <p className={`m-0 ${quiet ? 'text-label' : 'font-semibold'}`}>{link.name}</p>
        <Status status={link.status} expected={expected} />
      </div>
      {!compact && link.description && <p className="m-0 text-small text-plate-haze">{link.description}</p>}
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <code className="min-w-0 flex-1 basis-64 select-all font-mono [overflow-wrap:anywhere] text-[0.78rem] leading-5 text-plate-ink">{link.url}</code>
        <div className="flex shrink-0 gap-2">
          <OpenLink name={link.name} url={link.url} />
          <CopyButton text={link.url} label={`Copy address of ${link.name}`} done={`Address of ${link.name} copied`} />
        </div>
      </div>
      {children}
    </li>
  );
}

const SIZES = [
  { id: 'desktop', label: 'Desktop', width: 'w-full' },
  { id: 'tablet', label: 'Tablet', width: 'w-[768px]' },
  { id: 'phone', label: 'Phone', width: 'w-[390px]' },
] as const;

/** The running screen itself in a frame of fixed height. The frame only ever loads an address on this computer. */
function Preview({ link, onHide }: { link: LiveLink; onHide: () => void }) {
  const [size, setSize] = useState<(typeof SIZES)[number]['id']>('desktop');
  const [round, setRound] = useState(0);
  const width = SIZES.find((s) => s.id === size)!.width;
  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div role="group" aria-label={`Width of the ${link.name} preview`} className="inline-flex h-8 overflow-hidden rounded-full border border-plate-rule">
          {SIZES.map((s) => (
            <button
              key={s.id} type="button" aria-pressed={size === s.id} onClick={() => setSize(s.id)}
              className={`px-3 text-label transition-colors ${size === s.id ? 'bg-plate-ink text-plate' : 'text-plate-ink hover:bg-plate-rule'}`}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <button type="button" aria-label={`Reload the ${link.name} preview`} onClick={() => setRound((n) => n + 1)} className={action}>
            <RotateCw size={14} aria-hidden="true" />
            Reload
          </button>
          <button type="button" aria-label={`Hide the ${link.name} preview`} onClick={onHide} className={action}>
            <EyeOff size={14} aria-hidden="true" />
            Hide preview
          </button>
        </div>
      </div>
      <div className="mt-2 overflow-x-auto rounded-[10px] border border-plate-rule bg-plate-rule">
        <div className={`mx-auto h-[30rem] max-w-full ${width}`}>
          <iframe
            key={round} title={`${link.name} preview`} src={link.url} loading="lazy" referrerPolicy="no-referrer"
            sandbox={sandboxFor(link.url)} className="block h-full w-full border-0 bg-white"
          />
        </div>
      </div>
    </div>
  );
}

/** A screen on Studio's own address must not keep its own origin, or a framed page could act as Studio itself. */
function sandboxFor(url: string): string {
  let same = true;
  try {
    same = new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    // An address that cannot be read gets the stricter frame.
  }
  return same ? 'allow-scripts allow-forms allow-popups' : 'allow-scripts allow-forms allow-same-origin allow-popups';
}

/** One screen: where it is, whether it answers, and the real page beneath when it can be shown here. */
function ScreenCard({ link, expected, open, onShow, onHide, onCheck, checking }: {
  link: LiveLink; expected: boolean; open: boolean; onShow: () => void; onHide: () => void; onCheck: () => void; checking: boolean;
}) {
  return (
    <Row link={link} compact={false} quiet={false} expected={expected}>
      {link.status === 'down' ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-[10px] bg-plate-rule px-3 py-2">
          <p className="m-0 text-label">
            Not running right now. {expected ? 'The screen will be here once the application is started.' : 'Nothing answers at this address.'}
          </p>
          <button type="button" onClick={onCheck} disabled={checking} aria-label={`Check ${link.name} again`} className={`${action} disabled:cursor-wait disabled:text-plate-haze`}>
            <RefreshCw size={14} aria-hidden="true" className={checking ? 'animate-spin motion-reduce:animate-none' : ''} />
            Check again
          </button>
        </div>
      ) : link.embeddable === false ? (
        <p className="m-0 mt-3 rounded-[10px] bg-plate-rule px-3 py-2 text-label">This page does not allow being shown inside another page. Open it in a new tab.</p>
      ) : open ? (
        <Preview link={link} onHide={onHide} />
      ) : (
        <div className="mt-3">
          <button type="button" onClick={onShow} aria-label={`Show the ${link.name} preview`} className={action}>
            <Eye size={14} aria-hidden="true" />
            Show preview
          </button>
        </div>
      )}
    </Row>
  );
}

/** What changed since the last answer, said once for a screen reader; the first reading says nothing. */
function changes(before: Map<string, 'up' | 'down'>, links: LiveLink[]): string {
  return links
    .filter((l) => before.has(l.url) && before.get(l.url) !== l.status)
    .map((l) => `${l.name} is ${l.status === 'up' ? 'running' : 'not running right now'}.`)
    .join(' ');
}

const everyLink = (live: Available): LiveLink[] => [
  ...(live.baseUrl && live.baseStatus ? [{ name: 'The application', url: live.baseUrl, status: live.baseStatus }] : []),
  ...live.screens,
  ...live.services,
];

function Start({ live }: { live: Available }) {
  return (
    <div className="mt-5 max-w-prose">
      <h3 className="m-0 text-label font-semibold">To bring it back</h3>
      <p className="m-0 mt-0.5 text-plate-haze">Studio does not run these. Open a terminal, go to the folder shown and run the command.</p>
      <ul aria-label="Start commands" className="m-0 mt-2 grid list-none gap-3 p-0">
        {live.start.map((s) => (
          <li key={`${s.cwd}|${s.command}`}>
            <p className="m-0 text-label">
              {s.name}, in <code className="font-mono text-small">{s.cwd}</code>
            </p>
            <div className="mt-1 flex items-start gap-2 rounded-[10px] bg-plate-rule px-3 py-2">
              <code className="min-w-0 flex-1 select-all font-mono text-[0.78rem] leading-5 [overflow-wrap:anywhere]">{s.command}</code>
              <CopyButton text={s.command} label={`Copy the command to start ${s.name}`} done={`Command to start ${s.name} copied`} className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-small hover:bg-plate active:bg-plate" />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The running application: its base address and one card per screen with the real page shown beneath, each address
 * checked from this computer. Only the first screen that is running opens its preview by itself, so a long list does not
 * load every page at once. Compact is the short form (addresses only, no previews) for places that only say where it is.
 */
export function LiveScreens({ slug, compact = false }: { slug: string; compact?: boolean }) {
  const { live, checking, failed, check } = useLive(slug);
  const headingId = useId();
  const seen = useRef<Map<string, 'up' | 'down'> | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const autoOpened = useRef(false);

  useEffect(() => {
    if (!live?.available) return;
    const links = everyLink(live);
    if (seen.current) setAnnouncement(changes(seen.current, links));
    seen.current = new Map(links.map((l) => [l.url, l.status]));
    const first = live.screens.find((s) => s.status === 'up' && s.embeddable !== false);
    if (!compact && first && !autoOpened.current) {
      autoOpened.current = true;
      setOpen((now) => new Set(now).add(first.url));
    }
  }, [live, compact]);

  const toggle = (url: string, on: boolean) =>
    setOpen((now) => {
      const next = new Set(now);
      if (on) next.add(url);
      else next.delete(url);
      return next;
    });

  return (
    <section aria-labelledby={headingId} className="text-plate-ink">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 id={headingId} className="m-0 text-section font-semibold">Live screens</h2>
        {live?.available && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="m-0 text-small text-plate-haze">Checked {new Date(live.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</p>
            <button type="button" onClick={() => void check()} disabled={checking} className={`${action} disabled:cursor-wait disabled:text-plate-haze`}>
              <RefreshCw size={14} aria-hidden="true" className={checking ? 'animate-spin motion-reduce:animate-none' : ''} />
              Check again
            </button>
          </div>
        )}
      </div>
      <p role="status" className="sr-only">{announcement}</p>

      {live === null ? (
        <p className="m-0 mt-2 text-plate-haze">{failed ? 'Studio could not check just now.' : 'Checking the addresses.'}</p>
      ) : !live.available ? (
        <p className="m-0 mt-2 max-w-prose text-plate-haze">
          {live.problems > 0
            ? 'The list of addresses the build wrote could not be used. Ask for it to be written again.'
            : 'The addresses appear once the screens are running.'}
        </p>
      ) : (
        <>
          {failed && <p className="m-0 mt-2 text-reef">Studio could not check just now. The last answer is shown.</p>}
          {live.inferred && (
            <p className="m-0 mt-2 max-w-prose text-small text-plate-haze">
              Expected address, worked out from the code. The build did not write the list of addresses, so these are where the screens should answer once the application is started.
            </p>
          )}
          {live.baseUrl && (
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <a href={live.baseUrl} target="_blank" rel="noopener noreferrer" className="break-all text-section font-semibold text-plate-course underline underline-offset-4">{live.baseUrl}</a>
              {live.baseStatus && <Status status={live.baseStatus} expected={live.inferred} />}
              <CopyButton text={live.baseUrl} label="Copy the base address" done="Base address copied" />
            </div>
          )}
          {!compact && live.start.length > 0 && everyLink(live).some((l) => l.status === 'down') && <Start live={live} />}
          {live.screens.length > 0 && (
            <ul aria-label="Screens" className="m-0 mt-3 list-none border-t border-plate-rule p-0">
              {live.screens.map((s) =>
                compact ? (
                  <Row key={`${s.name}|${s.url}`} link={s} compact quiet={false} expected={live.inferred} />
                ) : (
                  <ScreenCard
                    key={`${s.name}|${s.url}`} link={s} expected={live.inferred} open={open.has(s.url)} checking={checking}
                    onShow={() => toggle(s.url, true)} onHide={() => toggle(s.url, false)} onCheck={() => void check()}
                  />
                ),
              )}
            </ul>
          )}
          {!compact && live.patterns.length > 0 && (
            <div className="mt-5">
              <h3 className="m-0 text-label font-semibold text-plate-haze">Screens that need an id</h3>
              <ul aria-label="Screens that need an id" className="m-0 mt-1 list-none border-t border-plate-rule p-0">
                {live.patterns.map((p) => (
                  <li key={p.route} className="flex flex-wrap items-baseline justify-between gap-x-4 border-b border-plate-rule py-2">
                    <span className="text-label">{p.name}</span>
                    <code className="font-mono text-[0.78rem] [overflow-wrap:anywhere]">{p.route}</code>
                    <span className="text-small text-plate-haze">Needs an id, so there is no address to open.</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!compact && live.services.length > 0 && (
            <div className="mt-6">
              <h3 className="m-0 text-label font-semibold text-plate-haze">Other addresses</h3>
              <ul aria-label="Other addresses" className="m-0 mt-1 list-none border-t border-plate-rule p-0">
                {live.services.map((s) => <Row key={`${s.name}|${s.url}`} link={s} compact quiet />)}
              </ul>
            </div>
          )}
          {live.problems > 0 && (
            <p className="m-0 mt-4 text-small text-plate-haze">
              {live.problems === 1 ? '1 entry' : `${live.problems} entries`} in the list {live.problems === 1 ? 'was' : 'were'} left out because they were not complete or not on this computer.
            </p>
          )}
        </>
      )}
    </section>
  );
}
