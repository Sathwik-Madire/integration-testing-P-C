import { useState } from 'react';
import type { SendChoice } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { primary } from '../lib/ui';
import { BuildOptionsDialog } from './BuildOptionsDialog';

/**
 * Hands the approved plan over to the engine the project was started for: the same project becomes a build and runs the normal pipeline (workflow, backend and
 * screens). The target is fixed when the project is created; a project made before targets existed has none, and the dialog asks for it (no choice is preselected).
 * Only that engine's versions are offered, and the agentic question appears only when the engine declares it. When the build starts the project reloads as a build.
 */
export function PegaBuildPanel({ slug, target, approved, disabled = false, onStarted }: {
  slug: string; target: string | null; approved: boolean; disabled?: boolean; onStarted: () => void;
}) {
  const { pegaTargets } = useConfig();
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const chosen = pegaTargets.find((e) => e.id === (target ?? picked)) ?? null;
  const name = chosen?.label ?? null;

  if (!approved) return <p className="m-0 text-label text-haze">Approve the implementation plan first: the application is built from the approved plan.</p>;

  async function start(choice: SendChoice) {
    setWorking(true);
    setError(null);
    try {
      await api.pegaBuild(slug, choice);
      setAsking(false);
      onStarted();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not start the build. Try again.');
    } finally {
      setWorking(false);
    }
  }

  const label = target !== null ? (name === null ? 'Build' : `Build on ${name}`) : 'Build';
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={primary} disabled={disabled || pegaTargets.length === 0 || (target !== null && chosen === null)} onClick={() => { setError(null); setAsking(true); }}>{label}</button>
      <span className="text-label text-haze">Studio builds the workflow, the backend and the screens from the approved plan, in this project.</span>
      {pegaTargets.length > 0 && (
        <BuildOptionsDialog
          open={asking} engineName={name ?? 'application'} versions={chosen?.versions ?? []} defaultVersion={chosen?.defaultVersion ?? null} agentic={chosen?.agentic ?? null}
          {...(target === null ? { targets: pegaTargets.map((e) => ({ id: e.id, label: e.label })), target: picked, onTarget: setPicked } : {})}
          working={working} error={asking ? error : null} onStart={(choice) => void start(choice)} onCancel={() => { setAsking(false); setError(null); }}
        />
      )}
    </div>
  );
}
