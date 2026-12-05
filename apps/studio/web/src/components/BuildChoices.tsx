import { useEffect, useId, useRef } from 'react';
import { api } from '../api/client';
import { defaultRows, firstRow, toProvider, toRow, untouched, type BuildDraft, type BuildView } from '../lib/buildChoices';
import { field } from '../lib/ui';
import { MAX_PROVIDERS, ProviderEditor } from './ModelProviders';

interface Props {
  draft: BuildDraft;
  view: BuildView;
  onChange: (next: (current: BuildDraft) => BuildDraft) => void;
}

/** The id of the sentence that says why a Yes is not complete, so the Create button can point to it. */
export const AGENT_REASON_ID = 'new-project-agent-reason';

const label = 'mb-1 block text-label text-ink';
const note = 'm-0 mt-1 text-label text-haze';

/**
 * The build options of the project: which engine (only when more than one is shown), then the questions the registry declares for it (its version, whether the workflow is
 * agentic). Nothing here names the engine; its label comes from the registry.
 * A Yes shows the providers, prefilled from the default list saved in Settings. A key is typed only in the model picker, used once
 * to list models and cleared; it never reaches this page's state.
 */
export function BuildChoices({ draft, view, onChange }: Props) {
  const ids = { title: useId(), engine: useId(), version: useId(), agent: useId() };
  const { engine } = view;

  // A version below the agentic minimum hides the question and builds the normal workflow: a Yes turns back into a No.
  useEffect(() => {
    if (draft.agent && view.agentBlocked !== null) onChange((d) => ({ ...d, agent: false }));
  }, [draft.agent, view.agentBlocked, onChange]);

  // A Yes starts with one empty main provider, then the default list saved in Settings replaces it unless the person already started typing.
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!engine || !view.agent || draft.rows.length > 0) return;
    onChange((d) => (d.rows.length > 0 ? d : { ...d, rows: firstRow(engine) }));
  }, [engine, view.agent, draft.rows.length, onChange]);
  useEffect(() => {
    if (!engine || !view.agent || asked.current === engine.id || typeof api.modelProviders !== 'function') return;
    asked.current = engine.id;
    api.modelProviders().then(
      (info) => {
        const rows = defaultRows(info.providers, engine);
        if (rows.length > 0) onChange((d) => (d.rows.length === 0 || untouched(d.rows, engine) ? { ...d, rows } : d));
      },
      () => undefined,
    );
  }, [engine, view.agent, onChange]);

  return (
    <section aria-labelledby={ids.title} className="min-w-0">
      <h2 id={ids.title} className="m-0 text-section font-semibold">{engine ? `${engine.label} options` : 'Build options'}</h2>
      <p className={note}>The choices are kept for this project. Your coding agent will not ask them again.</p>

      <div className="mt-3 grid max-w-2xl gap-x-4 gap-y-4 sm:grid-cols-2">
        {/* Only when more than one engine is shown (ORKEST_ENGINES lists several, or all); with one there is nothing to choose. */}
        {engine && view.engines.length > 1 && (
          <div>
            <label htmlFor={ids.engine} className={label}>Build with</label>
            <select id={ids.engine} value={engine.id} onChange={(e) => onChange((d) => ({ ...d, engineId: e.target.value, agent: false, rows: [] }))} className={field}>
              {view.engines.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
            </select>
          </div>
        )}

        {engine && engine.versions.length > 0 && (
          <div>
            <label htmlFor={ids.version} className={label}>{engine.label} version</label>
            <select id={ids.version} value={view.version ?? ''} onChange={(e) => onChange((d) => ({ ...d, version: e.target.value }))} className={field}>
              {view.version === null && <option value="" disabled>Select engine / version</option>}
              {engine.versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
            </select>
          </div>
        )}

        {engine && view.asksAgent && view.agentBlocked === null && (
          <div className="sm:col-span-2">
            <label htmlFor={ids.agent} className={label}>Should the workflow be agentic?</label>
            <select
              id={ids.agent} value={view.agent ? 'yes' : 'no'} aria-describedby={`${ids.agent}-note`} className={`${field} sm:max-w-[calc(50%-0.5rem)]`}
              onChange={(e) => onChange((d) => ({ ...d, agent: e.target.value === 'yes' }))}
            >
              <option value="no">No, a normal workflow</option>
              <option value="yes">Yes, add an AI agent</option>
            </select>
            <p id={`${ids.agent}-note`} role="note" className={`${note} max-w-prose`}>
              Yes adds an AI agent to the workflow and uses the agent skills. No keeps the normal flow.
            </p>
          </div>
        )}
      </div>

      {engine && view.agent && draft.rows.length > 0 && (
        <div className="mt-5 border-t border-rule pt-4">
          <h3 className="m-0 text-body font-semibold text-ink">AI providers</h3>
          <p className={`${note} max-w-prose`}>
            The first is the main provider; up to {MAX_PROVIDERS - 1} backups follow. The workflow switches to the next one when a provider runs out of quota, so it keeps running; if every provider is spent it waits and tries again.
          </p>
          <div className="mt-3">
            <ProviderEditor
              providers={draft.rows.map(toProvider)} options={engine.agentic?.providers ?? []} max={MAX_PROVIDERS} minRows={1} addLabel="Add a backup provider"
              onChange={(next) => onChange((d) => ({ ...d, rows: next.map(toRow) }))}
            />
          </div>
          {view.reason && <p id={AGENT_REASON_ID} role="note" className="m-0 mt-3 text-label text-lantern">{view.reason}</p>}
        </div>
      )}
    </section>
  );
}
