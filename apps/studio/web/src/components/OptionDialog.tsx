import { useEffect, useId, useState } from 'react';
import type { VersionOption } from '../../../shared/types';
import { ConfirmDialog } from './ConfirmDialog';

interface Props {
  open: boolean;
  title: string;
  /** One sentence under the title saying what the choice is for and that it is kept. */
  intro: string;
  /** What the group of choices is called to a screen reader. */
  groupLabel: string;
  /** The choices the server lists. */
  options: VersionOption[];
  /** The choice that starts selected, when the server names one; the person can still change it. */
  defaultId?: string | null;
  working?: boolean;
  error?: string | null;
  onStart: (choice: string) => void;
  onCancel: () => void;
}

/**
 * Asks one question before the first run, so the agent never has to: which Camunda version. The person picks an
 * option, or accepts the preselected one.
 */
export function OptionDialog({ open, title, intro, groupLabel, options, defaultId = null, working = false, error = null, onStart, onCancel }: Props) {
  const preselected = defaultId !== null && options.some((o) => o.id === defaultId) ? defaultId : null;
  const [choice, setChoice] = useState<string | null>(preselected);
  const name = useId();

  // Each time the dialog opens the person decides afresh, starting from the default.
  useEffect(() => {
    if (open) {
      setChoice(preselected);
    }
  }, [open, preselected]);

  const ready = choice !== null;

  return (
    <ConfirmDialog
      open={open} title={title} confirmLabel="Start" cancelLabel="Cancel" affirmative
      confirmDisabled={!ready} working={working} workingLabel="Starting…" error={error}
      onConfirm={() => ready && onStart(choice as string)} onCancel={onCancel}
    >
      <p className="m-0">{intro}</p>
      <fieldset aria-label={groupLabel} className="m-0 mt-3 border-0 p-0">
        {options.map((option) => (
          <label key={option.id} className="flex cursor-pointer items-center gap-2 py-2.5 sm:py-1 text-ink has-[:disabled]:cursor-not-allowed">
            <input
              type="radio" name={name} value={option.id} checked={choice === option.id} onChange={() => setChoice(option.id)}
              className="accent-[var(--course)]"
            />
            {option.label}
          </label>
        ))}
      </fieldset>
    </ConfirmDialog>
  );
}
