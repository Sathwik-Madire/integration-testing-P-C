import os from 'node:os';
import path from 'node:path';

/** Where Studio keeps its own files. A leaf module (it imports nothing of Studio's), so the coding-agent adapters can use it without a circular import of settings.ts. */
export const settingsFile = (env: NodeJS.ProcessEnv = process.env): string =>
  env.STUDIO_SETTINGS_FILE ? path.resolve(env.STUDIO_SETTINGS_FILE) : path.join(os.homedir(), '.orkest-studio', 'settings.json');

/** The folder Studio keeps its own files in: the settings file's folder. */
export const studioFolder = (env: NodeJS.ProcessEnv = process.env): string => path.dirname(settingsFile(env));
