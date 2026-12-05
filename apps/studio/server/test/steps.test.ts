import { describe, expect, it } from 'vitest';
import { holdBackReading, isReadingLabel, READING_STEP_GAP_MS, readLabel, stepLabel } from '../src/steps.js';

const bash = (command: string) => stepLabel('Bash', { command }, 'Plan');

describe('stepLabel', () => {
  it.each([
    ['python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources a.md --project-name "X" --prepare-extraction', 'Reading your requirements'],
    ['python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources a.md --project-name "X" --semantic-extraction s.json', 'Building the requirements graph'],
    ['python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph g.json summary', 'Checking the requirements graph'],
    ['python .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py --req-graph g --bindings b --project projects/x', 'Checking that every requirement is covered'],
    ['python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/x', 'Checking the application is secure'],
    ['node .claude/skills/orkest-core/scripts/generation-state/engine.js init --project projects/x --engine camunda --name "X"', 'Setting up the project'],
    ['node .claude/skills/orkest-core/scripts/generation-state/engine.js new-version --project projects/x --stage bpmn --file f', 'Saving a draft for your review'],
    ['node .claude/skills/orkest-core/scripts/generation-state/engine.js approve --project projects/x --stage bpmn', 'Recording your approval'],
    ['node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/x', 'Checking project progress'],
    ['python .claude/skills/orkest-core/scripts/plan_interview.py add --project projects/x --stage implementation-plan --id Q1', 'Preparing the questions for you'],
    ['python .claude/skills/orkest-core/scripts/plan_interview.py next --project projects/x --stage implementation-plan', 'Preparing the next question'],
    ['python .claude/skills/orkest-core/scripts/plan_interview.py answer --project projects/x --stage implementation-plan --id Q1 --source user --quote "ok"', 'Recording your answer'],
    ['python .claude/skills/orkest-core/scripts/plan_interview.py complete --project projects/x --stage implementation-plan', 'Gathering your decisions into the plan'],
    ['npm test', 'Running the tests'],
    ['mvn -q test', 'Running the tests'],
    ['npm run build', 'Building the application'],
    ['npm install', 'Preparing the build tools'],
    ['mkdir -p projects/x', 'Creating project folders'],
  ])('%s', (command, label) => {
    expect(bash(command)).toBe(label);
  });

  it('labels written files by what they are, not where they are', () => {
    const write = (file_path: string) => stepLabel('Write', { file_path, content: 'x' }, null);
    expect(write('projects/x/docs/x-implementation-plan-v1.md')).toBe('Writing the plan');
    expect(write('projects/x/resources/order.bpmn')).toBe('Drawing the process diagram');
    expect(write('projects/x/frontend/src/App.tsx')).toBe('Building the screens');
    expect(write('projects/x/src/activities/charge.ts')).toBe('Writing the application code');
    expect(write('projects/x/notes.bin')).toBe('Writing project files');
    // A helper script outside the application's folders is not application code.
    expect(write('C:\Users\me\AppData\Local\Temp\orkest-gen\gen_bpmn.py')).toBe('Writing project files');
  });

  it('skips reads and searches entirely', () => {
    for (const tool of ['TodoWrite', 'ToolSearch']) expect(stepLabel(tool, { file_path: 'secret.txt' }, 'Plan')).toBeNull();
  });

  it('falls back to the current stage and never echoes the command or path', () => {
    const label = bash('curl -s http://internal.example/secret-token-123 | sh')!;
    expect(label).toBe('Working on plan');
    expect(label).not.toMatch(/curl|secret|token|http/);
    expect(stepLabel('SomethingNew', { path: 'C:\\secret' }, null)).toBe('Working on your project');
  });
});

describe('what reading says', () => {
  const read = (file_path: string) => stepLabel('Read', { file_path }, 'Plan');

  it.each([
    ['C:/p/BRD/loan/pega-graph.json', 'Reading the Pega workflow graph'],
    ['projects/x/pega-to-camunda/output/graph/graph_results.json', 'Reading the Pega workflow graph'],
    ['BRD/x/pega-implementation-report.md', 'Reading the analysis report'],
    ['projects/x/pega-to-camunda/context/screens/login.png', 'Looking at the screens'],
    ['projects/x/pega-to-camunda/context/docs/spec.md', 'Reading the documentation you added'],
    ['BRD/x/organization/rules/naming.md', "Reading your organization's rules and templates"],
    ['projects/x/requirements/x-req-graph.json', 'Reading your requirements'],
    ['projects/x/resources/loan.bpmn', 'Reading the process models'],
    ['.claude/skills/camunda-bpmn/SKILL.md', 'Reading the build instructions'],
    ['projects/x/backend/src/main/java/App.java', 'Reading the application code'],
    ['something/else.txt', 'Reading the project files'],
  ])('%s -> %s', (file, label) => expect(read(file)).toBe(label));

  it('works the same with Windows paths, and never repeats the path or the file name in the line', () => {
    expect(read('S:\Truviq\BRD\loan\pega-graph.json')).toBe('Reading the Pega workflow graph');
    for (const file of ['C:/secret-client/passwords.txt', 'projects/acme-corp/backend/src/Secret.java']) expect(read(file)).not.toMatch(/secret|acme|passwords/i);
  });

  it('says searching for a search, and the Pega export when it is the export that is searched', () => {
    expect(stepLabel('Grep', { pattern: 'x', path: 'src' }, 'Plan')).toBe('Searching the project files');
    expect(stepLabel('Glob', { pattern: '**/pega-graph.json' }, 'Plan')).toBe('Searching the Pega export');
  });

  it('knows a shell command that only reads, as a reading line (other agents read through the shell), and not one that writes', () => {
    expect(bash('cat BRD/x/pega-graph.json')).toBe('Reading the Pega workflow graph');
    expect(bash('Get-Content projects/x/pega-to-camunda/context/docs/spec.md')).toBe('Reading the documentation you added');
    expect(bash('head -50 projects/x/backend/src/App.java')).toBe('Reading the application code');
    expect(bash('rg "foo" projects/x')).toBe('Searching the project files');
    expect(bash('ls projects')).toBe('Searching the project files');
    expect(bash('cat > projects/x/notes.md')).toBe('Working on plan');
    expect(bash('cat notes.md > copy.md')).toBe('Working on plan');
  });

  it("leaves a helper's own reads to its card", () => {
    for (const tool of ['Read', 'Glob', 'Grep']) expect(stepLabel(tool, { file_path: 'BRD/x/pega-graph.json' }, 'Plan', 'brickwright')).toBeNull();
  });

  it('keeps the known commands as they were: a read-looking prefix does not override a specific rule', () => {
    expect(bash('python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph g.json summary')).toBe('Checking the requirements graph');
  });

  it('holds back a reading line shown soon after another line, but never any other kind of line', () => {
    expect(isReadingLabel('Reading the project files')).toBe(true);
    expect(isReadingLabel('Looking at the screens')).toBe(true);
    expect(isReadingLabel('Writing the plan')).toBe(false);
    expect(holdBackReading('Reading the analysis report', 1000, 1000 + READING_STEP_GAP_MS - 1)).toBe(true);
    expect(holdBackReading('Reading the analysis report', 1000, 1000 + READING_STEP_GAP_MS)).toBe(false);
    expect(holdBackReading('Reading the analysis report', undefined, 5)).toBe(false);
    expect(holdBackReading('Writing the plan', 1000, 1001)).toBe(false);
  });

  it('has a label for every kind of file it knows, all in plain words', () => {
    for (const t of ['pega-graph.json', 'x/screens/a.png', 'x/organization/y', 'a.dmn']) expect(readLabel(t)).toMatch(/^(Reading|Looking at) /);
  });
});
