import { resetPrefix, resetSlice } from './store';

/** The keys each page keeps its draft under. A page's whole draft is dropped by resetting its prefix. */
export const NEW_PROJECT = 'new/';
export const MIGRATION = 'migration/';
export const SETTINGS_DRAFT = 'settings/draft';
/** A custom connector the person asked to create from a connector step in the chat: Settings > Connectors opens a new template with it. Memory only. */
export const CONNECTOR_PREFILL = 'connectors/prefill';
/** Unsaved model-provider rows: names, models and addresses only. Memory only, because the store refuses to write a field called secretName to storage. */
export const PROVIDERS_DRAFT = 'settings/providers';
export const composerKey = (slug: string, field: string) => `composer/${slug}/${field}`;
export const workspaceKey = (slug: string) => `workspace/${slug}`;

/** Drops everything kept for one project, after it is deleted. */
export function forgetProject(slug: string): void {
  resetPrefix(`composer/${slug}/`);
  resetSlice(workspaceKey(slug));
}

/** The Organization Artifacts ticked for a new project, as `group/name`. Null until the person (or a "Create a project with these artifacts" button) chooses: then every item is ticked. */
export const NEW_PROJECT_ORGANIZATION = `${NEW_PROJECT}organization`;
