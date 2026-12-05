import { Link2, Printer } from 'lucide-react';
import { useEffect, useState } from 'react';
import { GUIDE, GUIDE_INTRO, GUIDE_TITLE } from '../../lib/guide-content';
import { secondary } from '../../lib/ui';
import { Block } from './GuideText';

const ANCHOR = (id: string) => `guide-${id}`;
const focus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-course';

/** Which section is in view, for the contents list. */
function useActive(first: string): string {
  const [active, setActive] = useState(first);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const seen = new Set<string>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = e.target.id.replace('guide-', '');
        if (e.isIntersecting) seen.add(id);
        else seen.delete(id);
      }
      const now = GUIDE.find((s) => seen.has(s.id));
      if (now) setActive(now.id);
    }, { rootMargin: '-72px 0px -60% 0px' });
    GUIDE.forEach((s) => {
      const el = document.getElementById(ANCHOR(s.id));
      if (el) io.observe(el);
    });
    return () => io.disconnect();
  }, []);
  return active;
}

function Contents({ active }: { active: string }) {
  const list = (
    <ol className="m-0 grid list-none gap-0.5 p-0">
      {GUIDE.map((s, i) => (
        <li key={s.id}>
          <a
            href={`#/guide/${s.id}`} aria-current={active === s.id ? 'location' : undefined} title={s.summary}
            className={`block border-l-2 py-1.5 pl-3 text-label transition-colors ${focus} ${active === s.id ? 'border-course font-semibold text-course' : 'border-transparent text-haze hover:text-ink'}`}
          >{i + 1}. {s.title}</a>
        </li>
      ))}
    </ol>
  );
  return (
    <nav aria-label="Guide contents" className="print:hidden lg:sticky lg:top-6 lg:self-start">
      <details className="rounded-[10px] border border-rule bg-surface px-3 py-2 lg:hidden">
        <summary className={`cursor-pointer text-label font-semibold ${focus}`}>Contents</summary>
        <div className="mt-2">{list}</div>
      </details>
      <div className="hidden lg:block">
        <p className="m-0 border-b border-rule pb-3 font-display text-section font-semibold">Contents</p>
        <div className="mt-3">{list}</div>
      </div>
    </nav>
  );
}

/** The guide itself. `section` scrolls to one section (the address #/guide/<section>). */
export function GuideContent({ section }: { section?: string }) {
  const active = useActive(GUIDE[0].id);
  useEffect(() => {
    if (!section) return;
    const el = document.getElementById(ANCHOR(section));
    if (el) el.scrollIntoView({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }, [section]);
  return (
    <div className="mx-auto w-full max-w-[1100px] px-4 py-6 sm:px-6 sm:py-8 lg:px-10">
      <header className="mb-6 flex flex-wrap items-start justify-between gap-3 border-b border-rule pb-5">
        <div className="min-w-0 max-w-prose">
          <h1 className="m-0 font-display text-title font-semibold leading-tight">{GUIDE_TITLE}</h1>
          <p className="m-0 mt-2 text-body text-haze">{GUIDE_INTRO}</p>
        </div>
        <button type="button" onClick={() => window.print()} className={`${secondary} inline-flex items-center gap-2 print:hidden`}><Printer size={15} aria-hidden="true" />Print this guide</button>
      </header>
      <div className="grid gap-6 lg:grid-cols-[13.5rem_minmax(0,1fr)] lg:gap-10">
        <Contents active={active} />
        <article className="min-w-0">
          {GUIDE.map((s, i) => (
            <section key={s.id} id={ANCHOR(s.id)} aria-labelledby={`${ANCHOR(s.id)}-h`} className="scroll-mt-6 border-b border-rule pb-8 pt-2 first:pt-0 last:border-b-0">
              <h2 id={`${ANCHOR(s.id)}-h`} className="group m-0 mt-4 flex items-baseline gap-2 font-display text-section font-semibold print:break-after-avoid">
                <span>{i + 1}. {s.title}</span>
                <a href={`#/guide/${s.id}`} aria-label={`Link to section: ${s.title}`} className={`rounded text-haze opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 print:hidden ${focus}`}><Link2 size={15} aria-hidden="true" /></a>
              </h2>
              <p className="m-0 mt-1 text-label text-haze">{s.summary}</p>
              {s.blocks.map((b, n) => <Block key={n} block={b} />)}
            </section>
          ))}
        </article>
      </div>
    </div>
  );
}

/** The guide on its own, for a person who is not signed in yet: the sign-in screens link here. */
export function PublicGuide({ section }: { section?: string }) {
  return (
    <div className="min-h-dvh bg-ground text-ink">
      <header className="sticky top-0 z-40 flex h-14 items-center justify-between gap-3 border-b border-rule bg-ground/85 px-4 backdrop-blur-md print:hidden sm:px-6">
        <span className="flex items-center gap-2.5 font-display text-[1.0625rem] font-semibold">
          <img src="/Orkest-AI-icon.png" width={32} height={32} alt="" aria-hidden="true" className="h-8 w-8 object-contain" />Orkest AI
        </span>
        <a href="#/" className={`${secondary} inline-flex items-center ${focus}`}>Back to sign in</a>
      </header>
      <main id="main"><GuideContent section={section} /></main>
    </div>
  );
}
