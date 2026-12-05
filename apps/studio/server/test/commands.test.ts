import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildEngineIds, commandFor, engineIds } from '../src/engines.js';
import { allowedToolsFor, c8runFolderTools, c8runTools, parseAllowedTools, splitTopLevel } from '../src/commands.js';
import { REPO_ROOT } from './helpers.js';

describe('allowed tools come from the pipeline commands themselves', () => {
  it('splits only at the top level', () => {
    expect(splitTopLevel('Read, Bash(git log, git diff), Edit')).toEqual(['Read', 'Bash(git log, git diff)', 'Edit']);
    // a bracket or a comma inside quotes does not end or split an entry
    expect(splitTopLevel('Read, Bash(echo ")"), Edit')).toEqual(['Read', 'Bash(echo ")")', 'Edit']);
    expect(splitTopLevel("Bash(echo 'a, b'), Edit")).toEqual(["Bash(echo 'a, b')", 'Edit']);
    expect(splitTopLevel('Bash(echo "a \\" ) b"), Edit')).toEqual(['Bash(echo "a \\" ) b")', 'Edit']);
    // a quote that never closes is plain text, and a stray closing bracket cannot hide the commas after it
    expect(splitTopLevel("Bash(echo don't), Edit")).toEqual(["Bash(echo don't)", 'Edit']);
    expect(splitTopLevel('Read), Edit')).toEqual(['Read)', 'Edit']);
  });

  it('reads the frontmatter line and nothing else', () => {
    const md = '---\ndescription: x, y\nallowed-tools: Read, Bash(node tools/*)\n---\n\nallowed-tools: Not, This';
    expect(parseAllowedTools(md)).toEqual(['Read', 'Bash(node tools/*)']);
    expect(parseAllowedTools('no frontmatter')).toEqual([]);
  });

  it('gives each engine exactly its command\'s tools, plus Skill, against the real repository', () => {
    const camunda = allowedToolsFor(REPO_ROOT, 'camunda');
    expect(camunda).toContain('Skill');
    expect(camunda).toContain('Bash(c8ctl *)');
  });

  it('keeps the migration command tools away from the router and gives them only to the migration engine', () => {
    const migration = allowedToolsFor(REPO_ROOT, 'migration');
    expect(migration).toEqual(expect.arrayContaining(['Skill', 'Bash(python .claude/skills/migrate-pipeline/scripts/*)']));
    expect(allowedToolsFor(REPO_ROOT, 'auto')).not.toContain('Bash(python .claude/skills/migrate-pipeline/scripts/*)');
    expect(allowedToolsFor(REPO_ROOT, 'camunda')).not.toContain('Bash(python .claude/skills/migrate-pipeline/scripts/*)');
  });

  it('never grants the migration command a download, a package manager or a container run', () => {
    const banned = /^Bash\((curl|wget|npm|npx|pip|docker|java|\.\/?mvnw|mvnw)\b/;
    const narrow = /^Bash\((docker (info|version)|java -(version|jar projects\/)|curl \*http:\/\/(localhost|127\.0\.0\.1))/;
    const rules = allowedToolsFor(REPO_ROOT, 'migration').filter((rule) => banned.test(rule) && !narrow.test(rule));
    expect(rules).toEqual([]);
  });

  it('lets the router use every engine\' tools', () => {
    const auto = allowedToolsFor(REPO_ROOT, 'auto');
    expect(auto).toEqual(expect.arrayContaining(['Bash(c8ctl *)', 'Skill']));
    expect(new Set(auto).size).toBe(auto.length);
  });

  it('lets the checks, the tests and the local servers run the way this repository sets them up', () => {
    const tools = allowedToolsFor(REPO_ROOT, 'camunda');
    expect(tools).toEqual(expect.arrayContaining([
      'Bash(.venv/Scripts/python* .claude/skills/*)', 'Bash(python -m pytest *)', 'Bash(node --test *)', 'Bash(jar tf *)',
      'Bash(curl *http://127.0.0.1*)', 'Bash(curl *http://localhost*)',
    ]));
  });

  it('allows Camunda 8 Run only at the configured location, in both Windows spellings', () => {
    expect(c8runTools(null)).toEqual([]);
    expect(c8runTools('C:\\tools\\c8run\\c8run.exe')).toEqual(['Bash(C:/tools/c8run/c8run.exe *)', 'Bash(/c/tools/c8run/c8run.exe *)']);
    expect(c8runTools('/opt/c8run/c8run')).toEqual(['Bash(/opt/c8run/c8run *)']);
    expect(allowedToolsFor(REPO_ROOT, 'camunda')).not.toContain('Bash(C:/tools/c8run/c8run.exe *)');
    expect(allowedToolsFor(REPO_ROOT, 'camunda', 'C:\\tools\\c8run\\c8run.exe')).toContain('Bash(C:/tools/c8run/c8run.exe *)');
  });

  it('lets Claude change into the Camunda 8 Run folder and nowhere else', () => {
    expect(c8runFolderTools(null)).toEqual([]);
    expect(c8runFolderTools('C:\\tools\\c8run\\c8run.exe')).toEqual(['Bash(cd C:/tools/c8run)', 'Bash(cd /c/tools/c8run)']);
    expect(allowedToolsFor(REPO_ROOT, 'camunda')).not.toContain('Bash(cd C:/tools/c8run)');
    expect(allowedToolsFor(REPO_ROOT, 'camunda', 'C:\\tools\\c8run\\c8run.exe')).toContain('Bash(cd C:/tools/c8run)');
  });

  it('lets the Camunda 7 agent ask Studio about Camunda 7 Run by a request to this machine, and grants it no way to stop a process itself', () => {
    for (const engine of ['camunda7', 'pega-camunda7']) {
      const tools = allowedToolsFor(REPO_ROOT, engine);
      expect(tools, engine).toEqual(expect.arrayContaining(['Bash(curl *http://127.0.0.1*)']));
      expect(tools.filter((t) => /\bkill\b|taskkill|Stop-Process|shutdown|start\.bat|start\.sh|camunda-bpm-run/i.test(t)), engine).toEqual([]);
    }
  });

  it('never grants unrestricted shell access', () => {
    for (const choice of [...engineIds, 'auto']) {
      const tools = allowedToolsFor(REPO_ROOT, choice);
      expect(tools).not.toContain('Bash');
      expect(tools.some((t) => /^Bash\(\*\)$/.test(t))).toBe(false);
    }
  });

  it('maps each choice to a real command file', () => {
    expect([...buildEngineIds, 'auto'].map(commandFor)).toEqual([...buildEngineIds.map((id) => `build-${id}-e2e`), 'build-e2e']);
    expect(commandFor('migration')).toBe('migrate-c7-to-c8');
    for (const id of engineIds) expect(fs.existsSync(path.join(REPO_ROOT, '.claude', 'commands', `${commandFor(id)}.md`))).toBe(true);
  });
});

// Executables a pipeline skill may tell Claude to run. A new executable in a skill must be added here, or its
// commands go unchecked against the allow-list.
const SKILL_EXECUTABLES = ['python', 'node', 'mvn', 'npm', 'npx', 'c8ctl', 'c8', 'curl', 'mkdir', 'java', 'git', 'uv', 'pip', '.venv/Scripts/python', '.venv/bin/python'];

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const COMMAND_START = new RegExp(`^(${SKILL_EXECUTABLES.map(escapeRegExp).join('|')})(?=[\\s*]|$)`);

/** The commands a skill tells Claude to run: fenced-block lines (continuations joined) and inline `commands`. */
function skillCommands(markdown: string): string[] {
  const found: string[] = [];
  for (const block of markdown.matchAll(/```[a-z]*\r?\n([\s\S]*?)```/g)) {
    for (const line of block[1].replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
      const command = line.trim().replace(/\s+/g, ' ');
      if (COMMAND_START.test(command)) found.push(command);
    }
  }
  for (const inline of markdown.matchAll(/`([^`\n]+)`/g)) {
    const command = inline[1].trim().replace(/\s+/g, ' ');
    if (COMMAND_START.test(command)) found.push(command);
  }
  return [...new Set(found)];
}

/** Approximates Claude Code's rule syntax: `Bash(<pattern>)`, `*` matches anything, anchored at both ends. */
function isAllowed(rules: string[], command: string): boolean {
  return rules.some((rule) => {
    const body = /^Bash\((.*)\)$/.exec(rule)?.[1];
    if (body === undefined) return false;
    return new RegExp(`^${body.split('*').map(escapeRegExp).join('.*')}$`).test(command);
  });
}

describe('what a pipeline skill tells Claude to run is allowed', () => {
  for (const engine of engineIds) {
    it(`covers every ${engine} skill command, unchained`, () => {
      const commandFile = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'commands', `${commandFor(engine)}.md`), 'utf-8');
      const skill = /^@\.claude\/skills\/([^/\s]+)\/SKILL\.md\s*$/m.exec(commandFile)?.[1];
      expect(skill, 'the command file includes its pipeline skill').toBeDefined();
      const commands = skillCommands(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', skill!, 'SKILL.md'), 'utf-8'));
      expect(commands.length).toBeGreaterThan(0);
      const rules = allowedToolsFor(REPO_ROOT, engine);
      expect(commands.filter((c) => !isAllowed(rules, c))).toEqual([]);
      expect(commands.filter((c) => /&&|;|\||\$\(|`/.test(c))).toEqual([]);
    });
  }
});
