import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import { loadConfig } from './server/src/config.ts';

// The server's address comes from the same configuration the server reads (the repository's .env file and the
// environment), so the two never disagree.
export default defineConfig(({ mode }) => {
  const studio = loadConfig({ ...loadEnv(mode, path.resolve(import.meta.dirname, '..', '..'), ''), ...process.env });
  const api = `http://${studio.host}:${studio.port}`;

  // The web app is built from web/ into web/dist, which the Studio server serves in production.
  return {
    root: 'web',
    // The logos and the browser-tab icon are files in apps/public (shared with the desktop app), copied as they are to the root of web/dist.
    publicDir: path.resolve(import.meta.dirname, '..', 'public'),
    plugins: [react()],
    // Fonts stay files: Studio's policy allows fonts from itself only, so a small font inlined as a data: URL would be blocked.
    build: {
      outDir: 'dist', emptyOutDir: true, sourcemap: false, assetsInlineLimit: 0,
      // The one chunk this still allows near the limit is dmn-js (about 630 kB), which cannot be split and is only loaded when a
      // decision table is opened. The app's own code loads at start and is about 660 kB: when it grows past the limit, split
      // another library out below or load a page with import() instead of raising this number.
      chunkSizeWarningLimit: 700,
      rolldownOptions: {
        output: {
          // The app's own code changes often and the libraries rarely, so they are cached separately.
          codeSplitting: {
            groups: [
              { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
              // The graph views (requirements, Pega and migration graphs) share one drawing library and its layout code.
              { name: 'graph', test: /node_modules[\\/](@xyflow|@dagrejs|d3-[^\\/]+|zustand|classcat)[\\/]/, priority: 25 },
              { name: 'markdown', test: /node_modules[\\/](react-markdown|remark-[^\\/]+|rehype-[^\\/]+|micromark[^\\/]*|mdast-[^\\/]+|hast-[^\\/]+|unified|unist-[^\\/]+|vfile[^\\/]*|decode-named-character-reference|character-entities[^\\/]*|property-information|space-separated-tokens|comma-separated-tokens|trim-lines|trough|bail|is-plain-obj|devlop|ccount|longest-streak|markdown-table|estree-util-[^\\/]+)[\\/]/, priority: 20 },
            ],
          },
        },
      },
    },
    server: {
      host: '127.0.0.1',
      port: studio.webPort,
      strictPort: true,
      // Only the directives that cannot break hot reload (it needs inline scripts and a websocket): nobody can frame this page, and no plug-ins or base tag.
      headers: { 'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'" },
      // The diagram view shares one small module with the standalone viewer (.claude/skills/view-process/scripts/viewer), which lives outside web/.
      fs: { allow: [path.resolve(import.meta.dirname, '..', '..')] },
      proxy: {
        // The server only accepts its own origin, so the proxy presents itself as that origin.
        '/api': { target: api, changeOrigin: true, configure: (proxy) => proxy.on('proxyReq', (req) => req.setHeader('origin', api)) },
      },
    },
  };
});
