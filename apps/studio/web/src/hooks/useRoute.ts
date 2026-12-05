import { useEffect, useState } from 'react';

export type Route = { name: 'projects' } | { name: 'new' } | { name: 'settings' } | { name: 'people' } | { name: 'guide'; section?: string } | { name: 'migration' } | { name: 'pega' } | { name: 'usage'; slug: string } | { name: 'graph'; slug: string } | { name: 'project'; slug: string } | { name: 'view'; slug: string; path: string };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '');
  if (path === '/new') return { name: 'new' };
  if (path === '/settings') return { name: 'settings' };
  if (path === '/people') return { name: 'people' };
  if (path === '/migration') return { name: 'migration' };
  const guide = /^\/guide(?:\/([a-z0-9-]+))?$/.exec(path);
  if (guide) return guide[1] ? { name: 'guide', section: guide[1] } : { name: 'guide' };
  const graphTab = /^\/graph\/([a-z0-9-]+)$/.exec(path);
  if (graphTab) return { name: 'graph', slug: graphTab[1] };
  const usage = /^\/usage\/([a-z0-9-]+)$/.exec(path);
  if (usage) return { name: 'usage', slug: usage[1] };
  if (path === '/migration/pega') return { name: 'pega' };
  // An older link to a Pega project's own page opens the project, where its steps and chat are.
  const oldPega = /^\/migration\/pega\/([a-z0-9-]+)$/.exec(path);
  if (oldPega) return { name: 'project', slug: oldPega[1] };
  const view = /^\/view\/([a-z0-9-]+)\/(.+)$/.exec(path);
  if (view) {
    try {
      return { name: 'view', slug: view[1], path: decodeURIComponent(view[2]) };
    } catch {
      return { name: 'projects' };
    }
  }
  const project = /^\/p\/([a-z0-9-]+)$/.exec(path);
  return project ? { name: 'project', slug: project[1] } : { name: 'projects' };
}

/** Hash routing keeps every page a plain link, works from the server's static files, and needs no library. */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

/** The address of one output on a page of its own. */
export const viewHref = (slug: string, path: string) => `#/view/${slug}/${encodeURIComponent(path)}`;
