// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgLibrary, OrgProjectRef } from '../../../shared/types';

const api = vi.hoisted(() => ({ organization: vi.fn(), limits: vi.fn(), checkDocuments: vi.fn(), addOrganization: vi.fn(), removeOrganization: vi.fn(), setOrganizationProjects: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class extends Error {} }));

import { OrganizationArtifacts } from './OrganizationArtifacts';

const entry = (name: string, extra = {}) => ({ name, kind: 'file' as const, fileCount: 1, size: 2048, addedAt: '2026-10-01T10:00:00Z', check: { verdict: 'ok' as const, findingIds: [] }, projects: [] as OrgProjectRef[], ...extra });
const SHOP = { slug: 'shop', name: 'Shop' };
const CLAIMS = { slug: 'claims', name: 'Claims' };
const library = (files: Partial<Record<'backend-skills' | 'frontend' | 'rules', ReturnType<typeof entry>[]>> = {}, projects: OrgProjectRef[] = []): OrgLibrary => ({
  groups: [
    { id: 'backend-skills', label: 'Backend skills', purpose: 'How backend code is written here.', files: files['backend-skills'] ?? [] },
    { id: 'frontend', label: 'Frontend', purpose: 'Design system and brand.', files: files.frontend ?? [] },
    { id: 'rules', label: 'Rules', purpose: 'Rules every stage follows.', files: files.rules ?? [] },
  ],
  projects,
});
const verdict = (v: 'ok' | 'warn' | 'block') => async (_r: File[], org: File[] = []) => ({
  requirements: [],
  organization: org.map((f) => ({ name: f.name, verdict: v, findings: v === 'ok' ? [] : [{ id: 'x', severity: v === 'warn' ? 'warn' : 'block', message: 'Reason.' }], looksLikeBrd: null })),
});
const group = (name: string) => within(screen.getByRole('group', { name }));
// What the server says each group accepts; the cards show exactly this, nothing is listed in the web app.
const TYPES = { rules: ['.md', '.yaml', '.html'], 'backend-skills': ['.md', '.sql', '.java'], frontend: ['.md', '.css', '.tsx', '.woff2'] };

beforeEach(() => {
  vi.resetAllMocks();
  api.organization.mockResolvedValue(library());
  api.limits.mockResolvedValue({ extensions: [], organizationExtensions: TYPES, maxFiles: 10, maxLibraryFiles: 100, maxFileMb: 25 });
  api.checkDocuments.mockImplementation(verdict('ok'));
});

describe('Organization Artifacts', () => {
  it('lays the three groups out as cards in a grid: one column, two from md, three from xl', async () => {
    render(<OrganizationArtifacts />);
    const groups = await screen.findAllByRole('group');
    const grid = groups[0].parentElement as HTMLElement;
    expect(grid).toHaveClass('grid', 'md:grid-cols-2', 'xl:grid-cols-3');
    expect(grid.className).not.toMatch(/(^|\s)grid-cols-/);
    expect(groups).toHaveLength(3);
    groups.forEach((g) => expect(g.parentElement).toBe(grid));
    expect(grid.previousElementSibling?.className).not.toMatch(/grid/);
  });

  it('shows the three groups with what each is for, and an empty state', async () => {
    render(<OrganizationArtifacts />);
    for (const [name, purpose] of [['Backend skills', /backend code/], ['Frontend', /Design system/], ['Rules', /Rules every stage/]] as const) {
      expect(await screen.findByRole('group', { name })).toBeInTheDocument();
      expect(group(name).getByText(purpose)).toBeInTheDocument();
      expect(group(name).getByText('Nothing here yet.')).toBeInTheDocument();
    }
    expect(screen.queryByText(/optional/i)).not.toBeInTheDocument();
  });

  it('lists what is stored with size, date and a Remove button, and removes one item', async () => {
    const folder = entry('security', { kind: 'folder', fileCount: 3, size: 5000 });
    api.organization.mockResolvedValue(library({ rules: [entry('naming.md'), folder] }));
    api.removeOrganization.mockResolvedValue(library({ rules: [folder] }));
    render(<OrganizationArtifacts />);
    const stored = within(await screen.findByRole('list', { name: 'Stored in Rules' }));
    expect(stored.getByText('naming.md')).toBeInTheDocument();
    expect(stored.getByText(/3 files, 5 KB/)).toBeInTheDocument();
    expect(stored.getAllByText(/added (?:[A-Za-z]+ \d|\d+ [A-Za-z]+)/)).toHaveLength(2);
    expect(stored.getAllByText('Not added to any project yet')).toHaveLength(2);
    await userEvent.click(stored.getByRole('button', { name: 'Remove naming.md from Rules' }));
    expect(api.removeOrganization).toHaveBeenCalledWith('rules', 'naming.md');
    await waitFor(() => expect(screen.queryByText('naming.md')).not.toBeInTheDocument());
    expect(screen.getByText('Removed naming.md from Rules.')).toBeInTheDocument();
  });

  it('checks a chosen file, then adds it to its own group only', async () => {
    api.addOrganization.mockResolvedValue(library({ frontend: [entry('brand.css')] }));
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Frontend' });
    const file = new File(['a{}'], 'brand.css');
    await userEvent.upload(screen.getByLabelText('Choose files for Frontend'), file);
    await group('Frontend').findByText('Looks fine');
    expect(api.checkDocuments).toHaveBeenCalledWith([], [file], 'frontend');
    await userEvent.click(group('Frontend').getByRole('button', { name: 'Add to Frontend' }));
    expect(api.addOrganization).toHaveBeenCalledWith('frontend', [file], []);
    expect(await group('Frontend').findByText('brand.css')).toBeInTheDocument();
    expect(group('Rules').getByText('Nothing here yet.')).toBeInTheDocument();
  });

  it('says plainly that a chosen file is not added yet, and that it is after Add', async () => {
    api.addOrganization.mockResolvedValue(library({ frontend: [entry('brand.css')] }));
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Frontend' });
    await userEvent.upload(screen.getByLabelText('Choose files for Frontend'), new File(['a{}'], 'brand.css'));
    expect(await group('Frontend').findByText(/Not added yet: press “Add to Frontend” to keep this file/)).toBeInTheDocument();
    expect(group('Frontend').getByText('Nothing here yet.')).toBeInTheDocument();
    await group('Frontend').findByText('Looks fine');
    await userEvent.click(group('Frontend').getByRole('button', { name: 'Add to Frontend' }));
    await waitFor(() => expect(group('Frontend').queryByText(/Not added yet/)).not.toBeInTheDocument());
    expect(group('Frontend').getByText('brand.css')).toBeInTheDocument();
  });

  it('keeps Add disabled for a blocked file, and needs Use anyway for a warned one', async () => {
    api.checkDocuments.mockImplementation(verdict('block'));
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Rules' });
    await userEvent.upload(screen.getByLabelText('Choose files for Rules'), new File(['x'], 'bad.md'));
    await group('Rules').findByText('Blocked');
    expect(group('Rules').getByRole('button', { name: 'Add to Rules' })).toBeDisabled();
    await userEvent.click(group('Rules').getByRole('button', { name: 'Remove bad.md' }));

    api.checkDocuments.mockImplementation(verdict('warn'));
    api.addOrganization.mockResolvedValue(library());
    await userEvent.upload(screen.getByLabelText('Choose files for Rules'), new File(['x'], 'warn.md'));
    await group('Rules').findByText('Check this');
    expect(group('Rules').getByRole('button', { name: 'Add to Rules' })).toBeDisabled();
    await userEvent.click(group('Rules').getByRole('button', { name: 'Use anyway: warn.md' }));
    await userEvent.click(group('Rules').getByRole('button', { name: 'Add to Rules' }));
    expect(api.addOrganization).toHaveBeenCalledWith('rules', [expect.objectContaining({ name: 'warn.md' })], ['warn.md']);
  });

  it('keeps the chosen files, their check and "Use anyway" when the person leaves Settings and comes back', async () => {
    api.checkDocuments.mockImplementation(verdict('warn'));
    api.addOrganization.mockResolvedValue(library());
    const first = render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Rules' });
    await userEvent.upload(screen.getByLabelText('Choose files for Rules'), new File(['x'], 'warn.md'));
    await group('Rules').findByText('Check this');
    await userEvent.click(group('Rules').getByRole('button', { name: 'Use anyway: warn.md' }));
    first.unmount();
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Rules' });
    expect(group('Rules').getByText('warn.md')).toBeInTheDocument();
    expect(group('Rules').getByRole('button', { name: 'Add to Rules' })).toBeEnabled();
    expect(api.checkDocuments).toHaveBeenCalledTimes(1);
    await userEvent.click(group('Rules').getByRole('button', { name: 'Add to Rules' }));
    expect(api.addOrganization).toHaveBeenCalledWith('rules', [expect.objectContaining({ name: 'warn.md' })], ['warn.md']);
  });

  it('shows why the server refused the upload and keeps the files listed', async () => {
    api.addOrganization.mockRejectedValue(new Error('"build.sh" is a script. Scripts are not accepted here, so nothing was added.'));
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Backend skills' });
    await userEvent.upload(screen.getByLabelText('Choose files for Backend skills'), new File(['x'], 'a.md'));
    await group('Backend skills').findByText('Looks fine');
    await userEvent.click(group('Backend skills').getByRole('button', { name: 'Add to Backend skills' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('is a script');
    expect(group('Backend skills').getByText('a.md')).toBeInTheDocument();
  });

  it('skips hidden files from a chosen folder', async () => {
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Backend skills' });
    await userEvent.upload(screen.getByLabelText('Choose a folder for Backend skills'), [new File(['x'], 'SKILL.md'), new File(['x'], '.DS_Store')]);
    await group('Backend skills').findByText('Looks fine');
    expect(group('Backend skills').queryByText('.DS_Store')).not.toBeInTheDocument();
    expect(group('Backend skills').getByText('SKILL.md')).toBeInTheDocument();
  });

  it("does not list accepted file types, keeps only the file limit line, and still offers only the accepted types to the picker", async () => {
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Rules' });
    expect(screen.queryByText(/Accepts /)).not.toBeInTheDocument();
    expect(screen.queryByText(/are not accepted/)).not.toBeInTheDocument();
    expect(group('Rules').getByText(/^Up to \d+ files in Rules, \d+ MB each\.$/)).toBeInTheDocument();
    expect(screen.getByLabelText('Choose files for Rules')).toHaveAttribute('accept', '.md,.yaml,.html');
    expect(screen.getByLabelText('Choose files for Backend skills')).toHaveAttribute('accept', '.md,.sql,.java');
    expect(screen.getByLabelText('Choose files for Frontend')).toHaveAttribute('accept', '.md,.css,.tsx,.woff2')
    expect(screen.queryByText(/read as text and never run/)).not.toBeInTheDocument();
  });

  it('checks the files of each group as that group takes them', async () => {
    api.addOrganization.mockResolvedValue(library());
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Backend skills' });
    const sql = new File(['create table a (id int);'], 'V1.sql');
    await userEvent.upload(screen.getByLabelText('Choose files for Backend skills'), sql);
    await group('Backend skills').findByText('Looks fine');
    expect(api.checkDocuments).toHaveBeenCalledWith([], [sql], 'backend-skills');
  });

  it('cuts dependency and build folders out of a folder pick, says so, and sends the rest', async () => {
    api.addOrganization.mockResolvedValue(library({ frontend: [entry('acme', { kind: 'folder', fileCount: 2 })] }));
    render(<OrganizationArtifacts />);
    await screen.findByRole('group', { name: 'Frontend' });
    const inside = (name: string, path: string) => Object.defineProperty(new File(['x'], name), 'webkitRelativePath', { value: path });
    // A browser hands over every file of a picked folder; the test helper only does that for an input marked multiple.
    screen.getByLabelText('Choose a folder for Frontend').setAttribute('multiple', '');
    await userEvent.upload(screen.getByLabelText('Choose a folder for Frontend'), [
      inside('App.tsx', 'acme/src/App.tsx'), inside('theme.css', 'acme/src/theme.css'), inside('index.js', 'acme/node_modules/react/index.js'),
      inside('config', 'acme/.git/config'), inside('app.js', 'acme/dist/app.js'),
    ]);
    await group('Frontend').findAllByText('Looks fine');
    expect(await group('Frontend').findByText(/Left out 3 files from node_modules, \.git, dist: dependencies and build output are never added\./)).toBeInTheDocument();
    expect(group('Frontend').queryByText('index.js')).not.toBeInTheDocument();
    expect(group('Frontend').getByText('App.tsx')).toBeInTheDocument();
    await userEvent.click(group('Frontend').getByRole('button', { name: 'Add to Frontend' }));
    expect(api.addOrganization).toHaveBeenCalledWith('frontend', [expect.objectContaining({ name: 'App.tsx' }), expect.objectContaining({ name: 'theme.css' })], []);
    expect(await screen.findByText(/Added to Frontend\. Left out 3 files/)).toBeInTheDocument();
  });

  it('says plainly when the library cannot be loaded', async () => {
    api.organization.mockRejectedValue(new Error('down'));
    render(<OrganizationArtifacts />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load the library/);
  });

  describe('which projects each item is added to', () => {
    beforeEach(() => { window.location.hash = ''; });
    const chosenForNewProject = async () => {
      const { getSlice } = await import('../state/store');
      const { NEW_PROJECT_ORGANIZATION } = await import('../state/pages');
      return getSlice(NEW_PROJECT_ORGANIZATION, null, { persist: true });
    };

    it('names the projects an item is added to, as links, and says plainly when it is added to none', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md', { projects: [SHOP, CLAIMS] }), entry('unused.md')] }, [SHOP, CLAIMS]));
      render(<OrganizationArtifacts />);
      const stored = within(await screen.findByRole('list', { name: 'Stored in Rules' }));
      expect(stored.getByText(/Added to 2 projects:/)).toHaveTextContent('Added to 2 projects: Shop, Claims');
      expect(stored.getByRole('link', { name: 'Shop' })).toHaveAttribute('href', '#/p/shop');
      expect(stored.getByRole('link', { name: 'Claims' })).toHaveAttribute('href', '#/p/claims');
      expect(stored.getByText('Not added to any project yet')).toBeInTheDocument();
    });

    it('opens what an item is used by when its name is clicked, and closes it again', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('unused.md')] }, [SHOP]));
      render(<OrganizationArtifacts />);
      const name = await screen.findByRole('button', { name: 'unused.md' });
      expect(name).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(name);
      expect(name).toHaveAttribute('aria-expanded', 'true');
      const panel = within(screen.getByRole('region', { name: 'Where unused.md is used' }));
      expect(panel.getByText(/Not added to any project yet, so nothing uses it/)).toBeInTheDocument();
      expect(panel.getByRole('checkbox', { name: 'Shop' })).not.toBeChecked();
      await userEvent.click(name);
      expect(screen.queryByRole('region', { name: 'Where unused.md is used' })).not.toBeInTheDocument();
    });

    it('adds an item to chosen projects and says what it is now added to', async () => {
      const after = library({ rules: [entry('naming.md', { projects: [CLAIMS] })] }, [SHOP, CLAIMS]);
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md', { projects: [SHOP] })] }, [SHOP, CLAIMS]));
      api.setOrganizationProjects.mockResolvedValue(after);
      render(<OrganizationArtifacts />);
      await userEvent.click(await screen.findByRole('button', { name: 'naming.md' }));
      const panel = within(screen.getByRole('region', { name: 'Where naming.md is used' }));
      expect(panel.getByRole('checkbox', { name: 'Shop' })).toBeChecked();
      expect(panel.getByRole('button', { name: 'Save projects' })).toBeDisabled();
      await userEvent.click(panel.getByRole('checkbox', { name: 'Shop' }));
      await userEvent.click(panel.getByRole('checkbox', { name: 'Claims' }));
      await userEvent.click(panel.getByRole('button', { name: 'Save projects' }));
      expect(api.setOrganizationProjects).toHaveBeenCalledWith('rules', 'naming.md', ['claims']);
      expect(await screen.findByText('naming.md: Added to 1 project: Claims.')).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Where naming.md is used' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'naming.md' })).toHaveFocus();
    });

    it('searches a long list of projects', async () => {
      const many = Array.from({ length: 8 }, (_, i) => ({ slug: `p${i}`, name: `Project ${i}` }));
      api.organization.mockResolvedValue(library({ rules: [entry('a.md')] }, many));
      render(<OrganizationArtifacts />);
      await userEvent.click(await screen.findByRole('button', { name: 'a.md' }));
      await userEvent.type(screen.getByRole('searchbox', { name: 'Search your projects' }), 'Project 3');
      expect(screen.getAllByRole('checkbox')).toHaveLength(1);
      await userEvent.clear(screen.getByRole('searchbox'));
      await userEvent.type(screen.getByRole('searchbox'), 'zzz');
      expect(screen.getByText('No project matches that search.')).toBeInTheDocument();
    });

    it('shows a refusal from Studio and keeps the picker open', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('a.md')] }, [SHOP]));
      api.setOrganizationProjects.mockRejectedValue(new Error('One of those projects no longer exists. Reload the page and try again.'));
      render(<OrganizationArtifacts />);
      await userEvent.click(await screen.findByRole('button', { name: 'a.md' }));
      await userEvent.click(screen.getByRole('checkbox', { name: 'Shop' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save projects' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('no longer exists');
      expect(screen.getByRole('region', { name: 'Where a.md is used' })).toBeInTheDocument();
    });

    it('with no project at all says so and offers to create one with these artifacts, going to New project with them chosen', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md')], frontend: [entry('brand.css')] }, []));
      render(<OrganizationArtifacts />);
      expect(await screen.findByText('You have no project yet. Your files are used only by a project you add them to.')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Create a project with these artifacts' }));
      expect(window.location.hash).toBe('#/new');
      expect(await chosenForNewProject()).toEqual(['frontend/brand.css', 'rules/naming.md']);
    });

    it('offers to create a project with only the items no project uses yet', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md', { projects: [SHOP] }), entry('loose.md')] }, [SHOP]));
      render(<OrganizationArtifacts />);
      expect(await screen.findByText('1 of your 2 files is not added to any project yet.')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Create a project with these artifacts' }));
      expect(await chosenForNewProject()).toEqual(['rules/loose.md']);
    });

    it('says nothing extra when every item is added to a project', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md', { projects: [SHOP] })] }, [SHOP]));
      render(<OrganizationArtifacts />);
      await screen.findByRole('list', { name: 'Stored in Rules' });
      expect(screen.queryByRole('button', { name: 'Create a project with these artifacts' })).not.toBeInTheDocument();
    });

    it('offers a project for one opened item, saying file or folder', async () => {
      api.organization.mockResolvedValue(library({ 'backend-skills': [entry('spring', { kind: 'folder', fileCount: 2 })] }, []));
      render(<OrganizationArtifacts />);
      await userEvent.click(await screen.findByRole('button', { name: 'spring' }));
      await userEvent.click(screen.getByRole('button', { name: 'Create a project with this folder' }));
      expect(await chosenForNewProject()).toEqual(['backend-skills/spring']);
    });

    it('asks first when removing an item that projects use, names them, and removes only when told to', async () => {
      const keep = entry('keep.md');
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md', { projects: [SHOP, CLAIMS] }), keep] }, [SHOP, CLAIMS]));
      api.removeOrganization.mockResolvedValue(library({ rules: [keep] }, [SHOP, CLAIMS]));
      render(<OrganizationArtifacts />);
      await userEvent.click(await screen.findByRole('button', { name: 'Remove naming.md from Rules' }));
      const ask = within(screen.getByRole('group', { name: 'Remove naming.md?' }));
      expect(ask.getByText(/also takes it out of these 2 projects: Shop, Claims/)).toBeInTheDocument();
      expect(api.removeOrganization).not.toHaveBeenCalled();
      expect(ask.getByRole('button', { name: 'Keep it' })).toHaveFocus();
      await userEvent.click(ask.getByRole('button', { name: 'Keep it' }));
      expect(screen.queryByRole('group', { name: 'Remove naming.md?' })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Remove naming.md from Rules' }));
      await userEvent.click(screen.getByRole('button', { name: 'Remove it' }));
      expect(api.removeOrganization).toHaveBeenCalledWith('rules', 'naming.md');
      await waitFor(() => expect(screen.queryByText('naming.md')).not.toBeInTheDocument());
    });

    it('moves focus to the Choose files button of the group after an item is removed, so it is not lost', async () => {
      api.organization.mockResolvedValue(library({ rules: [entry('naming.md')] }, [SHOP]));
      api.removeOrganization.mockResolvedValue(library({}, [SHOP]));
      render(<OrganizationArtifacts />);
      await userEvent.click(await screen.findByRole('button', { name: 'Remove naming.md from Rules' }));
      await waitFor(() => expect(group('Rules').getByRole('button', { name: 'Choose files' })).toHaveFocus());
    });

    it('reads a library from an older Studio that names no projects as added to none', async () => {
      const old = library({ rules: [entry('naming.md')] });
      delete (old as Partial<OrgLibrary>).projects;
      (old.groups[2].files[0] as Partial<ReturnType<typeof entry>>).projects = undefined;
      api.organization.mockResolvedValue(old);
      render(<OrganizationArtifacts />);
      expect(await screen.findByText('Not added to any project yet')).toBeInTheDocument();
    });
  });
});
