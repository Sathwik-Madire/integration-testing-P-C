import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { antigravityAdapter, parseAntigravityModels } from '../src/agents/antigravity/index.js';
import { claudeAdapter, GUARD_SETTINGS } from '../src/agents/claude/index.js';
import { codexAdapter } from '../src/agents/codex/index.js';
import { cursorAdapter } from '../src/agents/cursor/index.js';
import { customAdapter } from '../src/agents/custom/index.js';
import { devinAdapter } from '../src/agents/devin/index.js';
import { agentIds, getAgent } from '../src/agents/index.js';
import { kiroAdapter } from '../src/agents/kiro/index.js';
import { opencodeAdapter } from '../src/agents/opencode/index.js';
import { hiddenSkills } from '../src/agents/run-profile.js';
import type { AgentAdapter, AgentRunContext, RunHost } from '../src/agents/types.js';
import { parseAllowedTools } from '../src/commands.js';
import { agentRunConfig, loadConfig } from '../src/config.js';
import { CUSTOM_MODEL_CONFIG } from '../src/custom-model-shape.js';
import { commandFor, engineIds, pipelineSkillFor } from '../src/engines.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, REPO_ROOT, settle, type TestEnv } from './helpers.js';

// How each coding agent is started so a build costs less (docs/token-reduction-plan.md, R1 to R3), and that every one of them is given the skills.

const scratch: string[] = [];
let env: TestEnv | null = null;
afterEach(() => {
  env?.cleanup();
  env = null;
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-'));
  scratch.push(dir);
  return dir;
};
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const ctx: AgentRunContext = { prompt: 'p', sessionId: null, extraDirs: [], style: 'STYLE', allowedTools: ['Skill'] };

/** A computer with its own Claude Code settings folder and its own Studio folder, so no test reads the real ones. */
function claudeHost(userSettings: unknown = null, over: Partial<RunHost> = {}, extraEnv: NodeJS.ProcessEnv = {}): RunHost {
  const claude = tmp();
  if (userSettings !== null) fs.writeFileSync(path.join(claude, 'settings.json'), typeof userSettings === 'string' ? userSettings : JSON.stringify(userSettings));
  return { repoRoot: REPO_ROOT, studioDir: tmp(), env: { CLAUDE_CONFIG_DIR: claude, ...extraEnv }, engines: ['camunda'], ...over };
}
const run = (h: RunHost, over: Partial<AgentRunContext> = {}) => {
  const base = { ...ctx, ...over };
  const full = { ...base, profile: claudeAdapter.prepareRun!(h, base) };
  return { args: claudeAdapter.buildArgs(full), env: claudeAdapter.launchEnv!(full) };
};
const after = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const settingsOf = (args: string[]) => JSON.parse(fs.readFileSync(after(args, '--settings')!, 'utf-8')) as Record<string, any>;

describe('R1: auto-compact', () => {
  it('is set from the configuration, can be changed, and 0 leaves it to Claude Code', () => {
    expect(run(claudeHost()).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(String(agentRunConfig().autoCompactTokens));
    expect(agentRunConfig().autoCompactTokens).toBe(300000);
    expect(run(claudeHost(null, { autoCompactTokens: 150000 })).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('150000');
    expect(run(claudeHost(null, { autoCompactTokens: 0 })).env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  it('is read from STUDIO_AUTOCOMPACT_TOKENS; a size Claude Code would not honour stops start-up with a plain sentence', () => {
    const base = { STUDIO_REPO_ROOT: REPO_ROOT };
    expect(loadConfig(base).agentAutoCompactTokens).toBeUndefined();
    expect(loadConfig({ ...base, STUDIO_AUTOCOMPACT_TOKENS: '0' }).agentAutoCompactTokens).toBe(0);
    expect(loadConfig({ ...base, STUDIO_AUTOCOMPACT_TOKENS: '250000' }).agentAutoCompactTokens).toBe(250000);
    for (const bad of ['5000', 'abc', '-1', '1.5']) expect(() => loadConfig({ ...base, STUDIO_AUTOCOMPACT_TOKENS: bad })).toThrow(/STUDIO_AUTOCOMPACT_TOKENS/);
    expect(loadConfig(base).agentIsolation).toBeUndefined();
    expect(loadConfig({ ...base, STUDIO_AGENT_ISOLATION: '0' }).agentIsolation).toBe(false);
    expect(loadConfig({ ...base, STUDIO_AGENT_ISOLATION: '1' }).agentIsolation).toBe(true);
    expect(() => loadConfig({ ...base, STUDIO_AGENT_ISOLATION: 'maybe' })).toThrow(/STUDIO_AGENT_ISOLATION/);
  });
});

describe('R2: helpers', () => {
  it('switches forked helpers off, with or without isolation', () => {
    expect(run(claudeHost()).env.CLAUDE_CODE_FORK_SUBAGENT).toBe('0');
    expect(run(claudeHost(null, { isolation: false })).env.CLAUDE_CODE_FORK_SUBAGENT).toBe('0');
    expect(run(claudeHost()).env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe('1');
  });

  it.each(['brickwright', 'plumbline'])('caps the conversation size of %s at 200k', (name) => {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'agents', `${name}.md`), 'utf-8'))![1];
    expect(front).toMatch(/^autoCompactWindow: 200000$/m);
  });
});

describe("R3: a run does not load the person's own Claude Code setup", () => {
  it('limits setting sources, MCP servers, tools and memory, and always names a model and an effort', () => {
    const { args, env: vars } = run(claudeHost());
    expect(after(args, '--setting-sources')).toBe('project,local');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain('--mcp-config');
    expect(after(args, '--tools')).toBe(agentRunConfig().claude.tools.join(','));
    // `--tools` reads every following word as a tool name, so what follows it is a flag or nothing.
    expect(args[args.indexOf('--tools') + 2] ?? '--').toMatch(/^--/);
    expect(vars.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(after(args, '--model')).toBe('default');
    expect(after(args, '--effort')).toBe('medium');
  });

  it("keeps the person's own model and effort, and Studio's Settings win over them", () => {
    const mine = { model: 'sonnet', effortLevel: 'high', enabledPlugins: { 'x@y': true }, permissions: { allow: ['Bash(npm *)'] } };
    const own = run(claudeHost(mine)).args;
    expect([after(own, '--model'), after(own, '--effort')]).toEqual(['sonnet', 'high']);
    const chosen = run(claudeHost(mine), { model: 'haiku', effort: 'low' }).args;
    expect([after(chosen, '--model'), after(chosen, '--effort')]).toEqual(['haiku', 'low']);
    expect(chosen.filter((a) => a === '--model' || a === '--effort')).toHaveLength(2);
    const perModel = run(claudeHost({ model: 'claude-x', effortLevel: 'high', modelSettings: { 'claude-x': { effortLevel: 'low' } } })).args;
    expect(after(perModel, '--effort')).toBe('low');
    const fromEnv = run(claudeHost(mine, {}, { ANTHROPIC_MODEL: 'from-env' })).args;
    expect(after(fromEnv, '--model')).toBe('from-env');
    expect(after(run(claudeHost({ effortLevel: 'enormous' })).args, '--effort')).toBe('medium');
  });

  it.each([
    ['env', { env: { ANTHROPIC_BASE_URL: 'x' } }],
    ['apiKeyHelper', { apiKeyHelper: 'helper.sh' }],
    ['hooks', { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } }],
    ['permissions.deny', { permissions: { deny: ['Read(~/.ssh/**)'] } }],
    ['permissions.ask', { permissions: { ask: ['Bash(git *)'] } }],
  ])("keeps the person's settings loaded when they hold %s, so sign-in and their own rules still work", (_name, mine) => {
    const { args } = run(claudeHost(mine));
    expect(args).not.toContain('--setting-sources');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--tools');
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--effort');
  });

  it('treats empty entries and an unreadable settings file as holding nothing', () => {
    expect(run(claudeHost({ env: {}, permissions: { deny: [] } })).args).toContain('--setting-sources');
    expect(run(claudeHost('{ not json')).args).toContain('--setting-sources');
  });

  it("writes the run's settings file with the command guard unchanged, other engines' skills off, and only checked preferences", () => {
    const { args } = run(claudeHost({ cleanupPeriodDays: 90, language: 'french', theme: 'dark', skillOverrides: { x: 'off' } }));
    const written = settingsOf(args);
    const guard = JSON.parse(fs.readFileSync(GUARD_SETTINGS, 'utf-8'));
    expect(written.hooks).toEqual(guard.hooks);
    expect(written.permissions).toEqual(guard.permissions);
    expect(written).toMatchObject({ cleanupPeriodDays: 90, language: 'french', disableBundledSkills: true });
    expect(written).not.toHaveProperty('theme');
    expect(written.skillOverrides['temporal-worker']).toBe('off');
    expect(written.skillOverrides['kogito-bpmn']).toBe('off');
    expect(written.skillOverrides).not.toHaveProperty('x');
    expect(written.skillOverrides).not.toHaveProperty('camunda-bpmn');
    expect(Object.values(written.skillOverrides).every((v) => v === 'off')).toBe(true);
    // A value Claude Code would reject must never reach the file: an invalid settings file is ignored, guard included.
    const bad = settingsOf(run(claudeHost({ cleanupPeriodDays: 'x', language: 7 })).args);
    expect(bad).not.toHaveProperty('cleanupPeriodDays');
    expect(bad).not.toHaveProperty('language');
  });

  it("keeps the repository's own guard settings when the run's file cannot be written", () => {
    const blocked = path.join(tmp(), 'a-file');
    fs.writeFileSync(blocked, 'x');
    expect(after(run(claudeHost(null, { studioDir: blocked })).args, '--settings')).toBe(GUARD_SETTINGS);
  });

  it('turned off, starts Claude Code as before except for the compact size and forked helpers', () => {
    const { args, env: vars } = run(claudeHost(null, { isolation: false }));
    expect(args).toEqual(claudeAdapter.buildArgs(ctx));
    expect(Object.keys(vars).sort()).toEqual(['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_FORK_SUBAGENT', 'CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH', 'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS']);
  });

  it.each(engineIds)('never hides a skill the %s pipeline names', (engine) => {
    const hidden = new Set(hiddenSkills(REPO_ROOT, [engine]));
    const all = fs.readdirSync(path.join(REPO_ROOT, '.claude', 'skills'));
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '');
    const command = commandFor(engine);
    const pipeline = pipelineSkillFor(engine);
    expect(hidden.has(command), command).toBe(false);
    const manifest = JSON.parse(read(path.join(REPO_ROOT, '.claude', 'skill-manifest.json'))).engines[engine];
    const text = [JSON.stringify(manifest?.stages ?? {}), read(path.join(REPO_ROOT, '.claude', 'commands', `${command}.md`)), read(path.join(REPO_ROOT, '.claude', 'skills', String(pipeline), 'SKILL.md'))].join('\n');
    // A skill is named in the manifest as a string, and in the command and pipeline text between backticks.
    const named = all.filter((s) => text.includes(`"${s}"`) || text.includes(`\`${s}\``));
    expect(named.filter((s) => hidden.has(s))).toEqual([]);
    if (pipeline) expect(hidden.has(pipeline)).toBe(false);
  });

  it('gives a Pega run its DMN converter skills and keeps them out of every other engine\'s run', () => {
    const converters = {
      'pega-camunda8': ['pega-decision-table-to-dmn-camunda8', 'pega-decision-tree-to-dmn-camunda8'],
      'pega-camunda7': ['pega-decision-table-to-dmn-camunda7', 'pega-decision-tree-to-dmn-camunda7'],
    };
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skill-manifest.json'), 'utf-8')).engines;
    for (const [engine, names] of Object.entries(converters)) {
      const hidden = new Set(hiddenSkills(REPO_ROOT, [engine]));
      for (const name of names) {
        expect(hidden.has(name), `${engine} must see ${name}`).toBe(false);
        expect(JSON.stringify(manifest[engine].stages['stage-2']), `${engine} stage 2 must name ${name}`).toContain(`"${name}"`);
      }
    }
    for (const engine of ['camunda', 'camunda7']) {
      const hidden = new Set(hiddenSkills(REPO_ROOT, [engine]));
      for (const name of Object.values(converters).flat()) expect(hidden.has(name), `${engine} must not see ${name}`).toBe(true);
    }
    // Each Pega target hides the other target's skills and build command.
    const c8Hidden = new Set(hiddenSkills(REPO_ROOT, ['pega-camunda8']));
    const c7Hidden = new Set(hiddenSkills(REPO_ROOT, ['pega-camunda7']));
    for (const name of converters['pega-camunda7']) expect(c8Hidden.has(name), `pega-camunda8 must hide ${name}`).toBe(true);
    for (const name of converters['pega-camunda8']) expect(c7Hidden.has(name), `pega-camunda7 must hide ${name}`).toBe(true);
    for (const base of ['pega-connector-to', 'pega-job-scheduler-to', 'pega-service-to', 'pega-access-to', 'pega-integration-migration']) {
      expect(c8Hidden.has(`${base}-camunda7`), `pega-camunda8 must hide ${base}-camunda7`).toBe(true);
      expect(c8Hidden.has(`${base}-camunda8`), `pega-camunda8 must see ${base}-camunda8`).toBe(false);
      expect(c7Hidden.has(`${base}-camunda8`), `pega-camunda7 must hide ${base}-camunda8`).toBe(true);
      expect(c7Hidden.has(`${base}-camunda7`), `pega-camunda7 must see ${base}-camunda7`).toBe(false);
    }
    expect(c8Hidden.has('pega-camunda7-e2e-pipeline')).toBe(true);
    expect(c8Hidden.has('build-pega-camunda7-e2e')).toBe(true);
    expect(c7Hidden.has('pega-camunda8-e2e-pipeline')).toBe(true);
    expect(c7Hidden.has('build-pega-camunda8-e2e')).toBe(true);
    // Exhaustive, wildcard-free Pega C7 vs C8 isolation across every Pega skill and command on disk.
    const pegaPatterns = agentRunConfig()
      .otherEngineSkills.flatMap((f) => f.skills)
      .filter((s) => s.includes('pega'));
    expect(pegaPatterns.filter((p) => p.includes('*'))).toEqual([]);
    const onDiskPega = [
      ...fs.readdirSync(path.join(REPO_ROOT, '.claude', 'skills')).filter((s) => s.startsWith('pega-')),
      ...fs
        .readdirSync(path.join(REPO_ROOT, '.claude', 'commands'))
        .filter((f) => f.startsWith('build-pega-') && f.endsWith('.md'))
        .map((f) => f.slice(0, -3)),
    ];
    for (const name of onDiskPega) {
      if (name.includes('camunda7')) {
        expect(c8Hidden.has(name), `pega-camunda8 must hide ${name}`).toBe(true);
        expect(c7Hidden.has(name), `pega-camunda7 must see ${name}`).toBe(false);
      } else if (name.includes('camunda8')) {
        expect(c7Hidden.has(name), `pega-camunda7 must hide ${name}`).toBe(true);
        expect(c8Hidden.has(name), `pega-camunda8 must see ${name}`).toBe(false);
      }
    }
    // Non-Pega Camunda 8 skills stay hidden from pega-camunda7, and Camunda 7 skills stay hidden from pega-camunda8.
    for (const c8Only of ['camunda-bpmn', 'camunda-dmn', 'camunda-feel', 'camunda-forms', 'camunda-connectors', 'camunda-job-workers', 'new-springboot-app', 'new-api', 'build-camunda-e2e']) {
      expect(c7Hidden.has(c8Only), `pega-camunda7 must hide ${c8Only}`).toBe(true);
    }
    for (const c7Only of ['camunda7-bpmn', 'camunda7-development', 'camunda7-dmn-forms', 'camunda7-process-test', 'build-camunda7-e2e']) {
      expect(c8Hidden.has(c7Only), `pega-camunda8 must hide ${c7Only}`).toBe(true);
    }
    // the native DMN skills are still there for the native engines
    expect(new Set(hiddenSkills(REPO_ROOT, ['camunda'])).has('camunda-dmn')).toBe(false);
    expect(new Set(hiddenSkills(REPO_ROOT, ['camunda7'])).has('camunda7-dmn-forms')).toBe(false);
  });

  it('keeps every tool a pipeline command or a helper declares', () => {
    const tools = new Set(agentRunConfig().claude.tools);
    const folder = (name: string) => path.join(REPO_ROOT, '.claude', name);
    const declared = [
      ...fs.readdirSync(folder('commands')).flatMap((f) => parseAllowedTools(fs.readFileSync(path.join(folder('commands'), f), 'utf-8'))),
      ...fs.readdirSync(folder('agents')).flatMap((f) => /^tools: (.*)$/m.exec(fs.readFileSync(path.join(folder('agents'), f), 'utf-8'))![1].split(',').map((t) => t.trim())),
      'Skill',
    ];
    expect([...new Set(declared.map((t) => t.split('(')[0]))].filter((t) => !tools.has(t))).toEqual([]);
    expect(tools.has('PowerShell')).toBe(false);
  });
});

describe('the command guard with the new arguments', () => {
  it('still refuses a forbidden command: the hook in the settings file a run is given is run as Claude Code runs it', () => {
    const { args } = run(claudeHost());
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args.filter((a) => a === '--settings')).toHaveLength(1);
    expect(after(args, '--permission-mode')).toBe('dontAsk');
    expect(args).toEqual(expect.arrayContaining(['--disallowedTools', 'Bash(npm install *)']));
    const [entry] = settingsOf(args).hooks.PreToolUse;
    expect(entry.matcher).toBe('Bash');
    const script = /^node "\$CLAUDE_PROJECT_DIR\/([^"]+)"$/.exec(entry.hooks[0].command)![1];
    const ask = (command: string) =>
      JSON.parse(spawnSync(process.execPath, [path.join(REPO_ROOT, script)], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf-8' }).stdout).hookSpecificOutput.permissionDecision;
    expect(ask('git push origin main')).toBe('deny');
    expect(ask('rm -rf projects')).toBe('deny');
    expect(ask('ls')).toBe('allow');
  });
});

describe('the runner', () => {
  // makeEnv's repository has only the commands; the runner takes the guard and the skills from it.
  async function launched(over: Parameters<typeof makeEnv>[0] = {}, settings = claudeSettings) {
    env = makeEnv(over);
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd.md'), '# Loan\n');
    const spawned = fakeSpawn([{ lines: [ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, settings, undefined, () => []);
    runner.send('loan', { text: 'go', engine: 'camunda' });
    await settle();
    return spawned.calls[0];
  }

  it('starts a Claude Code run with the three measures', async () => {
    const call = await launched();
    expect(call.args).toContain('--strict-mcp-config');
    expect(after(call.args, '--model')).toBeDefined();
    expect(call.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('300000');
    expect(call.env?.CLAUDE_CODE_FORK_SUBAGENT).toBe('0');
    expect(settingsOf(call.args).hooks.PreToolUse[0].matcher).toBe('Bash');
  });

  it("follows Studio's configuration: compaction and isolation can be turned off", async () => {
    const call = await launched({ agentAutoCompactTokens: 0, agentIsolation: false });
    expect(call.args).not.toContain('--strict-mcp-config');
    expect(after(call.args, '--settings')).toBe(GUARD_SETTINGS);
    expect(call.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  });

  it("gives another coding agent none of Claude Code's options", async () => {
    const call = await launched({}, () => claudeSettings({ agentId: 'codex' }));
    expect(call.args.join(' ')).not.toMatch(/--strict-mcp-config|--setting-sources|--tools /);
    expect(call.env?.CLAUDE_CODE_FORK_SUBAGENT).toBe(process.env.CLAUDE_CODE_FORK_SUBAGENT);
  });
});

// ---------------------------------------------------------------- the other coding agents

const skill = (home: string, folder: string, name: string) => write(path.join(home, folder, name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n`);

/** A computer with its own home folder, so no test reads the real settings of any coding agent. */
function host(over: Partial<RunHost> = {}): RunHost {
  return { repoRoot: REPO_ROOT, studioDir: tmp(), home: tmp(), env: {}, engines: ['camunda'], ...over };
}
const prepared = (agent: AgentAdapter, h: RunHost, over: Partial<AgentRunContext> = {}) => {
  const base = { ...ctx, ...over };
  return { ...base, profile: agent.prepareRun!(h, base) };
};
const configs = (args: string[]) => args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []));

describe('Codex', () => {
  const codexHost = (config: string, window = 872000, over: Partial<RunHost> = {}) => {
    const h = host(over);
    write(path.join(h.home!, '.codex', 'config.toml'), config);
    write(path.join(h.home!, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'm-big', context_window: window }] }));
    return h;
  };
  const args = (h: RunHost, over: Partial<AgentRunContext> = {}) => codexAdapter.buildArgs(prepared(codexAdapter, h, over));

  it('passes the compaction size only when the model could grow past it', () => {
    const key = `model_auto_compact_token_limit=${agentRunConfig().autoCompactTokens}`;
    expect(configs(args(codexHost('model = "m-big"\n')))).toContain(key);
    expect(configs(args(codexHost('model = "other"\n'), { model: 'm-big' }))).toContain(key);
    // A smaller window already compacts earlier on its own; a bigger limit would switch that off.
    expect(configs(args(codexHost('model = "m-big"\n', 272000))).join()).not.toContain('model_auto_compact_token_limit');
    expect(configs(args(codexHost('model = "unknown"\n'))).join()).not.toContain('model_auto_compact_token_limit');
    expect(configs(args(codexHost('model = "unknown"\nmodel_context_window = 800000\n')))).toContain(key);
    // The person's own smaller limit stays.
    expect(configs(args(codexHost('model = "m-big"\nmodel_auto_compact_token_limit = 100000\n'))).join()).not.toContain('model_auto_compact_token_limit');
    expect(configs(args(codexHost('model = "m-big"\n', 872000, { autoCompactTokens: 0 }))).join()).not.toContain('model_auto_compact_token_limit');
  });

  it("leaves out the person's own plugins, apps, memories, skills and tool servers, and other engines' skills", () => {
    const h = codexHost('model = "m-big"\n[mcp_servers.mine]\ncommand = "x"\n[mcp_servers.mine.env]\nA = "1"\n[projects.\'x\']\ntrust_level = "trusted"\n');
    skill(h.home!, '.codex/skills', 'my-codex-skill');
    skill(h.home!, '.agents/skills', 'my-shared-skill');
    skill(h.home!, '.agents/skills', 'camunda-bpmn');
    const got = configs(args(h));
    expect(got).toEqual(expect.arrayContaining(['features.plugins=false', 'features.apps=false', 'features.memories=false', 'skills.bundled.enabled=false', 'mcp_servers.mine.enabled=false']));
    expect(got.filter((c) => c.startsWith('mcp_servers.'))).toHaveLength(1);
    const off = got.find((c) => c.startsWith('skills.config='))!;
    for (const name of ['my-codex-skill', 'my-shared-skill', 'temporal-worker', 'kogito-bpmn']) expect(off).toContain(`{name="${name}",enabled=false}`);
    // A project skill is never switched off, even when the person has one of the same name.
    expect(off).not.toContain('"camunda-bpmn"');
  });

  it("keeps sign-in, trust and the sandbox: the person's config file is still loaded, and the options come before resume", () => {
    const got = args(codexHost('model = "m-big"\n'), { sessionId: 't1' });
    expect(got).not.toContain('--ignore-user-config');
    expect(got).not.toContain('--ignore-rules');
    expect(got).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(got.slice(got.indexOf('--sandbox'), got.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'workspace-write']);
    expect(got.lastIndexOf('-c')).toBeLessThan(got.indexOf('resume'));
  });

  it('turned off, builds the command as before; inside WSL it reads no file of this computer', () => {
    const off = codexHost('model = "m-big"\n', 872000, { isolation: false, autoCompactTokens: 0 });
    expect(args(off)).toEqual(codexAdapter.buildArgs(ctx));
    const wsl = codexHost('model = "m-big"\n[mcp_servers.mine]\ncommand = "x"\n', 872000, { wsl: true });
    expect(configs(args(wsl)).join()).not.toMatch(/mcp_servers|model_auto_compact_token_limit/);
    expect(configs(args(wsl))).toContain('features.plugins=false');
  });

  it('is told to start helpers without a copy of the conversation, and its helpers have a size limit', () => {
    expect(codexAdapter.toolHint).toMatch(/fork_turns.*"none"/);
    for (const name of ['brickwright', 'plumbline']) {
      expect(fs.readFileSync(path.join(REPO_ROOT, '.codex', 'agents', `${name}.toml`), 'utf-8')).toMatch(/^model_auto_compact_token_limit = 200000$/m);
    }
  });
});

describe('OpenCode and the custom model', () => {
  it("leaves out the person's Claude Code files and hides other engines' skills, keeping the shell rules", () => {
    const full = prepared(opencodeAdapter, host());
    const vars = opencodeAdapter.launchEnv!(full);
    expect(vars).toMatchObject(agentRunConfig().opencode.isolationEnv);
    const config = JSON.parse(vars.OPENCODE_CONFIG_CONTENT);
    expect(config.permission.bash).toEqual(JSON.parse(opencodeAdapter.launchEnv!(ctx).OPENCODE_CONFIG_CONTENT).permission.bash);
    expect(config.permission.skill['temporal-worker']).toBe('deny');
    expect(config.permission.skill).not.toHaveProperty('camunda-bpmn');
    expect(opencodeAdapter.buildArgs(full)).toEqual(opencodeAdapter.buildArgs(ctx));
  });

  it('turned off, changes nothing', () => {
    const full = prepared(opencodeAdapter, host({ isolation: false }));
    expect(opencodeAdapter.launchEnv!(full)).toEqual(opencodeAdapter.launchEnv!(ctx));
  });

  it('applies the same to a custom model', () => {
    const settings = path.join(tmp(), 'settings.json');
    write(settings, JSON.stringify({ customModel: { baseUrl: 'https://gw.example/v1', modelId: 'm1' } }));
    const before = process.env.STUDIO_SETTINGS_FILE;
    process.env.STUDIO_SETTINGS_FILE = settings;
    try {
      const vars = customAdapter.launchEnv!(prepared(customAdapter, host()));
      expect(vars).toMatchObject(agentRunConfig().opencode.isolationEnv);
      const config = JSON.parse(vars.OPENCODE_CONFIG_CONTENT);
      expect(config.permission.skill['kogito-bpmn']).toBe('deny');
      expect(config.model).toBe(`${CUSTOM_MODEL_CONFIG.providerId}/m1`);
    } finally {
      process.env.STUDIO_SETTINGS_FILE = before;
    }
  });
});

describe('the model and effort chosen in Settings reach every CLI that has a flag for them', () => {
  const after = (a: string[], flag: string) => a[a.indexOf(flag) + 1];

  it.each([
    ['cursor', cursorAdapter],
    ['kiro', kiroAdapter],
    ['devin', devinAdapter],
    ['antigravity', antigravityAdapter],
  ])('%s gets the model, and nothing when none is chosen', (_id, adapter) => {
    expect(after(adapter.buildArgs({ ...ctx, model: 'some-model' }), '--model')).toBe('some-model');
    expect(adapter.buildArgs(ctx)).not.toContain('--model');
    // The prompt stays the last word.
    expect(adapter.buildArgs({ ...ctx, model: 'some-model' }).at(-1)).toBe('STYLE\n\np');
  });

  it('antigravity also gets the effort, and says which models and levels it has', async () => {
    expect(after(antigravityAdapter.buildArgs({ ...ctx, effort: 'high' }), '--effort')).toBe('high');
    expect(antigravityAdapter.buildArgs(ctx)).not.toContain('--effort');
    const models = 'Fetching available models...\nmodel-a-high\tModel A (High)\nmodel-b\tModel B\n';
    const help = '  --effort    Reasoning effort for the current CLI session (low|medium|high)\n';
    const got = await antigravityAdapter.catalog!({ home: '/h', env: {}, ask: async (a) => (a[0] === 'models' ? models : help) });
    expect(got).toEqual({ models: [{ id: 'model-a-high', label: 'Model A (High)' }, { id: 'model-b', label: 'Model B' }], efforts: ['low', 'medium', 'high'] });
    expect(parseAntigravityModels('Not signed in')).toEqual([]);
  });
});

describe('every coding agent receives the project skills and commands', () => {
  it.each(agentIds)('%s reads a skills folder of the repository that holds every skill', (id) => {
    const dir = path.join(REPO_ROOT, getAgent(id)!.skillsDir);
    const wanted = fs.readdirSync(path.join(REPO_ROOT, '.claude', 'skills'));
    expect(wanted.filter((name) => !fs.existsSync(path.join(dir, name, 'SKILL.md')))).toEqual([]);
  });

  it.each(agentIds.filter((id) => !['claude', 'kiro'].includes(id)))('%s finds each build command as a skill', (id) => {
    const dir = path.join(REPO_ROOT, getAgent(id)!.skillsDir);
    for (const file of fs.readdirSync(path.join(REPO_ROOT, '.claude', 'commands'))) expect(fs.existsSync(path.join(dir, file.slice(0, -3), 'SKILL.md')), file).toBe(true);
  });
});
