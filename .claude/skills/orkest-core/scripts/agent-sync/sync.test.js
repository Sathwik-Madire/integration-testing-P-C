const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { AGENTS, SKILLS_DIR, GENERATED_EXTRA_KEYS, compilePolicy, commandSkillFiles, sync, BLOCK_BEGIN, BLOCK_END, MANIFEST } = require('./sync.js');

const SCRIPT = path.join(__dirname, 'sync.js');
const REAL_POLICY = path.join(__dirname, '..', '..', '..', '..', '..', 'apps', 'studio', 'server', 'src', 'agents', 'policy.json');
const policy = JSON.parse(fs.readFileSync(REAL_POLICY, 'utf-8'));

const COMMAND = '---\ndescription: Build a thing\nargument-hint: "<files>"\nallowed-tools: Read\n---\n\n# /build-x\n\nArguments: `$ARGUMENTS`\n\nRun it below.\n\n@.claude/skills/alpha/SKILL.md\n\nThen use $ARGUMENTS again.\n';

/** A throwaway repo with two skills (one with references/ and scripts/), a command and the real policy. */
function sandbox() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'async-'));
  const put = (rel, text) => {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  put('.claude/skills/alpha/SKILL.md', '---\nname: alpha\ndescription: A skill\n---\nbody\n');
  put('.claude/skills/alpha/references/ref.md', '# ref\r\nkeep CRLF\r\n');
  put('.claude/skills/alpha/scripts/run.js', 'console.log(1)\n');
  put('.claude/skills/beta/SKILL.md', '---\nname: beta\ndescription: Another\n---\n');
  put('.claude/commands/build-x.md', COMMAND);
  put('apps/studio/server/src/agents/policy.json', JSON.stringify(policy));
  const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf-8');
  const exists = (rel) => fs.existsSync(path.join(repo, rel));
  return { repo, put, read, exists };
}

const writes = (actions) => actions.filter((a) => a.type === 'write' || a.type === 'remove');

// Commands every compiled format must refuse.
const REQUIRED = ['rm', 'git commit', 'git push', 'git reset', 'git clean', 'git rebase', 'git checkout', 'git restore', 'curl', 'wget', 'kill', 'taskkill', 'powershell', 'cmd', 'ssh', 'scp', 'ftp', 'npm publish', 'mvn deploy'];

test('prefix-based formats deny the required classes', () => {
  const needle = {
    cursor: (c) => `Shell(${c})`,
    devin: (c) => `Exec(${c})`,
    codex: (c) => `pattern = ${JSON.stringify(c.split(' '))}, decision = "forbidden"`,
  };
  for (const agent of Object.keys(needle)) {
    const compiled = compilePolicy(agent, policy);
    const own = policy.shellWrappers.names;
    const text = typeof compiled === 'string' ? compiled : JSON.stringify(compiled.permissions.deny);
    for (const cmd of REQUIRED.filter((c) => !own.includes(c))) assert.ok(text.includes(needle[agent](cmd).replace(/"/g, typeof compiled === 'string' ? '"' : '\\"')), `${agent}: ${cmd}`);
    assert.ok(!text.includes('Exec(git status)') && !text.includes('Shell(git status)') && !text.includes('"git", "status"'), `${agent} must not deny git status`);
  }
  const kiro = compilePolicy('kiro', policy).rules;
  assert.ok(kiro.every((r) => r.capability === 'shell' && r.effect === 'deny'));
  for (const cmd of REQUIRED.filter((c) => !policy.shellWrappers.names.includes(c))) assert.ok(kiro.some((r) => r.match.includes(cmd)), `kiro: ${cmd}`);
  const ag = compilePolicy('antigravity', policy);
  assert.match(ag, /^---\ntrigger: always_on\n/);
  for (const cmd of REQUIRED.filter((c) => !policy.shellWrappers.names.includes(c))) assert.ok(ag.includes(`\`${cmd}\``), `antigravity: ${cmd}`);
});

test('no agent has its own shell forbidden, every agent still gets the commands inside it checked', () => {
  const wrappers = policy.shellWrappers.names;
  assert.deepEqual(wrappers.slice().sort(), ['cmd', 'powershell', 'pwsh']);
  const lists = {
    codex: compilePolicy('codex', policy),
    cursor: JSON.stringify(compilePolicy('cursor', policy)),
    devin: JSON.stringify(compilePolicy('devin', policy)),
    kiro: JSON.stringify(compilePolicy('kiro', policy)),
  };
  for (const [agent, text] of Object.entries(lists)) {
    for (const shell of wrappers) {
      assert.ok(!text.includes(`pattern = [${JSON.stringify(shell)}]`), `${agent}: ${shell}`);
      assert.ok(!text.includes(`Shell(${shell})`) && !text.includes(`Exec(${shell})`) && !text.includes(`"match":["${shell}"`), `${agent}: ${shell}`);
    }
    assert.ok(/git.{1,6}commit/.test(text), `${agent} still denies git commit`);
    assert.ok(/rm/.test(text), `${agent} still denies rm`);
  }
  // Generic: the same holds for a made-up policy that names another wrapper
  const custom = { ...policy, shellWrappers: { names: ['mysh'], reason: 'x' }, blocked: [...policy.blocked, { names: ['mysh'], reason: 'y' }] };
  for (const agent of ['cursor', 'devin', 'codex']) assert.ok(!JSON.stringify(compilePolicy(agent, custom)).includes('mysh'), agent);
});

test('git init and git clone are refused for every agent, git status stays allowed', () => {
  const need = { cursor: 'Shell(git init)', devin: 'Exec(git init)' };
  for (const agent of ['cursor', 'devin']) {
    const text = JSON.stringify(compilePolicy(agent, policy));
    assert.ok(text.includes(need[agent]) && text.includes(need[agent].replace('init', 'clone')), agent);
  }
  assert.ok(/"git","init"|"git", "init"/.test(compilePolicy('codex', policy)));
  assert.ok(compilePolicy('antigravity', policy).includes('`git init`'));
  assert.ok(compilePolicy('antigravity', policy).includes('Never run, suggest or mention git or GitHub'));
});

test('permission classes: installs are refused by prefix for the formats that can only deny, and the sandbox gates Codex', () => {
  assert.ok(Object.keys(policy.permissionClasses).length >= 3);
  for (const agent of ['cursor', 'devin']) {
    const text = JSON.stringify(compilePolicy(agent, policy));
    for (const cmd of ['npm install', 'pip install', 'winget', 'npx']) assert.ok(text.includes(cmd), `${agent}: ${cmd}`);
  }
  const kiro = compilePolicy('kiro', policy).rules;
  assert.ok(kiro.some((r) => r.match.includes('npm install')));
  assert.ok(compilePolicy('antigravity', policy).includes('`npm install`'));
  // Codex: the sandbox is the gate, so a grant (network and cache folders) can open it; a forbidden rule could never be lifted
  const codex = compilePolicy('codex', policy);
  assert.ok(!codex.includes('"npm", "install"') && !codex.includes('"npm","install"'));
});

test('compilePolicy rejects an unknown agent', () => {
  assert.throws(() => compilePolicy('emacs', policy), /unknown agent/);
});

test('a command becomes a command-safe skill with plain wording and per-agent switches', () => {
  const out = commandSkillFiles('build-x', COMMAND);
  assert.deepEqual(Object.keys(out).sort(), ['.agents/skills/build-x/SKILL.md', '.agents/skills/build-x/agents/openai.yaml']);
  const md = out['.agents/skills/build-x/SKILL.md'];
  assert.match(md, /^---\nname: build-x\ndescription: "Build a thing"\ndisable-model-invocation: true\ntriggers: \[user\]\n---\n/);
  assert.ok(!md.includes('allowed-tools') && !md.includes('argument-hint'));
  assert.ok(!md.includes('$ARGUMENTS') && !/^@/m.test(md), 'no Claude-only syntax');
  assert.ok(md.includes("Arguments: the user's arguments") && md.includes("Then use the user's arguments again."));
  assert.ok(md.includes('Read `.agents/skills/alpha/SKILL.md` and follow it exactly.'));
  assert.equal(out['.agents/skills/build-x/agents/openai.yaml'], 'policy:\n  allow_implicit_invocation: false\n');
  // The extras beyond the Agent Skills spec keys are exactly the listed ones.
  const keys = [...md.split('\n---\n')[0].matchAll(/^([a-z-]+):/gm)].map((m) => m[1]);
  assert.deepEqual(keys.filter((k) => !['name', 'description'].includes(k)).sort(), [...GENERATED_EXTRA_KEYS].sort());
});

test('OpenCode is not an agent of this tool any more', () => {
  assert.ok(!AGENTS.includes('opencode'));
  assert.throws(() => sync({ repo: sandbox().repo, agent: 'opencode' }), /unknown agent "opencode"/);
});

const SKILL_FILES = ['alpha/SKILL.md', 'alpha/references/ref.md', 'alpha/scripts/run.js', 'beta/SKILL.md'];
const SHARED_AGENTS = ['codex', 'cursor', 'devin', 'antigravity'];
const OLD_FOLDERS = ['.codex/skills', '.cursor/skills', '.devin/skills'];

test('the skills folder of each agent: one shared .agents/skills, Kiro apart', () => {
  for (const a of SHARED_AGENTS) assert.equal(SKILLS_DIR[a], '.agents/skills', a);
  assert.equal(SKILLS_DIR.kiro, '.kiro/skills');
});

test('every agent alone writes a complete skills folder: exact copies plus the command skill', () => {
  for (const agent of [...SHARED_AGENTS, 'kiro']) {
    const sb = sandbox();
    sync({ repo: sb.repo, agent });
    const dir = SKILLS_DIR[agent];
    for (const rel of SKILL_FILES) {
      const src = fs.readFileSync(path.join(sb.repo, '.claude/skills', rel));
      assert.ok(src.equals(fs.readFileSync(path.join(sb.repo, dir, rel))), `${agent}: ${rel}`);
    }
    assert.equal(sb.exists(`${dir}/build-x/SKILL.md`), agent !== 'kiro', `${agent}: command skill`);
    for (const old of OLD_FOLDERS) assert.ok(!sb.exists(old), `${agent} must not write ${old}`);
  }
});

test('the four agents produce byte-identical .agents/skills, and syncing one after another changes nothing', () => {
  const tree = (sb) => Object.fromEntries(['alpha/SKILL.md', 'beta/SKILL.md', 'build-x/SKILL.md', 'build-x/agents/openai.yaml'].map((r) => [r, sb.read(`.agents/skills/${r}`)]));
  const trees = SHARED_AGENTS.map((agent) => {
    const sb = sandbox();
    sync({ repo: sb.repo, agent });
    return tree(sb);
  });
  for (const t of trees) assert.deepEqual(t, trees[0]);
  const sb = sandbox();
  for (const agent of SHARED_AGENTS) sync({ repo: sb.repo, agent });
  for (const agent of SHARED_AGENTS) assert.deepEqual(writes(sync({ repo: sb.repo, agent })), [], agent);
});

test('the shared folder has one owner: its manifest lists only .agents/skills, whoever synced', () => {
  const sb = sandbox();
  for (const agent of SHARED_AGENTS) sync({ repo: sb.repo, agent });
  const shared = JSON.parse(sb.read(`.agents/${MANIFEST}`)).files;
  assert.ok(shared.length > 0 && shared.every((f) => f.startsWith('.agents/skills/')), shared.join());
  assert.ok(shared.includes('.agents/skills/build-x/agents/openai.yaml'));
  for (const f of ['.codex/rules/orkest.rules', '.cursor/cli.json', '.devin/config.json', '.agents/rules/orkest-policy.md']) {
    assert.ok(!shared.includes(f), f);
  }
  assert.ok(JSON.parse(sb.read(`.codex/${MANIFEST}`)).files.every((f) => !f.startsWith('.agents/')));
  assert.deepEqual(JSON.parse(sb.read('.agents/.orkest-sync-antigravity.json')).files, ['.agents/rules/orkest-policy.md']);
});

test('a skill removed from the source disappears from the shared folder whichever agent syncs', () => {
  const sb = sandbox();
  sync({ repo: sb.repo, agent: 'all' });
  fs.rmSync(path.join(sb.repo, '.claude/skills/beta'), { recursive: true });
  sync({ repo: sb.repo, agent: 'codex' });
  assert.ok(!sb.exists('.agents/skills/beta/SKILL.md'));
  assert.ok(sb.exists('.kiro/skills/beta/SKILL.md'), 'kiro keeps its copy until it is synced');
  assert.ok(sb.exists('.agents/rules/orkest-policy.md'), "codex never removes antigravity's own files");
});

test('old generated skills folders are removed through the manifest, a foreign file there is kept', () => {
  const sb = sandbox();
  const legacy = { codex: '.codex', cursor: '.cursor', devin: '.devin' };
  for (const [agent, root] of Object.entries(legacy)) {
    sb.put(`${root}/skills/alpha/SKILL.md`, 'old copy\n');
    sb.put(`${root}/skills/alpha/references/ref.md`, 'old ref\n');
    sb.put(`${root}/${MANIFEST}`, JSON.stringify({ tool: 'orkest-agent-sync', agent, files: [`${root}/skills/alpha/SKILL.md`, `${root}/skills/alpha/references/ref.md`] }));
  }
  sb.put('.cursor/skills/mine/SKILL.md', 'user skill\n');
  const check = spawnSync(process.execPath, [SCRIPT, '--agent', 'all', '--check', '--repo', sb.repo], { encoding: 'utf-8' });
  assert.match(check.stdout, /extra .codex\/skills\/alpha\/SKILL.md/, '--check flags a stale generated folder');
  const actions = sync({ repo: sb.repo, agent: 'all' });
  const removed = actions.filter((a) => a.type === 'remove').map((a) => a.path);
  for (const root of Object.values(legacy)) assert.ok(removed.includes(`${root}/skills/alpha/SKILL.md`) && removed.includes(`${root}/skills/alpha/references/ref.md`), root);
  assert.ok(!sb.exists('.codex/skills') && !sb.exists('.devin/skills'));
  assert.equal(sb.read('.cursor/skills/mine/SKILL.md'), 'user skill\n');
  assert.ok(sb.exists('.codex/rules/orkest.rules') && sb.exists('.cursor/cli.json') && sb.exists('.devin/config.json'));
});

test('a second run writes nothing, for every agent', () => {
  const sb = sandbox();
  sync({ repo: sb.repo, agent: 'all' });
  const again = sync({ repo: sb.repo, agent: 'all' });
  assert.deepEqual(writes(again), []);
});

test('all runs every agent and writes each native folder', () => {
  const sb = sandbox();
  const actions = sync({ repo: sb.repo, agent: 'all' });
  assert.deepEqual([...new Set(actions.map((a) => a.agent))].sort(), [...AGENTS].sort());
  for (const rel of ['.agents/skills/alpha/SKILL.md', '.agents/skills/build-x/agents/openai.yaml', '.kiro/skills/alpha/SKILL.md', '.codex/rules/orkest.rules', '.kiro/agents/orkest-pipeline.json', '.cursor/cli.json', '.devin/config.json', '.agents/rules/orkest-policy.md', 'AGENTS.md']) {
    assert.ok(sb.exists(rel), rel);
  }
  assert.ok(!sb.exists('.opencode') && !sb.exists('opencode.json'));
  assert.ok(!sb.exists('.devin/config.local.json'));
  for (const folder of ['.codex', '.kiro', '.cursor', '.agents', '.devin']) assert.ok(sb.exists(`${folder}/${MANIFEST}`), folder);
  for (const old of OLD_FOLDERS) assert.ok(!sb.exists(old), `${old} is no longer generated`);
});

test('dry-run writes nothing', () => {
  const sb = sandbox();
  const actions = sync({ repo: sb.repo, agent: 'all', dryRun: true });
  assert.ok(writes(actions).length > 0);
  for (const folder of ['.codex', '.kiro', '.cursor', '.agents', '.devin', 'AGENTS.md']) assert.ok(!sb.exists(folder), folder);
});

test('unknown agent is rejected, by the API and the CLI', () => {
  const sb = sandbox();
  assert.throws(() => sync({ repo: sb.repo, agent: 'emacs' }), /unknown agent "emacs"/);
  const res = spawnSync(process.execPath, [SCRIPT, '--agent', 'emacs', '--repo', sb.repo], { encoding: 'utf-8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /unknown agent/);
  assert.ok(!sb.exists('.codex'));
});

test('manifest cleanup removes what left the source and spares foreign files', () => {
  const sb = sandbox();
  sync({ repo: sb.repo, agent: 'antigravity' });
  sb.put('.agents/skills/mine/SKILL.md', 'user skill\n');
  fs.rmSync(path.join(sb.repo, '.claude/skills/beta'), { recursive: true });
  fs.rmSync(path.join(sb.repo, '.claude/commands/build-x.md'));
  const actions = sync({ repo: sb.repo, agent: 'antigravity' });
  assert.deepEqual(actions.filter((a) => a.type === 'remove').map((a) => a.path).sort(), ['.agents/skills/beta/SKILL.md', '.agents/skills/build-x/SKILL.md', '.agents/skills/build-x/agents/openai.yaml']);
  assert.ok(!sb.exists('.agents/skills/beta'), 'empty folder pruned');
  assert.equal(sb.read('.agents/skills/mine/SKILL.md'), 'user skill\n');
  assert.ok(!JSON.parse(sb.read(`.agents/${MANIFEST}`)).files.includes('.agents/skills/mine/SKILL.md'));
  assert.ok(sb.exists('.agents/rules/orkest-policy.md'));
});

test('a differing file the tool did not generate is never overwritten', () => {
  const sb = sandbox();
  sb.put('.cursor/cli.json', '{"mine":true}\n');
  const actions = sync({ repo: sb.repo, agent: 'cursor' });
  assert.equal(sb.read('.cursor/cli.json'), '{"mine":true}\n');
  assert.ok(actions.some((a) => a.type === 'skip' && a.path === '.cursor/cli.json'));
  assert.ok(!JSON.parse(sb.read(`.cursor/${MANIFEST}`)).files.includes('.cursor/cli.json'));
});

test('AGENTS.md: created, merged without touching user text, refreshed in place', () => {
  const sb = sandbox();
  sb.put('AGENTS.md', '# My rules\n\nKeep this.\n');
  sync({ repo: sb.repo, agent: 'codex' });
  let text = sb.read('AGENTS.md');
  assert.ok(text.startsWith('# My rules\n\nKeep this.\n'));
  assert.ok(text.includes(BLOCK_BEGIN) && text.includes(BLOCK_END) && text.includes('build-x'));
  const afterFirst = text;
  assert.deepEqual(writes(sync({ repo: sb.repo, agent: 'codex' })).filter((a) => a.path === 'AGENTS.md'), []);
  assert.equal(sb.read('AGENTS.md'), afterFirst);
  // The source changes: only the block changes, text after the block survives.
  sb.put('AGENTS.md', `${afterFirst}\n## Mine after\n`);
  sb.put('.claude/commands/build-y.md', '---\ndescription: Second\n---\nbody\n');
  sync({ repo: sb.repo, agent: 'codex' });
  text = sb.read('AGENTS.md');
  assert.ok(text.includes('build-y') && text.includes('## Mine after') && text.startsWith('# My rules'));
  assert.equal(text.split(BLOCK_BEGIN).length, 2);
});

test('AGENTS.md with damaged markers is left alone', () => {
  const sb = sandbox();
  sb.put('AGENTS.md', `${BLOCK_BEGIN}\nuser edited, end marker deleted\n`);
  const actions = sync({ repo: sb.repo, agent: 'codex' });
  assert.equal(sb.read('AGENTS.md'), `${BLOCK_BEGIN}\nuser edited, end marker deleted\n`);
  assert.ok(actions.some((a) => a.type === 'skip' && a.path === 'AGENTS.md'));
});

test('every non-generated item is reported as a note', () => {
  const sb = sandbox();
  const notes = sync({ repo: sb.repo, agent: 'all' }).filter((a) => a.type === 'note');
  assert.ok(['codex', 'kiro', 'cursor', 'antigravity', 'devin'].every((a) => notes.some((n) => n.agent === a)));
});

const checkCli = (repo) => spawnSync(process.execPath, [SCRIPT, '--agent', 'all', '--check', '--repo', repo], { encoding: 'utf-8' });

test('--check passes right after a sync and writes nothing', () => {
  const sb = sandbox();
  sync({ repo: sb.repo, agent: 'all' });
  const res = checkCli(sb.repo);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const bare = sandbox();
  assert.equal(checkCli(bare.repo).status, 1);
  assert.ok(!bare.exists('.codex') && !bare.exists('.agents') && !bare.exists('AGENTS.md'), '--check never writes');
});

test('--check lists a skill changed in the source, a copy edited by hand, a missing file and an extra one', () => {
  const sb = sandbox();
  sync({ repo: sb.repo, agent: 'all' });
  sb.put('.claude/skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Changed\n---\n');
  sb.put('.kiro/skills/beta/SKILL.md', 'hand edited\n');
  fs.rmSync(path.join(sb.repo, '.agents/skills/beta/SKILL.md'));
  sb.put('.agents/skills/stray/SKILL.md', 'not in the source\n');
  const res = checkCli(sb.repo);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /drifted .agents\/skills\/alpha\/SKILL.md/);
  assert.match(res.stdout, /drifted .kiro\/skills\/beta\/SKILL.md/);
  assert.match(res.stdout, /missing .agents\/skills\/beta\/SKILL.md/);
  assert.match(res.stdout, /extra .agents\/skills\/stray\/SKILL.md/);
  assert.equal(sb.read('.kiro/skills/beta/SKILL.md'), 'hand edited\n', '--check leaves the drifted file alone');
});

test('--check reports a stale AGENTS.md block', () => {
  const sb = sandbox();
  sync({ repo: sb.repo, agent: 'all' });
  sb.put('.claude/commands/build-y.md', '---\ndescription: Second\n---\nbody\n');
  const res = checkCli(sb.repo);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /drifted AGENTS.md/);
});

// OpenCode (https://opencode.ai/docs/skills/, read 2026-11-16) scans project `.opencode/skills`, `.claude/skills` and
// `.agents/skills`, and reads AGENTS.md (CLAUDE.md only as a fallback). Both folders exist here, so nothing is generated for it.
test('OpenCode is covered by .claude/skills and .agents/skills and has no generator of its own', () => {
  const s = sandbox();
  sync({ repo: s.repo, agent: 'codex', policy: REAL_POLICY });
  assert.ok(s.exists('.claude/skills/alpha/SKILL.md'));
  assert.ok(s.exists('.agents/skills/alpha/SKILL.md'));
  assert.ok(!s.exists('.opencode'));
  assert.ok(!AGENTS.includes('opencode'), 'opencode must stay ungenerated unless its docs stop reading these folders');
  const notes = fs.readFileSync(path.join(__dirname, 'NOTES.md'), 'utf-8');
  assert.match(notes, /OpenCode[\s\S]*\.claude\/skills[\s\S]*\.agents\/skills/);
});

test('every real skill id is a portable kebab-case id (OpenCode derives the id from the path)', () => {
  const dir = path.join(__dirname, '..', '..', '..');
  for (const n of fs.readdirSync(dir)) {
    if (fs.existsSync(path.join(dir, n, 'SKILL.md'))) assert.match(n, /^[a-z0-9]+(-[a-z0-9]+)*$/, n);
  }
});

// ---- audit AGNT-09: the Codex deny list also refuses the other spellings of a refused program ----

test('codex rules: a refused program is also refused by full path and behind a wrapper, and the shells are never refused', () => {
  const rules = compilePolicy('codex', policy);
  const patterns = rules.split('\n').filter((l) => l.startsWith('prefix_rule(')).map((l) => JSON.parse(/pattern = (\[.*?\]), decision/.exec(l)[1]));
  const has = (check) => patterns.some(check);
  assert.ok(has((p) => p.length === 1 && Array.isArray(p[0]) && p[0].includes('/bin/rm') && p[0].includes('/usr/bin/sudo')), 'full paths');
  assert.ok(has((p) => p.length === 2 && Array.isArray(p[0]) && p[0].includes('nohup') && p[0].includes('command') && Array.isArray(p[1]) && p[1].includes('rm')), 'pass-through wrappers');
  for (const w of ['env', 'timeout', 'nice', 'xargs']) assert.ok(has((p) => p.length === 1 && p[0] === w), `${w} is refused as a whole`);
  for (const shell of ['bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd']) assert.ok(!has((p) => p[0] === shell || (Array.isArray(p[0]) && p[0].includes(shell))), `${shell} must stay usable: Codex starts every command through it`);
});

// Needs Codex itself (codex execpolicy check), so it only runs where Codex is installed.
function codexDecision(rulesFile, argv) {
  const r = spawnSync('codex', ['execpolicy', 'check', '--rules', rulesFile, '--', ...argv], { encoding: 'utf-8' });
  if (r.error || r.status !== 0) return null;
  const j = JSON.parse(r.stdout);
  return j.decision ?? 'no-match';
}

test('codex rules, checked by Codex itself: the bypass spellings are forbidden, ordinary commands are not touched', (t) => {
  const file = path.join(os.tmpdir(), `orkest-codex-rules-${process.pid}.rules`);
  fs.writeFileSync(file, compilePolicy('codex', policy));
  try {
    if (codexDecision(file, ['ls']) === null) return t.skip('codex is not installed here');
    for (const argv of [['rm', '-rf', 'x'], ['/bin/rm', 'x'], ['/usr/bin/sudo', 'ls'], ['env', 'rm', 'x'], ['env', 'FOO=1', 'rm', 'x'], ['nohup', 'rm', 'x'], ['command', 'rm', 'x'], ['timeout', '5', 'rm', 'x'], ['nice', '-n', '5', 'rm', 'x']]) {
      assert.equal(codexDecision(file, argv), 'forbidden', argv.join(' '));
    }
    for (const argv of [['ls', '-la'], ['node', '--version'], ['command', '-v', 'git'], ['git', 'status'], ['npm', 'test'], ['mvn', '-q', 'test']]) {
      assert.equal(codexDecision(file, argv), 'no-match', argv.join(' '));
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// ---- audit AGNT-09, every format: the other spellings of a refused program ----

/** The command prefixes a format refuses, as strings ("rm", "git push", "/bin/rm", "nohup rm"). */
function refusedBy(agent) {
  const compiled = compilePolicy(agent, policy);
  if (agent === 'cursor') return compiled.permissions.deny.map((d) => /^Shell\((.*)\)$/.exec(d)[1]);
  if (agent === 'devin') return compiled.permissions.deny.map((d) => /^Exec\((.*)\)$/.exec(d)[1]);
  if (agent === 'kiro') return compiled.rules.filter((r) => r.effect === 'deny').map((r) => r.match[0]);
  throw new Error(agent);
}

for (const agent of ['cursor', 'devin', 'kiro']) {
  test(`${agent}: a refused program is also refused by full path and behind a wrapper, wrappers that start other programs are refused, shells are not`, () => {
    const refused = new Set(refusedBy(agent));
    for (const command of ['rm', '/bin/rm', '/usr/bin/rm', '/usr/bin/sudo', 'nohup rm', 'command rm', 'exec sudo', 'time rm', 'env', 'timeout', 'nice', 'ionice', 'stdbuf', 'xargs']) {
      assert.ok(refused.has(command), `${agent} must refuse "${command}"`);
    }
    for (const allowed of ['bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd', 'ls', 'node', 'npm', 'git status', 'command', 'nohup', 'time']) {
      assert.ok(!refused.has(allowed), `${agent} must not refuse "${allowed}" on its own`);
    }
  });
}

test('antigravity: the rules file says full paths and wrappers do not get around a refusal', () => {
  const text = compilePolicy('antigravity', policy);
  assert.match(text, /full path/);
  assert.match(text, /wrapper/);
  assert.match(text, /`\/bin\/rm`/);
});

test('every generated deny list refuses the same set of program names, whatever its syntax', () => {
  const names = (list) => new Set(list.filter((c) => !c.includes(' ') && !c.startsWith('/')).map((c) => c));
  const base = names(refusedBy('cursor'));
  for (const agent of ['devin', 'kiro']) assert.deepEqual([...names(refusedBy(agent))].sort(), [...base].sort(), agent);
  const codex = compilePolicy('codex', policy);
  for (const n of ['rm', 'sudo', 'env', 'timeout', 'xargs']) assert.ok(base.has(n) && codex.includes(`pattern = ["${n}"]`), n);
});
