#!/usr/bin/env python3
"""
Fidelity test for the generated React e-mails. Two independent checks per template:

  A. parse fidelity : the parsed Pega template, serialised back, equals the stored Pega HTML
                      (structure, attributes, text - compared as canonical HTML tokens; comments ignored)
  B. React fidelity : React's renderToStaticMarkup(<Component data=sample/>) equals a Python rendering of the
                      SAME Pega template with the same sample values - for every When = true and every When = false

If both hold, the React component outputs exactly the Pega content with the merge values inserted.
Needs Node 18+ and a node_modules folder containing react, react-dom and esbuild.

usage (standalone): python verify_correspondence.py <xml_dir> <out_dir> --node-modules <dir>
(normally run through convert_correspondence.py --verify)
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pega_html as PH  # noqa: E402

RENDER_CJS = r"""
const path = require('path'); const fs = require('fs');
const [,, nm, entry, samplesFile, outFile] = process.argv;
const esbuild = require(path.join(nm, 'esbuild'));
const bundle = path.join(path.dirname(outFile), 'emails.bundle.cjs');
esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: bundle,
  jsx: 'transform', loader: { '.js': 'jsx', '.jsx': 'jsx' }, nodePaths: [nm], logLevel: 'error' });
const React = require(path.join(nm, 'react'));
const { renderToStaticMarkup } = require(path.join(nm, 'react-dom', 'server'));
const { EMAILS, subjectFor } = require(bundle);
const samples = JSON.parse(fs.readFileSync(samplesFile, 'utf8'));
const out = {};
for (const [id, s] of Object.entries(samples)) {
  const e = EMAILS[id]; if (!e) { out[id] = { error: 'not in registry' }; continue; }
  const r = {};
  for (const wv of [true, false]) {
    try { r[String(wv)] = renderToStaticMarkup(React.createElement(e.Component, { data: s.data, params: s.params, when: () => wv })); }
    catch (err) { r[String(wv)] = { error: String(err && err.stack || err) }; }
  }
  try { r.subject = subjectFor(id, s.data, s.params); } catch (err) { r.subject = { error: String(err) }; }
  out[id] = r;
}
fs.writeFileSync(outFile, JSON.stringify(out));
"""


def verify(out_dir, templates, parsed_fragments, node_modules, issues):
    res = dict(items={}, failed=0)
    samples = json.load(open(os.path.join(out_dir, 'samples.json'), encoding='utf-8'))
    # ---- A. parse fidelity (pure Python)
    trees = {}
    for k, t in templates.items():
        tree, doctype, parse_problems = PH.parse(t['body'])
        trees[t['component']] = (tree, t)
        again = PH.render(tree, 'pega')
        diff = PH.first_difference(PH.preprocess(t['body']), again)
        if diff and parse_problems:
            # the STORED html is malformed (unclosed / stray tags): no parser can reproduce it token for token.
            # The component holds the well-formed reading of it; React fidelity (B) is still enforced below.
            res['items'][t['component']] = dict(parse_roundtrip='source-malformed', source_problems=parse_problems)
            issues.add('warning', 'fidelity-source-malformed', 'the stored Pega HTML is malformed (%s) - it was converted to its well-formed reading; '
                       'review the rendered mail once' % '; '.join(parse_problems)[:200], t['rule'], where='template %s body' % t['name'])
            continue
        res['items'][t['component']] = dict(parse_roundtrip='ok' if diff is None else diff)
        if diff:
            res['failed'] += 1
            issues.add('error', 'fidelity-parse', 'the parsed template differs from the stored HTML at token %s' % diff['index'],
                       t['rule'], where='template %s body' % t['name'], detail=str(diff)[:300])
    # ---- B. React fidelity
    if not node_modules or not os.path.isdir(os.path.join(node_modules, 'react')) or not os.path.isdir(os.path.join(node_modules, 'esbuild')):
        issues.add('info', 'fidelity-react-skipped', 'React render check skipped: run with --verify --node-modules <dir with react, '
                   'react-dom, esbuild> to also prove the React output')
        res['summary'] = '%d/%d templates parse round-trip exact (React render check skipped)' % (len(templates) - res['failed'], len(templates))
        json.dump(res, open(os.path.join(out_dir, 'fidelity_report.json'), 'w', encoding='utf-8'), indent=2, default=str)
        return res
    with tempfile.TemporaryDirectory() as tmp:
        script = os.path.join(tmp, 'render.cjs')
        open(script, 'w', encoding='utf-8').write(RENDER_CJS)
        outf = os.path.join(tmp, 'rendered.json')
        p = subprocess.run(['node', script, os.path.abspath(node_modules), os.path.join(out_dir, 'emails', 'index.js'),
                            os.path.join(out_dir, 'samples.json'), outf], capture_output=True, text=True, encoding='utf-8')
        if p.returncode != 0:
            issues.add('error', 'fidelity-react-build', 'bundling/rendering the generated React e-mails failed: %s' % (p.stderr or p.stdout)[-800:],
                       'generated emails/*.jsx', where='esbuild + react-dom/server')
            res['failed'] += 1
            res['summary'] = 'React build failed'
            return res
        rendered = json.load(open(outf, encoding='utf-8'))
    ok = 0
    for comp, (tree, t) in trees.items():
        r = rendered.get(comp, {})
        item = res['items'][comp]
        item['subject_sample'] = r.get('subject')
        good = True
        for wv in (True, False):
            got = r.get(str(wv).lower())
            if isinstance(got, dict) or got is None:
                item['react_when_%s' % wv] = got or 'missing'
                good = False
                continue
            want = PH.render(tree, 'sample', samples[comp]['data'], samples[comp]['params'], wv, parsed_fragments)
            diff = PH.first_difference(want, got)
            item['react_when_%s' % wv] = 'ok' if diff is None else diff
            good = good and diff is None
        if good and item['parse_roundtrip'] == 'ok':
            ok += 1
        elif not good:
            res['failed'] += 1
            issues.add('error', 'fidelity-react', 'the React output differs from the Pega template', t['rule'], where='template %s rendering' % t['name'],
                       detail=json.dumps({k: v for k, v in item.items() if k.startswith('react')})[:400])
    res['summary'] = '%d/%d templates exact (parse round-trip + React render, When true/false)' % (ok, len(trees))
    json.dump(res, open(os.path.join(out_dir, 'fidelity_report.json'), 'w', encoding='utf-8'), indent=2, default=str)
    return res
