import { CircleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AgenticChoice, AgenticProvider } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { primary, secondary } from '../lib/ui';
import { NOTHING_TO_SAVE, problemWith, ProviderEditor, saveBlocker } from './ModelProviders';

/** The providers of a choice in order: the list when there is one, else the single main provider an older choice holds. */
export function providersOf(choice: AgenticChoice | null | undefined): AgenticProvider[] {
  if (!choice?.enabled) return [];
  return choice.providers && choice.providers.length > 0 ? choice.providers : [{ provider: choice.provider, model: choice.model, secretName: choice.secretName, ...(choice.baseUrl ? { baseUrl: choice.baseUrl } : {}) }];
}

/**
 * The model providers a project's AI agent uses, in order, read only; "Change for the next run" opens the same editor Settings has.
 * Nothing is applied now: the next message tells the coding agent, which updates the project's settings and what is built from them.
 */
export function ProjectProviders({ slug, agentic, onChanged }: { slug: string; agentic: AgenticChoice | null | undefined; onChanged: () => void }) {
  const { engines } = useConfig();
  const options = engines.find((e) => e.agentic)?.agentic?.providers ?? [];
  const current = providersOf(agentic);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<AgenticProvider[]>(current);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signature = JSON.stringify(current);

  // A change made elsewhere (another tab, the agent) replaces a draft nobody has started.
  useEffect(() => {
    if (!editing) setDraft(current);
  }, [signature, editing]);

  if (current.length === 0) return null;
  const label = (id: string) => options.find((o) => o.id === id)?.label ?? id;
  const problems = draft.map((p) => problemWith(p, draft, []));
  const blocked = problems.some((p) => p !== null);
  const unchanged = JSON.stringify(draft) === signature;
  const why = saving ? null : saveBlocker(draft, problems) ?? (unchanged ? NOTHING_TO_SAVE : null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await api.setProjectProviders(slug, draft);
      setEditing(false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not change the model providers.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Model providers" className="basis-full">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="m-0 text-label font-semibold text-ink">Model providers</h2>
        <ol className="m-0 flex list-none flex-wrap gap-x-4 gap-y-0.5 p-0 text-small text-haze">
          {current.map((p, i) => <li key={p.secretName}>{`${i === 0 ? 'Main' : `Backup ${i}`}: ${label(p.provider)}, ${p.model}`}</li>)}
        </ol>
        {!editing && <button type="button" className="text-small text-ink underline underline-offset-4 hover:text-course" onClick={() => setEditing(true)}>Change for the next run</button>}
      </div>
      {editing && (
        <div className="mt-3 rounded-[10px] bg-raised px-4 py-3">
          <p className="m-0 max-w-prose text-label">
            Takes effect at your next message: your coding agent updates this project's providers and rebuilds what depends on them. Studio keeps names only; keys stay in your environment.
          </p>
          <div className="mt-3">
            <ProviderEditor providers={draft} onChange={(next) => { setDraft(next); setError(null); }} options={options} minRows={1} addLabel="Add a backup provider" />
          </div>
          {error && <p role="alert" className="m-0 mt-3 inline-flex items-center gap-1.5 text-label text-reef"><CircleAlert size={15} aria-hidden="true" /> {error}</p>}
          {why && <p id="project-providers-why" className="m-0 mt-3 max-w-prose text-label text-haze">{why}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button type="button" className={primary} disabled={blocked || saving || unchanged} aria-describedby={why ? 'project-providers-why' : undefined} onClick={() => void save()}>{saving ? 'Saving…' : 'Use this order for the next run'}</button>
            <button type="button" className={secondary} disabled={saving} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}
