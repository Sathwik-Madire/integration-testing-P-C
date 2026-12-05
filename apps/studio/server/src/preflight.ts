import fs from 'node:fs';
import path from 'node:path';
import type { BootstrapResult, Step } from './bootstrap.js';
import { readGenerationState } from './stages.js';
import { LAYOUT } from './config.js';

/**
 * What Studio has already looked at before it starts the coding agent, written into the agent's first message. Every turn of an agent re-reads the whole
 * instruction context, so each "does the project exist yet?" check it runs itself costs a full turn of tokens; Studio answers it in code, for nothing.
 * Facts only: nothing here starts, changes or decides anything. With a `bootstrap` result it also says what Studio did (made the folder, initialised the
 * state, ran the preflight checks); a step that failed or did not run is never reported as done.
 */
export function preflightStatement(slug: string, projectDir: string, stages: string | null, bootstrap: BootstrapResult | null = null): string {
  const folder = fs.existsSync(projectDir);
  const graph = fs.existsSync(path.join(projectDir, LAYOUT.requirements, `${slug}-req-graph.json`));
  const state = readGenerationState(projectDir) !== null;
  const lines = [
    'Studio has already checked this, in code, before starting you. Do not run a command or read a file only to check it again; start from these facts:',
    `- The folder projects/${slug}/ ${folder ? 'exists' : 'does not exist yet'}.`,
    `- Its generation state ${state ? `exists${stages ? ` (${stages})` : ''}` : 'does not exist yet, so the project still has to be initialised'}.`,
    `- The requirements graph ${graph ? 'exists' : 'does not exist yet'}.`,
  ];
  return bootstrap ? [...lines, ...bootstrapLines(slug, bootstrap)].join('\n') : lines.join('\n');
}

const engineWords = (b: BootstrapResult): string => `engine ${b.engine}${b.version ? `, version ${b.version}` : ''}`;

/** What Studio did and checked for a new project, step by step; only what ran and passed is claimed as done. */
export function bootstrapLines(slug: string, b: BootstrapResult): string[] {
  const { folder, init, manifest, tools, status, plan } = b.steps;
  const out: string[] = [];
  if (folder.status === 'passed' && init.status === 'passed') {
    out.push(`- Studio created the folder projects/${slug}/ and initialised the generation state (${engineWords(b)}). Bootstrap steps 1 to 6 are done: do not repeat them and do not run \`engine.js init\`. Continue with Stage 1.`);
  } else {
    const broken = folder.status === 'failed' ? folder : init;
    out.push(`- Studio tried to create the folder and initialise the generation state (${engineWords(b)}) and it FAILED: ${broken.detail} Do the Bootstrap yourself, starting from this error (fix the cause; do not pick another engine or version).`);
    return out;
  }
  if (plan) {
    if (plan.status === 'passed') out.push(`- Handed over from Pega: ${plan.detail}. Stage 1 (the plan) is therefore DONE and approved by the person: follow "Handed over from Pega" in the Stage 1 reference. Do not write a plan, do not run the Stage 1 planning interview and do not ask again what the plan's Decisions settle.`);
    else if (plan.status === 'failed') out.push(`- Handed over from Pega: registering the approved Pega plan FAILED: ${plan.detail}. Run \`engine.js status\` to see what was recorded and tell the person; do not register or approve the plan yourself.`);
    else out.push(`- Handed over from Pega, but Studio did not register the plan: ${plan.detail}. Run Stage 1 as for any project, with the Pega plan as a requirement source, and ask only what its Decisions leave open.`);
  }
  const checks: [string, Step][] = [['the skill manifest is consistent', manifest], ['the engine tool scripts compile', tools], ['`engine.js status` runs', status]];
  const done = checks.filter(([, s]) => s.status === 'passed').map(([label]) => label);
  if (done.length > 0) out.push(`- Studio ran these preflight checks and they passed: ${done.join('; ')}. Do not run them again.`);
  for (const [label, step] of checks) {
    if (step.status === 'failed') out.push(`- Preflight check FAILED (${label}): ${step.detail} Fix this before Stage 1.`);
    else if (step.status === 'not-run') out.push(`- Studio did not run the preflight check "${label}" (${step.detail}); do it yourself if the skill asks for it.`);
  }
  out.push('- Any other Preflight step the skill lists (for example a tool on the PATH) was not run by Studio and is still yours.');
  return out;
}
