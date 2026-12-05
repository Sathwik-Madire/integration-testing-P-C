// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './client';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

const init = () => fetchMock.mock.calls[0][1] as RequestInit;
const sent = () => init().body as FormData;
const names = (data: FormData, key: string) => data.getAll(key).map((f) => (f as File).name);
const file = (name: string, relative = '') => {
  const f = new File(['x'], name);
  if (relative) Object.defineProperty(f, 'webkitRelativePath', { value: relative });
  return f;
};

describe('a refused request', () => {
  it('says the running Studio is older when a route is missing, and keeps the server message when it gave one', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: async () => { throw new Error('not json'); } });
    await expect(api.saveProviderKey('GEMINI_API_KEY', 'a-made-up-value')).rejects.toThrow('Restart Studio, reload this page');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'That value cannot be a key.' }) });
    await expect(api.saveProviderKey('GEMINI_API_KEY', 'a-made-up-value')).rejects.toThrow('That value cannot be a key.');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await expect(api.saveProviderKey('GEMINI_API_KEY', 'a-made-up-value')).rejects.toThrow('Something went wrong. Try again.');
  });
});

describe('uploading requirements', () => {
  it('creates a project with the files and the names the person chose to use anyway', async () => {
    await api.createProject('Loan', [file('brd.md')], ['brd.md']);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects');
    expect(sent().get('name')).toBe('Loan');
    expect(names(sent(), 'files')).toEqual(['brd.md']);
    expect(sent().getAll('acknowledged')).toEqual(['brd.md']);
    expect(sent().has('organizationFiles')).toBe(false);
  });

  it('adds files to a project without a kind', async () => {
    await api.addFiles('loan', [file('more.md')]);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects/loan/files');
    expect(sent().has('kind')).toBe(false);
  });
});

describe('the Organization Artifacts library', () => {
  it('reads the library', async () => {
    await api.organization();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/organization');
  });

  it('sends each file with its own name as its path, and a folder file with its path inside the folder', async () => {
    await api.addOrganization('backend-skills', [file('a.md'), file('SKILL.md', 'spring/SKILL.md')], ['a.md']);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/organization/backend-skills');
    expect(names(sent(), 'files')).toEqual(['a.md', 'SKILL.md']);
    expect(sent().getAll('paths')).toEqual(['a.md', 'spring/SKILL.md']);
    expect(sent().getAll('acknowledged')).toEqual(['a.md']);
  });

  it('removes one item by its encoded name', async () => {
    await api.removeOrganization('rules', 'my rules.md');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/organization/rules/my%20rules.md');
    expect(init().method).toBe('DELETE');
  });

  it('sets the projects of one item by its encoded name, with a PUT of the project names', async () => {
    await api.setOrganizationProjects('rules', 'my rules.md', ['shop', 'claims']);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/organization/rules/my%20rules.md/projects');
    expect(init().method).toBe('PUT');
    expect(JSON.parse(init().body as string)).toEqual({ slugs: ['shop', 'claims'] });
  });

  it('sends the items a new project follows as one list, and nothing when the page could not list them', async () => {
    await api.createProject('Loan', [file('brd.md')], [], undefined, ['rules/a.md']);
    expect(sent().get('organization')).toBe('["rules/a.md"]');
    fetchMock.mockClear();
    await api.createProject('Loan', [file('brd.md')]);
    expect(sent().has('organization')).toBe(false);
  });
});
