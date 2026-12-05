#!/usr/bin/env python3
"""
ONE command for the four UI features: Pega RAP -> XML -> SurveyJS forms, React e-mails, React reports, React portal
(+ Camunda 7 and/or 8 wiring) -> MIGRATION_REPORT.md.

usage:
  python run_ui_migration.py <RAP.zip | folder with *_rules.jar | extracted xml folder> <out_dir>
         [--camunda 7|8|both] [--features questionnaires,correspondence,reports,portals]
         [--node-modules DIR]   (react, react-dom, esbuild -> enables the e-mail React fidelity test)
         [--include-users] [--scope app|all] [--extractor PATH] [--allow-review]

DESIGN PRINCIPLE: when something cannot be mapped with certainty the run STOPS or FLAGS it - it never guesses silently,
and never fabricates business logic, API contracts, configuration or dependencies. Every flag names the rule, the
field/method and the exact reason (see <out>/<feature>/REVIEW_REQUIRED.md and MIGRATION_REPORT.md).

Exit codes (same for every converter script):
  0  converted successfully; nothing to review
  1  conversion error, unsupported rule type, or unrecognised Pega structure (also: bad input, extraction failure,
     records/files that could not be decoded)
  2  human review required: NO converted file is written unless --allow-review is passed (the exit code stays 2)
  3  nothing to convert: empty or placeholder Pega rule(s), or the application has none of these features
The overall exit code is the worst of the steps: 1 > 2 > 0 > 3 (3 only when EVERY step found nothing to convert).
Standard library only (Python 3.9+). The XML step uses the shared pega_zip_parser.py of the orkest-core skill (.claude/skills/orkest-core/scripts), command `extract`.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SKILLS = os.path.abspath(os.path.join(HERE, '..', '..'))
CONVERTERS = {
    'questionnaires': ('pega-questionnaire-to-surveyjs', 'convert_questionnaires.py'),
    'correspondence': ('pega-correspondence-to-react-email', 'convert_correspondence.py'),
    'reports': ('pega-reports-to-react-charts', 'convert_reports.py'),
    'portals': ('pega-portals-to-react', 'convert_portals.py'),
}


EXIT_OK, EXIT_ERROR, EXIT_REVIEW, EXIT_NOTHING = 0, 1, 2, 3
EXIT_MEANING = {0: 'converted, nothing to review', 1: 'conversion error / unsupported / unrecognised structure',
                2: 'human review required', 3: 'nothing to convert (empty or placeholder rules)'}
# extractor problems (extraction_audit.json -> problems): could not be decoded = error; cannot be cross-checked = review
EXTRACT_ERROR_KINDS = ('records_quarantined', 'bins_failed', 'roundtrip_mismatches')
EXTRACT_REVIEW_KINDS = ('records_not_in_contents_txt', 'contents_txt_not_found_in_bins', 'xml_instance_files_copied_unconverted',
                        'schema_xml_not_well_formed')


def fail(code, msg):
    print('\nFAILED: %s' % msg, file=sys.stderr)
    sys.exit(code)


def run(cmd):
    env = dict(os.environ, PYTHONIOENCODING='utf-8', PYTHONUTF8='1')
    t = time.time()
    p = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace', env=env)
    return p.returncode, (p.stdout or '') + (p.stderr or ''), round(time.time() - t, 1)


def safe_unzip(zpath, dest):
    with zipfile.ZipFile(zpath) as z:
        for m in z.infolist():
            target = os.path.abspath(os.path.join(dest, m.filename))
            if not target.startswith(os.path.abspath(dest) + os.sep) and target != os.path.abspath(dest):
                fail(EXIT_ERROR, 'unsafe path in zip: %s' % m.filename)
        z.extractall(dest)


def locate_input(src, work):
    """-> path of an pega_zip_parser.py output folder (creating it when needed)."""
    if os.path.isdir(src) and os.path.isdir(os.path.join(src, 'other')):
        return src, None
    rap = src
    if os.path.isfile(src):
        if not zipfile.is_zipfile(src):
            fail(EXIT_ERROR, '%s is not a zip file' % src)
        rap = os.path.join(work, '_rap')
        shutil.rmtree(rap, ignore_errors=True)
        os.makedirs(rap)
        safe_unzip(src, rap)
    if not os.path.isdir(rap):
        fail(EXIT_ERROR, 'input not found: %s' % src)
    # a RAP is sometimes delivered inside another zip (or a zip of a folder): expand nested .zip files (not jars)
    for _ in range(2):
        nested = [os.path.join(dp, f) for dp, dn, fn in os.walk(rap) for f in fn
                  if f.lower().endswith('.zip') and zipfile.is_zipfile(os.path.join(dp, f))]
        nested = [z for z in nested if not os.path.isdir(z[:-4] + '_unzipped')]
        if not nested:
            break
        for z in nested:
            d = z[:-4] + '_unzipped'
            os.makedirs(d)
            safe_unzip(z, d)
    # the rules jar is recognised by content (instances_NNNNN.bin), whatever its name
    found = False
    for dp, dn, fn in os.walk(rap):
        for f in fn:
            if f.lower().endswith(('.jar', '.zip')):
                try:
                    with zipfile.ZipFile(os.path.join(dp, f)) as z:
                        if any(re.search(r'(^|/)instances_\d+\.bin$', n) for n in z.namelist()):
                            found = True
                except (zipfile.BadZipFile, OSError):
                    pass
    if not found:
        fail(EXIT_ERROR, 'no rules jar (archive with instances_NNNNN.bin) under %s - is this a Pega application export (RAP)? Unrecognised structure: nothing was converted.' % rap)
    return None, rap


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('source')
    ap.add_argument('out_dir')
    ap.add_argument('--camunda', default='both', choices=['7', '8', 'both'])
    ap.add_argument('--features', default=','.join(CONVERTERS))
    ap.add_argument('--node-modules', default=os.environ.get('PEGA_UI_NODE_MODULES'))
    ap.add_argument('--include-users', action='store_true')
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--extractor', default=os.path.join(SKILLS, 'orkest-core', 'scripts', 'pega_zip_parser.py'),
                    help='pega_zip_parser.py (default: the shared one in the orkest-core skill); it is run as: <extractor> extract <rap> <xml_out>')
    ap.add_argument('--allow-review', action='store_true', help='write converted files even when human review is required (exit 2) or errors exist (exit 1); the exit code is unchanged')
    a = ap.parse_args()
    out = os.path.abspath(a.out_dir)
    os.makedirs(out, exist_ok=True)
    report = dict(source=os.path.abspath(a.source), camunda=a.camunda, steps=[])

    xml, rap = locate_input(a.source, out)
    if xml is None:
        xml = os.path.join(out, '_xml')
        shutil.rmtree(xml, ignore_errors=True)
        print('== extract  %s' % os.path.basename(a.source))
        code, log, secs = run([sys.executable, '-I', a.extractor, 'extract', rap, xml])
        report['steps'].append(dict(step='extract', seconds=secs, exit=code, log=log.strip().splitlines()[-4:]))
        if code != 0:
            fail(EXIT_ERROR, 'pega_zip_parser.py failed (unrecognised Pega export structure):\n%s' % '\n'.join(log.strip().splitlines()[-10:]))
        print('   ' + '\n   '.join(l for l in log.splitlines() if l.startswith(('rules jar', 'audit', 'WARNING', 'note'))))
        audit = os.path.join(xml, 'extraction_audit.json')
        if os.path.isfile(audit):
            report['extraction_audit'] = {k: v for k, v in json.load(open(audit, encoding='utf-8')).items()
                                          if k in ('records_total', 'records_decoded', 'records_in_contents_txt', 'value_lists_repaired', 'opaque_values_kept_as_base64', 'problems')}
    report['xml_dir'] = xml
    report['allow_review'] = a.allow_review

    # ---- gate 1: extraction. Records that could not be decoded are never converted silently.
    ea = report.get('extraction_audit') or {}
    probs = ea.get('problems') or {}
    ext_code = EXIT_ERROR if any(probs.get(k) for k in EXTRACT_ERROR_KINDS) else EXIT_REVIEW if any(probs.get(k) for k in EXTRACT_REVIEW_KINDS) else EXIT_OK
    if ea and ea.get('records_total') == 0:
        ext_code = EXIT_NOTHING
    report['extraction_exit'] = ext_code
    if ext_code in (EXIT_ERROR, EXIT_REVIEW):
        print('   extraction flags (%s): %s' % (EXIT_MEANING[ext_code], {k: len(v) for k, v in probs.items() if v and k != 'archive_notes'}))
    if ext_code == EXIT_NOTHING:
        write_report(out, report)
        fail(EXIT_NOTHING, 'the export contains no rule records - nothing to convert')
    if ext_code in (EXIT_ERROR, EXIT_REVIEW) and not a.allow_review:
        report['converters_skipped'] = 'extraction flags need review; no converter ran and no converted file was written (use --allow-review)'
        write_report(out, report)
        json.dump(report, open(os.path.join(out, 'run_summary.json'), 'w', encoding='utf-8'), indent=2)
        print('\nreport: %s' % os.path.join(out, 'MIGRATION_REPORT.md'))
        fail(ext_code, '%s: see MIGRATION_REPORT.md -> Extraction flags. Nothing was converted. Re-run with --allow-review to convert the records that did decode '
                       '(the exit code stays %d).' % (EXIT_MEANING[ext_code], ext_code))

    codes = {}
    for feat in [f.strip() for f in a.features.split(',') if f.strip()]:
        if feat not in CONVERTERS:
            fail(EXIT_ERROR, 'unknown feature %s (choose from %s)' % (feat, ', '.join(CONVERTERS)))
        skill, script = CONVERTERS[feat]
        cmd = [sys.executable, os.path.join(SKILLS, skill, 'scripts', script), xml, out, '--camunda', a.camunda, '--scope', a.scope]
        if a.allow_review:
            cmd.append('--allow-review')
        if feat == 'correspondence' and a.node_modules:
            cmd += ['--verify', '--node-modules', a.node_modules]
        if feat == 'portals' and a.include_users:
            cmd.append('--include-users')
        print('== %s' % feat)
        code, log, secs = run(cmd)
        if code not in (EXIT_OK, EXIT_ERROR, EXIT_REVIEW, EXIT_NOTHING):
            code = EXIT_ERROR                       # a crash is a conversion error
        print('   ' + (log.strip().splitlines() or ['(no output)'])[-1])
        report['steps'].append(dict(step=feat, seconds=secs, exit=code, summary=(log.strip().splitlines() or [''])[-1]))
        codes[feat] = code
        if code == EXIT_ERROR and not os.path.isfile(os.path.join(out, feat, 'issues.json')):
            print(log[-1500:], file=sys.stderr)       # crashed before it could write its own flags

    # ---- overall exit code: 1 > 2 > 0 > 3 (3 only when every step found nothing)
    allc = list(codes.values()) + ([ext_code] if ext_code else [])
    overall = (EXIT_ERROR if EXIT_ERROR in allc else EXIT_REVIEW if EXIT_REVIEW in allc else
               EXIT_NOTHING if codes and all(c == EXIT_NOTHING for c in codes.values()) and ext_code == EXIT_OK else EXIT_OK)
    report['feature_exit_codes'] = codes
    report['exit_code'] = overall
    write_report(out, report)
    json.dump(report, open(os.path.join(out, 'run_summary.json'), 'w', encoding='utf-8'), indent=2)
    print('\nreport: %s' % os.path.join(out, 'MIGRATION_REPORT.md'))
    written = [f for f, c in codes.items() if os.path.isdir(os.path.join(out, f)) and any(
        n not in ('issues.json', 'REVIEW_REQUIRED.md', 'reporting_model.json') for n in os.listdir(os.path.join(out, f)))]
    print('EXIT %d - %s%s' % (overall, EXIT_MEANING[overall], '' if overall in (EXIT_OK, EXIT_NOTHING) else
                              ('. Converted files written for: %s (--allow-review).' % ', '.join(written) if written and a.allow_review else
                               '. No converted file was written; fix/accept the flags or re-run with --allow-review.')))
    sys.exit(overall)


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
    if report.get('extraction_audit'):
        ea = report['extraction_audit']
        L += ['## Extraction', '',
              '* records decoded and verified: %s (contents.txt lists %s)' % (ea.get('records_decoded'), ea.get('records_in_contents_txt')),
              '* value lists repaired: %d' % len(ea.get('value_lists_repaired') or []),
              '* problems: %s' % (', '.join('%s: %d' % (k, len(v)) for k, v in (ea.get('problems') or {}).items() if v) or 'none'),
              '* opaque values kept as base64: %s' % (', '.join('%s.%s x%d (%s, %s entries)' % (
                  x['rule_class'], x['property'], x['count'], x['java_class'], x['java_entries']) for x in ea.get('opaque_values_kept_as_base64') or []) or 'none'), '']
    probs = (report.get('extraction_audit') or {}).get('problems') or {}
    if any(v for k, v in probs.items() if k != 'archive_notes'):
        L += ['## Extraction flags', '', '| flag | exact reason |', '|---|---|']
        for k, v in probs.items():
            if k == 'archive_notes':
                continue
            for it in v:
                L.append('| `%s` | %s |' % (k, str(it.get('message')).replace('|', '/').replace('\n', ' ')[:300]))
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
          'Per-feature rules: `<feature>/CAMUNDA_NOTES.md`. Full guide: `pega-ui-foundation/references/camunda-7-vs-8.md`. '
          'Not run against a live engine; Camunda 8 needs 8.5+ for `zeebe:userTask` and 8.8+ for the identity API.', '']
    L += ['## Steps', '', '| step | seconds | result |', '|---|---|---|']
    for s in report['steps']:
        label = {0: 'OK (0)', 1: 'ERROR (1)', 2: 'REVIEW REQUIRED (2)', 3: 'NOTHING TO CONVERT (3)'}.get(s['exit'], 'exit %s' % s['exit'])
        L.append('| %s | %s | %s |' % (s['step'], s['seconds'], label + ' - ' + (s.get('summary') or '').replace('|', '/')[:150]))
    order = {'error': 0, 'defect': 1, 'warning': 2, 'info': 3}
    for feat in ('questionnaires', 'correspondence', 'reports', 'portals'):
        f = os.path.join(out, feat, 'issues.json')
        if not os.path.isfile(f):
            continue
        data = json.load(open(f, encoding='utf-8'))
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
          'Catalogue of every flag and how to resolve it: `pega-ui-foundation/references/review-flags.md`.']
    open(os.path.join(out, 'MIGRATION_REPORT.md'), 'w', encoding='utf-8', newline='\n').write('\n'.join(L) + '\n')


if __name__ == '__main__':
    main()
