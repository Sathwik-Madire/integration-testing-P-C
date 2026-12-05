import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inferLive } from '../src/live-infer.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-infer-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes files under the project folder; the key is a path relative to it, a string value is the content. */
function project(files: Record<string, string | object>): void {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
}
const pkg = (extra: Record<string, unknown> = {}) => ({ name: 'ticket-desk', scripts: { dev: 'vite' }, devDependencies: { vite: '^5.0.0' }, ...extra });
const urls = (live: ReturnType<typeof inferLive>) => live?.screens.map((s) => s.url);

describe('inferLive: the frontend folder and the port', () => {
  it('finds nothing without a frontend folder that holds a package.json', () => {
    project({ 'frontend/readme.md': 'x', 'backend/package.json': pkg() });
    expect(inferLive(dir)).toBeNull();
  });

  it('takes the first of frontend, ui, web, client, app that holds a package.json', () => {
    project({ 'ui/package.json': pkg(), 'web/package.json': pkg({ scripts: { dev: 'vite --port 9999' } }), 'frontend/notes.txt': 'x' });
    const live = inferLive(dir)!;
    expect(live.baseUrl).toBe('http://localhost:5173/');
    expect(live.start).toEqual([{ name: 'Frontend', cwd: 'ui', command: 'npm run dev' }]);
    expect(live.inferred).toBe(true);
  });

  it('reads server.port from the vite config as text, over every other source', () => {
    project({ 'frontend/package.json': pkg({ scripts: { dev: 'vite --port 9999' } }), 'frontend/vite.config.ts': "export default defineConfig({ plugins: [react()], server: { proxy: { '/api': { target: 'http://localhost:8080' } }, port: 4321, host: true } });" });
    expect(inferLive(dir)?.baseUrl).toBe('http://localhost:4321/');
  });

  it.each([['vite.config.js'], ['vite.config.mjs'], ['vite.config.cjs']])('reads %s too', (name) => {
    project({ 'frontend/package.json': pkg(), [`frontend/${name}`]: 'module.exports = { server: { port: 3456 } }' });
    expect(inferLive(dir)?.baseUrl).toBe('http://localhost:3456/');
  });

  it('ignores a preview port and a malformed vite config, and falls back', () => {
    project({ 'frontend/package.json': pkg(), 'frontend/vite.config.ts': 'export default { preview: { port: 7000 }, server: { port: ' });
    expect(inferLive(dir)?.baseUrl).toBe('http://localhost:5173/');
  });

  it.each([
    ['vite --port 4000', 4000], ['vite --port=4001', 4001], ['vite -p 4002', 4002], ['PORT=4003 react-scripts start', 4003],
  ])('reads the port from a script: %s', (script, port) => {
    project({ 'frontend/package.json': pkg({ scripts: { dev: script } }) });
    expect(inferLive(dir)?.baseUrl).toBe(`http://localhost:${port}/`);
  });

  it.each([
    [{ devDependencies: { vite: '5' } }, 5173],
    [{ dependencies: { next: '14', react: '18' }, devDependencies: {} }, 3000],
    [{ dependencies: { 'react-scripts': '5' }, devDependencies: {} }, 3000],
    [{ dependencies: { '@angular/core': '17' }, devDependencies: {} }, 4200],
    [{ dependencies: {}, devDependencies: { '@vue/cli-service': '5' } }, 8080],
    [{ dependencies: {}, devDependencies: { '@sveltejs/kit': '2', vite: '5' } }, 5173],
  ])('falls back to the framework default (%#)', (deps, port) => {
    project({ 'frontend/package.json': { name: 'x', scripts: { start: 'run' }, ...deps } });
    expect(inferLive(dir)?.baseUrl).toBe(`http://localhost:${port}/`);
  });

  it('finds nothing when no port and no known framework can be told', () => {
    project({ 'frontend/package.json': { name: 'x', scripts: { start: 'node server.js' } } });
    expect(inferLive(dir)).toBeNull();
  });

  it('ignores a package.json that is not valid JSON', () => {
    project({ 'frontend/package.json': '{ not json' });
    expect(inferLive(dir)).toBeNull();
  });

  it('writes the start command from the dev script, else the start script, else none', () => {
    project({ 'frontend/package.json': { name: 'x', scripts: { start: 'react-scripts start' }, dependencies: { 'react-scripts': '5' } } });
    expect(inferLive(dir)?.start).toEqual([{ name: 'Frontend', cwd: 'frontend', command: 'npm start' }]);
    project({ 'frontend/package.json': { name: 'x', dependencies: { next: '14' } } });
    expect(inferLive(dir)?.start).toEqual([]);
  });
});

describe('inferLive: screens', () => {
  it('lists react-router routes from JSX and route objects, named from the path', () => {
    project({
      'frontend/package.json': pkg(),
      'frontend/src/App.tsx': `import { Routes, Route } from 'react-router-dom';
        export const App = () => (<Routes><Route path="/" element={<A/>} /><Route path="/tickets/new" element={<B/>} /><Route path={'/ticket-status'} element={<C/>} /><Route path="*" element={<N/>} /></Routes>);`,
      'frontend/src/router.tsx': `import { createBrowserRouter } from 'react-router-dom';
        export const r = createBrowserRouter([{ path: '/admin/queue', element: x }, { path: '/', element: y }]);`,
    });
    const live = inferLive(dir)!;
    expect(live.screens.map((s) => [s.name, s.url])).toEqual([
      ['Home', 'http://localhost:5173/'],
      ['Tickets new', 'http://localhost:5173/tickets/new'],
      ['Ticket status', 'http://localhost:5173/ticket-status'],
      ['Admin queue', 'http://localhost:5173/admin/queue'],
    ]);
    expect(live.patterns).toEqual([]);
  });

  it('uses #/ addresses when the app uses a hash router', () => {
    project({ 'frontend/package.json': pkg(), 'frontend/src/main.tsx': `import { HashRouter, Route } from 'react-router-dom'; <HashRouter><Route path="/" /><Route path="/inbox" /></HashRouter>` });
    expect(urls(inferLive(dir))).toEqual(['http://localhost:5173/#/', 'http://localhost:5173/#/inbox']);
    project({ 'frontend/src/main.tsx': `import { createHashRouter } from 'react-router-dom'; createHashRouter([{ path: '/inbox' }])` });
    expect(urls(inferLive(dir))).toEqual(['http://localhost:5173/#/inbox']);
  });

  it('reads Next routes from app/ and pages/ and never from file contents', () => {
    project({
      'frontend/package.json': { name: 'n', scripts: { dev: 'next dev' }, dependencies: { next: '14' } },
      'frontend/app/page.tsx': 'x', 'frontend/app/orders/page.tsx': 'x', 'frontend/app/(shop)/cart/page.tsx': 'x',
      'frontend/app/orders/[id]/page.tsx': 'x', 'frontend/app/_private/page.tsx': 'x', 'frontend/app/api/route.ts': 'x', 'frontend/app/layout.tsx': 'x',
      'frontend/pages/about.tsx': 'x', 'frontend/pages/blog/index.tsx': 'x', 'frontend/pages/_app.tsx': 'x', 'frontend/pages/api/hello.ts': 'x',
    });
    const live = inferLive(dir)!;
    expect(live.screens.map((s) => s.url)).toEqual([
      'http://localhost:3000/', 'http://localhost:3000/about', 'http://localhost:3000/blog', 'http://localhost:3000/cart', 'http://localhost:3000/orders',
    ]);
    expect(live.patterns).toEqual([{ name: 'Orders', route: '/orders/:id' }]);
  });

  it('reads Angular paths without a leading slash', () => {
    project({
      'frontend/package.json': { name: 'a', scripts: { start: 'ng serve' }, dependencies: { '@angular/core': '17' } },
      'frontend/src/app/app.routes.ts': `import { Routes } from '@angular/router';
        export const routes: Routes = [{ path: '', component: H }, { path: 'claims', component: C }, { path: 'claims/:id', component: D }, { path: '**', redirectTo: '' }];`,
    });
    const live = inferLive(dir)!;
    expect(live.baseUrl).toBe('http://localhost:4200/');
    expect(live.screens.map((s) => [s.name, s.url])).toEqual([['Home', 'http://localhost:4200/'], ['Claims', 'http://localhost:4200/claims']]);
    expect(live.patterns).toEqual([{ name: 'Claims', route: '/claims/:id' }]);
  });

  it('reads Vue router paths', () => {
    project({
      'frontend/package.json': { name: 'v', scripts: { dev: 'vite' }, dependencies: { vue: '3' }, devDependencies: { vite: '5' } },
      'frontend/src/router/index.js': `import { createRouter } from 'vue-router'; export default createRouter({ routes: [{ path: '/', component: H }, { path: '/reports', component: R }] });`,
    });
    expect(urls(inferLive(dir))).toEqual(['http://localhost:5173/', 'http://localhost:5173/reports']);
  });

  it('lists a dynamic route as a pattern with no address, never a screen', () => {
    project({ 'frontend/package.json': pkg(), 'frontend/src/App.tsx': `import { Route } from 'react-router-dom'; <Route path="/tickets/:id" /><Route path="/tickets" />` });
    const live = inferLive(dir)!;
    expect(urls(live)).toEqual(['http://localhost:5173/tickets']);
    expect(live.patterns).toEqual([{ name: 'Tickets', route: '/tickets/:id' }]);
  });

  it('with no routes, gives only the base address as one screen named from the page title, and says why', () => {
    project({ 'frontend/package.json': pkg(), 'frontend/index.html': '<html><head><title> Ticket Desk </title></head></html>', 'frontend/src/App.tsx': 'export const App = () => null;' });
    const live = inferLive(dir)!;
    expect(live.screens).toHaveLength(1);
    expect(live.screens[0]).toMatchObject({ name: 'Ticket Desk', url: 'http://localhost:5173/' });
    expect(live.screens[0].description).toMatch(/switches screens inside one page/);
  });

  it('names that one screen from package.json when there is no title, and never invents more', () => {
    project({ 'frontend/package.json': pkg({ name: 'ticket-desk-ui' }), 'frontend/src/api.ts': `export const call = { path: '/api/users' }; const s = "path: '/fake'";` });
    const live = inferLive(dir)!;
    expect(live.screens.map((s) => [s.name, s.url])).toEqual([['Ticket desk ui', 'http://localhost:5173/']]);
  });

  it('ignores path-like text in files that have nothing to do with a router', () => {
    project({ 'frontend/package.json': pkg(), 'frontend/src/client.ts': `export const x = { path: '/api/tickets' };` });
    expect(inferLive(dir)?.screens.map((s) => s.url)).toEqual(['http://localhost:5173/']);
  });

  it('skips test files, node_modules and build output', () => {
    project({
      'frontend/package.json': pkg(),
      'frontend/src/App.test.tsx': `import { Route } from 'react-router-dom'; <Route path="/from-test" />`,
      'frontend/node_modules/lib/r.js': `import 'react-router'; ({ path: '/from-modules' })`,
      'frontend/dist/r.js': `import 'react-router'; ({ path: '/from-dist' })`,
      'frontend/src/App.tsx': `import { Route } from 'react-router-dom'; <Route path="/real" />`,
    });
    expect(urls(inferLive(dir))).toEqual(['http://localhost:5173/real']);
  });

  it('keeps at most 30 screens', () => {
    const routes = Array.from({ length: 45 }, (_, i) => `<Route path="/page${i}" />`).join('');
    project({ 'frontend/package.json': pkg(), 'frontend/src/App.tsx': `import { Route } from 'react-router-dom'; ${routes}` });
    expect(inferLive(dir)?.screens).toHaveLength(30);
  });

  it('refuses paths that could leave the base address', () => {
    project({ 'frontend/package.json': pkg(), 'frontend/src/App.tsx': `import { Route } from 'react-router-dom'; <Route path="//evil.com" /><Route path="/a/../b" /><Route path="/ok" />` });
    expect(urls(inferLive(dir))).toEqual(['http://localhost:5173/ok']);
  });

  it('never runs anything it reads', () => {
    const marker = path.join(dir, 'ran.txt').replace(/\\/g, '/');
    project({
      'frontend/package.json': pkg({ scripts: { dev: `node -e "require('fs').writeFileSync('${marker}','x')"`, postinstall: 'x' } }),
      'frontend/vite.config.ts': `import fs from 'node:fs'; fs.writeFileSync('${marker}', 'x'); export default { server: { port: 4999 } };`,
      'frontend/src/App.tsx': `import { Route } from 'react-router-dom'; require('fs').writeFileSync('${marker}', 'x'); <Route path="/x" />`,
    });
    expect(inferLive(dir)?.baseUrl).toBe('http://localhost:4999/');
    expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(false);
  });
});
