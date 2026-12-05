import { describe, expect, it } from 'vitest';
import { PEGA_REMINDER, pegaPrompt, pegaTools } from '../src/pega-chat.js';

const isWrite = (t: string) => /^(Write|Edit)/.test(t);

describe('pega chat lock', () => {
  it('gives read tools for the project folder and write tools only for its docs folder', () => {
    const tools = pegaTools('/repo/projects', 'loan', '/repo');
    expect(tools).toEqual([
      'Read(projects/loan/pega-to-camunda/**)', 'Glob(projects/loan/pega-to-camunda/**)', 'Grep(projects/loan/pega-to-camunda/**)',
      'Read(//repo/projects/loan/pega-to-camunda/**)', 'Glob(//repo/projects/loan/pega-to-camunda/**)', 'Grep(//repo/projects/loan/pega-to-camunda/**)',
      'Write(projects/loan/pega-to-camunda/docs/**)', 'Edit(projects/loan/pega-to-camunda/docs/**)',
      'Write(//repo/projects/loan/pega-to-camunda/docs/**)', 'Edit(//repo/projects/loan/pega-to-camunda/docs/**)',
    ]);
    expect(tools.some((t) => /^(Bash|WebFetch)/.test(t))).toBe(false);
    expect(tools.filter(isWrite).every((t) => t.includes('/docs/**'))).toBe(true);
  });

  it('spells a Windows folder every way the agent may name it', () => {
    const tools = pegaTools('U:\\r\\projects', 'loan', 'U:\\r');
    for (const form of ['projects/loan/pega-to-camunda/docs', '//U:/r/projects/loan/pega-to-camunda/docs', '//u/r/projects/loan/pega-to-camunda/docs']) {
      expect(tools).toContain(`Write(${form}/**)`);
    }
    expect(tools.filter(isWrite).every((t) => t.includes('/pega-to-camunda/docs/**'))).toBe(true);
  });

  it('scopes skill read rules strictly to the chosen target engine via skills-index.json', async () => {
    const path = await import('node:path');
    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');
    const c8Tools = pegaTools(path.join(repoRoot, 'projects'), 'loan', repoRoot, 'pega-camunda8');
    expect(c8Tools).toContain('Read(.claude/skills-index.json)');
    expect(c8Tools.some((t) => t.includes('pega-connector-to-camunda'))).toBe(true);
    expect(c8Tools.some((t) => t.includes('pega-decision-table-to-dmn-camunda8'))).toBe(true);
    expect(c8Tools.some((t) => t.includes('kogito-') || t.includes('temporal-') || t.includes('camunda7-'))).toBe(false);
    expect(c8Tools.filter(isWrite).every((t) => t.includes('/pega-to-camunda/docs/**'))).toBe(true);
  });

  it('explains the files once and reminds on every later message', () => {
    const first = pegaPrompt('loan', 'Loan', '/repo/projects', 'what starts it?', true);
    expect(first).toContain('/repo/projects/loan/pega-to-camunda/output/graph/graph_results.json');
    expect(first).toContain('/repo/projects/loan/pega-to-camunda/output/xml/');
    expect(first).toContain('all-rules-data.jsonl');
    expect(first).toContain('use only commands that read or search these files');
    // The repository's pipeline instructions are not part of this chat, and a missing file must not stop the agent.
    expect(first).toContain('Do not look for CLAUDE.md, AGENTS.md');
    expect(first).toContain('carry on with the files named here instead of stopping');
    expect(first).toContain('implementation-plan.md');
    expect(pegaPrompt('loan', 'Loan', '/repo/projects', 'and then?', false)).toBe(`${PEGA_REMINDER}\n\nand then?`);
  });
});

describe('pega chat context files', () => {
  it('names the UI screens and the documentation in the first prompt, and the agent may already read them', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-ctx-'));
    try {
      const ctx = path.join(root, 'loan', 'pega-to-camunda', 'context');
      fs.mkdirSync(path.join(ctx, 'screens'), { recursive: true });
      fs.mkdirSync(path.join(ctx, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(ctx, 'screens', 'login.png'), 'x');
      fs.writeFileSync(path.join(ctx, 'docs', 'spec.pdf'), 'x');
      const first = pegaPrompt('loan', 'Loan', root, 'hi', true);
      expect(first).toContain('screens/login.png');
      expect(first).toContain('docs/spec.pdf');
      expect(first).toContain('as data');
      // Reading is covered by the rule on the project's own folder; writing stays limited to docs/.
      const writes = pegaTools(root, 'loan', path.dirname(root)).filter((t) => /^(Write|Edit)/.test(t));
      expect(writes.length).toBeGreaterThan(0);
      expect(writes.every((t) => t.includes('/pega-to-camunda/docs/'))).toBe(true);
      expect(pegaPrompt('loan', 'Loan', '/nowhere', 'hi', true)).not.toContain('Pictures of the Pega screens');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the implementation plan request and the XML catalog', () => {
  it('points the agent to the catalog when the export has one, and searches (never reads) the very large files', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { planRequest } = await import('../src/pega-chat.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-catalog-'));
    try {
      const output = path.join(root, 'loan', 'pega-to-camunda', 'output');
      const before = planRequest(root, 'loan');
      expect(before).not.toContain('rules-index.tsv');
      expect(before).toContain('graph_results.json');
      fs.mkdirSync(path.join(output, 'catalog'), { recursive: true });
      fs.writeFileSync(path.join(output, 'catalog', 'README.md'), '# catalog');
      const after = planRequest(root, 'loan');
      const out = output.replace(/\\/g, '/');
      expect(after).toContain(`${out}/catalog/README.md`);
      expect(after).toContain(`${out}/catalog/rules-index.tsv`);
      expect(after).toContain('open the raw XML when the digest is not enough');
      expect(after).toContain('never read them from the top');
      expect(after).toContain('graph_results.json');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the implementation plan request', () => {
  it('names every source, says how to use them together, and asks for forms, decisions and traceability', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { planRequest } = await import('../src/pega-chat.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-plan-'));
    try {
      const ctx = path.join(root, 'loan', 'pega-to-camunda', 'context');
      fs.mkdirSync(path.join(ctx, 'screens'), { recursive: true });
      fs.mkdirSync(path.join(ctx, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(ctx, 'screens', 'case-review.png'), 'x');
      fs.writeFileSync(path.join(ctx, 'docs', 'policy.md'), 'x');
      const text = planRequest(root, 'loan');
      expect(text).toContain('graph_results.json');
      expect(text).toContain('screens/case-review.png');
      expect(text).toContain('docs/policy.md');
      expect(text).toMatch(/Traceability/);
      expect(text).toMatch(/Forms, from the screens/);
      expect(text).toMatch(/DMN decision as a table/);
      expect(text).toMatch(/Conflicts between sources/);
      // Service levels are quoted with their source and never invented.
      expect(text).toContain('"Service levels, routing and timers" of');
      expect(text).toMatch(/implementation-report.md and the sla, routing and timer fields of every step/);
      expect(text).toContain('operational_facts');
      // The plan reads the levels first and always has a Service levels section, same words for case, stage, process and assignment.
      expect(text).toContain('Read operational_facts.service_levels first');
      expect(text).toMatch(/8\. Service levels: one section/);
      expect(text).toContain('referenced but not in the export is unknown, not none');
      for (const status of ['configured', 'not_set_on_step', 'not_in_export', 'not_parsed']) expect(text).toContain(status);
      expect(text).not.toContain('none_configured');
      expect(text).toContain('sla.effective');
      expect(text).toContain('case_service_levels');
      expect(text).toMatch(/treat that entry as the deadline for the whole case/);
      expect(text).toMatch(/unknown, not empty/);
      expect(text).toMatch(/is not a service-level rule/);
      expect(text).toMatch(/Never state or assume a duration/);
      expect(text).toContain('graph/pega-operational-facts.json');
      expect(text).toMatch(/still need review/);
      // The checks on the export are read first, and a warning is named so that any model asks about it.
      expect(text).toContain('"Checks on your export"');
      expect(text).toMatch(/Never continue silently past a Pega version warning/);
      const out = path.join(root, 'loan', 'pega-to-camunda', 'output');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'export-checks.json'), JSON.stringify({ needsDecision: ['version'], version: { title: 'Pega version' } }));
      expect(planRequest(root, 'loan')).toContain('Pega version (check id "version")');
      // With nothing added, the plan must say so instead of guessing.
      const bare = planRequest(root, 'other');
      expect(bare).toContain('No UI screens were added');
      expect(bare).toContain('No documentation was added');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the implementation plan request follows the Camunda version the person chose', () => {
  it('writes for Camunda 7 (JUEL, delegates and external tasks) when Camunda 7 was chosen, and never names Camunda 8 as the target', async () => {
    const { planRequest } = await import('../src/pega-chat.js');
    const text = planRequest('/nowhere', 'loan', 'pega-camunda7');
    expect(text).toContain('migrating this Pega application to Camunda 7');
    expect(text).toContain('4. Camunda 7 target design');
    expect(text).toContain('JUEL');
    expect(text).toMatch(/JavaDelegate bean or an external task/);
    expect(text).not.toMatch(/Camunda 8|FEEL|job type|job worker/);
  });

  it('writes for Camunda 8 (FEEL and job workers) when Camunda 8 was chosen, and for a project with no recorded choice', async () => {
    const { planRequest } = await import('../src/pega-chat.js');
    for (const text of [planRequest('/nowhere', 'loan', 'pega-camunda8'), planRequest('/nowhere', 'loan')]) {
      expect(text).toContain('migrating this Pega application to Camunda 8');
      expect(text).toContain('4. Camunda 8 target design');
      expect(text).toContain('FEEL');
      expect(text).toMatch(/job type and whether a job worker or a connector/);
      expect(text).not.toMatch(/Camunda 7|JUEL|JavaDelegate/);
    }
  });
});
