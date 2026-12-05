import { ArrowRightLeft, BookOpen, Folders, Plus, Settings, Users } from 'lucide-react';
import { AgentChip } from './AgentChip';
import { CostChip } from './CostChip';
import { UserMenu } from './UserMenu';
import { useAccess } from '../hooks/useAccess';
import { useConfig } from '../hooks/useConfig';
import type { Route } from '../hooks/useRoute';

/** `engine` is the engine a destination belongs to: it is shown only while that engine is (ORKEST_ENGINES), so a Temporal demo has no migration link. */
const ITEMS: { href: string; label: string; icon: typeof Folders; on: (r: Route) => boolean; engine?: string; adminOnly?: boolean }[] = [
  { href: '#/', label: 'Projects', icon: Folders, on: (r) => r.name === 'projects' || r.name === 'project' },
  { href: '#/new', label: 'New project', icon: Plus, on: (r) => r.name === 'new' },
  { href: '#/migration', label: 'Migration', icon: ArrowRightLeft, on: (r) => r.name === 'migration' || r.name === 'pega', engine: 'migration' },
  { href: '#/people', label: 'People', icon: Users, on: (r) => r.name === 'people', adminOnly: true },
  { href: '#/settings', label: 'Settings', icon: Settings, on: (r) => r.name === 'settings' },
  { href: '#/guide', label: 'Guide', icon: BookOpen, on: (r) => r.name === 'guide' },
];

/** The mark: the Orkest AI icon. It is decorative here: the link around it carries the name. */
function Mark() {
  return <img src="/Orkest-AI-icon.png" width={32} height={32} alt="" aria-hidden="true" className="h-8 w-8 shrink-0 object-contain" />;
}

/** The one top bar: the brand, the four destinations as pills, and the company logo. It frees the full width for the work. */
export function TopNav({ route }: { route: Route }) {
  const { hasEngine, engines } = useConfig();
  const { isAdmin } = useAccess();
  // Until the engine list has loaded the migration link waits, so it never flashes up in a mode that hides it.
  const items = ITEMS.filter((i) => (i.adminOnly !== true || isAdmin) && (i.engine === undefined || (engines.length > 0 && hasEngine(i.engine))));
  return (
    <header className="sticky top-0 z-40 shrink-0 border-b border-rule bg-ground/85 backdrop-blur-md">
      <div className="flex h-14 items-center gap-2 px-3 sm:gap-6 sm:px-6 lg:px-8">
        <a href="#/" aria-label="Orkest AI Studio home" className="group flex shrink-0 items-center gap-2.5">
          <Mark />
          <span className="font-display text-[1.0625rem] font-semibold leading-none tracking-tight text-ink">
            <span className="hidden sm:inline">Orkest AI</span> <span className="hidden font-medium text-haze xl:inline">Studio</span>
          </span>
        </a>
        <nav aria-label="Main" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {items.map(({ href, label, icon: Icon, on }) => {
            const active = on(route);
            return (
              <a
                key={href} href={href} title={label === 'Settings' && !isAdmin ? 'Settings (view only)' : label} aria-current={active ? 'page' : undefined}
                className={`inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-1.5 text-label font-medium transition-colors min-[400px]:px-2 sm:px-3.5 ${active ? 'bg-surface text-ink shadow-[inset_0_0_0_1px_var(--rule)]' : 'text-haze hover:bg-raised hover:text-ink'}`}
              >
                <Icon size={16} aria-hidden="true" className={active ? 'text-course' : undefined} />
                <span className={active ? 'hidden sm:inline' : 'hidden xl:inline'}>{label}</span>
              </a>
            );
          })}
        </nav>
        <AgentChip />
        <CostChip route={route} />
        <UserMenu />
        <img src="/truviq-logo.png" alt="Truviq Systems" className="h-5 w-auto shrink-0 opacity-90 min-[400px]:h-6 sm:h-8" />
      </div>
    </header>
  );
}
