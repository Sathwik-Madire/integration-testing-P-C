'use strict';
// Run before `npm start` and `npm run dev`: stops with one plain sentence when Node is too old,
// instead of a syntax error from deep inside the code. Plain Node, no dependencies.
const fs = require('fs');
const path = require('path');

function minimum() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    return /(\d+\.\d+(?:\.\d+)?)/.exec((pkg.engines || {}).node || '')?.[1] || '22.18';
  } catch {
    return '22.18';
  }
}

function tooOld(have, need) {
  const a = have.split('.').map(Number);
  const b = need.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  return false;
}

function message(have = process.versions.node, need = minimum()) {
  return tooOld(have, need)
    ? `Studio needs Node ${need} or newer, and this computer has Node ${have}. Install a newer Node from nodejs.org (or run "nvm use" in the project folder) and try again.`
    : null;
}

module.exports = { minimum, tooOld, message };

if (require.main === module) {
  const problem = message();
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
}
