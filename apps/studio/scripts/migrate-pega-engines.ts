import { loadConfig } from '../server/src/config.js';
import { EventHub } from '../server/src/hub.js';
import { describeMigration, migratePegaProjects, runLoggedAsActive } from '../server/src/pega-migrate.js';
import { ProjectStore } from '../server/src/projects.js';
import { takeBaoToken } from '../server/src/openbao/client.js';

// `npm run migrate:pega [-- --dry-run]`: the same migration Studio runs at start (Pega projects handed over as engine "camunda" become "pega-camunda8"),
// by hand. --dry-run reports what would change and writes nothing. Exit 1 when any project failed, 2 for a bad option.
// The programs this starts have no use for the secret store token.
takeBaoToken(process.env);
const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--dry-run');
if (unknown.length > 0) {
  console.error(`Unknown option ${unknown[0]}. The only option is --dry-run.`);
  process.exit(2);
}
const cfg = loadConfig();
const store = new ProjectStore(cfg);
const hub = new EventHub(store);
const outcomes = migratePegaProjects({ cfg, store, dryRun: args.includes('--dry-run'), busy: (slug) => runLoggedAsActive(hub, slug) });
if (outcomes.length === 0) console.log('No Pega project found.');
for (const line of describeMigration(outcomes)) console.log(args.includes('--dry-run') ? `[dry run] ${line}` : line);
process.exit(outcomes.some((o) => o.status === 'failed') ? 1 : 0);
