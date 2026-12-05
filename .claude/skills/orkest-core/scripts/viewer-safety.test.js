'use strict';
// Run: node --test .claude/skills/orkest-core/scripts/viewer-safety.test.js
// Covers PEGA-02, PEGA-15, VIEW-01..VIEW-04 for the four viewers. No browser is ever opened (--no-open, fake spawn).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const safety = require('./viewer-safety');

const SKILLS = path.resolve(__dirname, '..', '..');
const CAMUNDA = path.join(SKILLS, 'view-process', 'scripts', 'viewer', 'serve.js');
const KOGITO = path.join(SKILLS, 'kogito-e2e-pipeline', 'scripts', 'viewer', 'serve.js');
const TEMPORAL = path.join(SKILLS, 'temporal-e2e-pipeline', 'scripts', 'req-graph-viewer', 'serve.js');
const COMPARE = path.join(SKILLS, 'migrate-pipeline', 'scripts', 'viewer', 'compare.js');
const HOSTILE = '"><script>alert(1)</script>';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-safety-')); }
function run(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
}
function graph(meta, extra) {
  return { meta, nodes: [{ id: 'A1', type: 'actor', name: HOSTILE, summary: '</script><script>alert(2)</script><!--' }], edges: [], ...(extra || {}) };
}
function writeGraph(dir, name, g) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(g));
  return p;
}

// ---- helpers --------------------------------------------------------------------------------

test('isSafeSlug accepts kebab-case only', () => {
  for (const ok of ['a', 'back-office-onboarding', 'x1-y2']) assert.ok(safety.isSafeSlug(ok), ok);
  for (const bad of ['x&calc', '..\\..\\evil', '../x', 'a b', 'A-b', 'a--b', '-a', 'a-', 'a\0b', 'c:', 'x$(id)', '', 'a.', null, 5]) {
    assert.ok(!safety.isSafeSlug(bad), String(bad));
  }
});

test('assertSafeRelative rejects traversal, drives, NUL and trailing dot or space', () => {
  for (const bad of ['..\\..\\evil', '../x', '/etc/x', 'C:\\x', 'C:x', 'a\0b', 'a/b./c', 'a /b', 'a/..', '\\\\server\\share', 'a:b']) {
    assert.throws(() => safety.assertSafeRelative(bad), undefined, bad);
  }
  assert.doesNotThrow(() => safety.assertSafeRelative('a/b/c.html'));
});

test('resolveInside rejects paths outside the base, including symlink or junction escapes', () => {
  const base = tmp(); const outside = tmp();
  assert.ok(safety.resolveInside(base, path.join(base, 'ok', 'x.html')).startsWith(fs.realpathSync(base).slice(0, 2)));
  assert.throws(() => safety.resolveInside(base, path.join(base, '..', 'evil.html')));
  assert.throws(() => safety.resolveInside(base, path.join(outside, 'x.html')));
  assert.throws(() => safety.resolveInside(base, path.join(base, 'x.html.')));
  assert.throws(() => safety.resolveInside(base, path.join(base, 'a\0b.html')));
  const link = path.join(base, 'link');
  try { fs.symlinkSync(outside, link, 'junction'); } catch { return; }
  assert.throws(() => safety.resolveInside(base, path.join(link, 'x.html')), /outside/);
});

test('isLoopbackUrl only accepts clean http loopback URLs', () => {
  assert.ok(safety.isLoopbackUrl('http://127.0.0.1:9999'));
  assert.ok(safety.isLoopbackUrl('http://localhost:9999/'));
  for (const bad of ['http://evil.com', 'https://localhost', 'file:///c:/x', 'http://localhost:1@evil.com', 'http://127.0.0.1:1/&calc',
    'http://localhost:1/;id', 'http://localhost:1/"x', "http://localhost:1/'x", 'http://localhost:1/\nx', 'javascript:alert(1)', 'http://localhost.evil.com']) {
    assert.ok(!safety.isLoopbackUrl(bad), bad);
  }
});

test('openInBrowser starts a shell-free argv and refuses hostile targets (PEGA-02, VIEW-01, VIEW-02, PEGA-15)', () => {
  const calls = [];
  const fake = (file, args, opts) => { calls.push({ file, args, opts }); return { on() {}, unref() { calls.push('unref'); } }; };
  assert.equal(safety.openInBrowser('http://127.0.0.1:9999', fake), true);
  const c = calls[0];
  assert.deepEqual(c.args.slice(-1), ['http://127.0.0.1:9999']);
  assert.equal(c.opts.shell, false);
  assert.equal(c.opts.windowsHide, true);
  assert.equal(c.opts.stdio, 'ignore');
  assert.equal(c.opts.detached, true);
  assert.ok(calls.includes('unref'));
  assert.ok(!/cmd|start|sh$/i.test(c.file), c.file);
  // a hostile generated path (exists, but its name carries shell syntax) is passed as ONE argument, never through a shell
  const dir = tmp();
  const name = os.platform() === 'win32' ? "x&calc'$(id).html" : 'x&calc";$(touch pwned)`id`.html';
  const p = path.join(dir, name);
  fs.writeFileSync(p, '<html></html>');
  calls.length = 0;
  assert.equal(safety.openInBrowser(p, fake), true);
  assert.deepEqual(calls[0].args.slice(-1), [p]);
  // refused: non-loopback URL, non-html file, relative path, missing file, newline URL
  for (const bad of ['http://evil.com', 'http://localhost:1/\n&calc', path.join(dir, 'nope.html'), 'x.html', path.join(dir, '..')]) {
    calls.length = 0;
    assert.equal(safety.openInBrowser(bad, fake), false, bad);
    assert.equal(calls.length, 0);
  }
  for (const platform of ['win32', 'darwin', 'linux']) {
    const o = safety.openerCommand('http://localhost:1/?a=1&b=2', platform);
    assert.ok(!/^cmd(\.exe)?$/i.test(o.file));
    assert.equal(o.args[o.args.length - 1], 'http://localhost:1/?a=1&b=2');
  }
});

test('no viewer script uses exec/execSync or a shell', () => {
  for (const f of [CAMUNDA, KOGITO, TEMPORAL, COMPARE, path.join(__dirname, 'viewer-safety.js')]) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!/\bexec(Sync)?\s*\(/.test(src.replace(/\/\/.*$/gm, '')), f);
    assert.ok(!/shell\s*:\s*true/.test(src), f);
  }
});

test('toScriptJson and escapeHtml neutralise breakouts', () => {
  const j = safety.toScriptJson({ a: '</script><!--&\u2028\u2029"' });
  assert.ok(!/[<>&\u2028\u2029]/.test(j));
  assert.deepEqual(JSON.parse(j), { a: '</script><!--&\u2028\u2029"' });
  assert.equal(safety.escapeHtml(`"'<>&`), '&quot;&#39;&lt;&gt;&amp;');
});

test('isAllowedHost accepts only loopback with the server port', () => {
  assert.ok(safety.isAllowedHost('127.0.0.1:9999', 9999));
  assert.ok(safety.isAllowedHost('localhost:9999', 9999));
  for (const bad of ['evil.com', 'evil.com:9999', '127.0.0.1.evil.com:9999', '127.0.0.1', 'localhost:1', undefined, '127.0.0.1:9999@evil.com']) {
    assert.ok(!safety.isAllowedHost(bad, 9999), String(bad));
  }
});

// ---- camunda viewer: slug, output path (PEGA-02, VIEW-03) -----------------------------------------

test('camunda: hostile meta.slug is refused and writes nothing (PEGA-02 / VIEW-03)', () => {
  const dir = tmp();
  for (const slug of ['x&calc', '..\\..\\evil', '../../evil', 'x$(touch pwned)', 'a\u0000b', 'C:evil', 'trail.']) {
    const g = writeGraph(dir, 'p-req-graph.json', graph({ slug, projectName: 'P' }));
    const before = fs.readdirSync(dir).sort();
    const r = run(CAMUNDA, [g, '--no-open']);
    assert.equal(r.status, 1, `${slug}: ${r.stderr}`);
    assert.match(r.stderr, /Unsafe project slug/);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  }
  assert.ok(!fs.existsSync(path.join(path.dirname(dir), 'evil-requirements-graph.html')));
});

test('camunda: valid slug writes beside the graph with CSP and safe embedded data', () => {
  const dir = tmp();
  const g = writeGraph(dir, 'good-slug-req-graph.json', graph({ slug: 'good-slug', projectName: HOSTILE }));
  const r = run(CAMUNDA, [g, '--no-open']);
  assert.equal(r.status, 0, r.stderr);
  const html = fs.readFileSync(path.join(dir, 'good-slug-requirements-graph.html'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.ok(!html.includes(HOSTILE), 'raw hostile name must not appear');
  assert.equal(html.split('</script').length - 1, 2, 'only the two real script blocks may close');
  assert.ok(!html.includes('<!--'));
  assert.ok(!html.includes('<title>"><script>'));
  const data = /<script type="application\/json" id="graph-data">([\s\S]*?)<\/script>/.exec(html)[1];
  assert.equal(JSON.parse(data).nodes[0].name, HOSTILE);
});

test('camunda: --output must stay inside the projects folder (PEGA-02)', () => {
  const projects = tmp(); const outside = tmp();
  const g = writeGraph(projects, 'good-req-graph.json', graph({ slug: 'good' }));
  const env = { PROJECTS_DIR: projects };
  for (const out of [path.join(outside, 'x.html'), path.join(projects, '..', 'evil.html'), path.join(projects, 'x.txt'), path.join(projects, 'x.html.')]) {
    const r = run(CAMUNDA, [g, '--no-open', '--output', out], env);
    assert.equal(r.status, 1, `${out}: ${r.stdout}`);
  }
  assert.ok(!fs.existsSync(path.join(outside, 'x.html')));
  const ok = path.join(projects, 'sub', 'ok.html');
  assert.equal(run(CAMUNDA, [g, '--no-open', '--output', ok], env).status, 0);
  assert.ok(fs.existsSync(ok));
  const link = path.join(projects, 'link');
  try { fs.symlinkSync(outside, link, 'junction'); } catch { return; }
  const r = run(CAMUNDA, [g, '--no-open', '--output', path.join(link, 'esc.html')], env);
  assert.equal(r.status, 1);
  assert.ok(!fs.existsSync(path.join(outside, 'esc.html')));
});

// ---- camunda server: Host check, escaped file name (VIEW-04) -------------------------------------

function get(port, host, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: { Host: host } }, (res) => {
      let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end();
  });
}

test('camunda server: binds loopback, rejects foreign Host, escapes the file name (VIEW-04)', async () => {
  const dir = tmp();
  const file = path.join(dir, "a&b'c.bpmn");
  fs.writeFileSync(file, '<definitions/>');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [CAMUNDA, file, '--no-open'], { env: { ...process.env, VIEWER_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server did not start')), 10000);
      child.stdout.on('data', (d) => { if (String(d).includes('running at')) { clearTimeout(t); resolve(); } });
      child.on('exit', () => reject(new Error('server exited')));
    });
    const ok = await get(port, `127.0.0.1:${port}`, '/');
    assert.equal(ok.status, 200);
    assert.ok(ok.body.includes('<h1>a&amp;b&#39;c.bpmn</h1>'), 'file name must be escaped');
    assert.ok(!ok.body.includes("a&b'c.bpmn"));
    assert.equal((await get(port, `localhost:${port}`, '/file')).status, 200);
    for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`]) {
      assert.equal((await get(port, host, '/file')).status, 403, host);
      assert.equal((await get(port, host, '/')).status, 403, host);
    }
    // a non-loopback interface address is not listened on
    const nonLoop = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (nonLoop) {
      await assert.rejects(new Promise((resolve, reject) => {
        const req = http.request({ host: nonLoop.address, port, path: '/', timeout: 2000 }, resolve);
        req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout'))); req.end();
      }));
    }
  } finally { child.kill(); }
});

test('camunda server title and header escape a hostile file name', () => {
  // Names with < or " cannot exist on Windows, so the page builder is exercised through the source contract.
  const src = fs.readFileSync(CAMUNDA, 'utf8');
  assert.ok(src.includes('${safety.escapeHtml(fileName)} — Camunda Viewer'));
  assert.ok(src.includes('<h1>${safety.escapeHtml(fileName)}</h1>'));
  assert.ok(!/\$\{fileName\}/.test(src));
});

// ---- kogito / temporal (VIEW-02, PEGA-15, template injection) ---------------------------------

for (const [label, script, marker] of [['kogito', KOGITO, 'Kogito'], ['temporal', TEMPORAL, 'Temporal']]) {
  test(`${label}: hostile graph is escaped, CSP present, output beside the input, input never overwritten`, () => {
    const dir = tmp();
    const g = writeGraph(dir, 'weird&name-req-graph.json', graph({ slug: 'x', projectName: HOSTILE }));
    const r = run(script, [g, '--no-open']);
    assert.equal(r.status, 0, r.stderr);
    const out = fs.readdirSync(dir).find((f) => f.endsWith('.html'));
    const html = fs.readFileSync(path.join(dir, out), 'utf8');
    assert.match(html, /http-equiv="Content-Security-Policy"/);
    assert.ok(!html.includes(HOSTILE));
    assert.ok(html.includes('&quot;&gt;&lt;script&gt;'), marker + ' title is escaped');
    assert.equal(html.split('</script').length - 1, 1);
    // not a .json input: must not overwrite it with HTML
    const txt = path.join(dir, 'in.txt');
    fs.writeFileSync(txt, JSON.stringify(graph({ slug: 'x' })));
    const r2 = run(script, [txt, '--no-open']);
    assert.equal(r2.status, 1);
    assert.ok(fs.readFileSync(txt, 'utf8').startsWith('{'));
  });
}

// ---- migrate compare (VIEW-01, PEGA-15) ----------------------------------------------------------

test('compare: names are HTML-escaped, CSP present, output must be a new .html file', () => {
  const dir = tmp();
  const a = path.join(dir, "a&b'.bpmn"); const b = path.join(dir, "c&d'.bpmn");
  fs.writeFileSync(a, '<x>&lt;/script&gt;</x></script><script>alert(1)</script>'); fs.writeFileSync(b, '<y/>');
  const out = path.join(dir, 'out.html');
  const r = run(COMPARE, [a, b, '--output', out, '--no-open']);
  assert.equal(r.status, 0, r.stderr);
  const html = fs.readFileSync(out, 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.ok(html.includes('a&amp;b&#39;.bpmn') && html.includes('c&amp;d&#39;.bpmn'));
  assert.ok(!html.includes("a&b'.bpmn"));
  assert.ok(!html.includes('alert(1)</script>'), 'embedded XML must not close the script block');
  // refuse to overwrite an input or write a non-html file
  assert.equal(run(COMPARE, [a, b, '--output', b, '--no-open']).status, 2);
  assert.equal(run(COMPARE, [a, b, '--output', path.join(dir, 'x.txt'), '--no-open']).status, 2);
  assert.equal(fs.readFileSync(b, 'utf8'), '<y/>');
});
