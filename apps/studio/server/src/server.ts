import { preflight } from './startup.js';

// Everything Studio needs is checked first, with plain words and no stack trace, before the rest is loaded.
const { cfg, problem } = preflight();
if (problem || !cfg) {
  console.error(problem);
  process.exit(1);
}
const { run } = await import('./main.js');
run(cfg);
