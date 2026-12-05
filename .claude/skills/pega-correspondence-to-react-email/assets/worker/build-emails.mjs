// Compile ../emails (JSX) into dist/emails.mjs once, so the workers run plain JavaScript.
import { build } from 'esbuild';

await build({
  entryPoints: ['../emails/index.js'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: 'dist/emails.mjs',
  jsx: 'transform',
  loader: { '.js': 'jsx', '.jsx': 'jsx' },
  external: ['react', 'react-dom'],
  logLevel: 'info',
});
