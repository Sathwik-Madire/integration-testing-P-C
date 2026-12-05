import { countsOf, scanAll, writeBaseline } from '../server/test/hardcode-scan.js';

// `npm run hardcode:baseline`: records today's count of hard-coded literals (per file and rule) as the new ratchet in server/test/hardcode-baseline.json.
// Run it deliberately, after removing literals (counts go down) or when a literal is genuinely needed (say why in the pull request).
const counts = countsOf(scanAll());
writeBaseline(counts);
const total = Object.values(counts).flatMap((r) => Object.values(r)).reduce((a, b) => a + (b ?? 0), 0);
console.log(`Baseline written: ${total} literals in ${Object.keys(counts).length} files.`);
