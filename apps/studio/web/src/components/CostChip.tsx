import { Coins } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useCost } from '../hooks/useCost';
import type { Route } from '../hooks/useRoute';

/** The project a route is about. Pages with none (Projects, New project, Migration, Settings) show no chip: tokens and cost belong to one project. */
export function projectOf(route: Route): string | null {
  return route.name === 'project' || route.name === 'view' || route.name === 'usage' || route.name === 'graph' ? route.slug : null;
}

export const providerOf = (model: string, agent: string): string =>
  /^claude/i.test(model) ? 'Anthropic' : /^(gpt|o\d|codex)/i.test(model) ? 'OpenAI' : /^gemini/i.test(model) ? 'Google' : agent;

export const compact = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
export const money = (v: number | null): string => (v === null ? 'price unknown' : v > 0 && v < 0.01 ? '< $0.01' : `$${v.toFixed(2)}`);

/** Provider, model, live tokens and cost of the project being viewed, in the top bar. Nothing on a page that is not about a project. Click for the full usage. */
export function CostChip({ route }: { route: Route }) {
  const slug = projectOf(route);
  const { cost } = useCost(slug ?? '', slug !== null, false);
  const [model, setModel] = useState<{ agent: string; id: string } | null>(null);
  const tokens = cost?.available ? cost.tokens.input + cost.tokens.output + cost.tokens.cacheRead + cost.tokens.cacheWrite : 0;
  useEffect(() => {
    setModel(null);
    if (!slug) return;
    let current = true;
    api.project(slug).then((d) => current && setModel(d.model ?? null), () => undefined);
    return () => { current = false; };
  }, [slug, tokens > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!slug) return null;
  // An agent that reports its model while it works (Claude Code) names it itself; for any other, the model in its usage records is used.
  const used = cost?.available ? cost.byModel?.[0]?.model : undefined;
  const shown = model ?? (used ? { agent: cost?.agents?.[0] ?? '', id: used } : null);
  const label = shown ? `${providerOf(shown.id, shown.agent)} · ${shown.id}` : 'No model yet';
  return (
    <a href={`#/usage/${slug}`} aria-label="Token and cost monitoring" title={`Token and cost for ${slug}`}
      className="inline-flex h-9 min-w-9 shrink items-center justify-center lg:min-w-[9.5rem] gap-2 rounded-full border border-rule bg-surface px-2 lg:px-3 text-label text-ink transition-colors hover:border-ink">
      <Coins size={16} aria-hidden="true" className="text-course" />
      <span className="hidden max-w-[16rem] truncate text-haze min-[1700px]:inline">{label}</span>
      <span aria-live="off" className="hidden shrink-0 whitespace-nowrap font-medium lg:inline">{cost?.available ? `${compact(tokens)} tok · ${money(cost.usd)}${cost.usd !== null && cost.byModel?.some((m) => m.usd === null) ? '+' : ''}` : '– tok · –'}</span>
    </a>
  );
}
