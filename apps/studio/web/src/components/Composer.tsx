import { EllipsisVertical, Paperclip, RotateCcw, Send, Square } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { Engine, EngineChoice, SendChoice } from '../../../shared/types';
import { useConfig } from '../hooks/useConfig';
import { reportsOf, useDocumentChecks } from '../hooks/useDocumentChecks';
import { usePreview } from '../hooks/usePreview';
import { composerKey } from '../state/pages';
import { resetPrefix, useStored } from '../state/store';
import { primary, secondary } from '../lib/ui';
import { COMPOSER, remainingNotice } from '../lib/composerConfig';
import { ConfirmDialog } from './ConfirmDialog';
import { FileList } from './FileList';
import { FilePreview } from './FilePreview';
import { BuildOptionsDialog } from './BuildOptionsDialog';
import { OptionDialog } from './OptionDialog';

interface Props {
  /** The engine this project already uses, or null before the first run. */
  /** A Pega to Camunda project: the chat is a read-only Q&A on its graph, with no build wording and no requirements upload. */
  pega?: boolean;
  engine: Engine | null;
  busy: boolean;
  /** Sends the message. The choice is given only when the person answered the question for an engine that has versions or an agentic option. */
  onSend: (text: string, engine: EngineChoice, choice?: SendChoice) => Promise<void>;
  onStop: () => void;
  /** Starts the conversation over. Rejects with a readable message when it cannot. */
  onClear: () => Promise<void>;
  /** Adds checked files to the project as requirements. `acknowledged` names the warned files the person chose to use anyway. */
  onAddFiles: (files: File[], acknowledged: string[]) => Promise<void>;
  /** What the unsent text and the files waiting to be added are kept under (the project's slug), so they survive leaving the page. */
  draftKey?: string;
  /** One line shown above the box (and read out) while the message has a special meaning, for example when it answers an approval. */
  hint?: string;
}

const NO_FILES: File[] = [];

export function Composer({ pega = false, engine, busy, onSend, onStop, onClear, onAddFiles, draftKey = 'default', hint }: Props) {
  const [text, setText] = useStored(composerKey(draftKey, 'text'), '', { persist: true });
  const { engines, engineName, selectedAgent, agentName } = useConfig();
  // Only a server that says nothing is chosen blocks sending; until it answers the box works as before.
  const needsAgent = selectedAgent === null;
  // A project that has its own page (a migration) is not given requirements documents.
  const ownPage = engine !== null && engines.find((e) => e.id === engine)?.ownPage === true;
  // A project made before the New project page recorded its engine uses the first engine shown; before the registry has loaded, the pipeline's router decides.
  const buildEngine = engines.find((e) => !e.ownPage && !e.startsFrom);
  const choice: EngineChoice = buildEngine?.id ?? 'auto';
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [asking, setAsking] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const requirementsInput = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  // Files chosen to add wait here, with their check results, until the person adds or cancels them.
  const [adding, setAdding] = useStored<File[] | null>(composerKey(draftKey, 'adding'), null);
  const [addingNow, setAddingNow] = useState(false);
  const checks = useDocumentChecks({ requirements: adding ?? [], organization: [] }, undefined, composerKey(draftKey, 'checks'));
  const preview = usePreview(adding ?? NO_FILES, composerKey(draftKey, 'preview'));
  /** Drops the files waiting to be added, with their checks and preview; the unsent text stays. */
  const forgetAdding = () => ['adding', 'checks', 'preview'].forEach((field) => resetPrefix(composerKey(draftKey, field)));
  const addButton = useRef<HTMLButtonElement>(null);
  // While a run goes, only the message box, Send and Stop remain, so the conversation gets the height back.
  const compact = busy;
  const labelId = useId();

  // Only an engine the project does not have yet needs the question; one it has already kept its answer.
  // A Pega project's chat takes no engine, version or agentic choice (the server ignores them), so asking would repeat on every message and record nothing.
  const chosenEngine = engine === null && !pega ? buildEngine : undefined;
  const versions = chosenEngine?.versions ?? [];
  const agentic = chosenEngine?.agentic ?? null;
  const question = agentic !== null ? 'build' : versions.length > 0 ? 'version' : null;

  async function submit(answer?: string | SendChoice) {
    const body = text.trim();
    if (body === '' || sending || needsAgent) return;
    if (answer === undefined && question !== null) return setAsking(true);
    setSending(true);
    setError(null);
    try {
      const sendChoice: SendChoice | undefined = answer === undefined ? undefined : typeof answer === 'object' ? answer : { engineVersion: answer };
      await (sendChoice === undefined ? onSend(body, engine ?? choice) : onSend(body, engine ?? choice, sendChoice));
      setText('');
      setAsking(false);
      box.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send your message.');
    } finally {
      setSending(false);
    }
  }

  async function clear() {
    setClearing(true);
    setClearError(null);
    try {
      await onClear();
      resetPrefix(composerKey(draftKey, ''));
      setConfirming(false);
    } catch (e) {
      setClearError(e instanceof Error ? e.message : 'Could not clear the session.');
    } finally {
      setClearing(false);
    }
  }

  // The files are copied out and the input emptied at once, so the same file can be chosen again.
  function attach(input: HTMLInputElement) {
    const picked = [...(input.files ?? [])];
    input.value = '';
    if (picked.length === 0) return;
    setError(null);
    setAdding((current) => {
      const existing = current ?? [];
      return [...existing, ...picked.filter((f) => !existing.some((e) => e.name === f.name && e.size === f.size))];
    });
  }

  async function addChecked() {
    if (!adding || !checks.canContinue || addingNow) return;
    setAddingNow(true);
    setError(null);
    try {
      await onAddFiles(adding, checks.acknowledgedNames);
      addButton.current?.focus();
      forgetAdding();
    } catch (e) {
      const refused = reportsOf(e);
      if (refused) checks.refresh(refused);
      setError(e instanceof Error ? e.message : 'Could not add those files.');
    } finally {
      setAddingNow(false);
    }
  }

  // The box grows with the text up to a cap, then scrolls inside; it returns to its starting height when the text is cleared.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = '';
    el.style.overflowY = '';
    const cap = compact ? COMPOSER.compactMaxHeightPx : COMPOSER.maxHeightPx;
    el.style.height = 'auto';
    const wanted = el.scrollHeight;
    // Without layout (scrollHeight 0) the rows decide the height.
    if (wanted === 0) {
      el.style.height = '';
      return;
    }
    el.style.height = `${Math.min(wanted, cap)}px`;
    // A scroll bar shows only once the text is taller than the cap.
    el.style.overflowY = wanted > cap ? 'auto' : 'hidden';
  }, [text, compact]);

  const remaining = remainingNotice(text.length);

  const stopButton = (
    <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={onStop}>
      <Square size={13} aria-hidden="true" /> Stop
    </button>
  );
  const sendButton = (
    <button type="submit" disabled={text.trim() === '' || sending || needsAgent} aria-keyshortcuts="Enter" className={`${primary} !shadow-none inline-flex shrink-0 items-center gap-2`}>
      <Send size={15} aria-hidden="true" /> Send
    </button>
  );

  return (
    <form
      className={`border-t border-rule bg-surface px-4 ${compact ? 'py-2' : 'py-3'}`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {!compact && (
      <div className="relative mb-1 flex items-center justify-between gap-3">
        {hint ? <p role="status" className="m-0 text-small text-ink">{hint}</p> : <p className="m-0 text-small text-haze">{pega ? 'Ask about this Pega project' : engine === null ? `Building with ${engineName(choice)}` : ownPage ? `${engineName(engine)} project` : `Building with ${engineName(engine)}`}</p>}
        <button
          type="button" aria-label="Chat options" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}
          onKeyDown={(e) => { if (e.key === 'Escape') setMenuOpen(false); }}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-[10px] text-haze transition-colors hover:bg-raised hover:text-ink"
        >
          <EllipsisVertical size={16} aria-hidden="true" />
        </button>
        {menuOpen && (
          <div role="menu" aria-label="Chat options" className="absolute right-0 top-full z-10 mt-1 min-w-48 rounded-[10px] border border-rule bg-surface p-1 shadow-[0_8px_24px_-12px_rgb(37_31_25/0.4)]" onKeyDown={(e) => { if (e.key === 'Escape') setMenuOpen(false); }}>
            <button
              type="button" role="menuitem" autoFocus
              onClick={() => { setMenuOpen(false); setClearError(null); setConfirming(true); }}
              title="Forget this conversation and start a new one"
              className="flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-label text-ink hover:bg-raised"
            >
              <RotateCcw size={14} aria-hidden="true" /> Clear session
            </button>
          </div>
        )}
      </div>
      )}
      <ConfirmDialog
        open={confirming} title="Clear this session?" confirmLabel="Yes, clear session" cancelLabel="No, keep it"
        working={clearing} workingLabel="Clearing…" error={clearError} onConfirm={() => void clear()} onCancel={() => setConfirming(false)}
      >
        <p className="m-0">The chat is removed and {agentName} starts fresh, with no memory of this conversation.</p>
        <p className="m-0 mt-2">Your files, plans and progress are kept.</p>
      </ConfirmDialog>

      {question === 'build' && agentic !== null ? (
        <BuildOptionsDialog
          open={asking} engineName={engineName(choice)} versions={versions} defaultVersion={chosenEngine?.defaultVersion ?? null} agentic={agentic}
          working={sending} error={asking ? error : null}
          onStart={(picked) => void submit(picked)} onCancel={() => { setAsking(false); setError(null); }}
        />
      ) : (
        <OptionDialog
          open={asking} title={`Which ${engineName(choice)} version?`} groupLabel={`${engineName(choice)} version`} options={versions} defaultId={chosenEngine?.defaultVersion ?? null}
          intro={`${engineName(choice)} builds the application for one version. The choice is kept for this project.`}
          working={sending} error={asking ? error : null}
          onStart={(version) => void submit(version)} onCancel={() => { setAsking(false); setError(null); }}
        />
      )}

      {needsAgent && (
        <p role="status" className="m-0 mb-2 text-label text-ink">
          <a href="#/settings" className="font-semibold underline underline-offset-2">Choose your coding agent in Settings</a>
          <span className="text-haze"> before sending a message.</span>
        </p>
      )}

      <div className="flex items-end gap-2">
        {!compact && !ownPage && !pega && (
          <>
            <input ref={requirementsInput} type="file" multiple hidden onChange={(e) => attach(e.target)} aria-label="Add requirement files" />
            <button
              ref={addButton} type="button" aria-label="Add requirements" title="Add requirements" onClick={() => requirementsInput.current?.click()}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-full text-haze transition-colors hover:bg-raised hover:text-ink"
            >
              <Paperclip size={17} aria-hidden="true" />
            </button>
          </>
        )}
        <label id={labelId} htmlFor={`${labelId}-box`} className="sr-only">Message to {agentName}</label>
        <div className="flex min-w-0 flex-1 items-end gap-2 rounded-[10px] border border-control bg-surface p-1.5 transition focus-within:border-course focus-within:ring-[3px] focus-within:ring-course/20">
          <textarea
            ref={box} id={`${labelId}-box`} value={text} rows={compact ? COMPOSER.compactRows : COMPOSER.minRows} maxLength={COMPOSER.maxLength} onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey) return;
              // A key that confirms an input method's text is not a send (such keys report key "Process" and never reach here as "Enter").
              if (e.nativeEvent.isComposing) return;
              e.preventDefault();
              void submit();
            }}
            placeholder={compact ? `Queue a message for ${agentName}.` : pega ? 'Ask about a workflow, step or rule.' : engine === null ? 'Say what to build.' : 'Ask or instruct.'}
            className="block min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-body text-ink placeholder:text-haze focus:outline-none"
          />
          {compact && stopButton}
          {sendButton}
        </div>
      </div>

      {error && !asking && <p role="alert" className="m-0 mt-2 text-label text-reef">{error}</p>}
      {(remaining || (!compact && !error)) && (
        <p className="m-0 mt-1 flex justify-between gap-3 text-small text-haze">
          <span>{!compact && !error ? COMPOSER.keysHint : ''}</span>
          {remaining && <span>{remaining}</span>}
        </p>
      )}

      {adding && (
        <div role="group" aria-label="Files to add" className="mt-2">
          <p className="m-0 text-label text-haze">Adding as requirements, checked first.</p>
          <FileList
            files={adding} listLabel="Files to add" view={(f) => checks.view('requirements', f)} onAcknowledge={(f, on) => checks.acknowledge('requirements', f, on)}
            onAcknowledgeEntry={(f, entryPath, on) => checks.acknowledgeEntry('requirements', f, entryPath, on)}
            onPreview={preview.toggle} previewing={preview.open}
            onRemove={(f) => {
              checks.forget('requirements', f);
              setAdding((current) => (current ? current.filter((x) => x !== f) : current));
            }}
            onEmptied={() => {
              addButton.current?.focus();
              forgetAdding();
            }}
          />
          {preview.open && <div className="mt-2"><FilePreview file={preview.open} onClose={preview.close} /></div>}
          {checks.waitingFor && <p className="m-0 mt-2 text-label text-haze">{checks.waitingFor}</p>}
          <div className="mt-2 flex gap-2">
            <button type="button" className={secondary} disabled={!checks.canContinue || addingNow} onClick={() => void addChecked()}>{addingNow ? 'Adding…' : 'Add files'}</button>
            <button type="button" className={secondary} onClick={() => { addButton.current?.focus(); forgetAdding(); }}>Cancel</button>
          </div>
        </div>
      )}

    </form>
  );
}
