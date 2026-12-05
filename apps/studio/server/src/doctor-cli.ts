import { loadConfig } from './config.js';
import { doctorFor, formatDoctorText } from './doctor.js';
import { engineIds, isEngine } from './engines.js';
import { openSecretStore, useSecretStore } from './openbao/store.js';

// `npm run doctor [-- --engine <id>]`: the same report as Settings > Check this computer, as text. The ids come from the engine registry.
const args = process.argv.slice(2);
const at = args.findIndex((arg) => arg === '--engine' || arg.startsWith('--engine='));
const asked = at < 0 ? null : args[at].startsWith('--engine=') ? args[at].slice('--engine='.length) : args[at + 1] ?? '';
if (asked !== null && !isEngine(asked)) {
  console.error(`Unknown engine "${asked}". Use --engine with one of: ${engineIds.join(', ')}, or leave it out.`);
  process.exit(2);
}

// The secret store token leaves the environment before any tool is run; keys saved in the store count as set.
const store = openSecretStore(process.env);
useSecretStore(store);
await store.refresh();

let report;
try {
  report = await doctorFor(loadConfig(), { engine: asked });
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
console.log(formatDoctorText(report));
process.exit(report.verdict === 'blocked' ? 1 : 0);
