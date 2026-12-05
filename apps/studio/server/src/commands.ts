import fs from 'node:fs';
import path from 'node:path';
import type { EngineChoice } from '../../shared/types.js';
import { activeEngineIds, buildEngineIds, commandFor } from './engines.js';

// Studio adds to what the pipeline commands declare. Loading a skill only reads instructions, and the command
// files do not list the Skill tool. Stages 8 and 9 also run the checks, the tests and the local servers the way
// this repository sets them up: Python from the project's virtual environment, and plain requests to the local machine to confirm a server is up. Each entry is narrow; none is a blanket shell.
const EXTRA_TOOLS = [
  'Skill',
  'Bash(.venv/Scripts/python* .claude/skills/*)',
  'Bash(.venv/bin/python* .claude/skills/*)',
  'Bash(python -m py_compile .claude/skills/*)',
  'Bash(.venv/Scripts/python* -m py_compile .claude/skills/*)',
  'Bash(.venv/bin/python* -m py_compile .claude/skills/*)',
  'Bash(python -m pytest *)',
  'Bash(.venv/Scripts/python* -m pytest *)',
  'Bash(.venv/bin/python* -m pytest *)',
  'Bash(node --test *)',
  // Lists what is inside a library. Only the listing form: creating or changing an archive is not allowed.
  'Bash(jar tf *)',
  'Bash(curl *http://127.0.0.1*)',
  'Bash(curl *http://localhost*)',
];

/**
 * Permission to run the Camunda 8 Run executable at a configured location, written the two ways a shell on Windows
 * may spell it (`C:/dir/c8run.exe` and `/c/dir/c8run.exe`). Nothing else under that folder is allowed.
 */
export function c8runTools(c8runPath: string | null): string[] {
  return pathForms(c8runPath).map((form) => `Bash(${form} *)`);
}

function pathForms(location: string | null): string[] {
  if (!location) return [];
  const forward = location.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\//.exec(forward);
  return drive ? [forward, `/${drive[1].toLowerCase()}/${forward.slice(3)}`] : [forward];
}

/** Camunda 8 Run only starts from inside its own folder, so Claude may change into that one folder and no other. */
export function c8runFolderTools(c8runPath: string | null): string[] {
  return pathForms(c8runPath ? path.dirname(c8runPath.replace(/\\/g, '/')) : null).map((form) => `Bash(cd ${form})`);
}

/**
 * Splits a comma-separated list at the top level, so `Bash(a, b)` stays one entry. A bracket or a comma inside a quoted piece (`Bash(echo ")")`) does not count,
 * and a backslash inside double quotes protects the next character. A quote that is never closed is read as plain text, so the rest is not swallowed.
 */
export function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === '"' || ch === "'") {
      // Look for the closing quote; without one this is just an apostrophe or a stray quote.
      let end = -1;
      for (let j = i + 1; j < list.length; j++) {
        if (ch === '"' && list[j] === '\\') { j++; continue; }
        if (list[j] === ch) { end = j; break; }
      }
      if (end !== -1) {
        current += list.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

export function parseAllowedTools(markdown: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  const line = front?.[1].split(/\r?\n/).find((l) => l.startsWith('allowed-tools:'));
  return line ? splitTopLevel(line.slice('allowed-tools:'.length)) : [];
}

/** The tool allow-list a run is given: exactly what the pipeline command itself declares. */
export function allowedToolsFor(repoRoot: string, choice: EngineChoice, c8runPath: string | null = null): string[] {
  // `auto` may route to any build engine that is shown (ORKEST_ENGINES), so it gets the tools of each of their commands (never the migration command's).
  const commands = choice === 'auto' ? activeEngineIds().filter((id) => buildEngineIds.includes(id)).map(commandFor) : [commandFor(choice)];
  const tools = new Set<string>([...EXTRA_TOOLS, ...c8runTools(c8runPath), ...c8runFolderTools(c8runPath)]);
  for (const command of commands) {
    const file = path.join(repoRoot, '.claude', 'commands', `${command}.md`);
    for (const tool of parseAllowedTools(fs.readFileSync(file, 'utf-8'))) tools.add(tool);
  }
  return [...tools];
}
