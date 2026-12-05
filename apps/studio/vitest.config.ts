import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Server tests run in node; web tests opt in to jsdom with a `@vitest-environment jsdom` comment.
export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    include: ['server/test/**/*.test.ts', 'web/src/**/*.test.{ts,tsx}'],
    setupFiles: ['./web/src/test-setup.ts', './server/test/isolate-studio-home.ts'],
    css: false,
    // About 140 test files run side by side, and several start programs (Python, a server, a browser engine). On a busy computer a correct test can need more than
    // the default 5 seconds; a test that really hangs still fails, only a little later.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
