import { useEffect, useRef, useState } from 'react';
import { GuideContent } from './components/guide/GuidePage';
import { MigrationPage } from './components/MigrationPage';
import { NewProject } from './components/NewProject';
import { PegaGraphViewer } from './components/PegaGraphViewer';
import { UsagePage } from './components/UsagePage';
import { MigrationTabs, PegaPage } from './components/PegaPage';
import { PageHeaderSlot } from './components/PageHeader';
import { PeoplePage } from './components/PeoplePage';
import { PersonNotice } from './components/PersonNotice';
import { ProjectsPage } from './components/ProjectsPage';
import { SettingsPage } from './components/SettingsPage';
import { TopNav } from './components/TopNav';
import { ViewerPage } from './components/ViewerPage';
import { Workspace } from './components/Workspace';
import { useConfig } from './hooks/useConfig';
import { useRoute } from './hooks/useRoute';
import { useScrollMemory } from './hooks/useScrollMemory';

const TITLES = { projects: 'Projects', new: 'New project', settings: 'Settings', people: 'People', guide: 'Guide', migration: 'Migration', pega: 'Pega → Camunda', usage: 'Token and cost', graph: 'Graph', project: 'Project', view: 'Output' } as const;

type Route = ReturnType<typeof useRoute>;

function renderRoute(route: Route, migrationShown: boolean, migrationLoading: boolean) {
  switch (route.name) {
    case 'project':
      return <Workspace key={route.slug} slug={route.slug} />;
    case 'new':
      return <NewProject />;
    case 'settings':
      return <SettingsPage />;
    case 'people':
      return <PeoplePage />;
    case 'guide':
      return <GuideContent section={route.section} />;
    case 'usage':
      return <UsagePage slug={route.slug} />;
    case 'pega':
      return <><MigrationTabs active="pega" /><PegaPage /></>;
    case 'migration':
      if (migrationShown) return <><MigrationTabs active="c7" /><MigrationPage /></>;
      return migrationLoading ? null : <ProjectsPage />;
    default:
      return <ProjectsPage />;
  }
}

export function App() {
  const route = useRoute();
  const { engines, hasEngine } = useConfig();
  // The migration page is a Camunda feature: a link to it while Camunda is switched off (ORKEST_ENGINES) shows the project list instead.
  const migrationShown = hasEngine('migration');
  const migrationLoading = engines.length === 0;
  const main = useRef<HTMLElement>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  // A long page is shown again where it was left.
  useScrollMemory(main, route.name === 'project' ? `project/${route.slug}` : route.name);
  useEffect(() => {
    document.title = `${TITLES[route.name]} · Orkest AI Studio`;
  }, [route]);

  if (route.name === 'graph') return <PegaGraphViewer slug={route.slug} />;
  if (route.name === 'view') return <ViewerPage slug={route.slug} path={route.path} />;

  return (
    <div className="flex h-dvh flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-full focus:bg-course focus:px-4 focus:py-2 focus:text-course-ink">
        Skip to content
      </a>
      <TopNav route={route} />
      <PersonNotice />
      {/* Each page puts its title and actions here (see PageHeader), under the navigation. */}
      <div className="shrink-0 border-b border-rule bg-surface has-[>div:empty]:hidden">
        <div ref={setHeaderSlot} className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 ${route.name === 'project' ? 'px-4 sm:px-6 lg:px-8' : 'mx-auto w-full max-w-[1320px] px-4 sm:px-6 lg:px-10 2xl:px-16'}`} />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <main ref={main} id="main" className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div key={route.name === 'project' ? `project/${route.slug}` : route.name} className="page-enter h-full">
          <PageHeaderSlot.Provider value={headerSlot}>
          {renderRoute(route, migrationShown, migrationLoading)}
          </PageHeaderSlot.Provider>
          </div>
        </main>
      </div>
    </div>
  );
}
