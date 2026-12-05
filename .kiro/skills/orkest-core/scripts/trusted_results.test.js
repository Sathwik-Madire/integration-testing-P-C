const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * Studio-signed check runs (.claude/skills/orkest-core/scripts/trusted_results.js; design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, "Gap 2").
 * `record` runs a configured check and signs the result with Studio's key (only Studio's process holds it); `verify` is what a gate asks. The tests run in a temp copy of the tools
 * with a small configured run (a fixture script whose behaviour is chosen by a file in the project), so the real checks are never executed.
 */
const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const KIND = 'checks';

function setup(fn, { modeConfig = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-tree-'));
  fs.mkdirSync(path.join(root, '.claude', 'skills', 'orkest-core', 'scripts'), { recursive: true });
  for (const f of ['trusted_results.js', 'signed_chat.js', 'python-resolve.js']) fs.copyFileSync(path.join(__dirname, f), path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', f));
  fs.mkdirSync(path.join(root, 'configuration'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'configuration', 'paths.json'), path.join(root, 'configuration', 'paths.json'));
  fs.writeFileSync(path.join(root, 'configuration', 'gate-trust.json'), JSON.stringify({ studioCallTimeoutSeconds: 60, studioRunTimeoutSeconds: 3 }));
  fs.writeFileSync(path.join(root, 'configuration', 'trusted-results.json'), JSON.stringify({ kinds: { [KIND]: {
    roots: ['src'], excludeDirs: ['node_modules'],
    runs: {
      good: { cwdBase: 'repo', cwd: '.', argv: ['node', 'fixtures/fixture.js', '{projectPath}'], outputs: ['out/result.json'], ...modeConfig },
      lenient: { cwdBase: 'repo', cwd: '.', argv: ['node', 'fixtures/fixture.js', '{projectPath}'], outputs: ['out'], allowNonZero: true },
    },
  } } }));
  fs.mkdirSync(path.join(root, 'fixtures'), { recursive: true });
  fs.writeFileSync(path.join(root, 'fixtures', 'fixture.js'), [
    "const fs = require('fs'); const path = require('path');",
    "const project = path.resolve(process.argv[2]);",
    "const mode = fs.readFileSync(path.join(project, '.mode'), 'utf-8').trim();",
    "const out = path.join(project, 'out'); fs.mkdirSync(out, { recursive: true });",
    "if (mode === 'ok') fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ tests: 3, failures: 0 }));",
    "if (mode === 'fail') { fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ tests: 3, failures: 1 })); process.exit(1); }",
    "if (mode === 'empty') fs.writeFileSync(path.join(out, 'result.json'), '');",
    "if (mode === 'mutate') { fs.writeFileSync(path.join(out, 'result.json'), '{}'); fs.appendFileSync(path.join(project, 'src', 'a.txt'), ' changed during the run'); }",
    "if (mode === 'echo-pass') { console.log('ALL CHECKS PASSED'); fs.writeFileSync(path.join(out, 'result.json'), '{}'); process.exit(1); }",
    "if (mode === 'sleep') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); }",
    "if (mode === 'sawkey') fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ key: !!process.env.ORKEST_APPROVAL_PRIVKEY, secret: !!process.env.ORKEST_AGENT_SECRET }));",
    "console.log('fixture ran in mode ' + mode);",
    '',
  ].join('\n'));
  const project = path.join(root, 'projects', 'shop');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(project, 'src', 'a.txt'), 'source');
  fs.writeFileSync(path.join(project, '.mode'), 'ok');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-home-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const pem = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
  const tool = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'trusted_results.js');
  const env = (extra = {}) => { const e = { ...process.env, ORKEST_STUDIO_HOME: home, OPENSSL_CONF: '', ...extra }; for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]; return e; };
  const run = (args, extra = {}) => { const r = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf-8', env: env(extra), timeout: 60000 }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
  const record = (label = 'good', extra = {}) => run(['record', '--project', project, '--kind', KIND, '--label', label], { ORKEST_APPROVAL_PRIVKEY: pem, ...extra });
  const verify = (label = 'good', ...outputs) => run(['verify', '--project', project, '--kind', KIND, '--label', label, ...outputs.flatMap((o) => ['--output', o])]);
  const mode = (m) => fs.writeFileSync(path.join(project, '.mode'), m);
  const runsFile = path.join(project, '.agents', 'studio-runs.jsonl');
  const records = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const textOf = (rec, folder = 'shop') => JSON.stringify(['orkest-run-v1', folder, rec.kind, rec.label, rec.cwdBase, rec.cwd, rec.argv, rec.exitCode, rec.treeSha256, Object.keys(rec.outputs).sort().map((k) => [k, rec.outputs[k]]), rec.finishedAt]);
  try { fn({ root, project, home, privateKey, pem, run, record, verify, mode, records, runsFile, textOf, env }); } finally {
    for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true });
  }
}
const NO_CRASH = /TypeError|at .*\.js:\d+/;

test('trusted runs: Studio records a run and a gate then accepts exactly that run', () => {
  setup((t) => {
    const r = t.record();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /fixture ran in mode ok/);
    assert.equal(t.records().length, 1);
    const v = t.verify('good', 'out/result.json');
    assert.equal(v.code, 0, v.out);
  });
});

test('trusted runs: the agent cannot record or sign a run: without Studio\'s key nothing is written', () => {
  setup((t) => {
    const r = t.run(['record', '--project', t.project, '--kind', KIND, '--label', 'good']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Studio/);
    assert.doesNotMatch(r.out, NO_CRASH);
    assert.equal(t.records().length, 0);
    const wrongKey = crypto.generateKeyPairSync('ed25519').privateKey;
    const w = t.record('good', { ORKEST_APPROVAL_PRIVKEY: Buffer.from(wrongKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64') });
    assert.equal(w.code, 1, w.out);
    assert.equal(t.records().length, 0, 'a key that is not the one Studio published signs nothing');
  });
});

test('trusted runs attack: a result file the agent wrote, with no Studio run, is not accepted', () => {
  setup((t) => {
    fs.mkdirSync(path.join(t.project, 'out'), { recursive: true });
    fs.writeFileSync(path.join(t.project, 'out', 'result.json'), JSON.stringify({ tests: 99, failures: 0 }));
    const v = t.verify('good', 'out/result.json');
    assert.equal(v.code, 1, v.out);
    assert.match(v.out, /Studio has not run/);
  });
});

test('trusted runs attack: editing a result or a source after the run closes it; running again opens it', () => {
  setup((t) => {
    assert.equal(t.record().code, 0);
    assert.equal(t.verify('good', 'out/result.json').code, 0);
    const result = path.join(t.project, 'out', 'result.json');
    const keep = fs.readFileSync(result);
    fs.writeFileSync(result, JSON.stringify({ tests: 3, failures: 0, extra: 1 }));
    assert.equal(t.verify('good', 'out/result.json').code, 1, 'a result edited after the run');
    fs.writeFileSync(result, keep);
    assert.equal(t.verify('good', 'out/result.json').code, 0);
    fs.appendFileSync(path.join(t.project, 'src', 'a.txt'), '!');
    const stale = t.verify('good', 'out/result.json');
    assert.equal(stale.code, 1);
    assert.match(stale.out, /sources changed/);
    assert.equal(t.record().code, 0);
    assert.equal(t.verify('good', 'out/result.json').code, 0, 'a new run fits the new sources');
  });
});

test('trusted runs attack: deleting the evidence and running again leaves only the new run standing', () => {
  setup((t) => {
    assert.equal(t.record().code, 0);
    fs.rmSync(path.join(t.project, 'out'), { recursive: true });
    assert.equal(t.verify('good', 'out/result.json').code, 1, 'the evidence is gone');
    assert.equal(t.record().code, 0);
    assert.equal(t.verify('good', 'out/result.json').code, 0);
    fs.rmSync(t.runsFile);
    assert.equal(t.verify('good', 'out/result.json').code, 1, 'deleting the record closes it');
  });
});

test('trusted runs attack: a failing run is not recorded as a pass, and the words of a command cannot pass it', () => {
  setup((t) => {
    t.mode('fail');
    const failed = t.record();
    assert.equal(failed.code, 1, failed.out);
    assert.equal(t.records().length, 0, 'a run that exited non-zero is not signed for a strict run');
    t.mode('echo-pass');
    const spoof = t.record();
    assert.equal(spoof.code, 1, spoof.out);
    assert.equal(t.verify('good', 'out/result.json').code, 1);
    t.mode('fail');
    const lenient = t.record('lenient');
    assert.equal(lenient.code, 0, lenient.out);
    assert.equal(t.records()[0].exitCode, 1, 'a lenient run records the real exit code');
  });
});

test('trusted runs attack: a record whose exit code, command or outputs were edited does not verify', () => {
  setup((t) => {
    t.mode('fail');
    assert.equal(t.record('lenient').code, 0);
    const [rec] = t.records();
    const write = (r) => fs.writeFileSync(t.runsFile, JSON.stringify(r) + '\n');
    for (const edit of [{ exitCode: 0 }, { argv: ['node', 'tools/fixture.js', 'x'] }, { outputs: {} }, { treeSha256: '0'.repeat(64) }, { finishedAt: '2099-01-01T00:00:00.000Z' }, { label: 'good' }, { kind: 'tests' }]) {
      write({ ...rec, ...edit });
      const v = t.verify('lenient', 'out');
      assert.equal(v.code, 1, JSON.stringify(Object.keys(edit)));
      assert.doesNotMatch(v.out, NO_CRASH);
    }
    write(rec);
    assert.equal(t.verify('lenient', 'out').code, 0);
  });
});

test('trusted runs attack: a genuine record cannot be moved to another project, another run or another command', () => {
  setup((t) => {
    assert.equal(t.record().code, 0);
    const [rec] = t.records();
    // another project folder: the folder is part of the signed text
    const other = path.join(t.root, 'projects', 'second');
    fs.mkdirSync(path.join(other, 'src'), { recursive: true });
    fs.mkdirSync(path.join(other, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(other, 'out'), { recursive: true });
    fs.copyFileSync(path.join(t.project, 'src', 'a.txt'), path.join(other, 'src', 'a.txt'));
    fs.copyFileSync(path.join(t.project, 'out', 'result.json'), path.join(other, 'out', 'result.json'));
    fs.writeFileSync(path.join(other, '.agents', 'studio-runs.jsonl'), JSON.stringify(rec) + '\n');
    const moved = t.run(['verify', '--project', other, '--kind', KIND, '--label', 'good', '--output', 'out/result.json']);
    assert.equal(moved.code, 1, moved.out);
    // another configured run: the label is signed
    assert.equal(t.verify('lenient', 'out').code, 1);
    // a result the run did not sign
    assert.equal(t.verify('good', 'src/a.txt').code, 1);
    assert.equal(t.verify('good', '../escape').code, 1);
  });
});

test('trusted runs attack: sources that change WHILE the check runs are refused (the result is for neither state)', () => {
  setup((t) => {
    t.mode('mutate');
    const r = t.record();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /changed while/);
    assert.equal(t.records().length, 0);
  });
});

test('trusted runs attack: a vacuous run is refused: empty or missing result, or nothing to check', () => {
  setup((t) => {
    t.mode('empty');
    assert.equal(t.record().code, 1, 'an empty result file');
    t.mode('nooutput');
    assert.equal(t.record().code, 1, 'no result file at all');
    t.mode('ok');
    fs.rmSync(path.join(t.project, 'src'), { recursive: true });
    const nothing = t.record();
    assert.equal(nothing.code, 1, nothing.out);
    assert.match(nothing.out, /nothing to check|no source/i);
    assert.equal(t.records().length, 0);
  });
});

test('trusted runs attack: a link inside the tested sources makes the run impossible to sign', (ctx) => {
  setup((t) => {
    try { fs.symlinkSync(path.join(t.project, '.mode'), path.join(t.project, 'src', 'link.txt')); } catch { ctx.skip('no permission to create a symbolic link here'); return; }
    const r = t.record();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /link/);
    assert.equal(t.records().length, 0);
  });
});

test('trusted runs: neither Studio\'s key nor the agent secret reaches the command that runs', () => {
  setup((t) => {
    t.mode('sawkey');
    const r = t.record('good', { ORKEST_AGENT_SECRET: 'agent-secret-value' });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.project, 'out', 'result.json'), 'utf-8')), { key: false, secret: false });
  });
});

test('trusted runs attack: a run that takes too long is stopped and not recorded', () => {
  setup((t) => {
    t.mode('sleep');
    const r = t.record();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /took too long|did not finish/);
    assert.equal(t.records().length, 0);
  });
});

test('trusted runs attack: damaged or hostile record lines are ignored without a crash, and never open anything', () => {
  setup((t) => {
    assert.equal(t.record().code, 0);
    const good = fs.readFileSync(t.runsFile, 'utf-8');
    const junk = ['{not json', '[]', 'null', '7', '{"kind":"checks","label":"good","sig":"AAAA"}', JSON.stringify({ kind: 'checks', label: 'good', sig: 'A'.repeat(100000), exitCode: 0, finishedAt: 'x', outputs: {}, argv: [] }), '\u0000\u0001'];
    fs.writeFileSync(t.runsFile, junk.join('\n') + '\n' + good);
    const v = t.verify('good', 'out/result.json');
    assert.equal(v.code, 0, 'the genuine line still stands among the junk');
    fs.writeFileSync(t.runsFile, junk.join('\n') + '\n');
    const none = t.verify('good', 'out/result.json');
    assert.equal(none.code, 1);
    assert.doesNotMatch(none.out, NO_CRASH);
  });
});

test('trusted runs: unknown kinds, labels and bad names are refused in plain words', () => {
  setup((t) => {
    for (const [kind, label] of [['nope', 'good'], [KIND, 'nope'], ['..', 'good'], [KIND, '../good'], ['', 'good']]) {
      const r = t.run(['record', '--project', t.project, '--kind', kind, '--label', label], { ORKEST_APPROVAL_PRIVKEY: t.pem });
      assert.notEqual(r.code, 0, `${kind}/${label}: ${r.out}`);
      assert.doesNotMatch(r.out, NO_CRASH);
    }
    assert.equal(t.records().length, 0);
  });
});

test('trusted runs: without Studio on the computer (no key) a gate sees local mode (exit 3) and behaves as it always did', () => {
  setup((t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-empty-'));
    const r = spawnSync(process.execPath, [path.join(t.root, '.claude', 'skills', 'orkest-core', 'scripts', 'trusted_results.js'), 'verify', '--project', t.project, '--kind', KIND, '--label', 'good'], { encoding: 'utf-8', env: { ...process.env, ORKEST_STUDIO_HOME: home } });
    assert.equal(r.status, 3, r.stderr);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

// ---- attack round 2: hostile record file, a very large record file, names that are properties of every object ----

test('trusted runs round 2: a runs file that cannot be appended to (it is a folder) fails in plain words and signs nothing', () => {
  setup((t) => {
    fs.mkdirSync(t.runsFile);
    const r = t.record();
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out, NO_CRASH);
    assert.equal(fs.statSync(t.runsFile).isDirectory(), true);
    const v = t.verify('good', 'out/result.json');
    assert.equal(v.code, 1);
    assert.doesNotMatch(v.out, NO_CRASH);
  });
});

test('trusted runs round 2: a gate still answers promptly when the runs file holds tens of thousands of junk lines', () => {
  setup((t) => {
    assert.equal(t.record().code, 0);
    const good = fs.readFileSync(t.runsFile, 'utf-8');
    fs.writeFileSync(t.runsFile, `${Array.from({ length: 40000 }, (_, i) => JSON.stringify({ kind: KIND, label: 'good', sig: `junk${i}`, exitCode: 0, finishedAt: String(i), outputs: {}, argv: [] })).join('\n')}\n${good}`);
    const started = Date.now();
    const v = t.verify('good', 'out/result.json');
    assert.equal(v.code, 0, v.out);
    assert.ok(Date.now() - started < 30000, 'the answer is not held up by the junk');
  });
});

test('trusted runs round 2: names that exist on every object (constructor, __proto__, toString) are not kinds or labels', () => {
  setup((t) => {
    for (const [kind, label] of [['constructor', 'good'], ['__proto__', 'good'], [KIND, 'constructor'], [KIND, '__proto__'], [KIND, 'toString'], ['hasOwnProperty', 'good']]) {
      for (const verb of ['record', 'verify']) {
        const r = t.run([verb, '--project', t.project, '--kind', kind, '--label', label], verb === 'record' ? { ORKEST_APPROVAL_PRIVKEY: t.pem } : {});
        assert.equal(r.code, 1, `${verb} ${kind}/${label}: ${r.out}`);
        assert.doesNotMatch(r.out, NO_CRASH, `${verb} ${kind}/${label}`);
      }
    }
    assert.equal(t.records().length, 0);
  });
});

test('trusted runs round 2: a record for the same run made for older sources never stands in for the current ones (replay of a genuine record)', () => {
  setup((t) => {
    assert.equal(t.record().code, 0);
    const [old] = t.records();
    fs.appendFileSync(path.join(t.project, 'src', 'a.txt'), ' newer');
    assert.equal(t.record().code, 0);
    fs.appendFileSync(path.join(t.project, 'src', 'a.txt'), ' newest, not yet checked');
    // putting the old genuine record back, or leaving only it, does not make the new sources pass
    fs.writeFileSync(t.runsFile, JSON.stringify(old) + '\n');
    assert.equal(t.verify('good', 'out/result.json').code, 1);
  });
});
