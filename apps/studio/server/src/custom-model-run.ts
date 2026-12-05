import fs from 'node:fs';
import { configContent } from './agents/opencode/policy.js';
import { CUSTOM_MODEL_CONFIG as CONFIG, normalizeCustomModel, type CustomModel } from './custom-model-shape.js';
import { secretStore } from './openbao/store.js';
import { settingsFile, studioFolder } from './studio-folder.js';

/**
 * The "Custom model" coding agent: the person's own OpenAI-compatible server (vLLM, Ollama, LM Studio, LiteLLM, any gateway), run through OpenCode.
 *
 * Studio invents no agent loop. For each run it hands OpenCode an inline configuration (OPENCODE_CONFIG_CONTENT, never a file in the repository) that holds
 * the usual shell rules plus ONE provider block built from the person's entry. The key is never in that block, in a file Studio writes for OpenCode, or in
 * a command line: the block says `{env:NAME}` and the value reaches OpenCode only through its environment, by NAME. The value itself is typed in the
 * Studio card and kept like every other typed secret, in the secret store (openbao/store.ts); one saved before is still read from the Studio env folder.
 */


/** The saved entry, read straight from Studio's settings file. This module (used by the coding-agent adapter) must not import settings.ts, which imports the adapters. */
export function savedCustomModel(env: NodeJS.ProcessEnv = process.env): CustomModel | null {
  try {
    return normalizeCustomModel((JSON.parse(fs.readFileSync(settingsFile(env), 'utf-8')) as { customModel?: unknown }).customModel);
  } catch {
    return null;
  }
}

/** The configuration for a run: the neutral shell policy OpenCode already gets, plus the provider and the chosen model. Holds the key's NAME at most. */
export function customConfigContent(model: CustomModel, base: string = configContent()): string {
  const config = JSON.parse(base) as Record<string, unknown>;
  const options: Record<string, string> = { baseURL: model.baseUrl };
  if (model.keyEnvName) options.apiKey = `{env:${model.keyEnvName}}`;
  return JSON.stringify({
    ...config,
    model: `${CONFIG.providerId}/${model.modelId}`,
    provider: {
      [CONFIG.providerId]: {
        npm: CONFIG.npmPackage,
        name: CONFIG.agentLabel,
        options,
        models: { [model.modelId]: { name: model.modelId, tool_call: true } },
      },
    },
  });
}

/** The key the person typed in Studio for this name, or null: from the secret store. */
export function storedKey(name: string, _studioDir: string = studioFolder()): string | null {
  return secretStore().project(CONFIG.envFolderPseudoProject).get(name) ?? null;
}

/** Where the key for this entry comes from: the value typed in Studio, else the one saved for all projects (never the computer's own environment), else nowhere. */
export function keySource(model: CustomModel, _env: NodeJS.ProcessEnv = process.env, studioDir: string = studioFolder()): 'studio' | 'environment' | null {
  if (!model.keyEnvName) return null;
  if (storedKey(model.keyEnvName, studioDir) !== null) return 'studio';
  return secretStore().shared().has(model.keyEnvName) ? 'environment' : null;
}

/** The variables a run adds: the key under its NAME when Studio holds it (otherwise the server needs none). */
export function runKeyEnv(model: CustomModel, studioDir: string = studioFolder()): Record<string, string> {
  if (!model.keyEnvName) return {};
  const value = storedKey(model.keyEnvName, studioDir);
  return value === null ? {} : { [model.keyEnvName]: value };
}

