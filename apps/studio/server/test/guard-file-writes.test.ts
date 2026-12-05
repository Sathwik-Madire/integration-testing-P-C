// Audit STUDIO-16: the Edit and Write tools may not change the code, skills (with their scripts) or configuration that Studio runs with its approval key.
// The check is code in the PreToolUse hook (guard.ts), judged on the real absolute path, so it does not depend on how a CLI spells path rules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hookAnswer, judgeFileWrite } from '../src/guard.js';

const root = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const at = (...parts: string[]) => path.join(root, ...parts);
const refused = (file: string, cwd = root) => expect(judgeFileWrite(file, cwd, root).allow, `${file} from ${cwd}`).toBe(false);
const allowed = (file: string, cwd = root) => expect(judgeFileWrite(file, cwd, root), `${file} from ${cwd}`).toEqual({ allow: true });

describe('judgeFileWrite', () => {
  it('refuses the protected folders, relative and absolute', () => {
    for (const file of ['.claude/skills/orkest-core/scripts/generation-state/engine.js', 'apps/studio/server/src/guard.ts', '.claude/settings.json', 'configuration/paths.json', '.claude/skills/new-skill/scripts/new-file-that-does-not-exist-yet.js']) {
      refused(file);
      refused(at(...file.split('/')));
    }
  });

  it('refuses a way in through ../ from a project folder', () => {
    refused('../../.claude/skills/x/scripts/x.js', at('projects', 'demo'));
    refused('./../../../.claude/skills/x/SKILL.md', at('projects', 'demo', 'resources'));
  });

  it('refuses the folder itself', () => refused('.claude/skills'));

  it('keeps allowing what a build writes', () => {
    for (const file of ['projects/demo/resources/p.bpmn', 'projects/demo/docs/plan-v1.md', 'projects/demo/app/src/main/java/A.java', 'BRD/demo/notes.md', 'README.md']) allowed(file);
  });

  it('does not block a generated project that has its own tools or configuration folder', () => {
    allowed('projects/demo/tools/helper.js');
    allowed('projects/demo/app/configuration/app.yml');
    allowed('projects/demo/frontend/src/.claude/x.md');
  });

  it('matches whole folder names only', () => {
    allowed('.claude-notes/x.md');
    allowed('toolsmith/x.js');
    allowed('configuration-old/x.json');
  });

  it('ignores letter case on systems that do not tell them apart', () => {
    if (process.platform === 'linux') return;
    refused('.CLAUDE/skills/x/scripts/x.js');
    refused('Apps/Studio/server/src/guard.ts');
  });

  it('follows a link into a protected folder', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-link-'));
    try {
      const link = path.join(outside, 'link');
      try {
        fs.symlinkSync(at('.claude', 'skills'), link, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        return; // links cannot be made here: nothing to check
      }
      refused('link/new-file.js', outside);
      refused(path.join(link, 'new-file.js'), outside);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('leaves an empty or missing path to the normal rules', () => {
    allowed('');
    expect(judgeFileWrite(undefined as unknown as string, root, root)).toEqual({ allow: true });
  });
});

describe('hookAnswer for file tools', () => {
  const out = (tool: string, input: Record<string, unknown>) => hookAnswer({ tool_name: tool, tool_input: input, cwd: root }).hookSpecificOutput;

  it('denies Edit, Write, MultiEdit and NotebookEdit on a protected path, with a reason', () => {
    for (const [tool, key] of [['Edit', 'file_path'], ['Write', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']] as const) {
      const answer = out(tool, { [key]: '.claude/skills/camunda-security-review/scripts/security_gate.py' });
      expect(answer.permissionDecision, tool).toBe('deny');
      expect(answer.permissionDecisionReason).toMatch(/read-only/);
    }
  });

  it('does not approve a file it lets through: the normal permission rules still decide', () => {
    const answer = out('Write', { file_path: 'projects/demo/docs/x.md' });
    expect(answer.permissionDecision).toBeUndefined();
  });

  it('still judges Bash exactly as before', () => {
    expect(hookAnswer({ tool_name: 'Bash', tool_input: { command: 'ls' } }).hookSpecificOutput.permissionDecision).toBe('allow');
    expect(hookAnswer({ tool_name: 'Bash', tool_input: { command: 'rm x' } }).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(hookAnswer({ tool_input: { command: 'rm x' } }).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('the hook is wired for the file tools', () => {
  it('guard-settings.json runs the guard for Edit, Write, MultiEdit and NotebookEdit', () => {
    const settings = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'guard-settings.json'), 'utf-8')) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    const entry = settings.hooks.PreToolUse.find((h) => h.matcher.split('|').includes('Edit'));
    expect(entry, 'a hook entry for Edit').toBeDefined();
    for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) expect(entry!.matcher.split('|')).toContain(tool);
    expect(entry!.hooks[0].command).toMatch(/guard\.ts/);
  });
});

describe('audit STUDIO-14: the agent cannot approve a shared secret for itself', () => {
  it('refuses curl to the required-env addresses, including the use-shared one', async () => {
    const { judge } = await import('../src/guard.js');
    for (const line of [
      'curl -s -X POST http://127.0.0.1:4100/api/projects/shop/required-env/PAYMENTS_DB_PASSWORD/use-shared',
      'curl -s -X POST -H "Origin: http://127.0.0.1:4100" http://localhost:4100/api/projects/shop/required-env/X_API_KEY/use-shared',
      'curl -s -X PUT http://127.0.0.1:4100/api/projects/shop/required-env/X_API_KEY -d \'{"value":"x"}\'',
    ]) {
      expect(judge(line).allow, line).toBe(false);
    }
  });
});
