import { Check, Copy, LogIn, ServerOff, Settings2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { fetchSetupInfo, retryDelay } from '../api/auth';
import { primary, secondary } from '../lib/ui';

/** The file an administrator creates to set sign-in up. */
const SETUP_FILE = 'configuration/auth.local.json';

/** Full-width call to action: the app's primary button, with clear hover and keyboard focus. */
const cta = `${primary} w-full sm:h-11 text-body hover:shadow-[0_6px_16px_-6px_rgb(194_101_10/0.6)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-course motion-reduce:transition-none motion-reduce:active:scale-100`;

const STYLES = `
@keyframes si-rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
@keyframes si-fade{from{opacity:0}to{opacity:1}}
@keyframes si-drift-a{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(6vw,4vh,0)}}
@keyframes si-drift-b{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(-5vw,-5vh,0)}}
@keyframes si-travel{from{transform:translateX(0);opacity:0}10%,90%{opacity:1}to{transform:translateX(var(--run));opacity:0}}
.si-rise{animation:si-rise .7s cubic-bezier(.2,.7,.2,1) both}
.si-fade{animation:si-fade .9s ease-out .15s both}
.si-d1{animation-delay:.25s}.si-d2{animation-delay:.4s}.si-d3{animation-delay:.55s}
.si-blob-a{animation:si-drift-a 28s ease-in-out infinite}
.si-blob-b{animation:si-drift-b 34s ease-in-out infinite}
.si-dot{animation:si-travel 7s linear infinite}
@media (max-width:639px){.si-flow{display:none}}
@media (prefers-reduced-motion:reduce){.si-rise,.si-fade,.si-blob-a,.si-blob-b,.si-dot{animation:none!important}.si-dot{opacity:0}}
`;

/** Faint BPMN-style flow: start event, tasks, a gateway and an end event joined by thin lines, with a dot travelling along each line. */
function FlowArt() {
  const line = { stroke: 'currentColor', strokeWidth: 1, fill: 'none' } as const;
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 1200 200" preserveAspectRatio="xMidYMid slice" className="si-flow pointer-events-none absolute inset-x-0 bottom-[8%] h-[34%] w-full text-[#4a5568]/[0.35]">
      <g {...line}>
        <circle cx="90" cy="100" r="16" />
        <path d="M106 100H210" />
        <rect x="210" y="72" width="120" height="56" rx="10" />
        <path d="M330 100H430" />
        <path d="M430 100l36-36 36 36-36 36z" />
        <path d="M502 100H600" />
        <rect x="600" y="72" width="120" height="56" rx="10" />
        <path d="M466 64V30H850" />
        <path d="M720 100H850" />
        <rect x="850" y="72" width="120" height="56" rx="10" />
        <path d="M970 100H1090" />
        <circle cx="1106" cy="100" r="16" strokeWidth="3" />
      </g>
      {[
        { x: 106, y: 100, run: 104, d: '0s' },
        { x: 330, y: 100, run: 100, d: '-2s' },
        { x: 502, y: 100, run: 98, d: '-4s' },
        { x: 720, y: 100, run: 130, d: '-1s' },
        { x: 970, y: 100, run: 120, d: '-3s' },
      ].map((d) => (
        <circle key={d.x} className="si-dot" cx={d.x} cy={d.y} r="3.5" fill="#c2650a" style={{ ['--run' as string]: `${d.run}px`, animationDelay: d.d }} />
      ))}
    </svg>
  );
}

/** `guide` is the guide section that helps most on this screen. */
function Frame({ title, icon, children, guide = 'first-start' }: { title: string; icon: ReactNode; children: ReactNode; guide?: string }) {
  return (
    <main id="main" className="relative isolate flex min-h-dvh flex-col items-center justify-center overflow-hidden bg-[linear-gradient(135deg,#fffdf8_0%,#f3f7fc_50%,#fdf3e4_100%)] px-4 py-10 sm:px-6">
      <style>{STYLES}</style>
      <div aria-hidden="true" className="si-blob-a pointer-events-none absolute -left-[10%] -top-[15%] -z-10 h-[34rem] w-[34rem] rounded-full bg-[radial-gradient(circle,rgb(232_160_70/0.30),transparent_65%)]" />
      <div aria-hidden="true" className="si-blob-b pointer-events-none absolute -bottom-[20%] -right-[10%] -z-10 h-[38rem] w-[38rem] rounded-full bg-[radial-gradient(circle,rgb(120_170_230/0.30),transparent_65%)]" />
      <div className="absolute inset-0 -z-10"><FlowArt /></div>
      <section aria-labelledby="sign-in-title" className="si-rise w-full max-w-[28rem] rounded-[16px] overflow-hidden border border-[#e3dccf] border-t-[3px] border-t-course bg-white p-6 shadow-[0_1px_2px_rgb(60_40_10/0.06),0_24px_60px_-24px_rgb(60_40_10/0.28)] sm:p-9">
        <header className="flex flex-col items-center border-b border-rule pb-6 text-center">
          {/* The lockup already holds the Truviq Systems mark, the Orkest AI name and the line "A Meta Harness for BPMN Development", so no text repeats it. */}
          <img src="/Orkest-AI-Logo.png" width={1254} height={373} alt="Orkest AI by Truviq Systems: a meta harness for BPMN development" className="si-fade h-auto w-full max-w-[22rem] mix-blend-multiply" />
        </header>
        <div className="mt-6">
          <div className="si-rise si-d2 flex items-center gap-3 text-course">{icon}</div>
          <h1 id="sign-in-title" className="si-rise si-d2 m-0 mt-3 font-display text-[1.5rem] font-semibold leading-tight tracking-tight text-ink">{title}</h1>
          <div className="si-rise si-d3">{children}</div>
          <p className="si-rise si-d3 m-0 mt-6 border-t border-rule pt-4 text-label text-haze">Need help? <a href={`#/guide/${guide}`} className="text-course underline underline-offset-2 hover:text-course-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-course">Read the guide</a></p>
        </div>
      </section>
    </main>
  );
}

const Details = ({ children }: { children: ReactNode }) => (
  <details className="mt-5 text-label text-haze">
    <summary className="cursor-pointer rounded-[6px] text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-course">Technical details</summary>
    <div className="mt-2 [overflow-wrap:anywhere]">{children}</div>
  </details>
);

export function CheckingScreen() {
  return (
    <Frame title="Orkest-AI" icon={<LogIn size={22} aria-hidden="true" />}>
      <p role="status" className="m-0 mt-2 text-body text-haze">Checking your sign-in…</p>
    </Frame>
  );
}

/** Not signed in, or signed out: one button, and nothing starts by itself. */
export function SignInScreen({ onSignIn, note }: { onSignIn: () => void; note?: string }) {
  return (
    <Frame title="Sign in to Orkest-AI" icon={<LogIn size={22} aria-hidden="true" />}>
      {note && <p role="status" className="m-0 mt-2 text-body font-medium text-ink">{note}</p>}
      <p className="m-0 mt-2 max-w-prose text-body text-haze">Use your company account. Your browser opens the sign-in page, and brings you back here when you are done.</p>
      <div className="mt-5">
        <button type="button" className={cta} onClick={onSignIn}>Sign in</button>
      </div>
    </Frame>
  );
}

/** The session ended (it ran out, or the person signed out elsewhere): the same place is offered again after signing in. */
export function SessionEndedScreen({ onSignIn }: { onSignIn: () => void }) {
  return (
    <Frame title="Your session has ended" icon={<LogIn size={22} aria-hidden="true" />}>
      <p role="status" className="m-0 mt-2 max-w-prose text-body text-haze">For your safety you were signed out. Sign in again and you will come back to the page you were on. Nothing you had already saved is lost.</p>
      <div className="mt-5">
        <button type="button" className={cta} onClick={onSignIn}>Sign in again</button>
      </div>
    </Frame>
  );
}

function CopyAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <code aria-label="Redirect address" className="min-w-0 flex-1 rounded-[8px] border border-rule bg-raised px-3 py-2 font-mono text-label text-ink [overflow-wrap:anywhere]">{address}</code>
      <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={() => void copy()}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy address'}
      </button>
      <span role="status" className="sr-only">{copied ? 'The address was copied.' : ''}</span>
    </div>
  );
}

/** Sign-in is not set up on this computer: what the administrator does, with the exact address to register. */
export function NotSetUpScreen({ message }: { message: string }) {
  const [address, setAddress] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let on = true;
    void fetchSetupInfo().then((info) => on && setAddress(info?.redirectUri ?? null));
    return () => {
      on = false;
    };
  }, []);
  return (
    <Frame title="Sign-in is not set up yet" icon={<Settings2 size={22} aria-hidden="true" />} guide="troubleshooting">
      <p className="m-0 mt-2 max-w-prose text-body text-haze">Orkest-AI cannot be used on this computer until an administrator sets up sign-in. If you are not the administrator, ask them to do the steps below.</p>
      <ol className="m-0 mt-4 grid list-decimal gap-3 pl-5 text-body text-ink">
        <li>
          Create the file <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-label">{SETUP_FILE}</code> with this site&apos;s sign-in values. Start from the example file in the same folder.
        </li>
        <li>
          Register this address as a valid redirect URI for the Studio client in the sign-in service.
          {address === undefined && <p role="status" className="m-0 mt-2 text-label text-haze">Looking up the address…</p>}
          {typeof address === 'string' && <CopyAddress address={address} />}
          {address === null && <p className="m-0 mt-2 text-label text-haze">Studio cannot tell this address yet. It is shown here once the file exists.</p>}
        </li>
        <li>Restart Orkest-AI, then open this page again.</li>
      </ol>
      <Details>{message}</Details>
    </Frame>
  );
}

/** The sign-in service does not answer: Orkest-AI tries again by itself, with longer waits, and the person can try now. */
export function UnreachableScreen({ message, attempt, onRetry }: { message: string; attempt: number; onRetry: () => void }) {
  const seconds = Math.round(retryDelay(attempt) / 1000);
  return (
    <Frame title="Orkest-AI cannot reach the sign-in service" icon={<ServerOff size={22} aria-hidden="true" />} guide="troubleshooting">
      <p role="alert" className="m-0 mt-2 max-w-prose text-body text-haze">You cannot sign in right now. Check that your network or VPN is on. Orkest-AI keeps trying by itself (next try in about {seconds} seconds), and your work is safe.</p>
      <div className="mt-5">
        <button type="button" className={cta} onClick={onRetry}>Try again</button>
      </div>
      <Details>{message}</Details>
    </Frame>
  );
}
