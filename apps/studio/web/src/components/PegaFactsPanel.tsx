import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { api, ApiError } from '../api/client';
import { publishAddedFacts } from '../hooks/useAddedFacts';
import { field, primary, secondary } from '../lib/ui';

export interface FactStep { workflow: string; step: string; id: string; says: string; known: boolean; /** The step sets no deadline of its own and the whole-case deadline applies to it. */ follows?: boolean }
export interface FactRow { id: string; word: string; summary: string; workflow: string; step: string; where: string; from: string; source: string; quote: string; needsReview: boolean; refused: boolean }
export interface LevelItem {
  kind: 'case' | 'stage' | 'process' | 'step'; kindWord: string; name: string; plain: string; times: string; urgency: string | null; status: string; candidates: string[]; needsReview: boolean;
  confirmed: { source: string; quote: string; differs: string[] } | null;
}
export interface ServiceLevelsData { items: LevelItem[]; precedence: string; rebuild: boolean }
/** `levels` is missing from a response of an older Studio; the panel then reads as if the graph carried none. */
export interface FactsData { steps: FactStep[]; facts: FactRow[]; levels?: ServiceLevelsData }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const LEVEL_HEADINGS: Record<LevelItem['kind'], string> = { case: 'Deadline for the whole case', stage: 'Deadline for a stage', process: 'Deadline for a process', step: 'Deadlines on the steps' };

/** The one sentence at the top: what Pega sets for the whole case and how many steps follow it, or the old count of steps when no level is found. */
export function headerSentence(data: FactsData): string {
  const { steps } = data;
  const items = data.levels?.items ?? [];
  const known = steps.filter((s) => s.known).length;
  const follow = steps.filter((s) => s.follows).length;
  const caseItem = items.find((l) => l.kind === 'case' && l.status !== 'never');
  const followText = steps.length === 0 ? '' : ` ${follow} of ${steps.length} steps follow it.`;
  if (caseItem?.times) return `Pega sets a deadline for the whole case: ${caseItem.times}.${followText}`;
  if (caseItem) return `Pega names a service level for the whole case, but the export does not give its times (see below).${followText}`;
  const others = items.filter((l) => (l.kind === 'stage' || l.kind === 'process') && l.status !== 'never');
  if (others.length > 0) return `Pega states a service level on ${plural(others.length, 'stage or process', 'stages and processes')} (see below). The Pega export states a deadline for ${known} of ${steps.length} steps.`;
  if (steps.length === 0) return 'No steps that wait for a person were found in the graph.';
  return `The Pega export states a deadline for ${known} of ${steps.length} steps. For the rest, add what you know so the plan never has to guess.`;
}

/** What a person can add, and the words they see. */
export const CHOICES = [
  { id: 'deadline', label: 'A deadline' },
  { id: 'goal', label: 'A goal time' },
  { id: 'urgency', label: 'How urgent it is' },
  { id: 'routing', label: 'Who it goes to' },
  { id: 'timer', label: 'A timer or wait' },
  { id: 'escalation', label: 'What happens when it is late' },
] as const;
const FROM = [{ id: 'document', label: 'A document' }, { id: 'screenshot', label: 'A screenshot' }, { id: 'person', label: 'Me' }] as const;
const ME = 'Typed in Studio';

const problemText = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.');

/**
 * Service levels and deadlines of a Pega project: what the Pega export says for each step, what it does not say, and a form to add what a
 * document, a screenshot or the person knows. Added facts are kept beside the graph, always marked "Needs review", with where they come from
 * and the exact words, and the next build of the plan and report quotes them with that source.
 */
export function PegaFactsPanel({ slug, files }: { slug: string; /** The names of the files uploaded to this project, offered as the source of a fact. */ files: string[] }) {
  const [data, setData] = useState<FactsData | null>(null);
  const [problem, setProblem] = useState('');
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState('');
  const [choice, setChoice] = useState<string>('deadline');
  const [workflow, setWorkflow] = useState('');
  const [step, setStep] = useState('');
  const [value, setValue] = useState('');
  const [from, setFrom] = useState<string>('document');
  const [source, setSource] = useState('');
  const [quote, setQuote] = useState('');
  const ids = { choice: useId(), workflow: useId(), step: useId(), value: useId(), from: useId(), source: useId(), quote: useId(), files: useId() };

  const load = useCallback(() => {
    api.pegaFacts(slug).then((d) => { setData(d); setMissing(false); publishAddedFacts(slug, d.facts); }, (e) => { setMissing(true); setProblem(problemText(e)); });
  }, [slug]);
  useEffect(load, [load]);

  const workflows = useMemo(() => [...new Set((data?.steps ?? []).map((s) => s.workflow))], [data]);
  const stepsOf = useMemo(() => (data?.steps ?? []).filter((s) => s.workflow === workflow), [data, workflow]);
  if (missing) return null; // a project with no Pega graph has nothing to add to
  if (data === null) return <p role="status" aria-busy="true" className="m-0 mt-6 text-haze">Reading service levels…</p>;

  const unknown = data.steps.filter((s) => !s.known).length;
  const levelItems = (data.levels?.items ?? []).filter((l) => l.status !== 'never' || l.kind === 'case');

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setProblem('');
    setSaved('');
    try {
      const next = await api.addPegaFact(slug, { choice, provenance: from, source: from === 'person' ? ME : source, quote, value, ...(workflow ? { workflow } : {}), ...(step ? { step } : {}) });
      setData(next);
      publishAddedFacts(slug, next.facts);
      setValue('');
      setQuote('');
      setSaved('Saved. It is marked "Needs review" until someone checks it. The next plan and report use it, with where it came from.');
    } catch (err) {
      setProblem(problemText(err));
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    setProblem('');
    setSaved('');
    try {
      const next = await api.deletePegaFact(slug, id);
      setData(next);
      publishAddedFacts(slug, next.facts);
    } catch (err) {
      setProblem(problemText(err));
    }
  }

  return (
    <section aria-labelledby={ids.choice + '-h'} className="mt-8 max-w-4xl">
      <h3 id={ids.choice + '-h'} className="m-0 text-section font-semibold">Service levels and deadlines</h3>
      <p className="m-0 mt-1 text-haze">{headerSentence(data)}{unknown > 0 && (data.levels?.items ?? []).some((l) => l.kind === 'case' && l.status !== 'never') ? ' For the rest, add what you know so the plan never has to guess.' : ''}</p>

      {levelItems.length > 0 && (
        <div aria-label="Service levels the Pega export states" role="group" className="mt-3 space-y-2">
          {levelItems.map((l, i) => (
            <div key={`${l.kind}-${l.name}-${i}`} className="rounded-[8px] border border-rule bg-surface px-3 py-2 text-label">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-ink">{LEVEL_HEADINGS[l.kind]}</span>
                {l.confirmed && <span className="rounded-full bg-raised px-2 py-0.5 text-small font-semibold text-buoy">Confirmed by you</span>}
                {l.needsReview && <span className="rounded-full bg-raised px-2 py-0.5 text-small font-semibold text-lantern">Needs review</span>}
              </span>
              <span className="block text-ink">{l.kind === 'case' && l.plain.startsWith(`${LEVEL_HEADINGS.case}: `) ? l.plain.slice(LEVEL_HEADINGS.case.length + 2) : l.plain}</span>
              {l.confirmed && <span className="block break-words text-haze">You said: “{l.confirmed.quote}” ({l.confirmed.source}){l.confirmed.differs.length > 0 ? `. This differs from the export for: ${l.confirmed.differs.join(', ')}.` : ''}</span>}
            </div>
          ))}
          {data.levels?.precedence && <p className="m-0 text-label text-haze">{data.levels.precedence}</p>}
        </div>
      )}
      {levelItems.length === 0 && (data.levels === undefined || data.levels.rebuild) && <p className="m-0 mt-2 text-label text-haze">Build the graph again to read service levels.</p>}

      {data.steps.length > 0 && (
        <ul aria-label="What the Pega export states for each step" className="m-0 mt-3 max-h-72 list-none space-y-1 overflow-y-auto p-0">
          {data.steps.map((s) => (
            <li key={`${s.workflow}/${s.id}`} className="rounded-[8px] border border-rule bg-surface px-3 py-2 text-label">
              <span className="font-semibold text-ink">{s.step}</span> <span className="text-haze">in {s.workflow}</span>
              <span className={`block ${s.known ? 'text-ink' : 'text-haze'}`}>{s.says}</span>
            </li>
          ))}
        </ul>
      )}

      <h4 className="m-0 mt-5 text-body font-semibold">What you have added</h4>
      {data.facts.length === 0 ? <p className="m-0 mt-1 text-haze">Nothing yet.</p> : (
        <ul aria-label="Facts you added" className="m-0 mt-2 list-none space-y-2 p-0">
          {data.facts.map((f) => (
            <li key={f.id} className="rounded-[8px] border border-rule bg-surface px-3 py-2 text-label">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-ink">{f.refused ? 'This entry was not accepted' : `${f.word}: ${f.summary}`}</span>
                {f.needsReview && !f.refused && <span className="rounded-full bg-raised px-2 py-0.5 text-small font-semibold text-lantern">Needs review</span>}
                <button type="button" className="ml-auto rounded-[8px] px-2 py-1 text-haze underline underline-offset-4 hover:text-ink" onClick={() => void remove(f.id)} aria-label={`Remove ${f.refused ? 'this entry' : `${f.word}: ${f.summary}`}`}>Remove</button>
              </span>
              {!f.refused && <span className="block text-haze">{f.where} · From {f.from.toLowerCase()}: {f.source}</span>}
              {!f.refused && <span className="block break-words text-ink">“{f.quote}”</span>}
            </li>
          ))}
        </ul>
      )}

      {saved && <p role="status" className="m-0 mt-3 text-label text-buoy">{saved}</p>}
      {problem && <p role="alert" className="m-0 mt-3 text-label text-reef">{problem}</p>}

      {!open ? (
        <button type="button" className={`${secondary} mt-4`} onClick={() => setOpen(true)}>Add what you know</button>
      ) : (
        <form onSubmit={(e) => void save(e)} aria-label="Add what you know" className="mt-4 grid gap-3 rounded-[12px] border border-rule bg-surface p-4">
          <p className="m-0 text-label text-haze">Only add what a document, a screenshot or you actually know. It is saved as "Needs review" with where it comes from.</p>
          <label htmlFor={ids.choice} className="grid gap-1 text-label text-ink">What is it
            <select id={ids.choice} className={field} value={choice} onChange={(e) => setChoice(e.target.value)}>{CHOICES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</select>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label htmlFor={ids.workflow} className="grid gap-1 text-label text-ink">Which flow
              <select id={ids.workflow} className={field} value={workflow} onChange={(e) => { setWorkflow(e.target.value); setStep(''); }}>
                <option value="">Not tied to one flow</option>
                {workflows.map((w) => <option key={w} value={w}>{w}</option>)}
              </select>
            </label>
            <label htmlFor={ids.step} className="grid gap-1 text-label text-ink">Which step
              <select id={ids.step} className={field} value={step} disabled={workflow === ''} onChange={(e) => setStep(e.target.value)}>
                <option value="">Not tied to one step</option>
                {stepsOf.map((s) => <option key={s.id} value={s.step}>{s.step}</option>)}
              </select>
            </label>
          </div>
          <label htmlFor={ids.value} className="grid gap-1 text-label text-ink">The value, for example "2 days"
            <input id={ids.value} className={field} value={value} maxLength={200} required onChange={(e) => setValue(e.target.value)} />
          </label>
          <label htmlFor={ids.from} className="grid gap-1 text-label text-ink">Where it comes from
            <select id={ids.from} className={field} value={from} onChange={(e) => setFrom(e.target.value)}>{FROM.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}</select>
          </label>
          {from !== 'person' && (
            <label htmlFor={ids.source} className="grid gap-1 text-label text-ink">Which file, and where in it
              <input id={ids.source} className={field} list={ids.files} value={source} maxLength={200} required placeholder="For example: policy.pdf, page 4" onChange={(e) => setSource(e.target.value)} />
              <datalist id={ids.files}>{files.map((f) => <option key={f} value={f} />)}</datalist>
            </label>
          )}
          <label htmlFor={ids.quote} className="grid gap-1 text-label text-ink">The exact words, or a short note
            <textarea id={ids.quote} className={`${field} resize-y`} rows={2} maxLength={500} required value={quote} onChange={(e) => setQuote(e.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={primary} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
            <button type="button" className={secondary} onClick={() => setOpen(false)}>Close</button>
          </div>
        </form>
      )}
    </section>
  );
}
