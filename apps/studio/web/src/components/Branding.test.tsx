// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SignInScreen } from './SignInScreens';

// The logo and icon pictures are files in apps/public, shared by Studio's web app and the desktop app (Vite's publicDir points there).
const PUBLIC = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'public');
const WEB = path.resolve(import.meta.dirname, '..', '..');
const isPng = (file: string): boolean => fs.readFileSync(file).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));

describe('the logos and the icon', () => {
  it('are real PNG pictures in the shared public folder', () => {
    for (const name of ['Orkest-AI-Logo.png', 'Orkest-AI-icon.png', 'truviq-logo.png']) {
      const file = path.join(PUBLIC, name);
      expect(fs.existsSync(file), `${name} is missing from ${PUBLIC}`).toBe(true);
      expect(isPng(file), `${name} is not a PNG`).toBe(true);
    }
  });

  it('are every picture the web pages ask for: no page points at a file that is not there', () => {
    const wanted = new Set<string>();
    for (const file of sourceFiles(path.join(WEB, 'src'))) {
      for (const m of fs.readFileSync(file, 'utf-8').matchAll(/src="(\/[A-Za-z0-9_.-]+\.png)"/g)) wanted.add(m[1]);
    }
    for (const m of fs.readFileSync(path.join(WEB, 'index.html'), 'utf-8').matchAll(/href="(\/[A-Za-z0-9_.-]+\.png)"/g)) wanted.add(m[1]);
    expect([...wanted].sort()).toEqual(['/Orkest-AI-Logo.png', '/Orkest-AI-icon.png', '/truviq-logo.png']);
    for (const url of wanted) expect(fs.existsSync(path.join(PUBLIC, url.slice(1))), `${url} is not in ${PUBLIC}`).toBe(true);
  });

  it('are served from that folder: the build copies Vite\'s public folder, which must be apps/public (web/public no longer exists)', () => {
    const config = fs.readFileSync(path.resolve(WEB, '..', 'vite.config.ts'), 'utf-8');
    expect(config).toMatch(/publicDir:\s*path\.resolve\(import\.meta\.dirname, '\.\.', 'public'\)/);
    expect(fs.existsSync(path.join(WEB, 'public'))).toBe(false);
  });

  it('give the browser tab the Orkest AI icon', () => {
    const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf-8');
    expect(html).toMatch(/<link rel="icon"[^>]*href="\/Orkest-AI-icon\.png"/);
    expect(html).toMatch(/<link rel="apple-touch-icon"[^>]*href="\/Orkest-AI-icon\.png"/);
    expect(html).toMatch(/<title>Orkest AI Studio<\/title>/);
  });
});

describe('the sign-in page', () => {
  it('shows the Orkest AI lockup, which holds the Truviq Systems mark, and repeats it in no text', () => {
    render(<SignInScreen onSignIn={vi.fn()} />);
    const logo = screen.getByRole('img', { name: /Orkest AI by Truviq Systems/ });
    expect(logo).toHaveAttribute('src', '/Orkest-AI-Logo.png');
    expect(logo).toHaveAttribute('width', '1254');
    expect(logo).toHaveAttribute('height', '373');
    expect(screen.queryByText('Orkest-AI')).toBeNull();
    expect(screen.queryByText(/The Meta Harness for BPMN/)).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in to Orkest-AI' })).toBeInTheDocument();
  });
});
