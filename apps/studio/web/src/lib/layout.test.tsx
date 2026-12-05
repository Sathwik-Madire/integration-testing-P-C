// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  limits: vi.fn(), suggestTitle: vi.fn(), checkDocuments: vi.fn(), config: vi.fn(), projects: vi.fn(),
  checkMigrationSource: vi.fn(), checkMigrationName: vi.fn(), checkMigrationFiles: vi.fn(),
}));
vi.mock('../api/client', () => ({ api }));

import { MigrationPage } from '../components/MigrationPage';
import { NewProject } from '../components/NewProject';
import { ProjectsPage } from '../components/ProjectsPage';
import { readFileSync } from 'node:fs';
import { formWithHelp, pageShell } from './ui';

beforeEach(() => {
  vi.clearAllMocks();
  api.limits.mockResolvedValue({ extensions: ['.pdf'], organizationExtensions: {}, migrationExtensions: ['.bpmn'], maxFiles: 5, maxLibraryFiles: 100, maxFileMb: 25 });
  api.suggestTitle.mockResolvedValue({ title: null });
  api.checkDocuments.mockResolvedValue({ requirements: [], organization: [] });
  api.checkMigrationFiles.mockResolvedValue({ requirements: [], organization: [] });
  api.config.mockResolvedValue({ engines: [{ id: 'migration', label: 'Migration', runtimes: [], versions: [{ id: '8.9', label: '8.9' }], defaultVersion: '8.9', ownPage: true }], agents: [], selectedAgent: 'claude' });
  api.projects.mockResolvedValue([]);
});

/** The element that holds a page's own padding, found from its title. */
const shellOf = (heading: HTMLElement) => heading.closest('[data-page]') as HTMLElement;

describe('page layout contract', () => {
  it('is a centred column capped at 1320px, with phone-first gutters', () => {
    expect(pageShell).toMatch(/\bw-full\b/);
    expect(pageShell).toMatch(/\bpx-4\b/);
    expect(pageShell).toMatch(/max-w-\[1320px\]/);
    expect(pageShell).toMatch(/\bmx-auto\b/);
  });

  it('puts the form beside its help only from the lg breakpoint', () => {
    expect(formWithHelp).toMatch(/\blg:grid-cols-/);
    expect(formWithHelp).not.toMatch(/(^|\s)grid-cols-/);
  });

  it.each([
    ['Projects', () => render(<ProjectsPage />), 'Projects'],
    ['New project', () => render(<NewProject />), 'New project'],
    ['Migrate to Camunda 8', () => render(<MigrationPage />), 'Migrate to Camunda 8'],
  ])('%s sits in the shared page column', async (_name, mount, title) => {
    mount();
    const shell = shellOf(await screen.findByRole('heading', { level: 1, name: title }));
    expect(shell).toHaveClass('w-full', 'px-4', 'mx-auto');
  });
});

/** Class contracts for the wide-screen layout: cheap to keep, and they say what the browser run was checked against. */
describe('wide-screen layout contracts', () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

  it('keeps the Settings Save row at the bottom of the screen', () => {
    expect(source('../components/SettingsPage.tsx')).toMatch(/sticky bottom-0 z-10[^"]*bg-ground/);
  });

  it('sizes provider rows by their own width, so they fit a half column, a full row and a dialog', () => {
    const rows = source('../components/ModelProviders.tsx');
    expect(rows).toMatch(/@container border-t/);
    expect(rows).toMatch(/@lg:grid-cols-2 @4xl:grid-cols-4/);
    expect(rows).toMatch(/auto-fill,minmax\(min\(100%,40rem\),1fr\)/);
  });

  it('gives the outputs plate the whole width on its own screen and lets the chat fill its screen', () => {
    expect(source('../components/OutputsPlate.tsx')).toMatch(/@container relative min-h-0 flex-1/);
    expect(source('../components/Workspace.tsx')).toMatch(/id="screen-chat-panel"[^>]*w-full/);
  });

  it('puts test scenarios in two columns once the plate is wide', () => {
    expect(source('../components/outputs/TestsView.tsx')).toMatch(/aria-label={title} className="[^"]*@3xl:grid-cols-2/);
  });
});
