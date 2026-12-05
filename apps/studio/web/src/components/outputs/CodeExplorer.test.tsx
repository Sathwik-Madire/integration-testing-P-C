// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeFile, CodeNode, CodeTree } from '../../../../shared/types';
import { api } from '../../api/client';
import { useCodeExplorer } from '../../hooks/useCodeExplorer';
import { CodeExplorer } from './CodeExplorer';

vi.mock('../../api/client', () => ({ api: { codeTree: vi.fn(), codeFile: vi.fn() } }));

const file = (path: string, size = 10): CodeNode => ({ name: path.split('/').pop()!, path, type: 'file', size });
const dir = (path: string, children: CodeNode[]): CodeNode => ({ name: path.split('/').pop()!, path, type: 'dir', children });
const treeOf = (children: CodeNode[]): CodeTree => ({ name: 'loan', path: '', type: 'dir', children, truncated: false });

const TREE = treeOf([
  dir('backend', [dir('backend/src', [file('backend/src/App.java')]), file('backend/pom.xml')]),
  dir('docs', [file('docs/notes.md')]),
  dir('frontend', [dir('frontend/public', [file('frontend/public/logo.png')]), dir('frontend/src', [file('frontend/src/App.tsx')])]),
  file('README.md'),
]);

const FILES: Record<string, CodeFile> = {
  'backend/src/App.java': { path: 'backend/src/App.java', kind: 'text', language: 'java', size: 30, content: 'public class App {\n  int n = 1;\n}\n' },
  'frontend/src/App.tsx': { path: 'frontend/src/App.tsx', kind: 'text', language: 'tsx', size: 20, content: 'export const App = 1;\n' },
  'frontend/public/logo.png': { path: 'frontend/public/logo.png', kind: 'image', language: 'text', size: 70, dataUrl: 'data:image/png;base64,AAAA' },
  'README.md': { path: 'README.md', kind: 'binary', language: 'md', size: 2048 },
  'docs/notes.md': { path: 'docs/notes.md', kind: 'toolarge', language: 'md', size: 600 * 1024 },
};

function Harness({ polling = false, enabled = true }: { polling?: boolean; enabled?: boolean }) {
  const code = useCodeExplorer('loan', { enabled, polling });
  return <CodeExplorer slug="loan" code={code} />;
}

const tree = () => screen.getByRole('tree', { name: 'Project files' });
const item = (path: string) => within(tree()).getByTitle(path);
const missing = (path: string) => within(tree()).queryByTitle(path);

beforeEach(() => {
  vi.mocked(api.codeTree).mockResolvedValue(TREE);
  vi.mocked(api.codeFile).mockImplementation(async (_slug, path) => {
    const found = FILES[path];
    if (!found) throw new Error('That file is not available.');
    return found;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('CodeExplorer tree', () => {
  it('lists folders like an explorer, expanding backend, frontend and the way to the first file', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    expect(item('backend')).toHaveAttribute('aria-expanded', 'true');
    expect(item('frontend')).toHaveAttribute('aria-expanded', 'true');
    expect(item('backend/src/App.java')).toBeInTheDocument();
    expect(item('docs')).toHaveAttribute('aria-expanded', 'false');
    expect(missing('docs/notes.md')).toBeNull();
    const order = within(tree()).getAllByRole('treeitem').map((li) => li.textContent);
    expect(order.indexOf('backend')).toBeLessThan(order.indexOf('docs'));
    expect(item('frontend/src')).toHaveAttribute('aria-expanded', 'false');
    expect(order.at(-1)).toBe('README.md');
    expect(item('backend/src/App.java')).toHaveAttribute('aria-level', '3');
  });

  it('names the project folder (the slug, with hyphens) at the top of the tree', async () => {
    render(<Harness />);
    await screen.findByRole('tree', { name: 'Project files' });
    expect(screen.getByTitle('projects/loan/')).toHaveTextContent('loan');
  });

  it('opens and closes a folder by click', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('docs'));
    expect(item('docs')).toHaveAttribute('aria-expanded', 'true');
    expect(item('docs/notes.md')).toBeInTheDocument();
    await userEvent.click(item('docs'));
    expect(missing('docs/notes.md')).toBeNull();
  });

  it('moves with the arrow keys, Home and End, and opens with Enter or Space', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    act(() => item('backend').focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(item('backend/src')).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(item('backend/src')).toHaveAttribute('aria-expanded', 'false');
    await userEvent.keyboard('{ArrowLeft}');
    expect(item('backend')).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    expect(item('backend')).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{ArrowRight}');
    expect(item('backend/src')).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(item('README.md')).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(item('backend')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(item('backend/pom.xml')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('tab', { name: 'pom.xml' })).toBeInTheDocument();
    act(() => item('docs').focus());
    await userEvent.keyboard(' ');
    expect(item('docs')).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('CodeExplorer project-name folders', () => {
  const SLUG = 'it-support-ticket-triage';
  const PKG = 'backend/src/main/java/itsupporttickettriage';
  const NAMED = treeOf([dir('backend', [dir('backend/src', [dir('backend/src/main', [dir('backend/src/main/java', [dir(PKG, [file(`${PKG}/App.java`)])])])])])]);

  it('shows the project name with hyphens while the title, tab and Copy path keep the real folder', async () => {
    vi.mocked(api.codeTree).mockResolvedValue(NAMED);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    function Named() {
      const code = useCodeExplorer(SLUG, { enabled: true, polling: false });
      return <CodeExplorer slug={SLUG} code={code} />;
    }
    render(<Named />);
    await screen.findByRole('tree');
    // The first look already opens the way to the first file, so the package folder is on screen.
    expect(item(PKG)).toHaveTextContent(SLUG);
    expect(item(PKG)).not.toHaveTextContent('itsupporttickettriage');
    expect(item(PKG)).toHaveAttribute('title', PKG);
    expect(item('backend')).toHaveTextContent('backend');
    await userEvent.click(item(`${PKG}/App.java`));
    const crumbs = await screen.findByRole('navigation', { name: 'File path' });
    expect(within(crumbs).getAllByRole('listitem').map((li) => li.textContent)).toContain('itsupporttickettriage');
    await userEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    expect(writeText).toHaveBeenCalledWith(`${PKG}/App.java`);
  });
});

describe('CodeExplorer editor', () => {
  it('opens files in tabs, refocuses an open one, and closes tabs', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    expect(screen.getByText('Pick a file to read it.')).toBeInTheDocument();
    await userEvent.click(item('backend/src/App.java'));
    expect(await screen.findByRole('tab', { name: 'App.java', selected: true })).toBeInTheDocument();
    await userEvent.click(item('frontend/src'));
    await userEvent.click(item('frontend/src/App.tsx'));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tab', { name: 'App.tsx', selected: true })).toBeInTheDocument();
    await userEvent.click(item('backend/src/App.java'));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tab', { name: 'App.java', selected: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close App.java' }));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab', { name: 'App.tsx', selected: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close App.tsx' }));
    expect(screen.getByText('Pick a file to read it.')).toBeInTheDocument();
  });

  it('shows a breadcrumb, numbered lines and coloured code', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('backend/src/App.java'));
    const crumbs = await screen.findByRole('navigation', { name: 'File path' });
    expect(within(crumbs).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['backend', 'src', 'App.java']);
    const code = await screen.findByLabelText('Contents of App.java');
    expect(code.textContent).toBe(FILES['backend/src/App.java'].content);
    expect(within(code).getByText('public')).toHaveClass('tok-keyword');
    expect(document.body.textContent).toContain('1\n2\n3');
  });

  it('shows pictures as pictures and explains binary and oversized files', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('frontend/public'));
    await userEvent.click(item('frontend/public/logo.png'));
    expect(await screen.findByRole('img', { name: 'logo.png' })).toHaveAttribute('src', 'data:image/png;base64,AAAA');
    await userEvent.click(item('README.md'));
    expect(await screen.findByText('This is a binary file.')).toBeInTheDocument();
    await userEvent.click(item('docs'));
    await userEvent.click(item('docs/notes.md'));
    expect(await screen.findByText('This file is too large to show here.')).toBeInTheDocument();
    expect(screen.getByText(/600 KB/)).toBeInTheDocument();
  });

  it('tells apart two open files with the same name', async () => {
    vi.mocked(api.codeTree).mockResolvedValue(treeOf([dir('a', [file('a/index.ts')]), dir('b', [file('b/index.ts')])]));
    vi.mocked(api.codeFile).mockResolvedValue({ path: 'x', kind: 'text', language: 'ts', size: 1, content: 'x' });
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('b'));
    await userEvent.click(item('a/index.ts'));
    await userEvent.click(item('b/index.ts'));
    expect(screen.getByRole('tab', { name: 'index.ts a' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'index.ts b' })).toBeInTheDocument();
  });

  it('copies the path and the contents', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('backend/src/App.java'));
    await screen.findByLabelText('Contents of App.java');
    await userEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    expect(writeText).toHaveBeenCalledWith('backend/src/App.java');
    expect(await screen.findByRole('button', { name: 'Path copied' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Copy contents' }));
    expect(writeText).toHaveBeenLastCalledWith(FILES['backend/src/App.java'].content);
  });

  it('says plainly when a file is no longer there', async () => {
    vi.mocked(api.codeFile).mockRejectedValue(new Error('That file is not available.'));
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('backend/src/App.java'));
    expect(await screen.findByRole('alert')).toHaveTextContent('That file is not available.');
  });

  it('collapses the tree behind a button on narrow screens', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    const toggle = screen.getByRole('button', { name: /Browse 6 files/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Hide files' })).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(item('backend/src/App.java'));
    expect(screen.getByRole('button', { name: /Browse 6 files/ })).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('CodeExplorer states', () => {
  it('teaches what appears here before any file exists', async () => {
    vi.mocked(api.codeTree).mockResolvedValue(treeOf([]));
    render(<Harness />);
    expect(await screen.findByText('The files the build creates appear here.')).toBeInTheDocument();
  });

  it('shows a plain error when the files cannot be read', async () => {
    vi.mocked(api.codeTree).mockRejectedValue(new Error('Studio is not responding.'));
    render(<Harness />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio is not responding.');
  });

  it('asks for nothing until the project has generated files', () => {
    render(<Harness enabled={false} />);
    expect(api.codeTree).not.toHaveBeenCalled();
  });
});

describe('CodeExplorer while the build runs', () => {
  it('reads the tree again every few seconds, marks new files, and keeps tabs and folders as they were', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Harness polling />);
    await screen.findByRole('tree');
    await userEvent.click(item('backend/src/App.java'));
    await userEvent.click(item('docs'));
    expect(within(tree()).queryByText(', new')).toBeNull();

    vi.mocked(api.codeTree).mockResolvedValue(treeOf([
      ...TREE.children!.slice(0, 2),
      TREE.children![2],
      dir('db', [file('db/schema.sql')]),
      file('README.md'),
    ]));
    // `db` is collapsed, so its new file shows on the folder until the person looks inside.
    await act(() => vi.advanceTimersByTimeAsync(4100));
    await waitFor(() => expect(item('db')).toHaveTextContent(', new'));
    expect(screen.getByRole('tab', { name: 'App.java', selected: true })).toBeInTheDocument();
    expect(item('docs')).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(item('db'));
    expect(item('db/schema.sql')).toHaveTextContent(', new');
    await userEvent.click(item('db/schema.sql'));
    expect(item('db/schema.sql')).not.toHaveTextContent(', new');
    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });

  it('does not poll when nothing is running and the tab is not shown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Harness polling={false} />);
    await screen.findByRole('tree');
    const calls = vi.mocked(api.codeTree).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(9000));
    expect(vi.mocked(api.codeTree).mock.calls.length).toBe(calls);
  });
});

describe('CodeExplorer theme', () => {
  beforeEach(() => localStorage.clear());
  const editor = () => document.querySelector('.code-theme') as HTMLElement;

  it('starts dark, switches to light, and remembers the choice', async () => {
    const first = render(<Harness />);
    await screen.findByRole('tree');
    expect(editor()).toHaveAttribute('data-mode', 'dark');
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: 'Light' }));
    expect(editor()).toHaveAttribute('data-mode', 'light');
    expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
    expect(localStorage.getItem('orkest.codeTheme')).toBe('light');
    first.unmount();
    render(<Harness />);
    await screen.findByRole('tree');
    expect(editor()).toHaveAttribute('data-mode', 'light');
  });

  it('still works when the browser will not keep the choice', async () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<Harness />);
    await screen.findByRole('tree');
    expect(editor()).toHaveAttribute('data-mode', 'dark');
    await userEvent.click(screen.getByRole('radio', { name: 'Light' }));
    expect(editor()).toHaveAttribute('data-mode', 'light');
    get.mockRestore();
    set.mockRestore();
  });

  it('colours the tokens of an open file with the theme classes', async () => {
    render(<Harness />);
    await screen.findByRole('tree');
    await userEvent.click(item('backend/src/App.java'));
    const contents = await screen.findByLabelText('Contents of App.java');
    expect(contents.querySelector('.tok-keyword')?.textContent).toBe('public');
    expect(contents.querySelector('.tok-type')?.textContent).toBe('App');
    expect(contents.querySelector('.tok-number')?.textContent).toBe('1');
  });
});
