import fs from 'node:fs';
import path from 'node:path';

/**
 * On Windows the folder `...\Microsoft\WindowsApps` can hold a `bash.exe` that only launches WSL. With no Linux distribution installed it cannot run a command,
 * and an agent that finds it first on the PATH (Codex does) stops with "Bash is unavailable" instead of using Git Bash or PowerShell.
 * Returns the environment without that folder on the PATH, and only when it holds such a launcher; every other environment is returned as it is.
 */
export function withoutWslLauncher(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = fs.existsSync): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env;
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  if (!key || !env[key]) return env;
  const folders = env[key]!.split(path.win32.delimiter);
  const isLauncherFolder = (folder: string): boolean => {
    const cleaned = folder.trim().replace(/^"(.*)"$/, '$1');
    return /[\\/]microsoft[\\/]windowsapps[\\/]?$/i.test(cleaned) && exists(path.win32.join(cleaned, 'bash.exe'));
  };
  const kept = folders.filter((folder) => !isLauncherFolder(folder));
  return kept.length === folders.length ? env : { ...env, [key]: kept.join(path.win32.delimiter) };
}
