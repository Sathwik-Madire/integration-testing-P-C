// Fails when the committed price table is older than 30 days, so the dollar figures never drift from the provider's published prices.
// Refresh by hand: open sourceUrl, update the rows and `readAt` in .claude/skills/orkest-core/scripts/claude-prices.json (and model-prices.json).
const fs = require('node:fs');
const path = require('node:path');
const MAX_DAYS = 30;
let bad = false;
for (const file of ['claude-prices.json', 'model-prices.json']) {
  const p = path.resolve(__dirname, '..', '..', '..', '.claude', 'skills', 'orkest-core', 'scripts', file);
  const t = JSON.parse(fs.readFileSync(p, 'utf8'));
  const read = t.readAt ?? t.checkedAt;
  const age = read ? Math.floor((Date.now() - Date.parse(read)) / 864e5) : null;
  const stale = age === null || Number.isNaN(age) || age > MAX_DAYS;
  console.log(`${stale ? 'STALE' : 'ok   '} ${file}: read ${read ?? 'never'}${age === null ? '' : ` (${age} days ago)`} from ${t.sourceUrl ?? 'unknown source'}`);
  bad ||= stale;
}
process.exit(bad ? 1 : 0);
