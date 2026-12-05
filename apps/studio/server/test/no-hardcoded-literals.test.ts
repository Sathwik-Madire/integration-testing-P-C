import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BASELINE_FILE, countsOf, EXEMPT_FILES, readBaseline, RULES, scanAll, scanFile, STUDIO } from './hardcode-scan.js';
import path from 'node:path';

/**
 * Generalises pega-literals.test.ts to the whole of server/src and shared: engine ids, stage ids, Camunda version numbers, host:port pairs and the layout
 * folders are read from the registry (engines.ts), configuration/ports.json and configuration/paths.json (config.ts), never written again. What was already
 * written is recorded in hardcode-baseline.json; a count may go down, never up, and a file with no baseline entry may hold none.
 */
describe('no new hard-coded literals in server/src and shared', () => {
  const hits = scanAll();
  const found = countsOf(hits);
  const baseline = readBaseline();

  it('has a baseline and scans files that exist', () => {
    expect(fs.existsSync(BASELINE_FILE)).toBe(true);
    for (const file of EXEMPT_FILES) expect(fs.existsSync(path.join(STUDIO, file)), file).toBe(true);
    expect(Object.keys(found).length).toBeGreaterThan(0);
  });

  it('holds no more of any rule in any file than the baseline, and nothing in a file the baseline does not know', () => {
    const over: string[] = [];
    for (const [file, rules] of Object.entries(found)) {
      for (const rule of RULES) {
        const now = rules[rule] ?? 0;
        const allowed = baseline[file]?.[rule] ?? 0;
        if (now > allowed) {
          const lines = hits.filter((h) => h.file === file && h.rule === rule).map((h) => `  ${file}:${h.line} [${rule}] ${h.text}`);
          over.push(`${file} has ${now} ${rule} literals, the baseline allows ${allowed}${baseline[file] ? '' : ' (a file the baseline does not know)'}:\n${lines.join('\n')}`);
        }
      }
    }
    expect(over, 'Read the value from the registry (engines.ts), config.ts or configuration/*.json instead of writing it again.').toEqual([]);
  });

  it('reminds when a count has gone down, so the baseline can be tightened', () => {
    const fewer: string[] = [];
    for (const [file, rules] of Object.entries(baseline)) {
      for (const rule of RULES) {
        const was = rules[rule] ?? 0;
        const now = found[file]?.[rule] ?? 0;
        if (now < was) fewer.push(`${file} [${rule}] ${was} -> ${now}`);
      }
    }
    if (fewer.length > 0) console.log(`Hard-coded literals went down. Run \`npm run hardcode:baseline\` to lock it in:\n${fewer.join('\n')}`);
    expect(true).toBe(true);
  });

  it('knows what it looks for', () => {
    const sample = scanFile('x.ts', [
      "const a = 'camunda7';",
      "const b = 'bpmn';",
      "const c = `8.10`;",
      "fetch('http://localhost:8080/x');",
      "path.join(root, 'BRD', slug);",
      '// const d = \'temporal\';',
    ].join('\n'));
    expect(sample.map((h) => h.rule)).toEqual(['engine', 'stage', 'version', 'hostport', 'folder']);
  });
});
