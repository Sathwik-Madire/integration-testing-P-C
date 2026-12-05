import { CUSTOM_MODEL_CONFIG as CONFIG } from '../../custom-model-shape.js';
import { customConfigContent, runKeyEnv, savedCustomModel } from '../../custom-model-run.js';
import type { AgentAdapter } from '../types.js';
import { configContent } from '../opencode/policy.js';
import { opencodeAdapter } from '../opencode/index.js';

/**
 * "Custom model": the person's own OpenAI-compatible server, run through OpenCode (see custom-model.ts). Everything about the run is OpenCode's, so the stream
 * filter, the shell rules and the skills folders are OpenCode's too; only the model and the provider come from the person's entry in Settings.
 * OpenCode itself was not run when this was written (it is not installed on the computer it was built on): the configuration follows OpenCode's documented
 * custom-provider form.
 */
export const customAdapter: AgentAdapter = {
  ...opencodeAdapter,
  id: CONFIG.agentId,
  label: CONFIG.agentLabel,
  verified: false,
  // The model is chosen in the Custom model card, not in the generic model list.
  ownModelCard: true,
  catalog: undefined,
  findHelp: opencodeAdapter.findHelp,
  setup: {
    install: ['Install OpenCode, the program Studio uses to talk to your own model server: npm install -g opencode-ai (or follow OpenCode\'s own guide).', 'Open a new terminal and run: opencode --version. A version number means it is installed.'],
    signIn: ['Nothing to sign in to. Fill in the address, model and key setting of your own server in the card below, then check the connection.'],
  },
  buildArgs: (ctx) => {
    const model = savedCustomModel();
    return opencodeAdapter.buildArgs({ ...ctx, model: model ? `${CONFIG.providerId}/${model.modelId}` : null });
  },
  launchEnv: (ctx) => {
    const model = savedCustomModel();
    if (!model) return opencodeAdapter.launchEnv?.(ctx) ?? {};
    return { ...ctx.profile?.env, OPENCODE_CONFIG_CONTENT: customConfigContent(model, configContent(undefined, [], ctx.profile?.hiddenSkills)), ...runKeyEnv(model) };
  },
};
