import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../src/agents/claude/index.js';
import { parseStreamLine } from '../src/agents/claude/stream.js';
import { parseLine as parseCodex } from '../src/agents/codex/stream.js';
import { bashRules } from '../src/agents/opencode/policy.js';
import { opencodeAdapter } from '../src/agents/opencode/index.js';
import { POLICY } from '../src/guard.js';
import { PermissionStore, classById, classFromText, classesOf, claudeRules, classify, decisionNote, effectsOf, grantedPrefixes, innerCommand, withheldPrefixes, words } from '../src/permissions.js';
import type { AgentRunContext } from '../src/agents/types.js';

const ctx: AgentRunContext = { prompt: 'p', sessionId: null, extraDirs: [], style: 's', allowedTools: ['Read', 'Bash(npm *)'] };
const POWERSHELL = String.raw`"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -Command`;

describe('permission classes are data in policy.json', () => {
  it('has install, network and outside-write, each with plain words and an id equal to its key', () => {
    expect(Object.keys(POLICY.permissionClasses ?? {}).sort()).toEqual(['install', 'network', 'outside-write']);
    for (const [key, cls] of Object.entries(POLICY.permissionClasses ?? {})) {
      expect(cls.id).toBe(key);
      expect(cls.title.length).toBeGreaterThan(5);
      expect(cls.explanation).not.toMatch(/\bnpm\b|\bsandbox\b|\bwritable_roots\b/);
    }
    expect(classById('install')?.offer).toBe(true);
    expect(classById('outside-write')?.offer).toBe(false);
    expect(classesOf().flatMap((c) => c.prefixes)).toEqual(expect.arrayContaining(['npm install', 'pip install', 'uv pip install', 'npx', 'mvn dependency:resolve']));
  });
});

describe('reading a command', () => {
  it('splits words and keeps a quoted part together', () => {
    expect(words(`a "b c" 'd' e`)).toEqual(['a', 'b c', 'd', 'e']);
  });

  it('looks through the shell wrapper of any agent (Codex on Windows, bash -lc) to the command inside', () => {
    expect(innerCommand(`${POWERSHELL} 'npm view react version'`)).toBe('npm view react version');
    expect(innerCommand(`bash -lc "npm install left-pad"`)).toBe('npm install left-pad');
    expect(innerCommand('cmd /c npm ci')).toBe('npm ci');
    expect(innerCommand('node tools/x.js')).toBe('node tools/x.js');
  });

  it('classifies by prefix and returns only the matched prefix, never an argument or a path', () => {
    expect(classify(`${POWERSHELL} 'npm view react version'`)).toEqual({ classId: 'network', prefix: 'npm view' });
    expect(classify('npm install --save secret-package-name')).toEqual({ classId: 'install', prefix: 'npm install' });
    expect(classify('cd frontend && npm ci')).toEqual({ classId: 'install', prefix: 'npm ci' });
    expect(classify(String.raw`C:\tools\npm.cmd i left-pad`)).toEqual({ classId: 'install', prefix: 'npm i' });
    expect(classify('npm --no-audit install')).toEqual({ classId: 'install', prefix: 'npm install' });
    expect(classify('uv pip install -r .claude/skills/orkest-core/scripts/requirements.txt')?.classId).toBe('install');
    expect(classify('python -m pip install x')?.classId).toBe('install');
    expect(classify('npx create-react-app x')?.classId).toBe('install');
    expect(classify('mvn -q dependency:go-offline')?.classId).toBe('install');
    expect(classify('pip install foo')?.classId).toBe('install');
    expect(classify('winget install Foo')).toBeNull();
    expect(classify('curl https://example.com/x')?.classId).toBe('network');
  });

  it('leaves ordinary and local commands alone', () => {
    for (const c of ['npm run build', 'npm test', 'mvn test', 'node .claude/skills/orkest-core/scripts/generation-state/engine.js status', 'curl -s http://localhost:8080/x', 'curl http://127.0.0.1:3000', 'python -m pytest tools -q', 'git status']) expect(classify(c), c).toBeNull();
  });

  it('recognises a refusal in the final message only when it names a kind of thing', () => {
    expect(classFromText('I could not install the packages because the sandbox blocked it.')).toBe('install');
    expect(classFromText('There is no network access here, so I could not reach the registry.')).toBe('network');
    expect(classFromText('Everything is done and the tests pass.')).toBeNull();
    expect(classFromText('That was not allowed, so I stopped.')).toBeNull();
  });
});

describe('what each agent launch is given', () => {
  it('withholds every class until accepted and never withholds a bare local-capable program', () => {
    const all = withheldPrefixes([]).map((p) => p.join(' '));
    expect(all).toEqual(expect.arrayContaining(['npm install', 'npx', 'npm view']));
    expect(all).not.toContain('curl');
    expect(withheldPrefixes(['install']).map((p) => p.join(' '))).not.toContain('npm install');
    expect(grantedPrefixes(['install']).map((p) => p.join(' '))).toContain('npm install');
    expect([...effectsOf(['install'])].sort()).toEqual(['network', 'packageCaches']);
    expect([...effectsOf([])]).toEqual([]);
  });

  it('Claude Code: refuses the classes with a rule that beats its allow rules, then adds them once accepted', () => {
    const before = claudeAdapter.buildArgs(ctx);
    const deny = before.slice(before.indexOf('--disallowedTools') + 1);
    expect(deny).toEqual(expect.arrayContaining(['Bash(npm install)', 'Bash(npm install *)', 'Bash(npx *)']));
    expect(before.slice(before.indexOf('--allowedTools') + 1, before.indexOf('--disallowedTools'))).not.toContain('Bash(npm install *)');
    const after = claudeAdapter.buildArgs({ ...ctx, granted: ['install'] });
    expect(after.slice(after.indexOf('--allowedTools') + 1, after.indexOf('--disallowedTools'))).toEqual(expect.arrayContaining(['Bash(npm install *)', 'Bash(npx *)']));
    expect(after.slice(after.indexOf('--disallowedTools') + 1)).not.toContain('Bash(npm install *)');
    expect(claudeRules([['a', 'b']])).toEqual(['Bash(a b)', 'Bash(a b *)']);
  });

  it('OpenCode: its own permission config refuses the classes until accepted', () => {
    expect(bashRules(POLICY, [])['npm install']).toBe('deny');
    expect(bashRules(POLICY, [])['npm install *']).toBe('deny');
    expect(bashRules(POLICY, ['install'])['npm install']).toBeUndefined();
    const env = opencodeAdapter.launchEnv!({ ...ctx, granted: ['install'] });
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission.bash['npm install']).toBeUndefined();
    expect(JSON.parse(opencodeAdapter.launchEnv!(ctx).OPENCODE_CONFIG_CONTENT).permission.bash['npm install']).toBe('deny');
  });

  it('OpenCode never has its own shell program forbidden (the same generic rule as the generated deny lists)', () => {
    const rules = bashRules(POLICY, []);
    for (const shell of POLICY.shellWrappers!.names) expect(rules[shell], shell).toBeUndefined();
    expect(rules['rm']).toBe('deny');
  });
});

describe('what a stream parser lets out about a refusal', () => {
  it('Claude: a refused command of a class becomes the class and the prefix only', () => {
    const line = JSON.stringify({ type: 'result', is_error: false, result: 'x', session_id: 's', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'npm install super-secret-private-package' } }, { tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }] });
    const facts = parseStreamLine(line);
    expect(facts.filter((f) => f.kind === 'denied')).toEqual([{ kind: 'denied', classId: 'install', command: 'npm install' }]);
    expect(JSON.stringify(facts.filter((f) => f.kind === 'denied'))).not.toContain('secret');
  });

  it('Codex: a started command carries its id, a finished one only whether it worked', () => {
    const started = parseCodex(JSON.stringify({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'npm view react version', status: 'in_progress' } }));
    expect(started).toEqual([{ kind: 'tool', name: 'Bash', input: { command: 'npm view react version' }, id: 'item_1' }]);
    const ok = parseCodex(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'npm view react version', aggregated_output: '19.0.0', exit_code: 0, status: 'completed' } }));
    expect(ok).toEqual([{ kind: 'toolDone', id: 'item_1', ok: true }]);
    const failed = parseCodex(JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'npm i x', aggregated_output: 'EPERM secret path', exit_code: 1, status: 'failed' } }));
    expect(failed).toEqual([{ kind: 'toolDone', id: 'item_2', ok: false }]);
    expect(JSON.stringify(failed)).not.toContain('EPERM');
  });

  it('Codex: a command its rules refused gives the class and the prefix, never the output', () => {
    const facts = parseCodex(JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'command_execution', command: `${POWERSHELL} 'pip install requests'`, aggregated_output: 'Rejected: not allowed here, private', exit_code: 1, status: 'declined' } }));
    expect(facts).toEqual([{ kind: 'toolDone', id: 'i', ok: false }, { kind: 'denied', classId: 'install', command: 'pip install' }]);
    expect(JSON.stringify(facts)).not.toContain('private');
  });
});

describe("the person's decisions", () => {
  let dir: string;
  afterEach(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

  it('are kept per project in the data folder, allow replaces decline, and an unknown class is ignored', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-'));
    const store = new PermissionStore(dir);
    expect(store.granted('loan')).toEqual([]);
    store.decline('loan', 'install');
    expect(store.decisions('loan')).toEqual({ allowed: [], declined: ['install'] });
    store.allow('loan', 'install');
    expect(store.decisions('loan')).toEqual({ allowed: ['install'], declined: [] });
    expect(new PermissionStore(dir).granted('loan')).toEqual(['install']);
    expect(store.granted('other')).toEqual([]);
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ allowed: ['rm-everything', 'network'] }));
    expect(store.granted('bad')).toEqual(['network']);
    store.forget('loan');
    expect(store.granted('loan')).toEqual([]);
    expect(fs.readdirSync(dir).every((f) => f.endsWith('.json'))).toBe(true);
  });

  it('tell the agent plainly what was decided', () => {
    const cls = classById('install')!;
    expect(decisionNote(cls, 'allow')).toMatch(/^continue\n.*allowed/s);
    expect(decisionNote(cls, 'decline')).toMatch(/^continue\n.*declined.*without it/s);
  });
});
