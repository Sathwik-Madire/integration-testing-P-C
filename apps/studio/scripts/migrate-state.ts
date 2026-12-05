import { loadConfig } from '../server/src/config.js';
import { EventHub } from '../server/src/hub.js';
import { runLoggedAsActive } from '../server/src/pega-migrate.js';
import { ProjectStore } from '../server/src/projects.js';
import { describeStateMigration, migrateStateProjects } from '../server/src/state-migrate.js';
import { takeBaoToken } from '../server/src/openbao/client.js';

// `npm run migrate:state [-- --dry-run]`: the same conversion Studio runs at start (generation states written before schema versions are brought forward with
// `engine.js migrate-state`), by hand. --dry-run reports what would change and writes nothing. Exit 1 when any project failed, 2 for a bad option.
// The programs this starts have no use for the secret store token.
takeBaoToken(process.env);
const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--dry-run');
if (unknown.length > 0) {
  console.error(`Unknown option ${unknown[0]}. The only option is --dry-run.`);
  process.exit(2);
}
const dryRun = args.includes('--dry-run');
const cfg = loadConfig();
const store = new ProjectStore(cfg);
const hub = new EventHub(store);
const outcomes = migrateStateProjects({ cfg, store, dryRun, busy: (slug) => runLoggedAsActive(hub, slug) });
if (outcomes.length === 0) console.log('No project found.');
for (const line of describeStateMigration(outcomes)) console.log(dryRun ? `[dry run] ${line}` : line);
process.exit(outcomes.some((o) => o.status === 'failed') ? 1 : 0);
