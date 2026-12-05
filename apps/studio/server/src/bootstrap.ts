import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgenticChoice } from '../../shared/types.js';
import { agenticArgv } from './agentic.js';
import { writeAttestation } from './approval-key.js';
import { baseEngineOf, bootstrapsOn, firstStageOf, importsPegaPlan, versionsFor } from './engines.js';
import { findPython, PYTHON_MISSING_TEXT } from './python.js';
import { importApprovedPegaPlan, writeStageCandidates } from './pega-plan-import.js';
import { readGenerationState } from './stages.js';

/**
 * The deterministic start of a new build project, done in code before the coding agent starts: make the folder, initialise the
 * generation state, then the checks of the pipeline skill's Preflight. Every agent turn re-reads the whole instruction context,
 * so each of these steps costs thousands of tokens when the agent runs it and nothing when Studio does. Nothing here decides
 * anything the person has not already chosen on the New project page, and nothing here ever throws.
 */

export type StepStatus = 'passed' | 'failed' | 'not-run';
export interface Step { status: StepStatus; detail: string }
export interface BootstrapResult {
  engine: string;
  version: string | null;
  steps: { folder: Step; init: Step; manifest: Step; tools: Step; status: Step; /** Only for a project handed over from Pega: the approved plan registered as the Camunda implementation plan. */ plan?: Step };
}

export interface CommandOutcome { code: number | null; output: string; timedOut: boolean; error: string | null }
/** Starts one program with an argument array (never a shell) and reports how it ended. Injected in tests. */
export type CommandRunner = (file: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<CommandOutcome>;

const STEP_TIMEOUT_MS = 30_000;
const OUTPUT_CAP = 800;
/** The tool scripts of each engine's Preflight step, as its pipeline skill lists them. */
const TOOL_SCRIPTS: Record<string, string[]> = {
  camunda: [
    ...['doc_to_graph.py', 'graph_query.py', 'graph_check.py'].map((f) => `.claude/skills/camunda-e2e-pipeline/scripts/${f}`),
    '.claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py',
  ],
  // Camunda 7 shares the requirements-graph tools; its own gates (graph_check.py, choices_pending.py and the others, all Python) live in the Camunda 7 skills and run from the stage skills.
  camunda7: ['doc_to_graph.py', 'graph_query.py'].map((f) => `.claude/skills/camunda-e2e-pipeline/scripts/${f}`),
  temporal: ['doc_to_graph.py', 'graph_query.py', 'graph_check.py', 'temporal_quality_gate.py'].map((f) => `.claude/skills/temporal-e2e-pipeline/scripts/${f}`),
};
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
export const RESOLUTION_SOURCES = new Set(['none', 'bootstrap-implementation-plan', 'approved-bpmn', 'generated-project']);

const passed = (detail: string): Step => ({ status: 'passed', detail });
const failed = (detail: string): Step => ({ status: 'failed', detail });
const notRun = (detail: string): Step => ({ status: 'not-run', detail });

/** The real runner: a program started with an argument array, a time limit and its output kept short. */
export const runCommand: CommandRunner = (file, args, { cwd, timeoutMs }) =>
  new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const done = (outcome: CommandOutcome) => { if (!settled) { settled = true; resolve(outcome); } };
    try {
      const child = spawn(file, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* already gone */ } }, timeoutMs);
      const keep = (chunk: Buffer) => { if (output.length < OUTPUT_CAP * 4) output += chunk.toString('utf-8'); };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
      child.on('error', (error) => { clearTimeout(timer); done({ code: null, output, timedOut, error: error.message }); });
      child.on('close', (code) => { clearTimeout(timer); done({ code, output, timedOut, error: null }); });
    } catch (error) {
      done({ code: null, output, timedOut, error: error instanceof Error ? error.message : String(error) });
    }
  });

const tail = (text: string): string => {
  const clean = text.trim().replace(/\r/g, '');
  return clean.length > OUTPUT_CAP ? `...${clean.slice(-OUTPUT_CAP)}` : clean;
};

const describeFailure = (what: string, outcome: CommandOutcome): string =>
  outcome.timedOut ? `${what} did not finish within ${STEP_TIMEOUT_MS / 1000} seconds.`
    : outcome.error ? `${what} could not be started: ${outcome.error}`
      : `${what} exited with code ${outcome.code}${outcome.output.trim() ? `: ${tail(outcome.output)}` : '.'}`;

export interface BootstrapInput {
  slug: string;
  name: string;
  engine: string | null;
  engineVersion: string | null;
  agentic: AgenticChoice | null;
  migration?: unknown;
  pega?: unknown;
  /** True once a Pega project was handed over to Camunda: its approved plan is then registered as the implementation plan. */
  pegaHandedOver?: boolean;
  /** The approver name from Settings, passed to `engine.js approve --approved-by`; null or absent leaves the approval unattributed. */
  approvedBy?: string | null;
  repoRoot: string;
  projectDir: string;
  /** Studio's own folder (its signing key lives there): when given, the new project is attested right after `engine.js init`. */
  studioDir?: string;
}

/**
 * True for a new build project whose engine (and, for Camunda, version) was chosen on the New project page and whose generation
 * state does not exist yet. A resumed project, a migration, a Pega project, an older project with no engine, and an engine
 * that needs more than the record holds are left to the agent, as before.
 */
export function bootstrapApplies(input: BootstrapInput): boolean {
  const { engine, engineVersion } = input;
  if (input.migration || input.pega) return false;
  if (!engine || !bootstrapsOn(engine)) return false;
  if (!input.name.trim() || !SLUG.test(input.slug)) return false;
  // An engine with versions (Camunda 8, Camunda 7) refuses `init` without one, and Studio never picks one for the person.
  if (versionsFor(engine).length > 0 && !(engineVersion && versionsFor(engine).includes(engineVersion))) return false;
  return readGenerationState(input.projectDir) === null;
}

/** The skill's manifest check for one engine, read from disk: stage ids, every skill and standard named, the resolution sources. */
export function checkManifest(repoRoot: string, engine: string): Step {
  const file = path.join(repoRoot, '.claude', 'skill-manifest.json');
  let manifest: { engines?: Record<string, { stages?: Record<string, Record<string, unknown>> }> };
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (error) {
    return failed(`.claude/skill-manifest.json could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stages = manifest.engines?.[engine]?.stages;
  if (!stages) return notRun(`.claude/skill-manifest.json has no engines.${engine} block, so Studio did not check it`);
  const problems: string[] = [];
  // The skill manifest's own stage names (not engine.js's state stages). The manifest declares no list of them, so the naming convention is written once here;
  // a manifest field that lists them would replace this.
  const expected = ['preflight', ...Array.from({ length: 9 }, (_, i) => `stage-${i + 1}`), 'security'];
  const have = Object.keys(stages);
  for (const id of expected) if (!have.includes(id)) problems.push(`stage '${id}' is missing`);
  for (const id of have) if (!expected.includes(id)) problems.push(`stage '${id}' is not expected`);
  const skillName = (entry: unknown): string | null => typeof entry === 'string' ? entry : (entry && typeof entry === 'object' && typeof (entry as { skill?: unknown }).skill === 'string') ? (entry as { skill: string }).skill : null;
  for (const [id, stage] of Object.entries(stages)) {
    const skills = ['required', 'conditional', 'phase1-conditional', 'phase2-conditional'].flatMap((k) => (Array.isArray(stage[k]) ? (stage[k] as unknown[]) : []));
    for (const entry of skills) {
      const name = skillName(entry);
      if (name === null || !fs.existsSync(path.join(repoRoot, '.claude', 'skills', name, 'SKILL.md'))) problems.push(`${id}: skill '${name ?? JSON.stringify(entry)}' has no .claude/skills/<name>/SKILL.md`);
    }
    for (const standard of Array.isArray(stage.standards) ? (stage.standards as unknown[]) : []) {
      if (typeof standard !== 'string' || !fs.existsSync(path.join(repoRoot, '.claude', 'standards', `${standard}.md`))) problems.push(`${id}: standard '${String(standard)}' has no .claude/standards/<name>.md`);
    }
    if (typeof stage.resolutionSource === 'string' && !RESOLUTION_SOURCES.has(stage.resolutionSource)) problems.push(`${id}: resolution source '${stage.resolutionSource}' is not allowed`);
  }
  return problems.length === 0 ? passed(`engines.${engine} names only skills and standards that exist`) : failed(`skill manifest (engines.${engine}) is inconsistent: ${problems.slice(0, 8).join('; ')}`);
}

/**
 * Makes the folder, initialises the generation state, then runs the deterministic part of the pipeline's Preflight. Returns null when
 * this project is not Studio's to bootstrap (see `bootstrapApplies`). Never throws: every failure is a step with its exact text.
 */
export async function runBootstrap(input: BootstrapInput, run: CommandRunner = runCommand, env: NodeJS.ProcessEnv = process.env, lookup: typeof findPython = findPython): Promise<BootstrapResult | null> {
  try {
    if (!bootstrapApplies(input)) return null;
    const engine = input.engine as string;
    const version = versionsFor(engine).length > 0 ? input.engineVersion : null;
    const steps: BootstrapResult['steps'] = {
      folder: notRun('not attempted'), init: notRun('not attempted'), manifest: notRun('not attempted'), tools: notRun('not attempted'), status: notRun('not attempted'),
    };
    const result: BootstrapResult = { engine, version, steps };
    const engineJs = path.join(input.repoRoot, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
    const options = { cwd: input.repoRoot, timeoutMs: STEP_TIMEOUT_MS };

    try {
      fs.mkdirSync(input.projectDir, { recursive: true });
      steps.folder = passed(`projects/${input.slug}/ exists`);
    } catch (error) {
      steps.folder = failed(`the folder projects/${input.slug}/ could not be created: ${error instanceof Error ? error.message : String(error)}`);
      return result;
    }

    const initArgs = [engineJs, 'init', '--project', input.projectDir, '--engine', engine, '--name', input.name, ...(version ? ['--engine-version', version] : []), ...agenticArgv(input.agentic)];
    const init = await run(process.execPath, initArgs, options);
    if (init.code !== 0 || init.timedOut || init.error) {
      steps.init = failed(describeFailure('`engine.js init`', init));
      return result;
    }
    steps.init = passed('generation state initialised');
    // Studio signs the project as soon as it exists, so every approval of it needs Studio's signature (the state file cannot say so: the agent can write it).
    if (input.studioDir) { try { writeAttestation(input.studioDir, input.projectDir); } catch { /* the engine is strict while a key exists, with or without it */ } }

    const planStage = firstStageOf(engine);
    if (input.pegaHandedOver && importsPegaPlan(engine) && planStage) steps.plan = await importApprovedPegaPlan({ slug: input.slug, projectDir: input.projectDir, engineJs, repoRoot: input.repoRoot, stage: planStage.id, approvedBy: input.approvedBy ?? null }, run);

    // An engine whose first stage the agent writes (the Pega to Camunda 7 mapping matrix) holds that stage's interview to the open points of the conversion report too.
    if (input.pegaHandedOver && !importsPegaPlan(engine) && planStage) { try { writeStageCandidates(input.projectDir, planStage.id); } catch { /* the engine then holds the stage to its own interview only; Studio checks the candidates itself */ } }

    steps.manifest = checkManifest(input.repoRoot, engine);

    const scripts = TOOL_SCRIPTS[baseEngineOf(engine)] ?? [];
    if (scripts.length > 0) {
      const python = lookup(input.repoRoot, env);
      if (!python.found) steps.tools = failed(`Python was not found, so the tools were not compiled: ${PYTHON_MISSING_TEXT}`);
      else {
        const compile = await run(python.found.file, [...python.found.args, '-m', 'py_compile', ...scripts.map((s) => path.join(input.repoRoot, s))], options);
        steps.tools = compile.code === 0 && !compile.timedOut && !compile.error ? passed(`${scripts.join(', ')} compile`) : failed(describeFailure('`python -m py_compile`', compile));
      }
    }

    const status = await run(process.execPath, [engineJs, 'status', '--project', input.projectDir], options);
    steps.status = status.code === 0 && !status.timedOut && !status.error ? passed('`engine.js status` runs') : failed(describeFailure('`engine.js status`', status));
    return result;
  } catch {
    return null;
  }
}
