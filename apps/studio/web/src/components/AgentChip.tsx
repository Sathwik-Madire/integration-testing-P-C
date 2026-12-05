import { Bot, ShieldAlert } from 'lucide-react';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { modelLabelFrom } from '../hooks/useModelLabel';
import { useCachedQuery } from '../state/query';
import type { AgentModelList } from '../../../shared/types';

/** The same key the Settings page saves under, so a change made there shows up here at once. */
const SETTINGS_KEY = 'settings';

/**
 * The coding agent (CLI), its model and its effort, in the top bar on every screen. Unlike tokens and cost, which belong to one project,
 * this is the same everywhere, so it is always shown. Click to change it. Nothing here is written into the page: the model is the one
 * chosen in Settings, or else the one the CLI itself reports as current, shown by the name the CLI's own catalog gives it. When neither
 * is known no model is shown rather than a guess.
 */
export function AgentChip() {
  const { agents } = useConfig();
  const settings = useCachedQuery(SETTINGS_KEY, api.settings).data ?? null;
  const agentId = settings?.agentId ?? null;
  const catalog = useCachedQuery<AgentModelList>(agentId ? `agent-models:${agentId}` : null, async () => api.agentModels(agentId as string)).data;
  if (settings === null) return null;
  const agent = agents.find((a) => a.id === settings.agentId);
  const effort = settings.effort ? `${settings.effort.charAt(0).toUpperCase()}${settings.effort.slice(1)}` : null;
  const modelId = settings.model || catalog?.current || '';
  const model = modelId ? modelLabelFrom(catalog, modelId) : null;
  const detail = [model, effort ? `${effort} effort` : null].filter(Boolean).join(' · ');
  const name = agent?.label ?? settings.agentId;
  const label = settings.agentId === null ? 'No coding agent chosen' : detail ? `${name}: ${detail}` : `${name}`;
  return (
    <>
    <a
      href="#/settings" aria-label={`Coding agent in use: ${label}. Open Settings to change it.`} title={`${label}. Click to change it in Settings.`}
      className={`inline-flex h-9 min-w-9 max-w-[22rem] shrink items-center justify-center md:min-w-[7rem] gap-2 rounded-full border bg-surface px-2 md:px-3 text-label text-ink transition-colors hover:border-ink ${settings.agentId === null ? 'border-reef' : 'border-rule'}`}
    >
      <Bot size={16} aria-hidden="true" className={settings.agentId === null ? 'shrink-0 text-reef' : 'shrink-0 text-course'} />
      {settings.agentId === null ? (
        <span className="truncate font-medium">No coding agent · choose one</span>
      ) : (
        <>
          <span className="hidden shrink-0 font-medium md:inline">{name}</span>
          {detail && <span className="hidden min-w-0 truncate text-haze lg:inline" data-testid="agent-model">{detail}</span>}
        </>
      )}
    </a>
    {settings.allowUnprotectedRuns === true && (
      <a
        href="#/settings" title="Runs outside the protected environment are allowed. Approvals are verified only inside the protected environment. Open Settings to turn this off."
        className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-reef bg-surface px-2 text-label text-reef"
      >
        <ShieldAlert size={16} aria-hidden="true" className="shrink-0" />
        <span className="hidden md:inline">Unprotected runs allowed</span>
        <span className="sr-only md:hidden">Unprotected runs allowed</span>
      </a>
    )}
    </>
  );
}
