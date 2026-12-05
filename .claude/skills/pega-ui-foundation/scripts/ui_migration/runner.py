"""Run the four UI features (questionnaires, correspondence, reports, portals) over the pipeline's decoded rule XML.

    from ui_migration import run
    result = run("<output>/xml", "<output>/ui", camunda="both")

Ported from run_ui_migration.py. The XML is decoded once by the pipeline (``<output>/xml``); this module never opens a
Pega archive. Exit codes are the original design-principle codes (0 converted, 1 error, 2 human review required,
3 nothing to convert); the worst step wins (1 > 2 > 0 > 3).
"""
from __future__ import annotations

import contextlib
import importlib
import io
import json
import os
import time

EXIT_OK, EXIT_ERROR, EXIT_REVIEW, EXIT_NOTHING = 0, 1, 2, 3
EXIT_MEANING = {0: 'converted, nothing to review', 1: 'conversion error / unsupported / unrecognised structure',
                2: 'human review required', 3: 'nothing to convert (empty or placeholder rules)'}
STATUS = {EXIT_OK: 'ok', EXIT_ERROR: 'error', EXIT_REVIEW: 'review', EXIT_NOTHING: 'empty'}
FEATURES = ('questionnaires', 'correspondence', 'reports', 'portals')
_MODULES = {'questionnaires': 'convert_questionnaires', 'correspondence': 'convert_correspondence',
            'reports': 'convert_reports', 'portals': 'convert_portals'}


def _converter(feature):
    return importlib.import_module(f'.{feature}.{_MODULES[feature]}', __package__)


def _decode_gate(xml_dir):
    """(exit code, summary, flags) from the pipeline's decode_report.json (absent report: no gate)."""
    path = os.path.join(xml_dir, 'decode_report.json')
    if not os.path.isfile(path):
        return EXIT_OK, None, []
    try:
        with open(path, encoding='utf-8') as fh:
            summary = json.load(fh).get('summary') or {}
    except (OSError, ValueError):
        return EXIT_OK, None, []
    flags = []
    if summary.get('not_decoded'):
        flags.append(('records_not_decoded', '%d record(s) could not be decoded; their rules are missing from every feature (xml/decode_report.md)'
                      % summary['not_decoded'], EXIT_ERROR))
    if summary.get('partial'):
        flags.append(('records_partial', '%d record(s) are only partly decoded (unverified layout or uninterpreted binary value); check xml/decode_report.md'
                      % summary['partial'], EXIT_REVIEW))
    code = EXIT_ERROR if any(f[2] == EXIT_ERROR for f in flags) else EXIT_REVIEW if flags else EXIT_OK
    if summary.get('instances_listed') == 0 or summary.get('xml_files_written') == 0:
        code = EXIT_NOTHING
    return code, summary, flags


def _run_feature(feature, argv):
    """Run one converter in-process: -> (exit code, last output line)."""
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            code = _converter(feature).main(argv)
    except SystemExit as ex:                       # argparse errors, Repo() refusing a folder without other/
        code = ex.code if isinstance(ex.code, int) else EXIT_ERROR
        buf.write(str(ex.code) if not isinstance(ex.code, int) else '')
    except Exception as ex:                        # a crash is a conversion error, never an exception to the caller
        code = EXIT_ERROR
        buf.write('%s: %s' % (type(ex).__name__, ex))
    if code not in (EXIT_OK, EXIT_ERROR, EXIT_REVIEW, EXIT_NOTHING):
        code = EXIT_ERROR
    lines = buf.getvalue().strip().splitlines()
    return code, (lines[-1] if lines else '(no output)'), buf.getvalue()


def _process_keys(process_keys):
    if not process_keys:
        return []
    if isinstance(process_keys, dict):
        process_keys = ['%s=%s' % kv for kv in process_keys.items()]
    return [str(k) for k in process_keys]


def _list_files(out):
    root = os.path.abspath(out)
    found = []
    for dp, _dn, fn in os.walk(root):
        for f in fn:
            found.append(os.path.relpath(os.path.join(dp, f), root).replace(os.sep, '/'))
    return sorted(found)


def run(xml_dir, out_dir, *, camunda='both', features=None, allow_review=True, include_users=False, scope='app',
        process_keys=None, node_modules=None) -> dict:
    """Convert the application's UI rules. Never raises for rule-level problems; see the module docstring.

    Returns {"status", "exit_code", "files", "summary", "issues", ...}; MIGRATION_REPORT.md and run_summary.json are
    written under ``out_dir`` like the original tool.
    """
    xml = os.path.abspath(str(xml_dir))
    out = os.path.abspath(str(out_dir))
    camunda = str(camunda)
    if camunda not in ('7', '8', 'both'):
        raise ValueError("camunda must be '7', '8' or 'both'")
    wanted = [f.strip() for f in (features.split(',') if isinstance(features, str) else (features or FEATURES)) if f.strip()]
    unknown = [f for f in wanted if f not in FEATURES]
    if unknown:
        raise ValueError('unknown feature %s (choose from %s)' % (', '.join(unknown), ', '.join(FEATURES)))
    os.makedirs(out, exist_ok=True)
    report = dict(source=xml, camunda=camunda, steps=[], allow_review=bool(allow_review), xml_dir=xml)

    if not os.path.isdir(os.path.join(xml, 'other')):
        report.update(exit_code=EXIT_ERROR, extraction_exit=EXIT_ERROR, converters_skipped=(
            '%s has no other/ folder: pass the pipeline\'s decoded rule XML folder (<output>/xml). Unrecognised structure: nothing was converted.' % xml))
        return _finish(out, report, {}, EXIT_ERROR)

    ext_code, decode, decode_flags = _decode_gate(xml)
    report['extraction_exit'] = ext_code
    if decode is not None:
        report['decode_summary'] = decode
        report['decode_flags'] = [dict(kind=k, message=m) for k, m, _ in decode_flags]
    if ext_code == EXIT_NOTHING:
        report['converters_skipped'] = 'the export contains no rule records - nothing to convert'
        report['exit_code'] = EXIT_NOTHING
        return _finish(out, report, {}, EXIT_NOTHING)
    if ext_code in (EXIT_ERROR, EXIT_REVIEW) and not allow_review:
        report['converters_skipped'] = ('decode flags need review; no converter ran and no converted file was written (use allow_review)')
        report['exit_code'] = ext_code
        return _finish(out, report, {}, ext_code)

    codes = {}
    for feat in wanted:
        argv = [xml, out, '--camunda', camunda, '--scope', scope]
        if allow_review:
            argv.append('--allow-review')
        if feat == 'correspondence' and (node_modules or os.environ.get('PEGA_UI_NODE_MODULES')):
            argv += ['--verify', '--node-modules', node_modules or os.environ['PEGA_UI_NODE_MODULES']]
        if feat == 'portals':
            if include_users:
                argv.append('--include-users')
            for k in _process_keys(process_keys):
                argv += ['--process-key', k]
        t = time.time()
        code, summary, full = _run_feature(feat, argv)
        report['steps'].append(dict(step=feat, seconds=round(time.time() - t, 1), exit=code, summary=summary))
        codes[feat] = code
        if code == EXIT_ERROR and not os.path.isfile(os.path.join(out, feat, 'issues.json')):
            report['steps'][-1]['log'] = full[-1500:]      # crashed before it could write its own flags

    allc = list(codes.values()) + ([ext_code] if ext_code else [])
    overall = (EXIT_ERROR if EXIT_ERROR in allc else EXIT_REVIEW if EXIT_REVIEW in allc else
               EXIT_NOTHING if codes and all(c == EXIT_NOTHING for c in codes.values()) and ext_code == EXIT_OK else EXIT_OK)
    report['feature_exit_codes'] = codes
    report['exit_code'] = overall
    return _finish(out, report, codes, overall)


def _finish(out, report, codes, overall):
    write_report(out, report)
    with open(os.path.join(out, 'run_summary.json'), 'w', encoding='utf-8') as fh:
        json.dump(report, fh, indent=2)
    summary, issues = {}, []
    for feat in FEATURES:
        f = os.path.join(out, feat, 'issues.json')
        if feat not in codes or not os.path.isfile(f):
            continue
        with open(f, encoding='utf-8') as fh:
            data = json.load(fh)
        summary[feat] = dict(exit_code=data.get('exit_code'), files_written=data.get('files_written'), issues=data.get('summary'),
                             result=next((s['summary'] for s in report['steps'] if s['step'] == feat), None))
        issues += [dict(i, feature=feat) for i in data.get('items', [])]
    return dict(status=STATUS[overall], exit_code=overall, meaning=EXIT_MEANING[overall], files=_list_files(out), summary=summary,
                issues=issues, report=os.path.join(out, 'MIGRATION_REPORT.md'))


def write_report(out, report):
    code = report.get('exit_code', report.get('extraction_exit', 0))
    L = ['# Pega -> Camunda UI migration report', '',
         '* Source: `%s`' % report['source'], '* Camunda target: **%s**' % report['camunda'],
         '* Exit code: **%s** - %s' % (code, EXIT_MEANING.get(code, '')),
         '* `--allow-review`: %s' % ('yes (converted files were written even where review is required; the exit code is unchanged)' if report.get('allow_review')
                                      else 'no (files are written only when nothing needs review)'), '',
         '> Design principle: whatever cannot be mapped with certainty is flagged or stops the run. Nothing is guessed silently; business logic, '
         'API contracts, configuration and dependencies are never invented. Each flag names the rule, the field/method and the exact reason.', '']
    if report.get('converters_skipped'):
        L += ['**No converter ran:** %s' % report['converters_skipped'], '']
    if report.get('decode_summary'):
        ds = report['decode_summary']
        L += ['## Extraction', '',
              '* records decoded by the pipeline: %s of %s listed (partial %s, not decoded %s)' % (
                  ds.get('decoded'), ds.get('instances_listed'), ds.get('partial'), ds.get('not_decoded')), '']
    if report.get('decode_flags'):
        L += ['## Extraction flags', '', '| flag | exact reason |', '|---|---|']
        for f in report['decode_flags']:
            L.append('| `%s` | %s |' % (f['kind'], f['message'].replace('|', '/').replace('\n', ' ')[:300]))
        L.append('')
    cam = report['camunda']
    L += ['## Camunda version', '',
          'Generated for **%s**.' % ('Camunda 7 and Camunda 8 (side by side)' if cam == 'both' else 'Camunda %s' % cam), '',
          '| Concern | Camunda 7 | Camunda 8 |', '|---|---|---|',
          '| User task form | `camunda:formKey` | `zeebe:formDefinition externalReference` |',
          '| Queue / creator | `camunda:candidateGroups` / `camunda:assignee` | `zeebe:assignmentDefinition` |',
          '| Worker task | `camunda:type="external"` + topic | `zeebe:taskDefinition type` |',
          '| Conditions | JUEL `${...}` | FEEL `=...` |',
          '| Task API | `/engine-rest/task` | `/v2/user-tasks/search` |',
          '| Identity | groups + authorizations | roles + groups + authorizations (8.8+) |', '',
          'Per-feature rules: `<feature>/CAMUNDA_NOTES.md`. Full guide: `ui_migration/docs/foundation/camunda-7-vs-8.md`. '
          'Not run against a live engine; Camunda 8 needs 8.5+ for `zeebe:userTask` and 8.8+ for the identity API.', '']
    L += ['## Steps', '', '| step | seconds | result |', '|---|---|---|']
    for s in report['steps']:
        label = {0: 'OK (0)', 1: 'ERROR (1)', 2: 'REVIEW REQUIRED (2)', 3: 'NOTHING TO CONVERT (3)'}.get(s['exit'], 'exit %s' % s['exit'])
        L.append('| %s | %s | %s |' % (s['step'], s['seconds'], label + ' - ' + (s.get('summary') or '').replace('|', '/')[:150]))
    order = {'error': 0, 'defect': 1, 'warning': 2, 'info': 3}
    for feat in FEATURES:
        f = os.path.join(out, feat, 'issues.json')
        if feat not in report.get('feature_exit_codes', {}) or not os.path.isfile(f):
            continue
        with open(f, encoding='utf-8') as fh:
            data = json.load(fh)
        items = data['items']
        L += ['', '## %s - exit %s (%s), %d findings, converted files %s' % (
            feat.title(), data.get('exit_code'), data.get('meaning'), len(items), 'written' if data.get('files_written') else 'NOT written'), '']
        if not items:
            L.append('No findings.')
        flags = [i for i in sorted(items, key=lambda x: order.get(x['severity'], 9)) if i.get('action') in ('error', 'review')]
        if flags:
            L += ['| severity | flag | rule | field / method | exact reason |', '|---|---|---|---|---|']
            for i in flags:
                esc = lambda x: str(x).replace('|', '/').replace('\n', ' ')
                L.append('| %s | `%s` | %s | %s | %s |' % (i['severity'], i['kind'], esc(i.get('rule')), esc(i.get('where')), esc(i['reason'])))
        for i in items:
            if i.get('action') == 'info':
                L.append('* info `%s` - %s%s' % (i['kind'], i['message'], (' _(%s)_' % i['rule']) if i.get('rule') else ''))
    L += ['', '---', 'Severity: **error** = could not convert (exit 1) · **defect** = bug in the Pega application, needs a decision (exit 2) · '
          '**warning** = converted by an assumption a human must confirm (exit 2) · **info** = for the record. '
          'Catalogue of every flag and how to resolve it: `ui_migration/docs/foundation/review-flags.md`.']
    with open(os.path.join(out, 'MIGRATION_REPORT.md'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write('\n'.join(L) + '\n')
