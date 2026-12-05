/**
 * Plain-language labels for what Claude is doing. The label is chosen from the tool call but the call itself
 * (command, path, content) is never shown. Unknown activity falls back to the current stage, never to raw text.
 */
import { TEST_STEP, TEST_WORK } from '../../shared/test-activity.js';

interface Rule {
  pattern: RegExp;
  label: string;
}

const BASH: Rule[] = [
  { pattern: /doc_to_graph\.py.*--prepare-extraction/s, label: 'Reading your requirements' },
  { pattern: /doc_to_graph\.py/, label: 'Building the requirements graph' },
  { pattern: /(viewer|req-graph-viewer)[\\/]serve\.js/, label: 'Preparing the requirements view' },
  { pattern: /graph_query\.py/, label: 'Checking the requirements graph' },
  { pattern: /plan_interview\.py\s+add\b/, label: 'Preparing the questions for you' },
  { pattern: /plan_interview\.py\s+(next|status)\b/, label: 'Preparing the next question' },
  { pattern: /plan_interview\.py\s+(answer|defer)\b/, label: 'Recording your answer' },
  { pattern: /plan_interview\.py\s+(complete|render)\b/, label: 'Gathering your decisions into the plan' },
  { pattern: /graph_check\.py/, label: 'Checking that every requirement is covered' },
  { pattern: /security_gate\.py|security_summary\.py/, label: 'Checking the application is secure' },
  { pattern: /bpmn_quality_gate\.py|bpmn-layout-audit|bpmn lint|dmnlint/, label: 'Checking the process diagram' },
  { pattern: /engine\.js\s+init\b/, label: 'Setting up the project' },
  { pattern: /engine\.js\s+new-version\b/, label: 'Saving a draft for your review' },
  { pattern: /engine\.js\s+approve\b/, label: 'Recording your approval' },
  { pattern: /engine\.js\s+(start|complete|record-revision|rollback|skip)\b/, label: 'Updating project progress' },
  { pattern: /engine\.js\s+(status|check-gate)\b/, label: 'Checking project progress' },
  { pattern: /\b(pytest|vitest|jest)\b|mvn\b.*\btest\b|npm\s+(run\s+)?test\b|go\s+test\b/, label: TEST_STEP.running },
  { pattern: /npm\s+run\s+build|vite\s+build|\btsc\b|mvn\b.*\b(compile|package)\b/, label: 'Building the application' },
  { pattern: /npm\s+(install|ci)\b|pip\s+install|uv\s+pip|npx\b/, label: 'Preparing the build tools' },
  { pattern: /c8run|c8ctl|zeebe|\/v2\/topology|api\/agent\/runtime|camunda-bpm-run|engine-rest/, label: 'Checking the local engine' },
];

const FILE_RULES: Rule[] = [
  { pattern: /implementation-plan/i, label: 'Writing the plan' },
  { pattern: /workflow-spec/i, label: 'Writing the workflow design' },
  { pattern: /(worker|backend)-plan/i, label: 'Writing the build plan' },
  { pattern: /db-design/i, label: 'Designing the database' },
  { pattern: /\.bpmn$/i, label: 'Drawing the process diagram' },
  { pattern: /\.dmn$/i, label: 'Writing the decision table' },
  { pattern: /\.form$/i, label: 'Designing a task form' },
  { pattern: /(^|[\\/])(db[\\/]migrations?|migration)[\\/]|\.sql$/i, label: 'Writing the database setup' },
  { pattern: /(^|[\\/])(frontend|web|ui)[\\/]/i, label: 'Building the screens' },
  { pattern: /(^|[\\/])tests?[\\/]|\.(test|spec)\.|_test\./i, label: TEST_STEP.writing },
  { pattern: /[\\/]requirements[\\/]/i, label: 'Recording the requirements' },
  // Only code inside the application's own folders is application code; a helper script elsewhere (a generator in the temp folder) is not.
  { pattern: /(^|[\\/])(backend|app|src|workers?)[\\/].*\.(java|ts|tsx|js|py|go|kt)$/i, label: 'Writing the application code' },
];

/**
 * What a file being read is, in plain words, chosen by the kind of file (never by its name or path, which are not shown). The first matching rule wins.
 * Reading is most of what a plan takes, so without these the live line would say the same thing for minutes.
 */
const READ_RULES: Rule[] = [
  { pattern: /pega-graph|graph_results|pega[\\/]output[\\/]graph/i, label: 'Reading the Pega workflow graph' },
  { pattern: /implementation-report|pega-implementation|analysis/i, label: 'Reading the analysis report' },
  { pattern: /(^|[\\/])screens?[\\/]|\.(png|jpe?g|webp|gif)\b/i, label: 'Looking at the screens' },
  { pattern: /(^|[\\/])(docs[\\/]original|context[\\/]docs)[\\/]|\.(pdf|docx)\b/i, label: 'Reading the documentation you added' },
  { pattern: /(^|[\\/])organization[\\/]/i, label: "Reading your organization's rules and templates" },
  { pattern: /[\\/]requirements[\\/]|(^|[\\/])BRD[\\/]/i, label: 'Reading your requirements' },
  { pattern: /\.(bpmn|dmn|form)\b/i, label: 'Reading the process models' },
  { pattern: /(^|[\\/])\.(claude|agents|kiro)[\\/]|(^|[\\/])(skills|standards)[\\/]/i, label: 'Reading the build instructions' },
  { pattern: /(^|[\\/])(backend|app|src|workers?|frontend|web)[\\/].*\.(java|ts|tsx|js|py|go|kt|sql|ya?ml|properties)\b/i, label: 'Reading the application code' },
];

/** The plain label for reading `target` (a path, or the text of a command that reads), or the general one when the kind of file is not known. */
export const readLabel = (target: string): string => READ_RULES.find((r) => r.pattern.test(target))?.label ?? 'Reading the project files';

/** How long a line that only says what is being read is held back after the last progress line, so a long read changes the status without filling the chat. */
export const READING_STEP_GAP_MS = 8000;

/** True when a line that only says what is being read should be held back: another progress line was shown less than the gap ago. Any other line is never held back. */
export const holdBackReading = (label: string, lastAt: number | undefined, now: number): boolean => isReadingLabel(label) && lastAt !== undefined && now - lastAt < READING_STEP_GAP_MS;

/** A step line that only says what is being looked at. These are shown at most once in a while, so a long read does not fill the chat. */
export const isReadingLabel = (label: string): boolean => /^(Reading|Looking at|Searching) /.test(label);

/** Shell commands that only read (cat, type, Get-Content, grep and the like), not ones that write with a redirect or a heredoc. */
const READS_FILES = /^\s*(cat|type|head|tail|less|more|Get-Content|gc|Select-String|rg|grep|findstr|sed|awk|ls|dir|Get-ChildItem|tree|find)\b(?![^|;&]*>)/i;

/** The helper agents (`.claude/agents`): the name and role shown on a card, and the one line said whenever it acts. Its individual calls are never itemised. */
export interface SubagentInfo {
  /** The id of the agent file (`.claude/agents/<id>.md`); never sent to the browser. */
  id: string;
  name: string;
  role: string;
  label: string;
}
const SUBAGENTS: Record<string, SubagentInfo> = {
  brickwright: { id: 'brickwright', name: 'Brickwright', role: 'Writes the code', label: 'Brickwright is writing the code' },
  plumbline: { id: 'plumbline', name: 'Plumbline', role: 'Runs the tests', label: 'Plumbline is running the tests' },
};

/** The one line said whenever a helper acts. Its card already says it, so the chat does not repeat it as a progress line. */
export const isHelperLabel = (label: string): boolean => Object.values(SUBAGENTS).some((h) => h.label === label);

/** What a card shows for a helper, or null for a helper Studio does not know (it is then never named). */
export const subagentInfo = (type: string | null | undefined): SubagentInfo | null =>
  typeof type === 'string' && Object.hasOwn(SUBAGENTS, type) ? SUBAGENTS[type] : null;

/**
 * Tells a subagent's tool calls from the main agent's. A run delegates with an `Agent` call that names the helper
 * (`subagent_type`); every call the helper then makes carries that call's id as its parent. Only the helper's name
 * is kept, never what it was asked or what it said.
 */
export class SubagentTracker {
  private readonly names = new Map<string, string>();

  /** The known helper this call starts (an `Agent` call naming it), or null. */
  started(fact: { name: string; input: Record<string, unknown>; id?: string }): SubagentInfo | null {
    return (fact.name === 'Agent' || fact.name === 'Task') && fact.id !== undefined ? subagentInfo(fact.input.subagent_type as string) : null;
  }

  /** The known helper a finished call id stood for (its result arrived), or null. */
  finished(id: string): SubagentInfo | null {
    return subagentInfo(this.names.get(id));
  }

  /** The helper that made this call, or null for the main agent (and for a helper this tracker never saw start). */
  observe(fact: { name: string; input: Record<string, unknown>; id?: string; parentId?: string }): string | null {
    if ((fact.name === 'Agent' || fact.name === 'Task') && fact.id !== undefined && typeof fact.input.subagent_type === 'string') {
      this.names.set(fact.id, fact.input.subagent_type);
    }
    return fact.parentId === undefined ? null : (this.names.get(fact.parentId) ?? null);
  }

}

/**
 * Label for a tool call, or null when the call is too small to be worth a line (reading, searching).
 * `agent` is the helper that made the call (see SubagentTracker); a delegation names the helper in `input.subagent_type`.
 */
export function stepLabel(name: string, input: Record<string, unknown>, stageLabel: string | null, agent: string | null = null): string | null {
  if (name === 'TodoWrite' || name === 'ToolSearch') return null;
  // Reading and searching say what is being looked at, by kind of file, so a long read does not look like a stall. A helper's own reads stay on its card.
  if ((name === 'Read' || name === 'Glob' || name === 'Grep') && agent !== null) return null;
  if (name === 'Read') return readLabel(String(input.file_path ?? input.path ?? ''));
  if (name === 'Glob' || name === 'Grep') return `Searching ${/pega/i.test(String(input.path ?? input.pattern ?? '')) ? 'the Pega export' : 'the project files'}`;
  const helper = subagentInfo(agent) ?? ((name === 'Agent' || name === 'Task') ? subagentInfo(input.subagent_type as string) : null);
  if (helper) return helper.label;
  const fallback = stageLabel ? `Working on ${stageLabel.toLowerCase()}` : 'Working on your project';

  if (name === 'Bash' || name === 'PowerShell') {
    const command = String(input.command ?? '');
    const rule = BASH.find((r) => r.pattern.test(command));
    if (rule) return rule.label;
    if (/^\s*(mkdir|New-Item)\b/i.test(command)) return 'Creating project folders';
    if (READS_FILES.test(command)) return /^\s*(ls|dir|Get-ChildItem|tree|find|rg|grep|findstr|Select-String)\b/i.test(command) ? 'Searching the project files' : readLabel(command);
    return fallback;
  }
  if (name === 'Write' || name === 'Edit' || name === 'NotebookEdit') {
    const target = String(input.file_path ?? '');
    return FILE_RULES.find((r) => r.pattern.test(target))?.label ?? 'Writing project files';
  }
  if (name === 'Skill') return stageLabel ? `Preparing ${stageLabel.toLowerCase()}` : 'Preparing the next step';
  if (name === 'Agent' || name === 'Task') return 'Getting a second opinion';
  return fallback;
}

/**
 * Commands that take a while or keep running, said in plain words for the live "still running" line: the label never holds the command or its output.
 * The first matching rule wins; a command no rule knows is not shown unless the agent starts it in the background.
 */
const WORK: { pattern: RegExp; label: string; server?: boolean }[] = [
  { pattern: /mvn[^|;&]*\b(spring-boot:run|quarkus:dev)\b|java\s+(-\S+\s+)*-jar\b|\bnpm\s+(run\s+)?(start|dev|serve)\b|vite(\s+(dev|preview|serve))?\s*(\s--|$)|c8run(\.exe)?\s+start\b|camunda-bpm-run|start\.(sh|bat)\b/i, label: 'Starting the application', server: true },
  { pattern: /mvn[^|;&]*\btest\b|mvnw[^|;&]*\btest\b|gradle[^|;&]*\btest\b|go\s+test\b/i, label: TEST_WORK.backend },
  { pattern: /\b(vitest|jest)\b|npm\s+(run\s+)?test\b|playwright\s+test/i, label: TEST_WORK.screens },
  { pattern: /\bpytest\b|node\s+--test\b|python[^|;&]*-m\s+pytest/i, label: TEST_WORK.other },
  { pattern: /mvn[^|;&]*\b(package|compile|verify|install)\b|mvnw[^|;&]*\b(package|compile|verify)\b|gradle[^|;&]*\bbuild\b/i, label: 'Building the backend' },
  { pattern: /npm\s+run\s+build|vite\s+build|\btsc\b/i, label: 'Building the screens' },
  { pattern: /npm\s+(install|ci|i|add)\b|pnpm\s+(install|add|i)\b|yarn\s+(install|add)\b|pip3?\s+install|uv\s+pip|\bnpx\b|mvn[^|;&]*dependency:/i, label: 'Preparing the build tools' },
  { pattern: /security_gate\.py|bpmn_quality_gate\.py|graph_check\.py/i, label: 'Running the checks' },
];

/**
 * The plain label for a long or background command, or null when the call is short and ordinary. `background` is true when the agent says it keeps running
 * (Claude's `run_in_background`, a trailing `&`) or the command starts a server; such a line stays until the run ends.
 */
export function workLabel(name: string, input: Record<string, unknown>): { label: string; background: boolean } | null {
  if (name !== 'Bash' && name !== 'PowerShell') return null;
  const command = String(input.command ?? '');
  const detached = input.run_in_background === true || /&\s*$/.test(command.trim()) || /^\s*start\s+\/b\b/i.test(command);
  const rule = WORK.find((r) => r.pattern.test(command));
  if (rule) return { label: rule.label, background: detached || rule.server === true };
  return detached ? { label: 'Running something in the background', background: true } : null;
}
